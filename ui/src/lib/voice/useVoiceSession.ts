/**
 * Voice call state machine for the chat page.
 *
 * Owns the microphone capture graph, the `/ws/voice` socket, playback queue
 * and UI-facing state (status, server state, captions, errors). One call is
 * one socket; hangup, server `call.end`, socket close, page unload, unmount and
 * session switches all funnel through the same idempotent `teardown`.
 */

import { useCallback, useEffect, useRef, useState } from 'react';
import { getToken } from '../../utils/api';
import { MicrophoneCapture, VoiceCaptureError } from './audio-capture';
import { PcmFrameAssembler, StreamingResampler } from './pcm';
import { VoicePlaybackQueue } from './playback';
import {
  VOICE_FRAME_SAMPLES,
  VOICE_INPUT_SAMPLE_RATE,
  VOICE_OUTPUT_SAMPLE_RATE,
  binaryPcmBytes,
  buildCallStartMessage,
  buildVoiceWsUrl,
  parseServerVoiceMessage,
  type ClientVoiceMessage,
  type ServerVoiceMessage,
  type VoiceServerState,
} from './protocol';
import { VoiceActivityDetector, type VadEvent } from './vad';
import { DEFAULT_UPLINK_PREROLL_MS, VoiceUplinkGate, prerollFrameCount } from './uplink';

export type VoiceSessionStatus = 'idle' | 'starting' | 'active';

export interface VoiceSessionError {
  code: string;
  message?: string;
  recoverable: boolean;
}

export interface UseVoiceSessionParams {
  projectId?: string;
  sessionId?: string;
  /** Client VAD trailing silence before speech.end (server status). */
  endpointSilenceMs?: number;
  /** Client VAD onset confirmation before speech.start. */
  minSpeechMs?: number;
  /** Silence pre-roll kept locally and uploaded when speech starts. */
  uplinkPrerollMs?: number;
  /** Status hints before the server's authoritative `ready` frame arrives. */
  vadLocation?: 'server' | 'client';
  uplinkMode?: 'continuous' | 'gated';
  ptt?: boolean;
}

function canUploadAudio(state: VoiceServerState | null): boolean {
  return state === 'listening' || state === 'waiting_user' || state === 'thinking';
}

export interface VoiceSessionController {
  status: VoiceSessionStatus;
  voiceState: VoiceServerState | null;
  muted: boolean;
  caption: string;
  asrPartial: string;
  asrFinal: string;
  error: VoiceSessionError | null;
  /** Safari/iOS AudioContext was interrupted or suspended during a call. */
  audioInterrupted: boolean;
  /** The page went to background/lock; voice calls need foreground + visible page. */
  backgroundInterrupted: boolean;
  /** Bytes of live input PCM uploaded in this call (diagnostic). */
  uploadedBytes: number;
  /** User preference for hold-to-talk mode. */
  pushToTalk: boolean;
  /** PTT button is currently held / stream is open. */
  pttActive: boolean;
  start: () => Promise<void>;
  hangup: () => void;
  toggleMute: () => void;
  sendText: (text: string) => boolean;
  dismissError: () => void;
  resumeAudio: () => Promise<void>;
  reconnect: () => Promise<void>;
  setPushToTalk: (enabled: boolean) => void;
  pttStart: () => void;
  pttEnd: () => void;
}

export function useVoiceSession({
  projectId,
  sessionId,
  endpointSilenceMs,
  minSpeechMs,
  uplinkPrerollMs,
  vadLocation,
  uplinkMode,
}: UseVoiceSessionParams): VoiceSessionController {
  const [status, setStatus] = useState<VoiceSessionStatus>('idle');
  const [voiceState, setVoiceState] = useState<VoiceServerState | null>(null);
  const [muted, setMuted] = useState(false);
  const [caption, setCaption] = useState('');
  const [asrPartial, setAsrPartial] = useState('');
  const [asrFinal, setAsrFinal] = useState('');
  const [error, setError] = useState<VoiceSessionError | null>(null);
  const [audioInterrupted, setAudioInterrupted] = useState(false);
  const [backgroundInterrupted, setBackgroundInterrupted] = useState(false);
  const [uploadedBytes, setUploadedBytes] = useState(0);
  const [pushToTalk, setPushToTalkState] = useState(false);
  const [pttActive, setPttActiveState] = useState(false);

  const mountedRef = useRef(true);
  const statusRef = useRef<VoiceSessionStatus>('idle');
  const wsRef = useRef<WebSocket | null>(null);
  const captureRef = useRef<MicrophoneCapture | null>(null);
  const contextRef = useRef<AudioContext | null>(null);
  const playbackRef = useRef<VoicePlaybackQueue | null>(null);
  const resamplerRef = useRef<StreamingResampler | null>(null);
  const assemblerRef = useRef<PcmFrameAssembler | null>(null);
  const vadRef = useRef<VoiceActivityDetector | null>(null);
  const uplinkGateRef = useRef<VoiceUplinkGate | null>(null);
  const readyRef = useRef(false);
  const serverStateRef = useRef<VoiceServerState | null>(null);
  const mutedRef = useRef(false);
  const speechStartSentRef = useRef(false);
  const bargeInSentRef = useRef(false);
  const serverVadRef = useRef(false);
  const uplinkModeRef = useRef<'continuous' | 'gated'>('gated');
  const pushToTalkRef = useRef(false);
  const pttActiveRef = useRef(false);
  const audioInterruptedRef = useRef(false);
  const uploadedBytesRef = useRef(0);
  const lastUploadedBytesUiAtRef = useRef(0);
  const wakeLockRef = useRef<{ release?: () => Promise<void> } | null>(null);
  const contextStateHandlerRef = useRef<(() => void) | null>(null);
  const errorRef = useRef<VoiceSessionError | null>(null);
  const callTargetRef = useRef<string | null>(null);
  const teardownRef = useRef<(sendEnd: boolean) => void>(() => {});
  const captureSamplesRef = useRef<(samples: Float32Array, sampleRate: number) => void>(() => {});
  const socketDataRef = useRef<(data: unknown) => void>(() => {});

  const applyStatus = useCallback((next: VoiceSessionStatus) => {
    statusRef.current = next;
    if (mountedRef.current) setStatus(next);
  }, []);

  const applyVoiceState = useCallback((next: VoiceServerState | null) => {
    serverStateRef.current = next;
    if (mountedRef.current) setVoiceState(next);
  }, []);

  const applyError = useCallback((next: VoiceSessionError | null) => {
    errorRef.current = next;
    if (mountedRef.current) setError(next);
  }, []);

  /** Stop every resource this call owns; safe to call when already idle. */
  const teardown = useCallback(
    (sendEnd: boolean) => {
      const ws = wsRef.current;
      wsRef.current = null;
      if (ws) {
        ws.onopen = null;
        ws.onmessage = null;
        ws.onerror = null;
        ws.onclose = null;
        if (sendEnd && ws.readyState === WebSocket.OPEN) {
          try {
            ws.send(JSON.stringify({ type: 'call.end' } satisfies ClientVoiceMessage));
          } catch {
            /* socket closed between check and send */
          }
        }
        try {
          if (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING) {
            ws.close();
          }
        } catch {
          /* already closed */
        }
      }

      readyRef.current = false;
      const playback = playbackRef.current;
      playbackRef.current = null;
      playback?.flush();

      const capture = captureRef.current;
      captureRef.current = null;
      capture?.stop();

      const context = contextRef.current;
      contextRef.current = null;
      if (context) {
        context.close().catch(() => {
          /* context already closed */
        });
      }

      resamplerRef.current = null;
      assemblerRef.current = null;
      vadRef.current = null;
      uplinkGateRef.current = null;
      speechStartSentRef.current = false;
      bargeInSentRef.current = false;
      mutedRef.current = false;
      serverVadRef.current = false;
      uplinkModeRef.current = 'gated';
      pushToTalkRef.current = false;
      pttActiveRef.current = false;
      audioInterruptedRef.current = false;
      uploadedBytesRef.current = 0;
      lastUploadedBytesUiAtRef.current = 0;
      const wakeLock = wakeLockRef.current;
      wakeLockRef.current = null;
      if (wakeLock?.release) {
        wakeLock.release().catch(() => {
          /* wake lock already gone */
        });
      }
      const stateHandler = contextStateHandlerRef.current;
      contextStateHandlerRef.current = null;
      if (context && stateHandler) {
        try {
          context.removeEventListener('statechange', stateHandler);
        } catch {
          /* context already closed */
        }
      }

      if (mountedRef.current) {
        setMuted(false);
        setCaption('');
        setAsrPartial('');
        setAsrFinal('');
        setAudioInterrupted(false);
        setBackgroundInterrupted(false);
        setUploadedBytes(0);
        setPushToTalkState(false);
        setPttActiveState(false);
      }
      applyVoiceState(null);
      applyStatus('idle');
    },
    [applyStatus, applyVoiceState],
  );

  const sendClientMessage = useCallback((message: ClientVoiceMessage) => {
    const ws = wsRef.current;
    if (!ws || ws.readyState !== WebSocket.OPEN) return;
    try {
      ws.send(JSON.stringify(message));
    } catch {
      /* close handler cleans up */
    }
  }, []);

  const sendBinary = useCallback((frame: ArrayBuffer) => {
    const ws = wsRef.current;
    if (!ws || ws.readyState !== WebSocket.OPEN) return;
    try {
      ws.send(frame);
      uploadedBytesRef.current += frame.byteLength;
      const now = Date.now();
      if (mountedRef.current && now - lastUploadedBytesUiAtRef.current >= 1000) {
        lastUploadedBytesUiAtRef.current = now;
        setUploadedBytes(uploadedBytesRef.current);
      }
    } catch {
      /* close handler cleans up */
    }
  }, []);

  /** True when the socket is ready and the server can accept a new utterance. */
  const canSendAudioNow = useCallback((): boolean => {
    return (
      readyRef.current &&
      !mutedRef.current &&
      canUploadAudio(serverStateRef.current) &&
      !playbackRef.current?.isBusy()
    );
  }, []);

  /**
   * Begin one utterance uplink: send `speech.start`, then the locally buffered
   * pre-roll followed by live speech frames. Called only once per VAD onset.
   */
  const startUplink = useCallback(
    (allowWhileSpeaking = false) => {
      if (mutedRef.current || speechStartSentRef.current) return;
      if (!readyRef.current) return;
      if (
        !allowWhileSpeaking &&
        (!canUploadAudio(serverStateRef.current) || playbackRef.current?.isBusy())
      ) {
        return;
      }
      speechStartSentRef.current = true;
      sendClientMessage({ type: 'speech.start' });
      const gate = uplinkGateRef.current;
      if (!gate) return;
      const preroll = gate.beginUtterance();
      for (const frame of preroll) sendBinary(frame);
    },
    [sendBinary, sendClientMessage],
  );

  /** End the utterance uplink and discard any leftover pre-roll. */
  const stopUplink = useCallback(() => {
    speechStartSentRef.current = false;
    uplinkGateRef.current?.endUtterance();
    sendClientMessage({ type: 'speech.end' });
  }, [sendClientMessage]);

  const pttEnd = useCallback(() => {
    if (!pttActiveRef.current) return;
    pttActiveRef.current = false;
    if (mountedRef.current) setPttActiveState(false);
    uplinkGateRef.current?.endUtterance();
    sendClientMessage({ type: 'ptt.end' });
  }, [sendClientMessage]);

  const pttStart = useCallback(() => {
    if (
      statusRef.current !== 'active' ||
      !readyRef.current ||
      mutedRef.current ||
      !pushToTalkRef.current ||
      pttActiveRef.current
    ) {
      return;
    }
    pttActiveRef.current = true;
    if (mountedRef.current) setPttActiveState(true);
    speechStartSentRef.current = false;
    bargeInSentRef.current = false;
    const gate = uplinkGateRef.current;
    const preroll = gate?.beginUtterance() ?? [];
    sendClientMessage({ type: 'ptt.start' });
    for (const frame of preroll) sendBinary(frame);
  }, [sendBinary, sendClientMessage]);

  const setPushToTalk = useCallback(
    (enabled: boolean) => {
      if (pushToTalkRef.current === enabled) return;
      if (!enabled) {
        pttEnd();
        uplinkGateRef.current?.endUtterance();
      }
      pushToTalkRef.current = enabled;
      if (mountedRef.current) setPushToTalkState(enabled);
    },
    [pttEnd],
  );

  const resumeAudio = useCallback(async () => {
    const context = contextRef.current;
    if (!context || statusRef.current === 'idle') return;
    try {
      if (context.state !== 'running') await context.resume();
      if (context.state === 'running') {
        audioInterruptedRef.current = false;
        if (mountedRef.current) setAudioInterrupted(false);
      } else {
        audioInterruptedRef.current = true;
        if (mountedRef.current) setAudioInterrupted(true);
      }
    } catch {
      audioInterruptedRef.current = true;
      if (mountedRef.current) setAudioInterrupted(true);
    }
  }, []);

  const requestWakeLock = useCallback(() => {
    if (typeof navigator === 'undefined') return;
    const wakeLock = (
      navigator as unknown as {
        wakeLock?: { request?: (type: string) => Promise<{ release?: () => Promise<void> }> };
      }
    ).wakeLock;
    if (!wakeLock?.request) return;
    wakeLock
      .request('screen')
      .then((lock) => {
        if (statusRef.current === 'idle') {
          lock.release?.().catch(() => {
            /* already released */
          });
          return;
        }
        wakeLockRef.current = lock;
      })
      .catch(() => {
        /* unsupported or denied: foreground warning still covers this */
      });
  }, []);

  const flushPlayback = useCallback(() => {
    playbackRef.current?.flush();
    if (mountedRef.current) setCaption('');
  }, []);

  const handleVadEvent = useCallback(
    (event: VadEvent) => {
      // Server VAD and PTT are authoritative; the local RMS detector must not
      // open a duplicate client-gated utterance.
      if (serverVadRef.current || pushToTalkRef.current) return;
      if (mutedRef.current) {
        if (event.type === 'speech.end' && speechStartSentRef.current) {
          stopUplink();
        }
        return;
      }
      if (event.type === 'speech.start') {
        const serverSpeaking = serverStateRef.current === 'speaking';
        // Local playback can outlive the server's `speaking` state (TTS sends
        // chunks faster than realtime). If the server already left `speaking`,
        // only buffered local audio remains: flush it and treat the utterance
        // as normal speech (there is no server TTS task left to cancel).
        if (serverSpeaking) {
          if (!bargeInSentRef.current) {
            bargeInSentRef.current = true;
            flushPlayback();
            sendClientMessage({ type: 'barge_in' });
          }
          // Start the interrupting utterance immediately after barge_in:
          // sending speech.start + the local pre-roll now avoids dropping the
          // first syllables while waiting for the server's `listening` event.
          // Server JSON is processed in order (barge_in then speech.start).
          startUplink(true);
          return;
        }
        if (playbackRef.current?.isBusy()) {
          flushPlayback();
        }
        if (canUploadAudio(serverStateRef.current) && !speechStartSentRef.current) {
          startUplink();
        }
        return;
      }
      bargeInSentRef.current = false;
      if (speechStartSentRef.current) {
        stopUplink();
      } else {
        // The utterance ended before the server could accept it (e.g. a very
        // short barge-in while the server was still speaking). Drop its
        // pre-roll so it cannot leak into the next utterance.
        uplinkGateRef.current?.endUtterance();
      }
    },
    [flushPlayback, sendClientMessage, startUplink, stopUplink],
  );

  const handleCaptureSamples = useCallback(
    (samples: Float32Array, _sampleRate: number) => {
      const resampler = resamplerRef.current;
      const assembler = assemblerRef.current;
      const vad = vadRef.current;
      const gate = uplinkGateRef.current;
      if (!resampler || !assembler || !vad) return;
      const resampled = resampler.push(samples);
      if (resampled.length === 0) return;

      // VAD runs on every block (needed for barge-in detection even while
      // playback is busy), but event dispatch waits until this block's frames
      // are accounted for so an onset frame joins the pre-roll flush and an
      // endpoint frame is sent before `speech.end`.
      const events = vad.process(resampled, VOICE_INPUT_SAMPLE_RATE);
      const frames = assembler.push(resampled);
      if (gate && !mutedRef.current) {
        if (serverVadRef.current && !pushToTalkRef.current) {
          // Continuous authoritative server VAD: upload every unmuted frame,
          // including during thinking/playback/speaking (barge-in detection).
          if (readyRef.current) {
            for (const frame of frames) sendBinary(frame);
          }
        } else if (pushToTalkRef.current) {
          if (pttActiveRef.current && readyRef.current) {
            for (const frame of frames) sendBinary(frame);
          } else {
            // Keep the pre-roll ring ready for the next PTT hold.
            for (const frame of frames) gate.acceptFrame(frame, false);
          }
        } else {
          const sendNow = canSendAudioNow();
          for (const frame of frames) {
            if (gate.acceptFrame(frame, sendNow)) sendBinary(frame);
          }
        }
      }
      if (!serverVadRef.current && !pushToTalkRef.current) {
        for (const event of events) handleVadEvent(event);
      }
    },
    [canSendAudioNow, handleVadEvent, sendBinary],
  );

  const handleServerMessage = useCallback(
    (message: ServerVoiceMessage) => {
      switch (message.type) {
        case 'ready':
          readyRef.current = true;
          serverVadRef.current = message.vadLocation === 'server';
          uplinkModeRef.current =
            message.uplinkMode ??
            (serverVadRef.current && (uplinkMode === undefined || uplinkMode === 'continuous')
              ? 'continuous'
              : 'gated');
          applyStatus('active');
          applyVoiceState(message.state ?? 'listening');
          if (pushToTalkRef.current) {
            requestWakeLock();
          } else {
            requestWakeLock();
          }
          if (
            !serverVadRef.current &&
            !pushToTalkRef.current &&
            canUploadAudio(serverStateRef.current) &&
            vadRef.current?.isSpeaking
          ) {
            startUplink();
          }
          return;
        case 'state':
          applyVoiceState(message.state);
          if (message.state !== 'speaking') bargeInSentRef.current = false;
          if (
            !serverVadRef.current &&
            !pushToTalkRef.current &&
            canUploadAudio(message.state) &&
            vadRef.current?.isSpeaking
          ) {
            startUplink();
          }
          return;
        case 'speech.start':
        case 'speech.end':
          // Server VAD boundaries are authoritative; the local UI follows the
          // state events and does not open/close uplink here.
          return;
        case 'mute': {
          // Server-initiated mute state (e.g. spoken "静音" command).
          const nextMuted = message.muted;
          mutedRef.current = nextMuted;
          if (mountedRef.current) setMuted(nextMuted);
          bargeInSentRef.current = false;
          if (nextMuted && speechStartSentRef.current) {
            speechStartSentRef.current = false;
            sendClientMessage({ type: 'speech.end' });
          }
          if (nextMuted && pttActiveRef.current) {
            pttActiveRef.current = false;
            if (mountedRef.current) setPttActiveState(false);
            sendClientMessage({ type: 'ptt.end' });
          }
          uplinkGateRef.current?.reset();
          vadRef.current?.reset();
          return;
        }
        case 'asr.partial':
          if (mountedRef.current) {
            setAsrPartial(message.text);
            setAsrFinal('');
          }
          return;
        case 'asr.final':
          if (mountedRef.current) {
            setAsrFinal(message.text);
            setAsrPartial('');
          }
          return;
        case 'turn.start':
          if (mountedRef.current) setCaption('');
          return;
        case 'audio.start':
          playbackRef.current?.beginSegment({
            segmentId: message.segmentId,
            kind: message.kind,
            sampleRate: message.format?.sampleRate ?? VOICE_OUTPUT_SAMPLE_RATE,
          });
          return;
        case 'audio.end':
          playbackRef.current?.endSegment(message.segmentId);
          return;
        case 'audio.flush':
          playbackRef.current?.flush();
          if (mountedRef.current) setCaption('');
          return;
        case 'caption':
          if (mountedRef.current) setCaption(message.text);
          return;
        case 'error':
          applyError({
            code: message.code,
            ...(message.message ? { message: message.message } : {}),
            recoverable: message.recoverable ?? true,
          });
          return;
        case 'call.end':
          teardown(false);
          return;
        default:
          return;
      }
    },
    [
      applyError,
      applyStatus,
      applyVoiceState,
      requestWakeLock,
      sendClientMessage,
      startUplink,
      teardown,
      uplinkMode,
    ],
  );

  const handleSocketData = useCallback(
    (data: unknown) => {
      const bytes = binaryPcmBytes(data);
      if (bytes) {
        playbackRef.current?.pushChunk(bytes);
        return;
      }
      if (typeof data === 'string') {
        const message = parseServerVoiceMessage(data);
        if (message) handleServerMessage(message);
        return;
      }
      if (typeof Blob !== 'undefined' && data instanceof Blob) {
        data
          .arrayBuffer()
          .then((buffer) => {
            playbackRef.current?.pushChunk(new Uint8Array(buffer));
          })
          .catch(() => {
            /* malformed binary frame */
          });
      }
    },
    [handleServerMessage],
  );

  captureSamplesRef.current = handleCaptureSamples;
  socketDataRef.current = handleSocketData;
  teardownRef.current = teardown;

  const start = useCallback(async () => {
    const currentStatus = (): VoiceSessionStatus => statusRef.current;
    if (currentStatus() !== 'idle') return;
    const token = getToken();
    if (!projectId || !sessionId || !token) {
      applyError({ code: 'not_connected', recoverable: false });
      return;
    }
    if (typeof window === 'undefined' || window.isSecureContext === false) {
      applyError({ code: 'insecure_context', recoverable: false });
      return;
    }
    const AudioCtor =
      window.AudioContext ??
      (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
    if (!AudioCtor || typeof WebSocket === 'undefined') {
      applyError({ code: 'audio_unsupported', recoverable: false });
      return;
    }

    applyStatus('starting');
    applyError(null);
    mutedRef.current = false;
    pttActiveRef.current = false;
    audioInterruptedRef.current = false;
    uploadedBytesRef.current = 0;
    lastUploadedBytesUiAtRef.current = 0;
    serverVadRef.current = vadLocation === 'server';
    uplinkModeRef.current = uplinkMode ?? (vadLocation === 'server' ? 'continuous' : 'gated');
    callTargetRef.current = `${projectId}:${sessionId}`;
    if (mountedRef.current) {
      setMuted(false);
      setCaption('');
      setAsrPartial('');
      setAsrFinal('');
      setAudioInterrupted(false);
      setBackgroundInterrupted(false);
      setUploadedBytes(0);
      setPttActiveState(false);
    }

    let context: AudioContext | null = null;
    let capture: MicrophoneCapture | null = null;
    try {
      context = new AudioCtor();
      try {
        await context.resume();
      } catch {
        /* resume may reject without activation; capture still runs once allowed */
      }
      if (!mountedRef.current || currentStatus() !== 'starting') {
        context.close().catch(() => {
          /* already closed */
        });
        return;
      }

      capture = new MicrophoneCapture();
      await capture.start(context, (samples, sampleRate) => {
        captureSamplesRef.current(samples, sampleRate);
      });
      if (!mountedRef.current || currentStatus() !== 'starting') {
        capture.stop();
        context.close().catch(() => {
          /* already closed */
        });
        return;
      }

      contextRef.current = context;
      captureRef.current = capture;
      const activeContext = context;
      const handleContextState = () => {
        if (statusRef.current === 'idle') return;
        const state = activeContext.state as AudioContextState | 'interrupted';
        if (state === 'running') {
          if (audioInterruptedRef.current) {
            audioInterruptedRef.current = false;
            if (mountedRef.current) setAudioInterrupted(false);
          }
          return;
        }
        if (state === 'interrupted' || state === 'suspended') {
          audioInterruptedRef.current = true;
          if (mountedRef.current) setAudioInterrupted(true);
        }
      };
      context.addEventListener('statechange', handleContextState);
      contextStateHandlerRef.current = handleContextState;
      playbackRef.current = new VoicePlaybackQueue(context);
      resamplerRef.current = new StreamingResampler(context.sampleRate, VOICE_INPUT_SAMPLE_RATE);
      assemblerRef.current = new PcmFrameAssembler(VOICE_FRAME_SAMPLES);
      vadRef.current = new VoiceActivityDetector({
        ...(endpointSilenceMs !== undefined ? { silenceMs: endpointSilenceMs } : {}),
        ...(minSpeechMs !== undefined ? { onsetMs: minSpeechMs } : {}),
      });
      uplinkGateRef.current = new VoiceUplinkGate(
        prerollFrameCount(uplinkPrerollMs ?? DEFAULT_UPLINK_PREROLL_MS),
      );
      readyRef.current = false;
      speechStartSentRef.current = false;
      bargeInSentRef.current = false;

      const ws = new WebSocket(buildVoiceWsUrl({ token, projectId, sessionId }));
      ws.binaryType = 'arraybuffer';
      wsRef.current = ws;
      ws.onopen = () => {
        if (wsRef.current !== ws) return;
        try {
          ws.send(JSON.stringify(buildCallStartMessage()));
        } catch {
          try {
            ws.close();
          } catch {
            /* already closed */
          }
        }
      };
      ws.onmessage = (event: MessageEvent) => {
        if (wsRef.current !== ws) return;
        socketDataRef.current(event.data);
      };
      ws.onerror = () => {
        /* onclose follows and tears the call down */
      };
      ws.onclose = () => {
        if (wsRef.current !== ws) return;
        const wasLive = statusRef.current === 'active' || statusRef.current === 'starting';
        teardown(false);
        if (wasLive && !errorRef.current) {
          applyError({ code: 'connection_lost', recoverable: true });
        }
      };
    } catch (err) {
      playbackRef.current?.flush();
      playbackRef.current = null;
      capture?.stop();
      captureRef.current = null;
      if (context) {
        context.close().catch(() => {
          /* already closed */
        });
      }
      contextRef.current = null;
      resamplerRef.current = null;
      assemblerRef.current = null;
      vadRef.current = null;
      uplinkGateRef.current = null;
      readyRef.current = false;
      wsRef.current = null;
      serverVadRef.current = false;
      uplinkModeRef.current = 'gated';
      pttActiveRef.current = false;
      audioInterruptedRef.current = false;
      contextStateHandlerRef.current = null;
      if (mountedRef.current) {
        setAudioInterrupted(false);
        setBackgroundInterrupted(false);
        setPttActiveState(false);
      }
      applyVoiceState(null);
      applyStatus('idle');
      applyError(
        err instanceof VoiceCaptureError
          ? { code: err.code, message: err.message, recoverable: false }
          : {
              code: 'connection_failed',
              ...(err instanceof Error && err.message ? { message: err.message } : {}),
              recoverable: false,
            },
      );
    }
  }, [
    projectId,
    sessionId,
    endpointSilenceMs,
    minSpeechMs,
    uplinkPrerollMs,
    vadLocation,
    uplinkMode,
    applyError,
    applyStatus,
    applyVoiceState,
    teardown,
  ]);

  const reconnect = useCallback(async () => {
    if (statusRef.current !== 'idle') return;
    applyError(null);
    await start();
  }, [applyError, start]);

  const hangup = useCallback(() => {
    teardown(true);
    applyError(null);
  }, [teardown, applyError]);

  const toggleMute = useCallback(() => {
    const next = !mutedRef.current;
    mutedRef.current = next;
    if (mountedRef.current) setMuted(next);
    if (next && speechStartSentRef.current) {
      stopUplink();
    }
    if (next && pttActiveRef.current) {
      pttActiveRef.current = false;
      if (mountedRef.current) setPttActiveState(false);
    }
    bargeInSentRef.current = false;
    uplinkGateRef.current?.reset();
    vadRef.current?.reset();
    sendClientMessage({ type: 'mute', muted: next });
  }, [sendClientMessage, stopUplink]);

  const sendText = useCallback((text: string): boolean => {
    const trimmed = text.trim();
    if (!trimmed) return false;
    const ws = wsRef.current;
    if (!ws || ws.readyState !== WebSocket.OPEN || statusRef.current !== 'active') return false;
    try {
      ws.send(JSON.stringify({ type: 'text', text: trimmed } satisfies ClientVoiceMessage));
      return true;
    } catch {
      return false;
    }
  }, []);

  const dismissError = useCallback(() => {
    applyError(null);
  }, [applyError]);

  // Safari/PWA lifecycle: backgrounded pages may suspend AudioContext/WS, so
  // surface the foreground requirement, resume audio on return and re-request
  // the screen wake lock. It never promises a background call.
  useEffect(() => {
    const handleVisibility = () => {
      if (statusRef.current === 'idle') return;
      if (typeof document !== 'undefined' && document.visibilityState === 'hidden') {
        if (mountedRef.current) setBackgroundInterrupted(true);
        return;
      }
      if (mountedRef.current) setBackgroundInterrupted(false);
      resumeAudio().catch(() => {
        /* resume requires a later user gesture */
      });
      requestWakeLock();
    };
    document.addEventListener('visibilitychange', handleVisibility);
    return () => document.removeEventListener('visibilitychange', handleVisibility);
  }, [resumeAudio, requestWakeLock]);

  // Page unload cannot wait for React cleanup: best-effort `call.end` + close.
  useEffect(() => {
    mountedRef.current = true;
    const handleUnload = () => {
      if (statusRef.current === 'idle') return;
      teardownRef.current(true);
    };
    window.addEventListener('pagehide', handleUnload);
    window.addEventListener('beforeunload', handleUnload);
    return () => {
      window.removeEventListener('pagehide', handleUnload);
      window.removeEventListener('beforeunload', handleUnload);
      mountedRef.current = false;
      if (statusRef.current !== 'idle') teardownRef.current(true);
    };
  }, []);

  // A call is bound to the conversation it started in; switching sessions
  // leaves the old call rather than showing its overlay in the new chat.
  const targetKey = `${projectId ?? ''}:${sessionId ?? ''}`;
  useEffect(() => {
    if (
      statusRef.current !== 'idle' &&
      callTargetRef.current &&
      callTargetRef.current !== targetKey
    ) {
      teardown(true);
      applyError(null);
    }
  }, [targetKey, teardown, applyError]);

  return {
    status,
    voiceState,
    muted,
    caption,
    asrPartial,
    asrFinal,
    error,
    audioInterrupted,
    backgroundInterrupted,
    uploadedBytes,
    pushToTalk,
    pttActive,
    start,
    hangup,
    toggleMute,
    sendText,
    dismissError,
    resumeAudio,
    reconnect,
    setPushToTalk,
    pttStart,
    pttEnd,
  };
}
