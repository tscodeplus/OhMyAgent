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
  playbackFlush: vi.fn(),
  playbackBusy: false,
  playbackOptions: null as null | {
    onBackpressure?: (paused: boolean, segmentId?: string) => void;
    onIdle?: () => void;
  },
  playbackBegin: vi.fn(),
  playbackEnd: vi.fn(),
  playbackPush: vi.fn(),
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
    ): Promise<void> {
      mockState.onSamples = onSamples;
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
    flush(): void {
      mockState.playbackFlush();
    }
    isBusy(): boolean {
      return mockState.playbackBusy;
    }
    isPlaying(): boolean {
      return mockState.playbackBusy;
    }
    activeSourceCount = 0;
  },
}));

vi.mock('./vad', () => ({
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

  constructor() {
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
  mockState.playbackFlush.mockClear();
  mockState.playbackBusy = false;
  mockState.playbackOptions = null;
  mockState.playbackBegin.mockClear();
  mockState.playbackEnd.mockClear();
  mockState.playbackPush.mockClear();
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

  it('reuses microphone capture and AudioContext across a reconnect', async () => {
    const { result, unmount, first } = await startActive();
    const context = FakeAudioContext.instances[0]!;
    expect(mockState.captureStart).toHaveBeenCalledTimes(1);

    act(() => {
      first.serverClose();
    });
    expect(mockState.captureStop).not.toHaveBeenCalled();
    expect(context.close).not.toHaveBeenCalled();

    await act(async () => {
      await result.current.reconnect();
    });
    expect(FakeAudioContext.instances).toHaveLength(1);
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
    expect(mockState.captureStart).toHaveBeenCalledTimes(1);
    expect(mockState.captureStop).not.toHaveBeenCalled();
    expect(context.close).not.toHaveBeenCalled();
    expect(result.current.status).toBe('active');

    act(() => {
      result.current.hangup();
    });
    expect(mockState.captureStop).toHaveBeenCalledTimes(1);
    expect(context.close).toHaveBeenCalledTimes(1);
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

  it('sends barge_in before flushing on a server-VAD onset while the server is still speaking', async () => {
    const { unmount, socket } = await startSession();
    await sendReady(socket, { vadLocation: 'server', uplinkMode: 'continuous' });
    await act(async () => {
      socket.serverSend(JSON.stringify({ type: 'state', state: 'speaking' }));
    });
    mockState.playbackBusy = true;
    mockState.vadEvents.push({ type: 'speech.start', timeMs: 10 });
    mockState.assemblerFrames.push(frame(1));
    act(() => sample(mockState.onSamples!));
    expect(sentTypes(socket)).toContain('barge_in');
    expect(mockState.playbackFlush).toHaveBeenCalled();
    expect(sentTypes(socket)).not.toContain('speech.start');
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

  it('sends ptt.end when muting during a push-to-talk hold', async () => {
    const { result, unmount, socket } = await startSession();
    await sendReady(socket);
    act(() => result.current.setPushToTalk(true));
    act(() => result.current.pttStart());
    expect(sentTypes(socket)).toContain('ptt.start');
    act(() => result.current.toggleMute());
    expect(result.current.muted).toBe(true);
    expect(result.current.pttActive).toBe(false);
    expect(sentTypes(socket)).toContain('ptt.end');
    expect(socket.messages().find((message) => message.type === 'mute')).toEqual({
      type: 'mute',
      muted: true,
    });
    expect(mockState.vadReset).toHaveBeenCalled();
    await act(async () => {
      unmount();
    });
  });

  it('clears the push-to-talk preference and hold state across a reconnect teardown', async () => {
    const { result, unmount, socket } = await startSession();
    await sendReady(socket);
    act(() => result.current.setPushToTalk(true));
    act(() => result.current.pttStart());
    expect(result.current.pushToTalk).toBe(true);
    expect(result.current.pttActive).toBe(true);

    act(() => {
      socket.serverClose();
    });
    expect(result.current.pushToTalk).toBe(false);
    expect(result.current.pttActive).toBe(false);

    await act(async () => {
      await result.current.reconnect();
    });
    const second = FakeWebSocket.instances[1]!;
    await act(async () => {
      second.open();
    });
    await sendReady(second);
    expect(result.current.status).toBe('active');
    expect(result.current.pushToTalk).toBe(false);
    expect(result.current.pttActive).toBe(false);
    await act(async () => {
      unmount();
    });
  });
});

describe('useVoiceSession client-VAD flows', () => {
  it('flushes playback and sends barge_in then speech.start on onset while the server is speaking', async () => {
    const { result, unmount, socket } = await startSession();
    await sendReady(socket);
    await act(async () => {
      socket.serverSend(JSON.stringify({ type: 'state', state: 'speaking' }));
    });
    expect(result.current.voiceState).toBe('speaking');

    mockState.assemblerFrames.push(frame(1));
    mockState.vadEvents.push({ type: 'speech.start', timeMs: 10 });
    act(() => sample(mockState.onSamples!));
    expect(mockState.playbackFlush).toHaveBeenCalled();
    const afterStart = sentTypes(socket);
    expect(afterStart).toContain('barge_in');
    expect(afterStart).toContain('speech.start');
    expect(afterStart.indexOf('barge_in')).toBeLessThan(afterStart.indexOf('speech.start'));
    expect(sentBinaryTags(socket)).toEqual([1]);

    mockState.vadEvents.push({ type: 'speech.end', timeMs: 60 });
    act(() => sample(mockState.onSamples!));
    expect(sentTypes(socket).at(-1)).toBe('speech.end');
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

  it('mutes the uplink locally and forwards the mute state to the server', async () => {
    const { result, unmount, socket } = await startSession();
    await sendReady(socket);
    act(() => result.current.toggleMute());
    expect(result.current.muted).toBe(true);
    expect(sentTypes(socket)).toContain('mute');
    expect(mockState.vadReset).toHaveBeenCalledTimes(1);

    mockState.assemblerFrames.push(frame(1));
    act(() => sample(mockState.onSamples!));
    expect(sentBinaries(socket)).toHaveLength(0);

    act(() => result.current.toggleMute());
    expect(result.current.muted).toBe(false);
    expect(
      socket
        .messages()
        .filter((message) => message.type === 'mute')
        .at(-1),
    ).toEqual({
      type: 'mute',
      muted: false,
    });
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
