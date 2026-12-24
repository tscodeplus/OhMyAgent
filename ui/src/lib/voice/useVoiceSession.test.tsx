import { act, renderHook } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { VadEvent } from './vad';

const mockState = vi.hoisted(() => ({
  onSamples: undefined as ((samples: Float32Array, sampleRate: number) => void) | undefined,
  vadEvents: [] as VadEvent[],
  assemblerFrames: [] as ArrayBuffer[],
  captureStart: vi.fn(),
  captureStop: vi.fn(),
  playbackFlush: vi.fn(),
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
    beginSegment(): void {}
    endSegment(): void {}
    pushChunk(): void {}
    flush(): void {
      mockState.playbackFlush();
    }
    isBusy(): boolean {
      return false;
    }
    isPlaying(): boolean {
      return false;
    }
    activeSourceCount = 0;
  },
}));

vi.mock('./vad', () => ({
  VoiceActivityDetector: class {
    get isSpeaking(): boolean {
      return false;
    }
    process(): VadEvent[] {
      return mockState.vadEvents.splice(0);
    }
    reset(): void {}
  },
}));

import { useVoiceSession } from './useVoiceSession';

class FakeAudioContext {
  static instances: FakeAudioContext[] = [];
  sampleRate = 48_000;
  state: AudioContextState = 'running';
  currentTime = 0;
  destination = {};
  resume = vi.fn(async () => {});
  close = vi.fn(async () => {});
  addEventListener = vi.fn();
  removeEventListener = vi.fn();

  constructor() {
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

  serverClose(): void {
    this.readyState = FakeWebSocket.CLOSED;
    this.onclose?.({});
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
  mockState.onSamples = undefined;
  mockState.vadEvents = [];
  mockState.assemblerFrames = [];
  mockState.captureStart.mockClear();
  mockState.captureStop.mockClear();
  mockState.playbackFlush.mockClear();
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

  it('retains the recovery error and callId when a reconnect attempt fails before ready', async () => {
    const { result, unmount, first } = await startActive();
    act(() => {
      first.serverClose();
    });
    expect(result.current.error?.code).toBe('connection_lost');

    await act(async () => {
      await result.current.reconnect();
    });
    const second = FakeWebSocket.instances[1]!;
    act(() => {
      second.serverClose();
    });
    expect(result.current.status).toBe('idle');
    expect(result.current.error).toEqual({ code: 'connection_lost', recoverable: true });

    await act(async () => {
      await result.current.reconnect();
    });
    const third = FakeWebSocket.instances[2]!;
    expect(third.url).toContain('callId=call-1');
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
