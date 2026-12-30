import { act, renderHook } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { VadEvent } from './vad';

const mockState = vi.hoisted(() => ({
  onSamples: undefined as ((samples: Float32Array, sampleRate: number) => void) | undefined,
  vadEvents: [] as VadEvent[],
  vadSpeaking: false,
  vadReset: vi.fn(),
  assemblerFrames: [] as ArrayBuffer[],
  captureStart: vi.fn(),
  captureStop: vi.fn(),
  captureStartImpl: null as null | (() => Promise<void>),
  captureOnFailure: undefined as ((error: Error) => void) | undefined,
  playbackFlush: vi.fn(),
  playbackHold: vi.fn(),
  playbackResume: vi.fn(),
  playbackBusy: false,
  playbackOptions: null as null | {
    onBackpressure?: (paused: boolean, segmentId?: string) => void;
    onIdle?: () => void;
  },
  playbackBegin: vi.fn(),
  playbackEnd: vi.fn(),
  playbackPush: vi.fn(),
  playbackSetOutputMuted: vi.fn(),
  playbackLevel: 0,
}));

vi.mock('../../utils/api', () => ({ getToken: () => 'test-token' }));

vi.mock('./audio-capture', () => {
  class VoiceCaptureError extends Error {
    code: string;
    constructor(code: string, message: string) {
      super(message);
      this.code = code;
    }
  }
  class MicrophoneCapture {
    async start(
      _context: unknown,
      onSamples: (samples: Float32Array, sampleRate: number) => void,
      onFailure?: (error: Error) => void,
    ): Promise<void> {
      mockState.onSamples = onSamples;
      mockState.captureOnFailure = onFailure;
      mockState.captureStart();
      if (mockState.captureStartImpl) await mockState.captureStartImpl();
    }
    stop(): void {
      mockState.captureStop();
    }
  }
  return { MicrophoneCapture, VoiceCaptureError };
});

vi.mock('./pcm', () => ({
  StreamingResampler: class {
    constructor(_from: number, _to: number) {}
    push(samples: Float32Array): Float32Array {
      return samples;
    }
  },
  PcmFrameAssembler: class {
    constructor(_frameSamples: number) {}
    push(_samples: Float32Array): ArrayBuffer[] {
      return mockState.assemblerFrames.splice(0);
    }
  },
  decodePcm16: () => new Float32Array(),
  fadeIn: (samples: Float32Array) => samples,
}));

vi.mock('./playback', () => ({
  VoicePlaybackQueue: class {
    constructor(
      _context: unknown,
      options?: {
        onBackpressure?: (paused: boolean, segmentId?: string) => void;
        onIdle?: () => void;
      },
    ) {
      mockState.playbackOptions = options ?? null;
    }
    beginSegment(info: unknown): void {
      mockState.playbackBegin(info);
    }
    endSegment(segmentId?: string): void {
      mockState.playbackEnd(segmentId);
    }
    pushChunk(chunk: unknown): void {
      mockState.playbackPush(chunk);
    }
    setOutputMuted(muted: boolean): void {
      mockState.playbackSetOutputMuted(muted);
    }
    getOutputLevel(): number {
      return mockState.playbackLevel;
    }
    flush(segmentId?: string): void {
      mockState.playbackFlush(segmentId);
    }
    holdForBargeIn(): void {
      mockState.playbackHold();
    }
    resumeFromBargeIn(): void {
      mockState.playbackResume();
    }
    isBusy(): boolean {
      return mockState.playbackBusy;
    }
    isPlaying(): boolean {
      return mockState.playbackBusy;
    }
  },
}));

vi.mock('./vad', () => ({
  computeRms: (samples: Float32Array) => {
    if (samples.length === 0) return 0;
    let sum = 0;
    for (let i = 0; i < samples.length; i++) {
      const sample = samples[i] ?? 0;
      sum += sample * sample;
    }
    return Math.sqrt(sum / samples.length);
  },
  VoiceActivityDetector: class {
    get isSpeaking(): boolean {
      return mockState.vadSpeaking;
    }
    process(): VadEvent[] {
      return mockState.vadEvents.splice(0);
    }
    reset(): void {
      mockState.vadReset();
      mockState.vadSpeaking = false;
    }
  },
}));

import { useVoiceSession } from './useVoiceSession';
import { VoiceCaptureError } from './audio-capture';

class FakeAudioContext {
  static instances: FakeAudioContext[] = [];
  static initialState: AudioContextState = 'running';
  static resumeImpl: (() => Promise<void>) | null = null;
  sampleRate = 48_000;
  options?: AudioContextOptions;
  state: AudioContextState = 'running';
  currentTime = 0;
  destination = {};
  resume = vi.fn(async () => {
    if (FakeAudioContext.resumeImpl) await FakeAudioContext.resumeImpl();
  });
  close = vi.fn(async () => {
    this.state = 'closed';
  });
  addEventListener = vi.fn();
  removeEventListener = vi.fn();

  constructor(options?: AudioContextOptions) {
    this.options = options;
    this.state = FakeAudioContext.initialState;
    FakeAudioContext.instances.push(this);
  }
}

class FakeWebSocket {
  static readonly CONNECTING = 0;
  static readonly OPEN = 1;
  static readonly CLOSING = 2;
  static readonly CLOSED = 3;
  static instances: FakeWebSocket[] = [];

  readyState = FakeWebSocket.CONNECTING;
  binaryType = '';
  url: string;
  sent: Array<string | ArrayBuffer> = [];
  onopen: ((event: unknown) => void) | null = null;
  onmessage: ((event: { data: unknown }) => void) | null = null;
  onerror: ((event: unknown) => void) | null = null;
  onclose: ((event: unknown) => void) | null = null;

  constructor(url: string) {
    this.url = url;
    FakeWebSocket.instances.push(this);
  }

  send(data: string | ArrayBuffer): void {
    this.sent.push(data);
  }

  close(): void {
    this.readyState = FakeWebSocket.CLOSED;
  }

  open(): void {
    this.readyState = FakeWebSocket.OPEN;
    this.onopen?.({});
  }

  serverClose(code = 1006): void {
    this.readyState = FakeWebSocket.CLOSED;
    this.onclose?.({ code });
  }

  serverSend(payload: unknown): void {
    this.onmessage?.({ data: payload });
  }

  messages(): Array<Record<string, unknown>> {
    return this.sent
      .filter((item): item is string => typeof item === 'string')
      .map((item) => JSON.parse(item) as Record<string, unknown>);
  }
}

function frame(tag: number): ArrayBuffer {
  const buffer = new ArrayBuffer(4);
  new Uint8Array(buffer)[0] = tag;
  return buffer;
}

function sample(callback: (samples: Float32Array, sampleRate: number) => void): void {
  callback(new Float32Array(640), 48_000);
}

const originalAudioContext = window.AudioContext;
const originalWebSocket = globalThis.WebSocket;

afterEach(() => {
  vi.useRealTimers();
  window.AudioContext = originalAudioContext;
  globalThis.WebSocket = originalWebSocket;
  FakeWebSocket.instances = [];
  FakeAudioContext.instances = [];
  FakeAudioContext.initialState = 'running';
  FakeAudioContext.resumeImpl = null;
  mockState.onSamples = undefined;
  mockState.vadEvents = [];
  mockState.vadSpeaking = false;
  mockState.vadReset.mockClear();
  mockState.assemblerFrames = [];
  mockState.captureStart.mockClear();
  mockState.captureStop.mockClear();
  mockState.captureStartImpl = null;
  mockState.captureOnFailure = undefined;
  mockState.playbackFlush.mockClear();
  mockState.playbackHold.mockClear();
  mockState.playbackResume.mockClear();
  mockState.playbackBusy = false;
  localStorage.removeItem('oma-voice-push-to-talk');
  mockState.playbackOptions = null;
  mockState.playbackBegin.mockClear();
  mockState.playbackEnd.mockClear();
  mockState.playbackPush.mockClear();
  mockState.playbackSetOutputMuted.mockClear();
  mockState.playbackLevel = 0;
});

describe('useVoiceSession pre-ready client-VAD buffering', () => {
  it('merges multiple pre-ready utterances into one replay order instead of emitting back-to-back starts', async () => {
    window.AudioContext = FakeAudioContext as unknown as typeof AudioContext;
    globalThis.WebSocket = FakeWebSocket as unknown as typeof WebSocket;

    const { result, unmount } = renderHook(() =>
      useVoiceSession({
        projectId: 'proj-1',
        sessionId: 'sess-1',
        vadLocation: 'client',
        minSpeechMs: 0,
        endpointSilenceMs: 0,
        uplinkPrerollMs: 320,
      }),
    );

    await act(async () => {
      await result.current.start();
    });
    const socket = FakeWebSocket.instances[0]!;
    await act(async () => {
      socket.open();
    });
    expect(socket.messages().map((msg) => msg.type)).toEqual(['call.start']);

    // First pre-ready utterance: speech.start, live frames, speech.end.
    mockState.assemblerFrames.push(frame(1), frame(2));
    mockState.vadEvents.push({ type: 'speech.start', timeMs: 10 });
    act(() => sample(mockState.onSamples!));

    mockState.assemblerFrames.push(frame(3));
    act(() => sample(mockState.onSamples!));

    mockState.vadEvents.push({ type: 'speech.end', timeMs: 80 });
    act(() => sample(mockState.onSamples!));

    // Second pre-ready utterance before the gateway ever sends ready.
    mockState.assemblerFrames.push(frame(4));
    mockState.vadEvents.push({ type: 'speech.start', timeMs: 120 });
    act(() => sample(mockState.onSamples!));

    mockState.assemblerFrames.push(frame(5));
    act(() => sample(mockState.onSamples!));

    mockState.vadEvents.push({ type: 'speech.end', timeMs: 180 });
    act(() => sample(mockState.onSamples!));

    expect(socket.messages().map((msg) => msg.type)).toEqual(['call.start']);

    await act(async () => {
      socket.serverSend(
        JSON.stringify({
          type: 'ready',
          callId: 'call-1',
          state: 'listening',
          vadLocation: 'client',
          uplinkMode: 'gated',
        }),
      );
    });

    const types = socket.messages().map((msg) => msg.type);
    expect(types.filter((type) => type === 'speech.start')).toHaveLength(1);
    expect(types.filter((type) => type === 'speech.end')).toHaveLength(1);
    expect(types.indexOf('speech.start')).toBeLessThan(types.indexOf('speech.end'));

    const binaries = socket.sent.filter((item): item is ArrayBuffer => item instanceof ArrayBuffer);
    // 5 speech frames + one 8-frame (320 ms) silence gap between the utterances.
    expect(binaries).toHaveLength(5 + 8);
    expect(binaries.slice(0, 3).map((item) => new Uint8Array(item)[0])).toEqual([1, 2, 3]);
    expect(
      binaries.slice(3, 11).every((item) => new Uint8Array(item).every((value) => value === 0)),
    ).toBe(true);
    expect(binaries.slice(11).map((item) => new Uint8Array(item)[0])).toEqual([4, 5]);

    // All audio must sit between the single speech.start and speech.end control
    // frames (no interleaved start/start/end/end sequence).
    const sentTypes = socket.sent.map((item) =>
      typeof item === 'string' ? (JSON.parse(item) as { type: string }).type : 'binary',
    );
    expect(sentTypes.slice(sentTypes.indexOf('speech.start'))).toEqual([
      'speech.start',
      ...Array(13).fill('binary'),
      'speech.end',
    ]);

    expect(result.current.status).toBe('active');
    expect(result.current.error).toBeNull();

    await act(async () => {
      unmount();
    });
    expect(mockState.captureStop).toHaveBeenCalled();
  });
});

describe('useVoiceSession reconnect', () => {
  async function startActive(callId = 'call-1'): Promise<{
    result: ReturnType<typeof renderHook<ReturnType<typeof useVoiceSession>, unknown>>['result'];
    unmount: () => void;
    first: FakeWebSocket;
  }> {
    window.AudioContext = FakeAudioContext as unknown as typeof AudioContext;
    globalThis.WebSocket = FakeWebSocket as unknown as typeof WebSocket;
    const { result, unmount } = renderHook(() =>
      useVoiceSession({
        projectId: 'proj-1',
        sessionId: 'sess-1',
        vadLocation: 'client',
        minSpeechMs: 0,
        endpointSilenceMs: 0,
        uplinkPrerollMs: 320,
      }),
    );
    await act(async () => {
      await result.current.start();
    });
    const first = FakeWebSocket.instances[0]!;
    await act(async () => {
      first.open();
    });
    await act(async () => {
      first.serverSend(
        JSON.stringify({
          type: 'ready',
          callId,
          state: 'listening',
          vadLocation: 'client',
          uplinkMode: 'gated',
        }),
      );
    });
    return { result, unmount, first };
  }

  it('reconnects to the same callId without call.end and clears callId only on hangup', async () => {
    const { result, unmount, first } = await startActive();
    expect(result.current.status).toBe('active');

    act(() => {
      first.serverClose();
    });
    expect(result.current.status).toBe('idle');
    expect(result.current.error).toEqual({ code: 'connection_lost', recoverable: true });
    expect(first.messages().some((m) => m.type === 'call.end')).toBe(false);
    expect(first.onopen).toBeNull();
    expect(first.onmessage).toBeNull();
    expect(first.onerror).toBeNull();
    expect(first.onclose).toBeNull();

    await act(async () => {
      await result.current.reconnect();
    });
    expect(FakeWebSocket.instances).toHaveLength(2);
    const second = FakeWebSocket.instances[1]!;
    expect(second.url).toContain('callId=call-1');
    await act(async () => {
      second.open();
    });
    expect(second.messages().find((m) => m.type === 'call.start')).toMatchObject({
      callId: 'call-1',
    });
    await act(async () => {
      second.serverSend(
        JSON.stringify({
          type: 'ready',
          callId: 'call-1',
          state: 'thinking',
          vadLocation: 'client',
          uplinkMode: 'gated',
          resumed: true,
        }),
      );
    });
    expect(result.current.status).toBe('active');
    expect(result.current.voiceState).toBe('thinking');
    expect(result.current.error).toBeNull();

    act(() => {
      result.current.hangup();
    });
    expect(second.messages().some((m) => m.type === 'call.end')).toBe(true);
    expect(second.readyState).toBe(FakeWebSocket.CLOSED);
    expect(result.current.status).toBe('idle');

    await act(async () => {
      await result.current.reconnect();
    });
    const third = FakeWebSocket.instances[2]!;
    expect(third.url).not.toContain('callId=');
    await act(async () => {
      unmount();
    });
  });

  it('automatically retries the dropped call once and resumes the same callId', async () => {
    const { result, unmount, first } = await startActive();
    vi.useFakeTimers();
    act(() => {
      first.serverClose();
    });
    expect(result.current.status).toBe('idle');
    expect(result.current.error).toEqual({ code: 'connection_lost', recoverable: true });
    expect(result.current.autoReconnecting).toBe(true);

    await act(async () => {
      vi.advanceTimersByTime(800);
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(FakeWebSocket.instances).toHaveLength(2);
    const second = FakeWebSocket.instances[1]!;
    expect(second.url).toContain('callId=call-1');
    expect(result.current.status).toBe('starting');

    await act(async () => {
      second.open();
      second.serverSend(
        JSON.stringify({
          type: 'ready',
          callId: 'call-1',
          state: 'thinking',
          vadLocation: 'client',
          uplinkMode: 'gated',
          resumed: true,
        }),
      );
    });
    expect(result.current.status).toBe('active');
    expect(result.current.error).toBeNull();
    expect(result.current.autoReconnecting).toBe(false);
    await act(async () => {
      unmount();
    });
  });

  it('releases microphone capture and AudioContext on disconnect and re-acquires them on reconnect', async () => {
    const { result, unmount, first } = await startActive();
    const context = FakeAudioContext.instances[0]!;
    expect(mockState.captureStart).toHaveBeenCalledTimes(1);
    expect(context.options).toEqual({ latencyHint: 'interactive' });

    act(() => {
      first.serverClose();
    });
    // Socket loss never leaves the microphone capture graph alive in idle.
    expect(mockState.captureStop).toHaveBeenCalledTimes(1);
    expect(context.close).toHaveBeenCalledTimes(1);

    await act(async () => {
      await result.current.reconnect();
    });
    expect(FakeAudioContext.instances).toHaveLength(2);
    const second = FakeWebSocket.instances[1]!;
    await act(async () => {
      second.open();
      second.serverSend(
        JSON.stringify({
          type: 'ready',
          callId: 'call-1',
          state: 'thinking',
          vadLocation: 'client',
          uplinkMode: 'gated',
          resumed: true,
        }),
      );
    });
    expect(mockState.captureStart).toHaveBeenCalledTimes(2);
    expect(result.current.status).toBe('active');

    act(() => {
      result.current.hangup();
    });
    expect(mockState.captureStop).toHaveBeenCalledTimes(2);
    expect(FakeAudioContext.instances[1]!.close).toHaveBeenCalledTimes(1);
    await act(async () => {
      unmount();
    });
  });

  it('clears callId when a resume attempt fails before ready and the next start opens a fresh call', async () => {
    const { result, unmount, first } = await startActive();
    act(() => {
      first.serverClose();
    });
    expect(result.current.error?.code).toBe('connection_lost');

    await act(async () => {
      await result.current.reconnect();
    });
    const second = FakeWebSocket.instances[1]!;
    expect(second.url).toContain('callId=call-1');
    // Simulate the HTTP upgrade rejection / expired call arriving as a close
    // before the socket ever reaches `ready`.
    act(() => {
      second.serverClose();
    });
    expect(result.current.status).toBe('idle');
    expect(result.current.error).toEqual({ code: 'connection_lost', recoverable: true });

    await act(async () => {
      await result.current.reconnect();
    });
    const third = FakeWebSocket.instances[2]!;
    expect(third.url).not.toContain('callId=');
    await act(async () => {
      third.open();
      third.serverSend(
        JSON.stringify({
          type: 'ready',
          callId: 'call-2',
          state: 'listening',
          vadLocation: 'client',
          uplinkMode: 'gated',
        }),
      );
    });
    expect(result.current.status).toBe('active');
    expect(result.current.error).toBeNull();
    await act(async () => {
      unmount();
    });
  });

  it('clears callId on a server call.end without echoing call.end', async () => {
    const { result, unmount, first } = await startActive();
    act(() => {
      first.serverSend(JSON.stringify({ type: 'call.end', reason: 'idle_timeout' }));
    });
    expect(result.current.status).toBe('idle');
    expect(first.messages().some((m) => m.type === 'call.end')).toBe(false);

    await act(async () => {
      await result.current.reconnect();
    });
    const second = FakeWebSocket.instances[1]!;
    expect(second.url).not.toContain('callId=');
    await act(async () => {
      unmount();
    });
  });

  it('clears callId on a non-recoverable server error', async () => {
    const { result, unmount, first } = await startActive();
    act(() => {
      first.serverSend(
        JSON.stringify({
          type: 'error',
          code: 'call_not_found',
          message: 'call expired',
          recoverable: false,
        }),
      );
      first.serverClose();
    });
    expect(result.current.status).toBe('idle');
    expect(result.current.error).toMatchObject({ code: 'call_not_found', recoverable: false });

    await act(async () => {
      await result.current.reconnect();
    });
    const second = FakeWebSocket.instances[1]!;
    expect(second.url).not.toContain('callId=');
    await act(async () => {
      unmount();
    });
  });
});

function sentTypes(socket: FakeWebSocket): string[] {
  return socket.messages().map((message) => String(message.type));
}

function sentBinaries(socket: FakeWebSocket): ArrayBuffer[] {
  return socket.sent.filter((item): item is ArrayBuffer => item instanceof ArrayBuffer);
}

function sentBinaryTags(socket: FakeWebSocket): number[] {
  return sentBinaries(socket).map((buffer) => new Uint8Array(buffer)[0] ?? -1);
}

async function startSession(): Promise<{
  result: ReturnType<typeof renderHook<ReturnType<typeof useVoiceSession>, unknown>>['result'];
  unmount: () => void;
  socket: FakeWebSocket;
}> {
  window.AudioContext = FakeAudioContext as unknown as typeof AudioContext;
  globalThis.WebSocket = FakeWebSocket as unknown as typeof WebSocket;
  const hook = renderHook(() =>
    useVoiceSession({
      projectId: 'proj-1',
      sessionId: 'sess-1',
      vadLocation: 'client',
      minSpeechMs: 0,
      endpointSilenceMs: 0,
      uplinkPrerollMs: 320,
    }),
  );
  await act(async () => {
    await hook.result.current.start();
  });
  const socket = FakeWebSocket.instances[0]!;
  await act(async () => {
    socket.open();
  });
  return { ...hook, socket };
}

async function sendReady(
  socket: FakeWebSocket,
  extra: Record<string, unknown> = {},
): Promise<void> {
  await act(async () => {
    socket.serverSend(
      JSON.stringify({
        type: 'ready',
        callId: 'call-1',
        state: 'listening',
        vadLocation: 'client',
        uplinkMode: 'gated',
        ...extra,
      }),
    );
  });
}

describe('useVoiceSession server-VAD and push-to-talk', () => {
  it('replays pre-ready capture into server VAD and then uploads every frame continuously', async () => {
    const { result, unmount, socket } = await startSession();
    mockState.assemblerFrames.push(frame(1), frame(2));
    act(() => sample(mockState.onSamples!));
    expect(sentBinaries(socket)).toHaveLength(0);

    await sendReady(socket, { vadLocation: 'server', uplinkMode: 'continuous' });
    expect(sentBinaryTags(socket)).toEqual([1, 2]);

    // Continuous upload ignores playback busy / thinking state (for barge-in).
    mockState.playbackBusy = true;
    mockState.assemblerFrames.push(frame(3));
    act(() => sample(mockState.onSamples!));
    expect(sentBinaryTags(socket)).toEqual([1, 2, 3]);

    await act(async () => {
      socket.serverSend(JSON.stringify({ type: 'state', state: 'thinking' }));
    });
    mockState.assemblerFrames.push(frame(4));
    act(() => sample(mockState.onSamples!));
    expect(sentBinaryTags(socket)).toEqual([1, 2, 3, 4]);
    expect(result.current.status).toBe('active');
    await act(async () => {
      unmount();
    });
  });

  it('flushes stale local playback on a server-VAD onset without a duplicate barge_in after the server left speaking', async () => {
    const { unmount, socket } = await startSession();
    await sendReady(socket, { vadLocation: 'server', uplinkMode: 'continuous' });
    await act(async () => {
      socket.serverSend(JSON.stringify({ type: 'state', state: 'listening' }));
    });
    // Server already sent all audio and is listening, but the client still has
    // buffered lookahead/tail playing.
    mockState.playbackBusy = true;
    mockState.vadEvents.push({ type: 'speech.start', timeMs: 10 });
    mockState.assemblerFrames.push(frame(1));
    act(() => sample(mockState.onSamples!));
    expect(mockState.playbackFlush).toHaveBeenCalled();
    expect(sentTypes(socket)).not.toContain('barge_in');
    expect(sentTypes(socket)).not.toContain('speech.start');
    expect(sentTypes(socket)).not.toContain('speech.end');
    await act(async () => {
      unmount();
    });
  });

  it('does not send barge_in or flush on a local RMS onset while authoritative server VAD is speaking', async () => {
    const { unmount, socket } = await startSession();
    await sendReady(socket, { vadLocation: 'server', uplinkMode: 'continuous' });
    await act(async () => {
      socket.serverSend(JSON.stringify({ type: 'state', state: 'speaking' }));
    });
    mockState.playbackBusy = true;
    mockState.vadEvents.push({ type: 'speech.start', timeMs: 10 });
    mockState.assemblerFrames.push(frame(1));
    act(() => sample(mockState.onSamples!));
    expect(sentTypes(socket)).not.toContain('barge_in');
    expect(mockState.playbackFlush).not.toHaveBeenCalled();
    expect(mockState.playbackHold).not.toHaveBeenCalled();
    expect(sentTypes(socket)).not.toContain('speech.start');
    await act(async () => {
      unmount();
    });
  });

  it('routes server barge_in.hold/cancel to playback hold/resume and resets bargeInSent', async () => {
    const { unmount, socket } = await startSession();
    await sendReady(socket, { vadLocation: 'server', uplinkMode: 'continuous' });
    await act(async () => {
      socket.serverSend(JSON.stringify({ type: 'state', state: 'speaking' }));
    });
    await act(async () => {
      socket.serverSend(JSON.stringify({ type: 'barge_in.hold' }));
    });
    expect(mockState.playbackHold).toHaveBeenCalledTimes(1);
    expect(mockState.playbackFlush).not.toHaveBeenCalled();
    await act(async () => {
      socket.serverSend(JSON.stringify({ type: 'barge_in.cancel' }));
    });
    expect(mockState.playbackResume).toHaveBeenCalledTimes(1);
    await act(async () => {
      socket.serverSend(JSON.stringify({ type: 'audio.flush', segmentId: 'seg-9' }));
    });
    expect(mockState.playbackFlush).toHaveBeenCalledWith('seg-9');
    await act(async () => {
      unmount();
    });
  });

  it('does not replay pre-ready ambient audio into server VAD while push-to-talk is enabled', async () => {
    window.AudioContext = FakeAudioContext as unknown as typeof AudioContext;
    globalThis.WebSocket = FakeWebSocket as unknown as typeof WebSocket;
    const { result, unmount } = renderHook(() =>
      useVoiceSession({
        projectId: 'proj-1',
        sessionId: 'sess-1',
        vadLocation: 'server',
        minSpeechMs: 0,
        endpointSilenceMs: 0,
        uplinkPrerollMs: 320,
      }),
    );
    await act(async () => {
      await result.current.start();
    });
    const socket = FakeWebSocket.instances[0]!;
    await act(async () => {
      socket.open();
      result.current.setPushToTalk(true);
    });
    mockState.assemblerFrames.push(frame(1), frame(2));
    act(() => sample(mockState.onSamples!));
    await sendReady(socket, { vadLocation: 'server', uplinkMode: 'continuous' });

    expect(sentBinaries(socket)).toHaveLength(0);
    expect(sentTypes(socket)).toEqual(['call.start']);

    // The first hold sends ptt.start + the local pre-roll (frames 1,2), then
    // live frames, and ptt.end releases the stream.
    act(() => result.current.pttStart());
    expect(sentTypes(socket)).toEqual(['call.start', 'ptt.start']);
    expect(sentBinaryTags(socket)).toEqual([1, 2]);

    mockState.assemblerFrames.push(frame(3));
    act(() => sample(mockState.onSamples!));
    expect(sentBinaryTags(socket)).toEqual([1, 2, 3]);

    act(() => result.current.pttEnd());
    expect(sentTypes(socket).at(-1)).toBe('ptt.end');
    expect(result.current.pttActive).toBe(false);
    await act(async () => {
      unmount();
    });
  });

  it('releases a push-to-talk hold when the server reports microphone mute', async () => {
    const { result, unmount, socket } = await startSession();
    await sendReady(socket);
    act(() => result.current.setPushToTalk(true));
    act(() => result.current.pttStart());
    expect(sentTypes(socket)).toContain('ptt.start');
    await act(async () => {
      socket.serverSend(JSON.stringify({ type: 'mute', muted: true }));
    });
    expect(result.current.pttActive).toBe(false);
    expect(sentTypes(socket)).toContain('ptt.end');
    expect(mockState.vadReset).toHaveBeenCalled();
    // Server microphone mute is independent of the local output mute button.
    expect(result.current.muted).toBe(false);
    await act(async () => {
      unmount();
    });
  });

  it('keeps the persisted push-to-talk preference across teardown while resetting hold and mute state', async () => {
    const { result, unmount, socket } = await startSession();
    await sendReady(socket);
    act(() => result.current.setPushToTalk(true));
    act(() => result.current.pttStart());
    expect(result.current.pushToTalk).toBe(true);
    expect(result.current.pttActive).toBe(true);
    expect(localStorage.getItem('oma-voice-push-to-talk')).toBe('true');

    act(() => {
      socket.serverClose();
    });
    expect(result.current.pushToTalk).toBe(true);
    expect(result.current.pttActive).toBe(false);
    expect(result.current.muted).toBe(false);

    await act(async () => {
      await result.current.reconnect();
    });
    const second = FakeWebSocket.instances[1]!;
    await act(async () => {
      second.open();
    });
    await sendReady(second);
    expect(result.current.status).toBe('active');
    expect(result.current.pushToTalk).toBe(true);
    expect(result.current.pttActive).toBe(false);

    act(() => result.current.toggleMute());
    expect(result.current.muted).toBe(true);
    act(() => result.current.setPushToTalk(false));
    expect(localStorage.getItem('oma-voice-push-to-talk')).toBe('false');
    act(() => result.current.hangup());
    expect(result.current.muted).toBe(false);
    expect(result.current.pushToTalk).toBe(false);
    await act(async () => {
      unmount();
    });
  });

  it('restores the persisted push-to-talk preference on start', async () => {
    localStorage.setItem('oma-voice-push-to-talk', 'true');
    const { result, unmount, socket } = await startSession();
    await sendReady(socket);
    expect(result.current.pushToTalk).toBe(true);
    await act(async () => {
      unmount();
    });
  });

  it('releases an active push-to-talk hold on window blur and page visibility hidden', async () => {
    const visibilityDescriptor = Object.getOwnPropertyDescriptor(document, 'visibilityState');
    let visibility: DocumentVisibilityState = 'visible';
    Object.defineProperty(document, 'visibilityState', {
      configurable: true,
      get: () => visibility,
    });
    try {
      const { result, unmount, socket } = await startSession();
      await sendReady(socket);
      act(() => result.current.setPushToTalk(true));
      act(() => result.current.pttStart());
      expect(result.current.pttActive).toBe(true);
      act(() => {
        window.dispatchEvent(new Event('blur'));
      });
      expect(result.current.pttActive).toBe(false);
      expect(sentTypes(socket).at(-1)).toBe('ptt.end');

      act(() => result.current.pttStart());
      expect(result.current.pttActive).toBe(true);
      visibility = 'hidden';
      act(() => {
        document.dispatchEvent(new Event('visibilitychange'));
      });
      expect(result.current.pttActive).toBe(false);
      expect(sentTypes(socket).filter((type) => type === 'ptt.end')).toHaveLength(2);
      await act(async () => {
        unmount();
      });
    } finally {
      if (visibilityDescriptor) {
        Object.defineProperty(document, 'visibilityState', visibilityDescriptor);
      } else {
        delete (document as unknown as Record<string, unknown>).visibilityState;
      }
    }
  });
});

describe('useVoiceSession client-VAD flows', () => {
  it('sends barge_in, optimistically holds playback and starts uplink on client-VAD onset while speaking', async () => {
    const { result, unmount, socket } = await startSession();
    await sendReady(socket);
    await act(async () => {
      socket.serverSend(JSON.stringify({ type: 'state', state: 'speaking' }));
    });
    expect(result.current.voiceState).toBe('speaking');
    mockState.playbackBusy = true;

    mockState.assemblerFrames.push(frame(1));
    mockState.vadEvents.push({ type: 'speech.start', timeMs: 10 });
    act(() => sample(mockState.onSamples!));
    expect(mockState.playbackFlush).not.toHaveBeenCalled();
    expect(mockState.playbackHold).toHaveBeenCalledTimes(1);
    const afterStart = sentTypes(socket);
    expect(afterStart).toContain('barge_in');
    expect(afterStart).toContain('speech.start');
    expect(afterStart.indexOf('barge_in')).toBeLessThan(afterStart.indexOf('speech.start'));
    expect(sentBinaryTags(socket)).toEqual([1]);

    // B5: frames keep flowing after speech.start even while the server still
    // reports speaking/playback busy (before its `listening` state arrives).
    mockState.assemblerFrames.push(frame(2));
    act(() => sample(mockState.onSamples!));
    expect(sentBinaryTags(socket)).toEqual([1, 2]);

    mockState.vadEvents.push({ type: 'speech.end', timeMs: 60 });
    act(() => sample(mockState.onSamples!));
    expect(sentTypes(socket).at(-1)).toBe('speech.end');
    await act(async () => {
      unmount();
    });
  });

  it('releases an optimistic barge-in hold when the server leaves speaking without a hold/cancel/flush', async () => {
    const { unmount, socket } = await startSession();
    await sendReady(socket);
    await act(async () => {
      socket.serverSend(JSON.stringify({ type: 'state', state: 'speaking' }));
    });
    mockState.playbackBusy = true;
    mockState.assemblerFrames.push(frame(1));
    mockState.vadEvents.push({ type: 'speech.start', timeMs: 10 });
    act(() => sample(mockState.onSamples!));
    expect(mockState.playbackHold).toHaveBeenCalledTimes(1);

    // Server had already drained and ignored barge_in (no hold reply); the
    // state frame must release the optimistic hold instead of buffering the
    // next reply forever.
    await act(async () => {
      socket.serverSend(JSON.stringify({ type: 'state', state: 'listening' }));
    });
    expect(mockState.playbackFlush).toHaveBeenCalled();
    expect(mockState.playbackResume).not.toHaveBeenCalled();
    await act(async () => {
      unmount();
    });
  });

  it('resumes held playback on barge_in.cancel and allows the next onset to send barge_in again', async () => {
    const { unmount, socket } = await startSession();
    await sendReady(socket);
    await act(async () => {
      socket.serverSend(JSON.stringify({ type: 'state', state: 'speaking' }));
    });
    mockState.playbackBusy = true;
    mockState.assemblerFrames.push(frame(1));
    mockState.vadEvents.push({ type: 'speech.start', timeMs: 10 });
    act(() => sample(mockState.onSamples!));
    expect(mockState.playbackHold).toHaveBeenCalledTimes(1);
    expect(mockState.playbackResume).not.toHaveBeenCalled();

    await act(async () => {
      socket.serverSend(JSON.stringify({ type: 'barge_in.cancel' }));
    });
    expect(mockState.playbackResume).toHaveBeenCalledTimes(1);
    expect(mockState.playbackFlush).not.toHaveBeenCalled();

    // The rejected barge-in resets bargeInSent so a following onset can send
    // barge_in again even before the server's state frame changes.
    mockState.vadEvents.push({ type: 'speech.start', timeMs: 80 });
    act(() => sample(mockState.onSamples!));
    const barges = sentTypes(socket).filter((type) => type === 'barge_in');
    expect(barges).toHaveLength(2);
    await act(async () => {
      unmount();
    });
  });

  it('clears held playback on an accepted audio.flush(segmentId)', async () => {
    const { unmount, socket } = await startSession();
    await sendReady(socket);
    await act(async () => {
      socket.serverSend(JSON.stringify({ type: 'state', state: 'speaking' }));
    });
    mockState.playbackBusy = true;
    mockState.assemblerFrames.push(frame(1));
    mockState.vadEvents.push({ type: 'speech.start', timeMs: 10 });
    act(() => sample(mockState.onSamples!));
    expect(mockState.playbackHold).toHaveBeenCalledTimes(1);

    await act(async () => {
      socket.serverSend(JSON.stringify({ type: 'audio.flush', segmentId: 'seg-answer' }));
    });
    expect(mockState.playbackFlush).toHaveBeenCalledWith('seg-answer');
    expect(mockState.playbackResume).not.toHaveBeenCalled();
    await act(async () => {
      unmount();
    });
  });

  it('withholds client-VAD uplink while playback is busy and resumes after it drains', async () => {
    const { unmount, socket } = await startSession();
    await sendReady(socket);
    mockState.playbackBusy = true;
    mockState.assemblerFrames.push(frame(1));
    mockState.vadEvents.push({ type: 'speech.start', timeMs: 10 });
    act(() => sample(mockState.onSamples!));
    expect(sentTypes(socket)).not.toContain('speech.start');
    expect(mockState.playbackFlush).toHaveBeenCalled();

    mockState.playbackBusy = false;
    mockState.assemblerFrames.push(frame(2));
    mockState.vadEvents.push({ type: 'speech.start', timeMs: 20 });
    act(() => sample(mockState.onSamples!));
    expect(sentTypes(socket)).toContain('speech.start');
    await act(async () => {
      unmount();
    });
  });

  it('ends an open client-VAD utterance when switching to push-to-talk', async () => {
    const { result, unmount, socket } = await startSession();
    await sendReady(socket);
    mockState.assemblerFrames.push(frame(1));
    mockState.vadEvents.push({ type: 'speech.start', timeMs: 10 });
    act(() => sample(mockState.onSamples!));
    expect(sentTypes(socket)).toContain('speech.start');
    expect(mockState.vadReset).not.toHaveBeenCalled();

    act(() => result.current.setPushToTalk(true));
    expect(sentTypes(socket).at(-1)).toBe('speech.end');
    expect(mockState.vadReset).toHaveBeenCalledTimes(1);
    expect(result.current.pushToTalk).toBe(true);

    act(() => result.current.pttStart());
    expect(sentTypes(socket).at(-1)).toBe('ptt.start');
    expect(sentTypes(socket).filter((type) => type === 'speech.start')).toHaveLength(1);
    expect(sentTypes(socket).filter((type) => type === 'speech.end')).toHaveLength(1);
    await act(async () => {
      unmount();
    });
  });

  it('toggles local output mute without touching uplink or server state', async () => {
    const { result, unmount, socket } = await startSession();
    await sendReady(socket);
    act(() => result.current.toggleMute());
    expect(result.current.muted).toBe(true);
    expect(mockState.playbackSetOutputMuted).toHaveBeenLastCalledWith(true);
    expect(sentTypes(socket)).not.toContain('mute');
    expect(mockState.vadReset).not.toHaveBeenCalled();

    mockState.assemblerFrames.push(frame(1));
    mockState.vadEvents.push({ type: 'speech.start', timeMs: 10 });
    act(() => sample(mockState.onSamples!));
    expect(sentBinaries(socket)).toHaveLength(1);

    act(() => result.current.toggleMute());
    expect(result.current.muted).toBe(false);
    expect(mockState.playbackSetOutputMuted).toHaveBeenLastCalledWith(false);
    await act(async () => {
      unmount();
    });
  });
});

describe('useVoiceSession playback and high-rate messages', () => {
  it('routes audio.start/end/flush, binary chunks, non-24k formats and playback.state backpressure', async () => {
    const { unmount, socket } = await startSession();
    await sendReady(socket);

    await act(async () => {
      socket.serverSend(
        JSON.stringify({
          type: 'audio.start',
          segmentId: 'seg-1',
          kind: 'filler',
          format: { encoding: 'pcm_s16le', sampleRate: 16000, channels: 1 },
        }),
      );
    });
    expect(mockState.playbackBegin).toHaveBeenCalledWith({
      segmentId: 'seg-1',
      kind: 'filler',
      sampleRate: 16000,
    });

    const chunk = Uint8Array.from([1, 2, 3, 4]).buffer;
    await act(async () => {
      socket.serverSend(chunk);
    });
    expect(mockState.playbackPush).toHaveBeenCalledTimes(1);
    const pushed = mockState.playbackPush.mock.calls[0]![0] as Uint8Array;
    expect(Array.from(pushed)).toEqual([1, 2, 3, 4]);

    await act(async () => {
      socket.serverSend(
        JSON.stringify({ type: 'audio.start', segmentId: 'seg-2', kind: 'answer' }),
      );
    });
    expect(mockState.playbackBegin).toHaveBeenLastCalledWith({
      segmentId: 'seg-2',
      kind: 'answer',
      sampleRate: 24000,
    });

    await act(async () => {
      socket.serverSend(JSON.stringify({ type: 'audio.end', segmentId: 'seg-2' }));
      socket.serverSend(JSON.stringify({ type: 'audio.flush' }));
    });
    expect(mockState.playbackEnd).toHaveBeenCalledWith('seg-2');
    expect(mockState.playbackFlush).toHaveBeenCalled();

    act(() => mockState.playbackOptions?.onBackpressure?.(true));
    expect(socket.messages()).toContainEqual({
      type: 'playback.state',
      paused: true,
      reason: 'lookahead',
    });
    act(() => mockState.playbackOptions?.onBackpressure?.(false));
    expect(socket.messages()).toContainEqual({ type: 'playback.state', paused: false });
    act(() => mockState.playbackOptions?.onIdle?.());
    expect(socket.messages()).toContainEqual({ type: 'playback.idle' });
    await act(async () => {
      unmount();
    });
  });

  it('does not re-render on high-rate ASR, caption or turn.start frames', async () => {
    let renders = 0;
    window.AudioContext = FakeAudioContext as unknown as typeof AudioContext;
    globalThis.WebSocket = FakeWebSocket as unknown as typeof WebSocket;
    const { result, unmount } = renderHook(() => {
      renders += 1;
      return useVoiceSession({
        projectId: 'proj-1',
        sessionId: 'sess-1',
        vadLocation: 'client',
        minSpeechMs: 0,
        endpointSilenceMs: 0,
        uplinkPrerollMs: 320,
      });
    });
    await act(async () => {
      await result.current.start();
    });
    const socket = FakeWebSocket.instances[0]!;
    await act(async () => {
      socket.open();
    });
    await sendReady(socket);
    const before = renders;
    await act(async () => {
      socket.serverSend(JSON.stringify({ type: 'asr.partial', text: 'hel' }));
      socket.serverSend(JSON.stringify({ type: 'asr.final', text: 'hello', utteranceId: 'u1' }));
      socket.serverSend(JSON.stringify({ type: 'caption', text: 'hello', final: true }));
      socket.serverSend(JSON.stringify({ type: 'turn.start', turnId: 't1' }));
    });
    expect(renders).toBe(before);
    await act(async () => {
      unmount();
    });
  });
});

describe('useVoiceSession feedback and audio routing', () => {
  it('vibrates on push-to-talk hold start and release', async () => {
    const vibrate = vi.fn();
    const descriptor = Object.getOwnPropertyDescriptor(navigator, 'vibrate');
    Object.defineProperty(navigator, 'vibrate', { configurable: true, value: vibrate });
    try {
      const { result, unmount, socket } = await startSession();
      await sendReady(socket);
      act(() => result.current.setPushToTalk(true));
      act(() => result.current.pttStart());
      expect(vibrate).toHaveBeenCalledWith(12);
      act(() => result.current.pttEnd());
      expect(vibrate).toHaveBeenCalledWith(8);
      await act(async () => {
        unmount();
      });
    } finally {
      if (descriptor) {
        Object.defineProperty(navigator, 'vibrate', descriptor);
      } else {
        delete (navigator as unknown as Record<string, unknown>).vibrate;
      }
    }
  });

  it('exposes smoothed microphone and playback levels for the orb', async () => {
    const { result, unmount, socket } = await startSession();
    await sendReady(socket);
    mockState.assemblerFrames.push(frame(1));
    act(() => {
      mockState.onSamples!(new Float32Array(640).fill(0.05), 48_000);
    });
    expect(result.current.audioLevel).toBeGreaterThan(0.05);

    // Playback level comes from the output analyser while speaking.
    vi.useFakeTimers();
    await act(async () => {
      socket.serverSend(JSON.stringify({ type: 'state', state: 'speaking' }));
    });
    const before = result.current.audioLevel;
    mockState.playbackLevel = 0.9;
    await act(async () => {
      vi.advanceTimersByTime(120);
    });
    expect(result.current.audioLevel).toBeGreaterThan(before);
    await act(async () => {
      unmount();
    });
  });

  it('selects and persists an output device through selectAudioOutput + AudioContext.setSinkId', async () => {
    const mediaDevicesDescriptor = Object.getOwnPropertyDescriptor(navigator, 'mediaDevices');
    const prototype = FakeAudioContext.prototype as unknown as {
      setSinkId?: ReturnType<typeof vi.fn>;
    };
    const hadSinkId = Object.prototype.hasOwnProperty.call(FakeAudioContext.prototype, 'setSinkId');
    const previousSinkId = prototype.setSinkId;
    const setSinkId = vi.fn(async () => {});
    const selectAudioOutput = vi.fn(async () => ({ deviceId: 'speaker-1' }));
    Object.defineProperty(FakeAudioContext.prototype, 'setSinkId', {
      configurable: true,
      value: setSinkId,
    });
    Object.defineProperty(navigator, 'mediaDevices', {
      configurable: true,
      value: { selectAudioOutput },
    });
    try {
      const { result, unmount, socket } = await startSession();
      await sendReady(socket);
      expect(result.current.outputDeviceSelectable).toBe(true);
      await act(async () => {
        await result.current.selectOutputDevice();
      });
      expect(selectAudioOutput).toHaveBeenCalledWith({ type: 'audiooutput' });
      expect(setSinkId).toHaveBeenCalledWith('speaker-1');
      expect(localStorage.getItem('oma-voice-output-device')).toBe('speaker-1');
      localStorage.removeItem('oma-voice-output-device');
      await act(async () => {
        unmount();
      });
    } finally {
      if (hadSinkId) {
        Object.defineProperty(FakeAudioContext.prototype, 'setSinkId', {
          configurable: true,
          value: previousSinkId,
        });
      } else {
        delete prototype.setSinkId;
      }
      if (mediaDevicesDescriptor) {
        Object.defineProperty(navigator, 'mediaDevices', mediaDevicesDescriptor);
      } else {
        delete (navigator as unknown as Record<string, unknown>).mediaDevices;
      }
    }
  });

  it('sets play-and-record audioSession during a call and restores the previous type on hangup', async () => {
    const session = { type: 'ambient' };
    const descriptor = Object.getOwnPropertyDescriptor(navigator, 'audioSession');
    Object.defineProperty(navigator, 'audioSession', { configurable: true, value: session });
    try {
      const { result, unmount, socket } = await startSession();
      await sendReady(socket);
      expect(session.type).toBe('play-and-record');
      act(() => result.current.hangup());
      expect(session.type).toBe('ambient');
      await act(async () => {
        await Promise.resolve();
        unmount();
      });
    } finally {
      if (descriptor) {
        Object.defineProperty(navigator, 'audioSession', descriptor);
      } else {
        delete (navigator as unknown as Record<string, unknown>).audioSession;
      }
    }
  });
});

describe('useVoiceSession lifecycle and failures', () => {
  it('flags audioInterrupted when the AudioContext stays suspended after auto-start and clears it on resumeAudio', async () => {
    FakeAudioContext.initialState = 'suspended';
    FakeAudioContext.resumeImpl = () => new Promise<void>(() => {});
    const { result, unmount } = await startSession();
    const socket = FakeWebSocket.instances[0]!;
    await sendReady(socket);
    expect(result.current.status).toBe('active');
    expect(result.current.audioInterrupted).toBe(true);

    const context = FakeAudioContext.instances[0]!;
    context.state = 'running';
    await act(async () => {
      await result.current.resumeAudio();
    });
    expect(result.current.audioInterrupted).toBe(false);
    await act(async () => {
      unmount();
    });
  });

  it('tracks visibility background interruption and the screen wake lock lifecycle', async () => {
    const release = vi.fn(async () => {});
    const lock = { release };
    const request = vi.fn(async () => lock);
    const wakeLockDescriptor = Object.getOwnPropertyDescriptor(navigator, 'wakeLock');
    const visibilityDescriptor = Object.getOwnPropertyDescriptor(document, 'visibilityState');
    let visibility: DocumentVisibilityState = 'visible';
    Object.defineProperty(navigator, 'wakeLock', { configurable: true, value: { request } });
    Object.defineProperty(document, 'visibilityState', {
      configurable: true,
      get: () => visibility,
    });
    try {
      const { result, unmount, socket } = await startSession();
      await sendReady(socket);
      await act(async () => {
        await Promise.resolve();
      });
      expect(request).toHaveBeenCalledWith('screen');

      visibility = 'hidden';
      act(() => {
        document.dispatchEvent(new Event('visibilitychange'));
      });
      expect(result.current.backgroundInterrupted).toBe(true);

      visibility = 'visible';
      act(() => {
        document.dispatchEvent(new Event('visibilitychange'));
      });
      expect(result.current.backgroundInterrupted).toBe(false);
      expect(request.mock.calls.length).toBeGreaterThanOrEqual(2);
      // Re-requesting the wake lock releases the previous lock first.
      expect(release.mock.calls.length).toBeGreaterThanOrEqual(1);

      act(() => result.current.hangup());
      await act(async () => {
        await Promise.resolve();
      });
      expect(release).toHaveBeenCalled();
      await act(async () => {
        unmount();
      });
    } finally {
      if (wakeLockDescriptor) {
        Object.defineProperty(navigator, 'wakeLock', wakeLockDescriptor);
      } else {
        delete (navigator as unknown as Record<string, unknown>).wakeLock;
      }
      if (visibilityDescriptor) {
        Object.defineProperty(document, 'visibilityState', visibilityDescriptor);
      }
    }
  });

  it('surfaces mic_unavailable and tears the call down when the capture graph reports a dead device', async () => {
    const { result, unmount, socket } = await startSession();
    await sendReady(socket);
    expect(result.current.status).toBe('active');

    act(() => {
      mockState.captureOnFailure?.(new VoiceCaptureError('mic_unavailable', 'track ended'));
    });
    expect(result.current.status).toBe('idle');
    expect(result.current.error).toEqual({
      code: 'mic_unavailable',
      message: 'track ended',
      recoverable: false,
    });
    expect(sentTypes(socket)).toContain('call.end');
    expect(socket.readyState).toBe(FakeWebSocket.CLOSED);
    expect(mockState.captureStop).toHaveBeenCalledTimes(1);
    await act(async () => {
      unmount();
    });
  });

  it('dismissing a recoverable error drops the stale callId instead of preserving it', async () => {
    const { result, unmount, socket } = await startSession();
    await sendReady(socket, { callId: 'call-1' });
    act(() => {
      socket.serverClose();
    });
    expect(result.current.status).toBe('idle');
    expect(result.current.error).toEqual({ code: 'connection_lost', recoverable: true });

    act(() => {
      result.current.dismissError();
    });
    expect(result.current.error).toBeNull();

    await act(async () => {
      await result.current.reconnect();
    });
    const second = FakeWebSocket.instances[1]!;
    expect(second.url).not.toContain('callId=');
    await act(async () => {
      unmount();
    });
  });

  it('tears the call down cleanly when the session changes', async () => {
    window.AudioContext = FakeAudioContext as unknown as typeof AudioContext;
    globalThis.WebSocket = FakeWebSocket as unknown as typeof WebSocket;
    const { result, rerender, unmount } = renderHook(
      ({ sessionId }: { sessionId: string }) =>
        useVoiceSession({
          projectId: 'proj-1',
          sessionId,
          vadLocation: 'client',
          minSpeechMs: 0,
          endpointSilenceMs: 0,
          uplinkPrerollMs: 320,
        }),
      { initialProps: { sessionId: 'sess-1' } },
    );
    await act(async () => {
      await result.current.start();
    });
    const socket = FakeWebSocket.instances[0]!;
    await act(async () => {
      socket.open();
    });
    await sendReady(socket);
    expect(result.current.status).toBe('active');

    rerender({ sessionId: 'sess-2' });
    expect(result.current.status).toBe('idle');
    expect(socket.messages().some((message) => message.type === 'call.end')).toBe(true);
    expect(mockState.captureStop).toHaveBeenCalled();
    expect(result.current.error).toBeNull();
    await act(async () => {
      unmount();
    });
  });

  it('sends call.end and releases resources when microphone permission fails after the socket opened', async () => {
    let rejectCapture!: (error: Error) => void;
    mockState.captureStartImpl = () =>
      new Promise<void>((_resolve, reject) => {
        rejectCapture = reject;
      });
    window.AudioContext = FakeAudioContext as unknown as typeof AudioContext;
    globalThis.WebSocket = FakeWebSocket as unknown as typeof WebSocket;
    const { result, unmount } = renderHook(() =>
      useVoiceSession({
        projectId: 'proj-1',
        sessionId: 'sess-1',
        vadLocation: 'client',
        minSpeechMs: 0,
        endpointSilenceMs: 0,
        uplinkPrerollMs: 320,
      }),
    );
    let startPromise: Promise<void> = Promise.resolve();
    await act(async () => {
      startPromise = result.current.start();
      await Promise.resolve();
    });
    const socket = FakeWebSocket.instances[0]!;
    await act(async () => {
      socket.open();
    });
    expect(sentTypes(socket)).toEqual(['call.start']);

    await act(async () => {
      rejectCapture(new VoiceCaptureError('mic_denied', 'NotAllowedError'));
      await startPromise;
    });
    expect(result.current.status).toBe('idle');
    expect(result.current.error).toEqual({
      code: 'mic_denied',
      message: 'NotAllowedError',
      recoverable: false,
    });
    expect(sentTypes(socket)).toContain('call.end');
    expect(socket.readyState).toBe(FakeWebSocket.CLOSED);
    await act(async () => {
      unmount();
    });
  });

  it('cleans up resources when the component unmounts during an async capture start', async () => {
    let resolveCapture!: () => void;
    mockState.captureStartImpl = () =>
      new Promise<void>((resolve) => {
        resolveCapture = resolve;
      });
    window.AudioContext = FakeAudioContext as unknown as typeof AudioContext;
    globalThis.WebSocket = FakeWebSocket as unknown as typeof WebSocket;
    const { result, unmount } = renderHook(() =>
      useVoiceSession({
        projectId: 'proj-1',
        sessionId: 'sess-1',
        vadLocation: 'client',
        minSpeechMs: 0,
        endpointSilenceMs: 0,
        uplinkPrerollMs: 320,
      }),
    );
    let startPromise: Promise<void> = Promise.resolve();
    await act(async () => {
      startPromise = result.current.start();
      await Promise.resolve();
    });
    const socket = FakeWebSocket.instances[0]!;
    await act(async () => {
      socket.open();
    });
    await act(async () => {
      unmount();
    });
    await act(async () => {
      resolveCapture();
      await startPromise;
    });
    expect(mockState.captureStop).toHaveBeenCalled();
    expect(FakeAudioContext.instances[0]!.close).toHaveBeenCalled();
  });

  it('hides the push-to-talk capability when the server ready frame reports ptt: false', async () => {
    const { result, unmount, socket } = await startSession();
    expect(result.current.pttAvailable).toBe(true);
    await sendReady(socket, { ptt: false });
    expect(result.current.pttAvailable).toBe(false);
    await act(async () => {
      unmount();
    });
  });

  it('forces runtime push-to-talk off when ready reports ptt:false but keeps the stored preference', async () => {
    localStorage.setItem('oma-voice-push-to-talk', 'true');
    const { result, unmount, socket } = await startSession();
    await sendReady(socket, { ptt: false });
    expect(result.current.pushToTalk).toBe(false);
    expect(result.current.pttAvailable).toBe(false);
    expect(localStorage.getItem('oma-voice-push-to-talk')).toBe('true');
    await act(async () => {
      unmount();
    });
  });

  it('reports insecure_context without opening a socket', async () => {
    const descriptor = Object.getOwnPropertyDescriptor(window, 'isSecureContext');
    Object.defineProperty(window, 'isSecureContext', { configurable: true, value: false });
    try {
      window.AudioContext = FakeAudioContext as unknown as typeof AudioContext;
      globalThis.WebSocket = FakeWebSocket as unknown as typeof WebSocket;
      const { result, unmount } = renderHook(() =>
        useVoiceSession({ projectId: 'proj-1', sessionId: 'sess-1' }),
      );
      await act(async () => {
        await result.current.start();
      });
      expect(result.current.error).toEqual({ code: 'insecure_context', recoverable: false });
      expect(result.current.status).toBe('idle');
      expect(FakeWebSocket.instances).toHaveLength(0);
      await act(async () => {
        unmount();
      });
    } finally {
      if (descriptor) {
        Object.defineProperty(window, 'isSecureContext', descriptor);
      } else {
        delete (window as unknown as Record<string, unknown>).isSecureContext;
      }
    }
  });

  it('maps WebSocket close code 4404 to call_not_found and drops the stale callId', async () => {
    const { result, unmount, socket } = await startSession();
    await sendReady(socket, { callId: 'call-1' });
    act(() => {
      socket.serverClose(4404);
    });
    expect(result.current.status).toBe('idle');
    expect(result.current.error).toEqual({ code: 'call_not_found', recoverable: false });

    await act(async () => {
      await result.current.reconnect();
    });
    const second = FakeWebSocket.instances[1]!;
    expect(second.url).not.toContain('callId=');
    await act(async () => {
      unmount();
    });
  });
});

describe('useVoiceSession pre-ready bounds', () => {
  it('replays only the last ~2 s (50 frames) of pre-ready audio into server VAD', async () => {
    const { unmount, socket } = await startSession();
    const tags = Array.from({ length: 60 }, (_, index) => index + 1);
    mockState.assemblerFrames.push(...tags.map((tag) => frame(tag)));
    act(() => sample(mockState.onSamples!));

    await sendReady(socket, { vadLocation: 'server', uplinkMode: 'continuous' });
    expect(sentBinaryTags(socket)).toEqual(tags.slice(-50));
    await act(async () => {
      unmount();
    });
  });

  it('trims a pre-ready client-VAD utterance to the last ~4 s (100 frames)', async () => {
    const { unmount, socket } = await startSession();
    mockState.assemblerFrames.push(frame(1));
    mockState.vadEvents.push({ type: 'speech.start', timeMs: 10 });
    act(() => sample(mockState.onSamples!));

    act(() => {
      for (let tag = 2; tag <= 121; tag++) {
        mockState.assemblerFrames.push(frame(tag));
        sample(mockState.onSamples!);
      }
    });

    await sendReady(socket);
    expect(sentTypes(socket)).toContain('speech.start');
    const tags = sentBinaryTags(socket);
    expect(tags).toHaveLength(100);
    expect(tags[0]).toBe(22);
    expect(tags.at(-1)).toBe(121);
    await act(async () => {
      unmount();
    });
  });
});

describe('useVoiceSession Blob frame decoding', () => {
  class ControlledBlob extends Blob {
    private readonly decode: () => Promise<ArrayBuffer>;

    constructor(decode: () => Promise<ArrayBuffer>) {
      super([]);
      this.decode = decode;
    }

    override arrayBuffer(): Promise<ArrayBuffer> {
      return this.decode();
    }
  }

  async function flushDecode(): Promise<void> {
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
  }

  it('serializes Blob.arrayBuffer decodes in arrival order across segments', async () => {
    const { unmount, socket } = await startSession();
    await sendReady(socket);
    let resolveFirst!: (buffer: ArrayBuffer) => void;
    const first = new ControlledBlob(
      () =>
        new Promise<ArrayBuffer>((resolve) => {
          resolveFirst = resolve;
        }),
    );
    const secondDecode = vi.fn(async () => Uint8Array.from([3, 4]).buffer);
    const second = new ControlledBlob(secondDecode);

    act(() => {
      socket.serverSend(first);
      socket.serverSend(second);
    });
    await act(async () => {
      await flushDecode();
    });
    expect(secondDecode).not.toHaveBeenCalled();

    await act(async () => {
      resolveFirst(Uint8Array.from([1, 2]).buffer);
      await flushDecode();
    });
    expect(secondDecode).toHaveBeenCalledTimes(1);
    expect(
      mockState.playbackPush.mock.calls.map((call) => Array.from(call[0] as Uint8Array)),
    ).toEqual([
      [1, 2],
      [3, 4],
    ]);
    await act(async () => {
      unmount();
    });
  });

  it('drops a Blob decode that resolves after the call was torn down', async () => {
    const { unmount, socket } = await startSession();
    await sendReady(socket);
    let resolveStale!: (buffer: ArrayBuffer) => void;
    const stale = new ControlledBlob(
      () =>
        new Promise<ArrayBuffer>((resolve) => {
          resolveStale = resolve;
        }),
    );

    act(() => {
      socket.serverSend(stale);
    });
    await act(async () => {
      await flushDecode();
    });
    act(() => {
      socket.serverClose();
    });

    await act(async () => {
      resolveStale(Uint8Array.from([9, 9]).buffer);
      await flushDecode();
    });
    expect(mockState.playbackPush).not.toHaveBeenCalled();
    await act(async () => {
      unmount();
    });
  });
});
