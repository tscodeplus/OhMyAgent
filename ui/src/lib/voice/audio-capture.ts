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

export class MicrophoneCapture {
  private stream: MediaStream | null = null;
  private source: MediaStreamAudioSourceNode | null = null;
  private worklet: AudioWorkletNode | null = null;
  private scriptNode: ScriptProcessorNode | null = null;
  private silentGain: GainNode | null = null;
  private workletUrl: string | null = null;

  async start(context: AudioContext, onSamples: CaptureSampleCallback): Promise<void> {
    if (typeof navigator === 'undefined' || !navigator.mediaDevices?.getUserMedia) {
      throw new VoiceCaptureError('audio_unsupported', 'getUserMedia is unavailable');
    }

    let stream: MediaStream;
    try {
      stream = await navigator.mediaDevices.getUserMedia({
        audio: {
          echoCancellation: true,
          noiseSuppression: true,
          autoGainControl: true,
        },
      });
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
    } catch (error) {
      this.stop();
      if (error instanceof VoiceCaptureError) throw error;
      throw new VoiceCaptureError(
        'audio_unsupported',
        error instanceof Error ? error.message : 'audio capture failed',
      );
    }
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
    const processor = context.createScriptProcessor(4096, 1, 1);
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
