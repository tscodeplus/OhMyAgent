/**
 * Voice call state machine for the chat page.
 *
 * Owns the microphone capture graph, the `/ws/voice` socket, playback queue
 * and UI-facing state (status, server state, errors). High-rate transcript and
 * caption events are intentionally not stored here: the inline voice surface
 * renders the orb and status only, so ASR partials never trigger React renders.
 * One call is one socket; hangup, server `call.end`, socket close, page unload,
 * unmount and session switches all funnel through the same idempotent
 * `teardown`.
 */

import { useCallback, useEffect, useRef, useState } from 'react';
import { getToken } from '../../utils/api';
import { MicrophoneCapture, VoiceCaptureError } from './audio-capture';
import { PcmFrameAssembler, StreamingResampler } from './pcm';
import { VoicePlaybackQueue } from './playback';
import {
  VOICE_FRAME_MS,
  VOICE_FRAME_SAMPLES,
  VOICE_INPUT_SAMPLE_RATE,
  VOICE_OUTPUT_SAMPLE_RATE,
  binaryPcmBytes,
  buildCallStartMessage,
  buildVoiceWsUrl,
  parseServerVoiceMessage,
  voiceErrorForCloseCode,
  type ClientVoiceMessage,
  type ServerVoiceMessage,
  type VoiceServerState,
} from './protocol';
import { VoiceActivityDetector, type VadEvent } from './vad';
import { DEFAULT_UPLINK_PREROLL_MS, VoiceUplinkGate, prerollFrameCount } from './uplink';

/** Server VAD pre-ready replay keeps only the last ~2 s (50 frames). */
const MAX_SERVER_VAD_PRE_READY_FRAMES = Math.max(1, Math.ceil(2_000 / VOICE_FRAME_MS));
/** Client-VAD pending utterance captured before `ready` keeps the last ~4 s. */
const MAX_PENDING_UTTERANCE_FRAMES = Math.max(1, Math.ceil(4_000 / VOICE_FRAME_MS));
/** Silence inserted between utterances merged before `ready` (320 ms). */
const PRE_READY_UTTERANCE_GAP_FRAMES = 8;
/** Persisted push-to-talk preference (kept across teardown, restored on start). */
const PUSH_TO_TALK_STORAGE_KEY = 'oma-voice-push-to-talk';

interface PendingClientUtterance {
  frames: ArrayBuffer[];
  ended: boolean;
}

function appendPreReadyFrames(target: ArrayBuffer[], frames: readonly ArrayBuffer[]): void {
  for (const frame of frames) {
    target.push(frame);
    if (target.length > MAX_PENDING_UTTERANCE_FRAMES) target.shift();
  }
}

function readPushToTalkPreference(): boolean | null {
  try {
    if (typeof localStorage === 'undefined') return null;
    const stored = localStorage.getItem(PUSH_TO_TALK_STORAGE_KEY);
    if (stored === null) return null;
    return stored === 'true';
  } catch {
    return null;
  }
}

function writePushToTalkPreference(enabled: boolean): void {
  try {
    if (typeof localStorage === 'undefined') return;
    localStorage.setItem(PUSH_TO_TALK_STORAGE_KEY, String(enabled));
  } catch {
    /* storage unavailable (private mode / quota) */
  }
}

export type VoiceSessionStatus = 'idle' | 'starting' | 'active';

export interface VoiceSessionError {
  code: string;
  message?: string;
  recoverable: boolean;
}

interface TeardownOptions {
  /** Keep the current callId so `start()`/`reconnect()` resumes the same call. */
  preserveCallId?: boolean;
  /** Keep the AudioContext and microphone capture alive across a reconnect. */
  preserveAudio?: boolean;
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
}

function canUploadAudio(state: VoiceServerState | null): boolean {
  return state === 'listening' || state === 'waiting_user' || state === 'thinking';
}

export interface VoiceSessionController {
  status: VoiceSessionStatus;
  voiceState: VoiceServerState | null;
  muted: boolean;
  error: VoiceSessionError | null;
  /** Safari/iOS AudioContext was interrupted or suspended during a call. */
  audioInterrupted: boolean;
  /** The page went to background/lock; voice calls need foreground + visible page. */
  backgroundInterrupted: boolean;
  /** User preference for hold-to-talk mode. */
  pushToTalk: boolean;
  /** Server `ready.ptt` capability; hides the mode toggle when disabled. */
  pttAvailable: boolean;
  /** PTT button is currently held / stream is open. */
  pttActive: boolean;
  start: () => Promise<void>;
  hangup: () => void;
  toggleMute: () => void;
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
}: UseVoiceSessionParams): VoiceSessionController {
  const [status, setStatus] = useState<VoiceSessionStatus>('idle');
  const [voiceState, setVoiceState] = useState<VoiceServerState | null>(null);
  const [muted, setMuted] = useState(false);
  const [error, setError] = useState<VoiceSessionError | null>(null);
  const [audioInterrupted, setAudioInterrupted] = useState(false);
  const [backgroundInterrupted, setBackgroundInterrupted] = useState(false);
  const [pushToTalk, setPushToTalkState] = useState(false);
  const [pttAvailable, setPttAvailable] = useState(true);
  const [pttActive, setPttActiveState] = useState(false);

  const mountedRef = useRef(true);
  const statusRef = useRef<VoiceSessionStatus>('idle');
  const wsRef = useRef<WebSocket | null>(null);
  const startSeqRef = useRef(0);
  const preReadyFramesRef = useRef<ArrayBuffer[]>([]);
  const pendingClientUtteranceRef = useRef<PendingClientUtterance | null>(null);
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
  /** Server acknowledged a two-phase barge-in hold (waits for cancel/flush). */
  const serverHoldActiveRef = useRef(false);
  /** Client optimistically held playback before the server answered barge_in. */
  const optimisticHoldRef = useRef(false);
  const serverVadRef = useRef(false);
  const pushToTalkRef = useRef(false);
  const pttActiveRef = useRef(false);
  const audioInterruptedRef = useRef(false);
  const wakeLockRef = useRef<{ release?: () => Promise<void> } | null>(null);
  const wakeLockSeqRef = useRef(0);
  const blobDecodeQueueRef = useRef<Promise<void>>(Promise.resolve());
  const blobGenerationRef = useRef(0);
  const contextStateHandlerRef = useRef<(() => void) | null>(null);
  const errorRef = useRef<VoiceSessionError | null>(null);
  const callTargetRef = useRef<string | null>(null);
  const callIdRef = useRef<string | null>(null);
  const teardownRef = useRef<(sendEnd: boolean, options?: TeardownOptions) => void>(() => {});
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

  const applyAudioInterrupted = useCallback((interrupted: boolean) => {
    if (audioInterruptedRef.current === interrupted) return;
    audioInterruptedRef.current = interrupted;
    if (mountedRef.current) setAudioInterrupted(interrupted);
  }, []);

  /** Stop every resource this call owns; safe to call when already idle. */
  const teardown = useCallback(
    (sendEnd: boolean, options: TeardownOptions = {}) => {
      const preserveAudio = options.preserveAudio === true;
      startSeqRef.current += 1;
      blobGenerationRef.current += 1;
      blobDecodeQueueRef.current = Promise.resolve();
      preReadyFramesRef.current = [];
      pendingClientUtteranceRef.current = null;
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
      playback?.flush();
      if (!preserveAudio) {
        playbackRef.current = null;
      }

      if (!preserveAudio) {
        const capture = captureRef.current;
        captureRef.current = null;
        capture?.stop();

        const context = contextRef.current;
        contextRef.current = null;
        const stateHandler = contextStateHandlerRef.current;
        contextStateHandlerRef.current = null;
        if (context && stateHandler) {
          try {
            context.removeEventListener('statechange', stateHandler);
          } catch {
            /* context already closed */
          }
        }
        if (context) {
          context.close().catch(() => {
            /* context already closed */
          });
        }
      }

      resamplerRef.current = null;
      assemblerRef.current = null;
      vadRef.current = null;
      uplinkGateRef.current = null;
      speechStartSentRef.current = false;
      bargeInSentRef.current = false;
      serverHoldActiveRef.current = false;
      optimisticHoldRef.current = false;
      mutedRef.current = false;
      serverVadRef.current = false;
      pttActiveRef.current = false;
      audioInterruptedRef.current = false;
      wakeLockSeqRef.current += 1;
      const wakeLock = wakeLockRef.current;
      wakeLockRef.current = null;
      if (wakeLock?.release) {
        wakeLock.release().catch(() => {
          /* wake lock already gone */
        });
      }
      if (options.preserveCallId !== true) {
        callIdRef.current = null;
      }

      if (mountedRef.current) {
        setMuted(false);
        setAudioInterrupted(false);
        setBackgroundInterrupted(false);
        // Keep the user's push-to-talk preference across reconnects; muted
        // and the held-button state reset above with the call.
        setPttAvailable(true);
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
    // Send ptt.start before flushing locally: the server must see the hold
    // while it still believes it is speaking so its barge-in window opens;
    // a playback.idle sent first could make it leave `speaking` prematurely.
    sendClientMessage({ type: 'ptt.start' });
    if (playbackRef.current?.isBusy()) playbackRef.current.flush();
    for (const frame of preroll) sendBinary(frame);
  }, [sendBinary, sendClientMessage]);

  const setPushToTalk = useCallback(
    (enabled: boolean) => {
      if (pushToTalkRef.current === enabled) return;
      if (enabled && speechStartSentRef.current) {
        // Switching to hold-to-talk mid-utterance must close the open client-VAD
        // utterance; otherwise handleVadEvent early-returns and the server keeps
        // it open until its max-utterance timeout.
        stopUplink();
        uplinkGateRef.current?.reset();
        vadRef.current?.reset();
        pendingClientUtteranceRef.current = null;
      } else if (!enabled) {
        pttEnd();
        uplinkGateRef.current?.endUtterance();
      }
      pushToTalkRef.current = enabled;
      writePushToTalkPreference(enabled);
      if (mountedRef.current) setPushToTalkState(enabled);
    },
    [pttEnd, stopUplink],
  );

  const resumeAudio = useCallback(async () => {
    const context = contextRef.current;
    if (!context || statusRef.current === 'idle') return;
    try {
      if (context.state !== 'running') await context.resume();
      applyAudioInterrupted(context.state !== 'running');
    } catch {
      applyAudioInterrupted(true);
    }
  }, [applyAudioInterrupted]);

  /**
   * Ask a suspended AudioContext to resume without blocking call setup.
   * Safari/iOS leaves an auto-started context suspended and may keep the
   * resume promise pending or reject it; callers sync the real state after
   * the graph is built so the Resume prompt appears instead of listening
   * into a dead context.
   */
  const requestContextResume = useCallback(
    (ctx: AudioContext) => {
      if (ctx.state === 'running') return;
      const markInterrupted = () => {
        if (contextRef.current !== ctx || statusRef.current === 'idle') return;
        applyAudioInterrupted(true);
      };
      try {
        ctx.resume().then(() => {
          if (contextRef.current !== ctx || statusRef.current === 'idle') return;
          applyAudioInterrupted(ctx.state !== 'running');
        }, markInterrupted);
      } catch {
        markInterrupted();
      }
    },
    [applyAudioInterrupted],
  );

  const requestWakeLock = useCallback(() => {
    if (typeof navigator === 'undefined') return;
    const wakeLock = (
      navigator as unknown as {
        wakeLock?: { request?: (type: string) => Promise<{ release?: () => Promise<void> }> };
      }
    ).wakeLock;
    if (!wakeLock?.request) return;
    const seq = ++wakeLockSeqRef.current;
    const previous = wakeLockRef.current;
    wakeLockRef.current = null;
    if (previous?.release) {
      previous.release().catch(() => {
        /* already released */
      });
    }
    wakeLock
      .request('screen')
      .then((lock) => {
        if (statusRef.current === 'idle' || seq !== wakeLockSeqRef.current) {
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
  }, []);

  const holdPlayback = useCallback(() => {
    playbackRef.current?.holdForBargeIn();
  }, []);

  const handleVadEvent = useCallback(
    (event: VadEvent) => {
      // PTT is authoritative while held; the hold owns its own start/end.
      if (pushToTalkRef.current) return;
      if (serverVadRef.current) {
        // Server VAD is authoritative while it believes it is speaking: it
        // opens the soft barge-in window (barge_in.hold / barge_in.cancel) and
        // the client must neither send a duplicate barge_in nor drop audio the
        // server may still resume. Only when the server already left `speaking`
        // does a local onset flush the remaining local lookahead/tail.
        if (mutedRef.current) return;
        if (event.type === 'speech.start') {
          if (!playbackRef.current?.isBusy()) return;
          if (serverStateRef.current === 'speaking') return;
          flushPlayback();
        } else if (event.type === 'speech.end') {
          bargeInSentRef.current = false;
        }
        return;
      }
      if (mutedRef.current) {
        if (event.type === 'speech.end' && speechStartSentRef.current) {
          stopUplink();
        }
        return;
      }
      if (event.type === 'speech.start') {
        if (!readyRef.current) {
          // Keep the whole utterance locally until `ready`; only the short
          // pre-roll ring would otherwise lose the first syllables when the
          // user starts speaking before the gateway/ASR connection is ready.
          // If a second utterance starts pre-ready, merge it into the same
          // buffered utterance with a short silence gap: ready replay sends
          // one speech.start/end, avoiding server-side finalization races.
          const preroll = uplinkGateRef.current?.beginUtterance() ?? [];
          const pending = pendingClientUtteranceRef.current;
          if (pending) {
            appendPreReadyFrames(
              pending.frames,
              Array.from(
                { length: PRE_READY_UTTERANCE_GAP_FRAMES },
                () => new ArrayBuffer(VOICE_FRAME_SAMPLES * 2),
              ),
            );
            appendPreReadyFrames(pending.frames, preroll);
            pending.ended = false;
          } else {
            const frames: ArrayBuffer[] = [];
            appendPreReadyFrames(frames, preroll);
            pendingClientUtteranceRef.current = { frames, ended: false };
          }
          return;
        }
        const serverSpeaking = serverStateRef.current === 'speaking';
        // Local playback can outlive the server's `speaking` state (TTS sends
        // chunks faster than realtime). If the server already left `speaking`,
        // only buffered local audio remains: flush it and treat the utterance
        // as normal speech (there is no server TTS task left to cancel).
        if (serverSpeaking) {
          if (!bargeInSentRef.current) {
            bargeInSentRef.current = true;
            // barge_in first: the server decides whether the interruption is
            // accepted (audio.flush) or rejected (barge_in.cancel). Hold local
            // playback optimistically only when there is audio to preserve, so
            // a server-ignored barge_in (stale client `speaking` state) cannot
            // leave a hold with no audio and mute the next reply.
            sendClientMessage({ type: 'barge_in' });
            if (playbackRef.current?.isBusy()) {
              optimisticHoldRef.current = true;
              holdPlayback();
            }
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
      if (!readyRef.current) {
        const pending = pendingClientUtteranceRef.current;
        if (pending) pending.ended = true;
        uplinkGateRef.current?.endUtterance();
        return;
      }
      if (speechStartSentRef.current) {
        stopUplink();
      } else {
        // The utterance ended before the server could accept it (e.g. a very
        // short barge-in while the server was still speaking). Drop its
        // pre-roll so it cannot leak into the next utterance.
        uplinkGateRef.current?.endUtterance();
      }
    },
    [flushPlayback, holdPlayback, sendClientMessage, startUplink, stopUplink],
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
        if (!readyRef.current && frames.length > 0 && !pushToTalkRef.current) {
          // Pre-ready capture is replayed into server VAD or pending client
          // utterances; in PTT mode the server must not hear ambient audio
          // before the first hold, so only the local pre-roll ring is kept.
          const preReady = preReadyFramesRef.current;
          for (const frame of frames) {
            preReady.push(frame);
            if (preReady.length > MAX_SERVER_VAD_PRE_READY_FRAMES) preReady.shift();
          }
        }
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
          // Once speech.start is out the utterance is already accepted locally;
          // frames must flow before the server's `listening` state arrives (or
          // during playback we just barged in) instead of being dropped for a
          // whole RTT.
          const sendNow = canSendAudioNow() || speechStartSentRef.current;
          for (const frame of frames) {
            const shouldSend = gate.acceptFrame(frame, sendNow);
            if (!readyRef.current && !pushToTalkRef.current) {
              const pending = pendingClientUtteranceRef.current;
              if (pending && !pending.ended) appendPreReadyFrames(pending.frames, [frame]);
            }
            if (shouldSend) sendBinary(frame);
          }
        }
      }
      // The local RMS detector also runs in server-VAD mode: it never opens a
      // duplicate uplink there, but its onset stops stale local playback.
      if (!pushToTalkRef.current) {
        for (const event of events) handleVadEvent(event);
      }
    },
    [canSendAudioNow, handleVadEvent, sendBinary],
  );

  const handleServerMessage = useCallback(
    (message: ServerVoiceMessage) => {
      switch (message.type) {
        case 'ready':
          if (message.callId) callIdRef.current = message.callId;
          readyRef.current = true;
          serverVadRef.current = message.vadLocation === 'server';
          applyStatus('active');
          applyVoiceState(message.state ?? 'listening');
          const pttSupported = message.ptt !== false;
          if (mountedRef.current) setPttAvailable(pttSupported);
          if (!pttSupported && pushToTalkRef.current) {
            // A server without PTT would leave the hidden mode active with no
            // usable uplink path; force free-talk for this call (keep the
            // stored preference for a future PTT-capable server).
            pushToTalkRef.current = false;
            if (mountedRef.current) setPushToTalkState(false);
          }
          requestWakeLock();
          const preReady = preReadyFramesRef.current;
          const pendingUtterance = pendingClientUtteranceRef.current;
          preReadyFramesRef.current = [];
          pendingClientUtteranceRef.current = null;
          if (serverVadRef.current) {
            speechStartSentRef.current = false;
            if (!pushToTalkRef.current) {
              // Replay everything captured during startup into the
              // authoritative server VAD so speech begun before `ready` is
              // not lost. In PTT mode pre-call ambient audio must never open
              // a server turn before the user holds the button; the local
              // pre-roll ring is kept for the first hold instead.
              uplinkGateRef.current?.reset();
              for (const frame of preReady.slice(-MAX_SERVER_VAD_PRE_READY_FRAMES)) {
                sendBinary(frame);
              }
            }
          } else if (pendingUtterance && !pushToTalkRef.current) {
            // Client-VAD audio completed or still in progress before the ready
            // frame: replay it as one utterance (merged with silence gaps if
            // several spoken bursts were captured pre-ready).
            speechStartSentRef.current = true;
            sendClientMessage({ type: 'speech.start' });
            for (const frame of pendingUtterance.frames) sendBinary(frame);
            if (pendingUtterance.ended) {
              sendClientMessage({ type: 'speech.end' });
              speechStartSentRef.current = false;
              uplinkGateRef.current?.endUtterance();
            }
          } else if (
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
          if (message.state !== 'speaking') {
            // If the server moved on without acknowledging our optimistic
            // barge_in (no hold/cancel/flush), release the local hold so it
            // cannot buffer the next reply forever. Drop the stale tail: the
            // user is already speaking and the server no longer owns it.
            if (optimisticHoldRef.current && !serverHoldActiveRef.current) {
              optimisticHoldRef.current = false;
              playbackRef.current?.flush();
            }
            serverHoldActiveRef.current = false;
            bargeInSentRef.current = false;
          }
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
        case 'speech.end': {
          // Server VAD boundaries are authoritative; the local UI follows the
          // state events and does not open/close uplink here. The exception is
          // PTT: the server can end a held turn itself (60s hard timeout, mute
          // or transport reset) and emits speech.end source=ptt / reason=muted.
          // If the local button is still held, release UI + uplink to stay in sync.
          if (message.type === 'speech.end') {
            bargeInSentRef.current = false;
            const source = message.source;
            const reason = message.reason;
            if (pttActiveRef.current && (source === 'ptt' || reason === 'muted')) {
              pttEnd();
            }
          }
          return;
        }
        case 'mute': {
          // Server-initiated mute state (e.g. spoken "静音" command).
          const nextMuted = message.muted;
          console.warn('[voice] server mute state', {
            muted: nextMuted,
            pttActive: pttActiveRef.current,
          });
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
        case 'asr.final':
        case 'turn.start':
        case 'caption':
          // Transcript / caption frames are not displayed by the inline voice
          // surface; dropping them here keeps ASR partials from re-rendering
          // the provider and the chat composer.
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
          serverHoldActiveRef.current = false;
          optimisticHoldRef.current = false;
          playbackRef.current?.flush(message.segmentId);
          return;
        case 'barge_in.hold':
          serverHoldActiveRef.current = true;
          optimisticHoldRef.current = false;
          playbackRef.current?.holdForBargeIn();
          return;
        case 'barge_in.cancel':
          serverHoldActiveRef.current = false;
          optimisticHoldRef.current = false;
          playbackRef.current?.resumeFromBargeIn();
          bargeInSentRef.current = false;
          return;
        case 'error':
          console.warn('[voice] server error frame', {
            code: message.code,
            recoverable: message.recoverable,
          });
          if (message.recoverable === false) callIdRef.current = null;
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
      pttEnd,
      requestWakeLock,
      sendBinary,
      sendClientMessage,
      startUplink,
      teardown,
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
        // Blob decoding is async and some WebView/proxy stacks deliver Blobs
        // even with binaryType='arraybuffer'. Serialize decodes so chunks keep
        // arrival order, and drop them if the call was torn down/restarted
        // while the decode was in flight.
        const blob = data;
        const generation = blobGenerationRef.current;
        blobDecodeQueueRef.current = blobDecodeQueueRef.current.then(async () => {
          if (blobGenerationRef.current !== generation) return;
          try {
            const buffer = await blob.arrayBuffer();
            if (blobGenerationRef.current !== generation) return;
            playbackRef.current?.pushChunk(new Uint8Array(buffer));
          } catch {
            /* malformed binary frame */
          }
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
    const startSeq = ++startSeqRef.current;
    mutedRef.current = false;
    pttActiveRef.current = false;
    audioInterruptedRef.current = false;
    readyRef.current = false;
    speechStartSentRef.current = false;
    bargeInSentRef.current = false;
    serverHoldActiveRef.current = false;
    optimisticHoldRef.current = false;
    preReadyFramesRef.current = [];
    pendingClientUtteranceRef.current = null;
    serverVadRef.current = vadLocation === 'server';
    const storedPtt = readPushToTalkPreference();
    if (storedPtt !== null) pushToTalkRef.current = storedPtt;
    callTargetRef.current = `${projectId}:${sessionId}`;
    const resumeCallId = callIdRef.current;
    const resumingCall = Boolean(resumeCallId);
    if (mountedRef.current) {
      setMuted(false);
      setAudioInterrupted(false);
      setBackgroundInterrupted(false);
      setPttAvailable(true);
      setPushToTalkState(pushToTalkRef.current);
      setPttActiveState(false);
    }

    const isCurrentCall = (): boolean =>
      mountedRef.current && startSeqRef.current === startSeq && statusRef.current !== 'idle';

    let context: AudioContext | null = null;
    let capture: MicrophoneCapture | null = null;
    let reusedAudio = false;
    try {
      // Open the gateway socket before waiting on microphone permission and
      // AudioWorklet startup so ASR/provider connections overlap browser setup.
      const socket = new WebSocket(
        buildVoiceWsUrl({
          token,
          projectId,
          sessionId,
          ...(resumeCallId ? { callId: resumeCallId } : {}),
        }),
      );
      socket.binaryType = 'arraybuffer';
      wsRef.current = socket;
      socket.onopen = () => {
        if (wsRef.current !== socket) return;
        try {
          socket.send(JSON.stringify(buildCallStartMessage(resumeCallId ?? undefined)));
        } catch {
          try {
            socket.close();
          } catch {
            /* already closed */
          }
        }
      };
      socket.onmessage = (event: MessageEvent) => {
        if (wsRef.current !== socket) return;
        socketDataRef.current(event.data);
      };
      socket.onerror = () => {
        console.warn('[voice] websocket error; close event follows');
        /* onclose follows and tears the call down */
      };
      socket.onclose = (event: CloseEvent) => {
        if (wsRef.current !== socket) return;
        const wasActive = statusRef.current === 'active';
        const wasLive = wasActive || statusRef.current === 'starting';
        const readyReached = readyRef.current;
        const mapped = voiceErrorForCloseCode((event as { code?: number } | undefined)?.code);
        // A dropped live call keeps its callId so the next start/reconnect
        // resumes the same server call without call.end. The microphone and
        // AudioContext are never preserved across a disconnect: a dead socket
        // must not keep the mic capture graph running (indicator + battery)
        // while the UI is idle; reconnect re-runs getUserMedia.
        // A resume attempt that never reached `ready` (HTTP upgrade rejected,
        // expired call, transient 5xx) leaves a dead callId behind: drop it so
        // the next explicit start opens a fresh call instead of wedging on the
        // stale id.
        const keepCallId =
          (readyReached || !resumingCall) && (mapped === null || mapped.recoverable);
        console.warn('[voice] websocket closed', {
          code: event.code,
          wasActive,
          readyReached,
          keepCallId,
          mapped: mapped?.code ?? null,
        });
        teardown(false, { preserveCallId: keepCallId, preserveAudio: false });
        if (wasLive && !errorRef.current) {
          applyError(mapped ?? { code: 'connection_lost', recoverable: true });
        }
      };

      const existingContext = contextRef.current;
      const existingCapture = captureRef.current;
      const canReuseAudio =
        existingContext !== null && existingCapture !== null && existingContext.state !== 'closed';
      if (canReuseAudio) {
        context = existingContext;
        capture = existingCapture;
        reusedAudio = true;
        requestContextResume(context);
      } else {
        if (existingCapture) {
          captureRef.current = null;
          existingCapture.stop();
        }
        if (existingContext) {
          contextRef.current = null;
          existingContext.close().catch(() => {
            /* already closed */
          });
        }
        context = new AudioCtor({ latencyHint: 'interactive' });
        contextRef.current = context;
        requestContextResume(context);
      }
      if (!isCurrentCall() || wsRef.current !== socket) {
        if (!reusedAudio) {
          capture?.stop();
          if (contextRef.current === context) {
            contextRef.current = null;
            context.close().catch(() => {
              /* already closed */
            });
          }
        }
        return;
      }

      const activeContext = context;
      if (!contextStateHandlerRef.current) {
        const handleContextState = () => {
          if (statusRef.current === 'idle') return;
          const state = activeContext.state as AudioContextState | 'interrupted';
          if (state === 'running') {
            applyAudioInterrupted(false);
            playbackRef.current?.notifyContextState();
            return;
          }
          if (state === 'interrupted' || state === 'suspended') {
            applyAudioInterrupted(true);
            // A lookahead pause becomes a suspended one: tell the server now
            // instead of leaving the TTS pump waiting on a paused context.
            playbackRef.current?.notifyContextState();
          }
        };
        context.addEventListener('statechange', handleContextState);
        contextStateHandlerRef.current = handleContextState;
      }
      playbackRef.current?.flush();
      playbackRef.current = new VoicePlaybackQueue(context, {
        // Browser scheduling can run far ahead of audible playback when the
        // gateway streams TTS faster than realtime. Pause/resume the server's
        // TTS pump around a small lookahead instead of dropping audio.
        onBackpressure: (paused, segmentId) => {
          // Distinguish healthy lookahead flow control from a suspended
          // AudioContext (Safari/iOS background): the server must never drop
          // a reply for the former, only bound the latter.
          const suspended = (contextRef.current?.state ?? 'running') !== 'running';
          sendClientMessage({
            type: 'playback.state',
            paused,
            ...(segmentId ? { segmentId } : {}),
            ...(paused ? { reason: suspended ? 'suspended' : 'lookahead' } : {}),
          });
        },
        // Audible playback drained: the server holds `speaking` until this
        // arrives so barge-in/state match what the user actually hears.
        onIdle: (segmentId) =>
          sendClientMessage({
            type: 'playback.idle',
            ...(segmentId ? { segmentId } : {}),
          }),
      });
      resamplerRef.current = new StreamingResampler(context.sampleRate, VOICE_INPUT_SAMPLE_RATE);
      assemblerRef.current = new PcmFrameAssembler(VOICE_FRAME_SAMPLES);
      vadRef.current = new VoiceActivityDetector({
        ...(endpointSilenceMs !== undefined ? { silenceMs: endpointSilenceMs } : {}),
        ...(minSpeechMs !== undefined ? { onsetMs: minSpeechMs } : {}),
      });
      uplinkGateRef.current = new VoiceUplinkGate(
        prerollFrameCount(uplinkPrerollMs ?? DEFAULT_UPLINK_PREROLL_MS),
      );

      if (!reusedAudio) {
        capture = new MicrophoneCapture();
        captureRef.current = capture;
        const activeCapture = capture;
        await capture.start(
          context,
          (samples, sampleRate) => {
            captureSamplesRef.current(samples, sampleRate);
          },
          (failure) => {
            if (captureRef.current !== activeCapture || startSeqRef.current !== startSeq) return;
            if (statusRef.current === 'idle') return;
            teardown(true);
            applyError({
              code: failure.code,
              ...(failure.message ? { message: failure.message } : {}),
              recoverable: false,
            });
          },
        );
        if (!isCurrentCall() || wsRef.current !== socket) {
          capture.stop();
          if (contextRef.current === context) {
            contextRef.current = null;
            context.close().catch(() => {
              /* already closed */
            });
          }
          return;
        }
      }
      // Safari/iOS keep a context created without a user gesture suspended:
      // resume() may never settle and statechange may never fire. Sync the
      // real state so the surface offers the Resume prompt instead of
      // showing Listening with no audio.
      applyAudioInterrupted(activeContext.state !== 'running');
    } catch (err) {
      if (startSeqRef.current === startSeq) {
        // End the server call cleanly: a microphone/AudioWorklet failure must
        // not leave a grace-period call alive on the gateway that blocks the
        // next attempt as busy until the reconnect window expires.
        teardown(true);
        applyError(
          err instanceof VoiceCaptureError
            ? { code: err.code, message: err.message, recoverable: false }
            : {
                code: 'connection_failed',
                ...(err instanceof Error && err.message ? { message: err.message } : {}),
                recoverable: false,
              },
        );
      } else {
        // An onclose/session change already tore this startup down.
        capture?.stop();
        if (context && contextRef.current === context) {
          contextRef.current = null;
          context.close().catch(() => {
            /* already closed */
          });
        }
      }
    }
  }, [
    projectId,
    sessionId,
    endpointSilenceMs,
    minSpeechMs,
    uplinkPrerollMs,
    vadLocation,
    applyAudioInterrupted,
    applyError,
    applyStatus,
    requestContextResume,
    sendClientMessage,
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
    if (next) pttEnd();
    bargeInSentRef.current = false;
    uplinkGateRef.current?.reset();
    vadRef.current?.reset();
    sendClientMessage({ type: 'mute', muted: next });
  }, [pttEnd, sendClientMessage, stopUplink]);

  const dismissError = useCallback(() => {
    applyError(null);
    if (statusRef.current !== 'idle') return;
    const hasAudioGraph = captureRef.current !== null || contextRef.current !== null;
    if (hasAudioGraph || callIdRef.current !== null) {
      // Release any leftover mic/audio graph and always drop the callId: a
      // dismissed error never keeps a stale callId that could wedge the next
      // Start/Reconnect on a call the server already expired.
      teardownRef.current(false, { preserveCallId: false });
    }
  }, [applyError]);

  // Safari/PWA lifecycle: backgrounded pages may suspend AudioContext/WS, so
  // surface the foreground requirement, resume audio on return and re-request
  // the screen wake lock. It never promises a background call.
  useEffect(() => {
    const handleVisibility = () => {
      if (typeof document !== 'undefined' && document.visibilityState === 'hidden') {
        // A backgrounded/locked page may never receive pointerup; release any
        // held push-to-talk button so the server does not keep the hold open.
        if (pttActiveRef.current) pttEnd();
        if (statusRef.current === 'idle') return;
        if (mountedRef.current) setBackgroundInterrupted(true);
        return;
      }
      if (statusRef.current === 'idle') return;
      if (mountedRef.current) setBackgroundInterrupted(false);
      resumeAudio().catch(() => {
        /* resume requires a later user gesture */
      });
      requestWakeLock();
    };
    const handleWindowBlur = () => {
      if (pttActiveRef.current) pttEnd();
    };
    document.addEventListener('visibilitychange', handleVisibility);
    window.addEventListener('blur', handleWindowBlur);
    return () => {
      document.removeEventListener('visibilitychange', handleVisibility);
      window.removeEventListener('blur', handleWindowBlur);
    };
  }, [pttEnd, resumeAudio, requestWakeLock]);

  // Page unload cannot wait for React cleanup: best-effort `call.end` + close.
  useEffect(() => {
    mountedRef.current = true;
    const handleUnload = () => {
      if (statusRef.current === 'idle' && !callIdRef.current && errorRef.current === null) return;
      teardownRef.current(true);
    };
    window.addEventListener('pagehide', handleUnload);
    window.addEventListener('beforeunload', handleUnload);
    return () => {
      window.removeEventListener('pagehide', handleUnload);
      window.removeEventListener('beforeunload', handleUnload);
      mountedRef.current = false;
      teardownRef.current(true);
    };
  }, []);

  // A call is bound to the conversation it started in; switching sessions
  // leaves the old call rather than showing its overlay in the new chat.
  const targetKey = `${projectId ?? ''}:${sessionId ?? ''}`;
  useEffect(() => {
    if (
      callTargetRef.current &&
      callTargetRef.current !== targetKey &&
      (statusRef.current !== 'idle' || errorRef.current !== null || callIdRef.current !== null)
    ) {
      teardown(true);
      applyError(null);
    }
  }, [targetKey, teardown, applyError]);

  return {
    status,
    voiceState,
    muted,
    error,
    audioInterrupted,
    backgroundInterrupted,
    pushToTalk,
    pttAvailable,
    pttActive,
    start,
    hangup,
    toggleMute,
    dismissError,
    resumeAudio,
    reconnect,
    setPushToTalk,
    pttStart,
    pttEnd,
  };
}
