/**
 * Microphone capture graph: getUserMedia (AEC/NS/AGC) → AudioWorklet (preferred)
 * or ScriptProcessor fallback → sample callback. The AudioContext is owned by
 * the caller so capture and playback can share one context; `stop()` only
 * tears down stream and nodes and is safe to call repeatedly.
 */

import {
  VOICE_CAPTURE_WORKLET_NAME,
  createCaptureWorkletModuleUrl,
  revokeWorkletModuleUrl,
} from './pcm-worklet';

export type CaptureSampleCallback = (samples: Float32Array, sampleRate: number) => void;
/** Called when the microphone stream disappears mid-call (track ended/mute, devicechange). */
export type CaptureFailureCallback = (error: VoiceCaptureError) => void;

/** Transient track `mute` (device switch/OS edit) is fatal only after this grace. */
export const MICROPHONE_MUTE_GRACE_MS = 1500;

export type VoiceCaptureErrorCode =
  'insecure_context' | 'mic_denied' | 'mic_unavailable' | 'audio_unsupported' | 'mic_failed';

export class VoiceCaptureError extends Error {
  readonly code: VoiceCaptureErrorCode;

  constructor(code: VoiceCaptureErrorCode, message?: string) {
    super(message ?? code);
    this.name = 'VoiceCaptureError';
    this.code = code;
  }
}

function mapGetUserMediaError(error: unknown): VoiceCaptureError {
  const name =
    typeof error === 'object' && error !== null && 'name' in error
      ? String((error as { name: unknown }).name)
      : '';
  if (name === 'NotAllowedError' || name === 'PermissionDeniedError' || name === 'SecurityError') {
    return new VoiceCaptureError('mic_denied', name);
  }
  if (
    name === 'NotFoundError' ||
    name === 'DevicesNotFoundError' ||
    name === 'OverconstrainedError'
  ) {
    return new VoiceCaptureError('mic_unavailable', name);
  }
  return new VoiceCaptureError(
    'mic_failed',
    error instanceof Error ? error.message : 'microphone unavailable',
  );
}

interface TrackListener {
  track: MediaStreamTrack;
  onEnded: () => void;
  onMute: () => void;
  onUnmute: () => void;
}

export class MicrophoneCapture {
  private stream: MediaStream | null = null;
  private source: MediaStreamAudioSourceNode | null = null;
  private worklet: AudioWorkletNode | null = null;
  private scriptNode: ScriptProcessorNode | null = null;
  private silentGain: GainNode | null = null;
  private workletUrl: string | null = null;
  private onFailure: CaptureFailureCallback | null = null;
  private trackListeners: TrackListener[] = [];
  private mediaDevicesCleanup: (() => void) | null = null;
  private muteTimer: ReturnType<typeof setTimeout> | null = null;
  private failed = false;

  async start(
    context: AudioContext,
    onSamples: CaptureSampleCallback,
    onFailure?: CaptureFailureCallback,
  ): Promise<void> {
    if (typeof navigator === 'undefined' || !navigator.mediaDevices?.getUserMedia) {
      throw new VoiceCaptureError('audio_unsupported', 'getUserMedia is unavailable');
    }

    this.failed = false;
    this.onFailure = onFailure ?? null;
    let stream: MediaStream;
    // `latency` is a valid MediaTrackConstraints member in browsers but is
    // missing from some TypeScript DOM lib versions; keep it as an ideal hint.
    const audioConstraints: MediaTrackConstraints & { latency?: { ideal?: number } } = {
      echoCancellation: true,
      noiseSuppression: true,
      autoGainControl: true,
      channelCount: { ideal: 1 },
      latency: { ideal: 0 },
    };
    try {
      stream = await navigator.mediaDevices.getUserMedia({ audio: audioConstraints });
    } catch (error) {
      throw mapGetUserMediaError(error);
    }

    // Own the microphone stream before any graph node is created: if
    // createMediaStreamSource/createGain/AudioWorklet throws, stop() must
    // release the device or the browser keeps the recording indicator (and
    // mic lock) alive for the rest of the page's lifetime.
    this.stream = stream;
    try {
      const source = context.createMediaStreamSource(stream);
      this.source = source;
      // Zero-gain sink pulls the graph without playing the microphone back.
      const silentGain = context.createGain();
      silentGain.gain.value = 0;
      this.silentGain = silentGain;

      const workletReady = await this.connectWorklet(context, source, silentGain, onSamples);
      if (!workletReady) this.connectScriptProcessor(context, source, silentGain, onSamples);
      this.watchStream(stream);
      this.watchDevices();
      if (this.streamEnded(stream)) {
        throw new VoiceCaptureError('mic_unavailable', 'microphone ended during startup');
      }
      if (this.streamMuted(stream)) {
        this.scheduleMuteFailure('microphone muted');
      }
    } catch (error) {
      this.stop();
      if (error instanceof VoiceCaptureError) throw error;
      throw new VoiceCaptureError(
        'audio_unsupported',
        error instanceof Error ? error.message : 'audio capture failed',
      );
    }
  }

  private audioTracks(stream: MediaStream): MediaStreamTrack[] {
    try {
      if (typeof stream.getAudioTracks === 'function') return stream.getAudioTracks();
      return stream.getTracks();
    } catch {
      return [];
    }
  }

  private streamEnded(stream: MediaStream): boolean {
    const tracks = this.audioTracks(stream);
    if (tracks.length === 0) return true;
    return tracks.every((track) => track.readyState === 'ended');
  }

  private streamMuted(stream: MediaStream): boolean {
    const tracks = this.audioTracks(stream);
    if (tracks.length === 0) return false;
    return tracks.every(
      (track) => (track as MediaStreamTrack & { muted?: boolean }).muted === true,
    );
  }

  private watchStream(stream: MediaStream): void {
    for (const track of this.audioTracks(stream)) {
      if (typeof track.addEventListener !== 'function') continue;
      const onEnded = () => this.handleTrackFailure('microphone ended');
      const onMute = () => this.scheduleMuteFailure('microphone muted');
      const onUnmute = () => this.clearMuteFailure();
      track.addEventListener('ended', onEnded);
      track.addEventListener('mute', onMute);
      track.addEventListener('unmute', onUnmute);
      this.trackListeners.push({ track, onEnded, onMute, onUnmute });
    }
  }

  private clearMuteFailure(): void {
    if (this.muteTimer !== null) {
      clearTimeout(this.muteTimer);
      this.muteTimer = null;
    }
  }

  private scheduleMuteFailure(reason: string): void {
    if (this.failed || !this.stream || this.muteTimer !== null) return;
    this.muteTimer = setTimeout(() => {
      this.muteTimer = null;
      if (this.failed || !this.stream) return;
      if (this.streamEnded(this.stream)) {
        this.handleTrackFailure('microphone ended');
        return;
      }
      if (!this.streamMuted(this.stream)) return;
      this.handleTrackFailure(reason);
    }, MICROPHONE_MUTE_GRACE_MS);
  }

  private watchDevices(): void {
    const mediaDevices = typeof navigator !== 'undefined' ? navigator.mediaDevices : undefined;
    if (!mediaDevices || typeof mediaDevices.addEventListener !== 'function') return;
    const onDeviceChange = () => {
      const stream = this.stream;
      if (!stream) return;
      if (this.streamEnded(stream)) {
        this.handleTrackFailure('microphone device disconnected');
        return;
      }
      if (this.streamMuted(stream)) {
        this.scheduleMuteFailure('microphone muted');
      } else {
        // A device switch restored live, unmuted audio: cancel any grace timer.
        this.clearMuteFailure();
      }
    };
    mediaDevices.addEventListener('devicechange', onDeviceChange);
    this.mediaDevicesCleanup = () => {
      try {
        mediaDevices.removeEventListener?.('devicechange', onDeviceChange);
      } catch {
        /* already removed */
      }
    };
  }

  private handleTrackFailure(reason: string): void {
    if (this.failed || !this.stream) return;
    this.failed = true;
    const callback = this.onFailure;
    this.stop();
    callback?.(new VoiceCaptureError('mic_unavailable', reason));
  }

  private async connectWorklet(
    context: AudioContext,
    source: MediaStreamAudioSourceNode,
    silentGain: GainNode,
    onSamples: CaptureSampleCallback,
  ): Promise<boolean> {
    if (!context.audioWorklet || typeof AudioWorkletNode === 'undefined') return false;
    const url = createCaptureWorkletModuleUrl();
    if (!url) return false;
    this.workletUrl = url;
    try {
      await context.audioWorklet.addModule(url);
      const node = new AudioWorkletNode(context, VOICE_CAPTURE_WORKLET_NAME, {
        numberOfInputs: 1,
        numberOfOutputs: 1,
        channelCount: 1,
      });
      node.port.onmessage = (event: MessageEvent) => {
        const samples = event.data;
        if (samples instanceof Float32Array) onSamples(samples, context.sampleRate);
      };
      source.connect(node);
      node.connect(silentGain);
      silentGain.connect(context.destination);
      this.worklet = node;
      return true;
    } catch {
      revokeWorkletModuleUrl(this.workletUrl);
      this.workletUrl = null;
      return false;
    }
  }

  private connectScriptProcessor(
    context: AudioContext,
    source: MediaStreamAudioSourceNode,
    silentGain: GainNode,
    onSamples: CaptureSampleCallback,
  ): void {
    if (typeof context.createScriptProcessor !== 'function') {
      throw new VoiceCaptureError('audio_unsupported', 'no AudioWorklet or ScriptProcessor');
    }
    const processor = context.createScriptProcessor(1024, 1, 1);
    processor.onaudioprocess = (event: AudioProcessingEvent) => {
      const channel = event.inputBuffer.getChannelData(0);
      // inputBuffer is reused by the browser; copy before handing it across.
      onSamples(new Float32Array(channel), context.sampleRate);
    };
    source.connect(processor);
    processor.connect(silentGain);
    silentGain.connect(context.destination);
    this.scriptNode = processor;
  }

  stop(): void {
    this.clearMuteFailure();
    for (const listener of this.trackListeners) {
      try {
        listener.track.removeEventListener?.('ended', listener.onEnded);
        listener.track.removeEventListener?.('mute', listener.onMute);
        listener.track.removeEventListener?.('unmute', listener.onUnmute);
      } catch {
        /* listener already removed */
      }
    }
    this.trackListeners = [];
    const mediaDevicesCleanup = this.mediaDevicesCleanup;
    this.mediaDevicesCleanup = null;
    mediaDevicesCleanup?.();
    this.onFailure = null;
    const worklet = this.worklet;
    if (worklet) {
      try {
        worklet.port.onmessage = null;
        worklet.port.close();
        worklet.disconnect();
      } catch {
        /* already disconnected */
      }
      this.worklet = null;
    }
    if (this.scriptNode) {
      try {
        this.scriptNode.onaudioprocess = null;
        this.scriptNode.disconnect();
      } catch {
        /* already disconnected */
      }
      this.scriptNode = null;
    }
    if (this.source) {
      try {
        this.source.disconnect();
      } catch {
        /* already disconnected */
      }
      this.source = null;
    }
    if (this.silentGain) {
      try {
        this.silentGain.disconnect();
      } catch {
        /* already disconnected */
      }
      this.silentGain = null;
    }
    if (this.stream) {
      this.stream.getTracks().forEach((track) => track.stop());
      this.stream = null;
    }
    revokeWorkletModuleUrl(this.workletUrl);
    this.workletUrl = null;
  }
}
