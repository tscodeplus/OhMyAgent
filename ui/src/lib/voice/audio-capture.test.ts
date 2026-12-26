import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { MICROPHONE_MUTE_GRACE_MS, MicrophoneCapture, VoiceCaptureError } from './audio-capture';

const mediaDevicesDescriptor = Object.getOwnPropertyDescriptor(navigator, 'mediaDevices');
const createObjectUrlDescriptor = Object.getOwnPropertyDescriptor(URL, 'createObjectURL');
const revokeObjectUrlDescriptor = Object.getOwnPropertyDescriptor(URL, 'revokeObjectURL');

function setMediaDevices(getUserMedia: unknown): void {
  Object.defineProperty(navigator, 'mediaDevices', {
    configurable: true,
    value: { getUserMedia },
  });
}

interface FakeTrack {
  stop: ReturnType<typeof vi.fn>;
  readyState: 'live' | 'ended';
  muted: boolean;
  addEventListener: ReturnType<typeof vi.fn>;
  removeEventListener: ReturnType<typeof vi.fn>;
  emit: (type: string) => void;
}

function makeTrack(): FakeTrack {
  const listeners = new Map<string, Set<() => void>>();
  const track: FakeTrack = {
    stop: vi.fn(() => {
      track.readyState = 'ended';
    }),
    readyState: 'live',
    muted: false,
    addEventListener: vi.fn((type: string, listener: () => void) => {
      const set = listeners.get(type) ?? new Set<() => void>();
      set.add(listener);
      listeners.set(type, set);
    }),
    removeEventListener: vi.fn((type: string, listener: () => void) => {
      listeners.get(type)?.delete(listener);
    }),
    emit: (type: string) => {
      for (const listener of listeners.get(type) ?? []) listener();
    },
  };
  return track;
}

function makeStream(): { stream: MediaStream; track: FakeTrack } {
  const track = makeTrack();
  const stream = {
    getTracks: () => [track],
    getAudioTracks: () => [track],
  };
  return { stream: stream as unknown as MediaStream, track };
}

interface FakeProcessor {
  connect: ReturnType<typeof vi.fn>;
  disconnect: ReturnType<typeof vi.fn>;
  onaudioprocess: ((event: unknown) => void) | null;
}

function makeContext(overrides: Record<string, unknown> = {}): {
  context: AudioContext;
  source: { connect: ReturnType<typeof vi.fn>; disconnect: ReturnType<typeof vi.fn> };
  gain: {
    gain: { value: number };
    connect: ReturnType<typeof vi.fn>;
    disconnect: ReturnType<typeof vi.fn>;
  };
  processor: FakeProcessor;
} {
  const source = { connect: vi.fn(), disconnect: vi.fn() };
  const gain = { gain: { value: 1 }, connect: vi.fn(), disconnect: vi.fn() };
  const processor: FakeProcessor = {
    connect: vi.fn(),
    disconnect: vi.fn(),
    onaudioprocess: null,
  };
  const context = {
    sampleRate: 48_000,
    destination: {},
    createMediaStreamSource: vi.fn(() => source),
    createGain: vi.fn(() => gain),
    createScriptProcessor: vi.fn(() => processor),
    ...overrides,
  };
  return {
    context: context as unknown as AudioContext,
    source,
    gain,
    processor,
  };
}

class FakeAudioWorkletNode {
  static instances: FakeAudioWorkletNode[] = [];
  port = {
    onmessage: null as ((event: { data: unknown }) => void) | null,
    close: vi.fn(),
    postMessage: vi.fn(),
  };
  connect = vi.fn();
  disconnect = vi.fn();

  constructor(_context: unknown, _name: string, _options?: unknown) {
    FakeAudioWorkletNode.instances.push(this);
  }
}

beforeEach(() => {
  FakeAudioWorkletNode.instances = [];
  Object.defineProperty(URL, 'createObjectURL', {
    configurable: true,
    writable: true,
    value: vi.fn(() => 'blob:mock-worklet'),
  });
  Object.defineProperty(URL, 'revokeObjectURL', {
    configurable: true,
    writable: true,
    value: vi.fn(),
  });
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.clearAllMocks();
  if (mediaDevicesDescriptor) {
    Object.defineProperty(navigator, 'mediaDevices', mediaDevicesDescriptor);
  } else {
    delete (navigator as unknown as Record<string, unknown>).mediaDevices;
  }
  if (createObjectUrlDescriptor) {
    Object.defineProperty(URL, 'createObjectURL', createObjectUrlDescriptor);
  } else {
    delete (URL as unknown as Record<string, unknown>).createObjectURL;
  }
  if (revokeObjectUrlDescriptor) {
    Object.defineProperty(URL, 'revokeObjectURL', revokeObjectUrlDescriptor);
  } else {
    delete (URL as unknown as Record<string, unknown>).revokeObjectURL;
  }
});

describe('MicrophoneCapture.start errors', () => {
  it.each([
    ['NotAllowedError', 'mic_denied'],
    ['PermissionDeniedError', 'mic_denied'],
    ['SecurityError', 'mic_denied'],
    ['NotFoundError', 'mic_unavailable'],
    ['DevicesNotFoundError', 'mic_unavailable'],
    ['OverconstrainedError', 'mic_unavailable'],
  ])('maps getUserMedia %s to %s', async (name, expectedCode) => {
    const error = Object.assign(new Error(name), { name });
    setMediaDevices(vi.fn(async () => Promise.reject(error)));
    const { context } = makeContext();
    const capture = new MicrophoneCapture();
    await expect(capture.start(context, vi.fn())).rejects.toMatchObject({ code: expectedCode });
  });

  it('maps unexpected getUserMedia failures to mic_failed', async () => {
    setMediaDevices(vi.fn(async () => Promise.reject(new Error('device exploded'))));
    const { context } = makeContext();
    const capture = new MicrophoneCapture();
    await expect(capture.start(context, vi.fn())).rejects.toMatchObject({
      code: 'mic_failed',
      message: 'device exploded',
    });
  });

  it('reports audio_unsupported when mediaDevices is unavailable', async () => {
    delete (navigator as unknown as Record<string, unknown>).mediaDevices;
    const { context } = makeContext();
    const capture = new MicrophoneCapture();
    await expect(capture.start(context, vi.fn())).rejects.toMatchObject({
      code: 'audio_unsupported',
    });
  });
});

describe('MicrophoneCapture graph setup', () => {
  it('prefers AudioWorklet and streams sample blocks through the port', async () => {
    const { stream, track } = makeStream();
    const getUserMedia = vi.fn(async () => stream);
    setMediaDevices(getUserMedia);
    vi.stubGlobal('AudioWorkletNode', FakeAudioWorkletNode);
    const { context, source, gain } = makeContext({
      audioWorklet: { addModule: vi.fn(async () => {}) },
    });
    const onSamples = vi.fn();
    const capture = new MicrophoneCapture();
    await capture.start(context, onSamples);

    expect(getUserMedia).toHaveBeenCalledWith({
      audio: {
        echoCancellation: true,
        noiseSuppression: true,
        autoGainControl: true,
        channelCount: { ideal: 1 },
        latency: { ideal: 0 },
      },
    });
    const node = FakeAudioWorkletNode.instances[0]!;
    expect(source.connect).toHaveBeenCalledWith(node);
    expect(node.connect).toHaveBeenCalledWith(gain);
    expect(gain.connect).toHaveBeenCalledWith(context.destination);
    expect(
      (context as unknown as { createScriptProcessor: ReturnType<typeof vi.fn> })
        .createScriptProcessor,
    ).not.toHaveBeenCalled();

    node.port.onmessage?.({ data: Float32Array.from([0.25, -0.25]) });
    expect(onSamples).toHaveBeenCalledTimes(1);
    expect(Array.from(onSamples.mock.calls[0]![0] as Float32Array)).toEqual([0.25, -0.25]);
    expect(onSamples.mock.calls[0]![1]).toBe(48_000);

    capture.stop();
    capture.stop();
    expect(track.stop).toHaveBeenCalledTimes(1);
    expect(node.disconnect).toHaveBeenCalledTimes(1);
    expect(node.port.close).toHaveBeenCalledTimes(1);
    expect(URL.revokeObjectURL).toHaveBeenCalledWith('blob:mock-worklet');
  });

  it('falls back to ScriptProcessor when AudioWorklet module loading fails', async () => {
    const { stream, track } = makeStream();
    setMediaDevices(vi.fn(async () => stream));
    vi.stubGlobal('AudioWorkletNode', FakeAudioWorkletNode);
    const { context, processor } = makeContext({
      audioWorklet: {
        addModule: vi.fn(async () => {
          throw new Error('worklet blocked');
        }),
      },
    });
    const onSamples = vi.fn();
    const capture = new MicrophoneCapture();
    await capture.start(context, onSamples);

    const createScriptProcessor = (
      context as unknown as { createScriptProcessor: ReturnType<typeof vi.fn> }
    ).createScriptProcessor;
    expect(createScriptProcessor).toHaveBeenCalledWith(1024, 1, 1);
    expect(typeof processor.onaudioprocess).toBe('function');
    processor.onaudioprocess?.({
      inputBuffer: { getChannelData: () => Float32Array.from([0.5, -0.5]) },
    });
    expect(onSamples).toHaveBeenCalledTimes(1);
    expect(Array.from(onSamples.mock.calls[0]![0] as Float32Array)).toEqual([0.5, -0.5]);

    capture.stop();
    capture.stop();
    expect(track.stop).toHaveBeenCalledTimes(1);
    expect(processor.disconnect).toHaveBeenCalledTimes(1);
  });

  it('falls back to ScriptProcessor when audioWorklet is unavailable', async () => {
    const { stream } = makeStream();
    setMediaDevices(vi.fn(async () => stream));
    const { context, processor } = makeContext();
    const capture = new MicrophoneCapture();
    await capture.start(context, vi.fn());
    expect(processor.connect).toHaveBeenCalled();
    capture.stop();
  });

  it('stops the microphone stream when neither AudioWorklet nor ScriptProcessor is usable', async () => {
    const { stream, track } = makeStream();
    setMediaDevices(vi.fn(async () => stream));
    const { context } = makeContext({ createScriptProcessor: undefined });
    const capture = new MicrophoneCapture();
    await expect(capture.start(context, vi.fn())).rejects.toBeInstanceOf(VoiceCaptureError);
    expect(track.stop).toHaveBeenCalledTimes(1);
  });

  it('stops the microphone stream when creating the media source node throws', async () => {
    const { stream, track } = makeStream();
    setMediaDevices(vi.fn(async () => stream));
    const { context } = makeContext({
      createMediaStreamSource: vi.fn(() => {
        throw new Error('source failed');
      }),
    });
    const capture = new MicrophoneCapture();
    await expect(capture.start(context, vi.fn())).rejects.toMatchObject({
      code: 'audio_unsupported',
      message: 'source failed',
    });
    expect(track.stop).toHaveBeenCalledTimes(1);
  });

  it('stops the microphone stream when creating the silent gain node throws', async () => {
    const { stream, track } = makeStream();
    setMediaDevices(vi.fn(async () => stream));
    const { context } = makeContext({
      createGain: vi.fn(() => {
        throw new Error('gain failed');
      }),
    });
    const capture = new MicrophoneCapture();
    await expect(capture.start(context, vi.fn())).rejects.toMatchObject({
      code: 'audio_unsupported',
      message: 'gain failed',
    });
    expect(track.stop).toHaveBeenCalledTimes(1);
  });
});

describe('MicrophoneCapture device monitoring', () => {
  async function startWorkletCapture(onFailure: (error: VoiceCaptureError) => void): Promise<{
    capture: MicrophoneCapture;
    track: FakeTrack;
    context: AudioContext;
  }> {
    const { stream, track } = makeStream();
    setMediaDevices(vi.fn(async () => stream));
    vi.stubGlobal('AudioWorkletNode', FakeAudioWorkletNode);
    const { context } = makeContext({
      audioWorklet: { addModule: vi.fn(async () => {}) },
    });
    const capture = new MicrophoneCapture();
    await capture.start(context, vi.fn(), onFailure);
    return { capture, track, context };
  }

  it('surfaces mic_unavailable immediately when a live track ends', async () => {
    const onFailure = vi.fn();
    const { track } = await startWorkletCapture(onFailure);
    expect(track.addEventListener).toHaveBeenCalledWith('ended', expect.any(Function));
    expect(track.addEventListener).toHaveBeenCalledWith('mute', expect.any(Function));

    track.emit('ended');
    expect(onFailure).toHaveBeenCalledTimes(1);
    expect(onFailure.mock.calls[0]![0]).toMatchObject({ code: 'mic_unavailable' });
    expect(track.stop).toHaveBeenCalledTimes(1);

    // Listeners were removed during stop so a late event cannot re-fire.
    track.emit('ended');
    expect(onFailure).toHaveBeenCalledTimes(1);
  });

  it('waits through a transient track mute and recovers on unmute', async () => {
    vi.useFakeTimers();
    const onFailure = vi.fn();
    const { track } = await startWorkletCapture(onFailure);
    expect(track.addEventListener).toHaveBeenCalledWith('unmute', expect.any(Function));

    track.muted = true;
    track.emit('mute');
    await vi.advanceTimersByTimeAsync(MICROPHONE_MUTE_GRACE_MS - 1);
    expect(onFailure).not.toHaveBeenCalled();

    track.muted = false;
    track.emit('unmute');
    await vi.advanceTimersByTimeAsync(10);
    expect(onFailure).not.toHaveBeenCalled();

    // A later persistent mute still fails after the grace window.
    track.muted = true;
    track.emit('mute');
    await vi.advanceTimersByTimeAsync(MICROPHONE_MUTE_GRACE_MS);
    expect(onFailure).toHaveBeenCalledTimes(1);
    expect(onFailure.mock.calls[0]![0]).toMatchObject({ code: 'mic_unavailable' });
  });

  it('surfaces mic_unavailable when a mute persists beyond the grace window', async () => {
    vi.useFakeTimers();
    const onFailure = vi.fn();
    const { track } = await startWorkletCapture(onFailure);
    track.muted = true;
    track.emit('mute');
    await vi.advanceTimersByTimeAsync(MICROPHONE_MUTE_GRACE_MS - 1);
    expect(onFailure).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(onFailure).toHaveBeenCalledTimes(1);
    expect(onFailure.mock.calls[0]![0]).toMatchObject({ code: 'mic_unavailable' });
    expect(track.stop).toHaveBeenCalledTimes(1);

    track.emit('mute');
    expect(onFailure).toHaveBeenCalledTimes(1);
  });

  it('surfaces mic_unavailable when devicechange leaves every track ended', async () => {
    const { stream, track } = makeStream();
    const listeners = new Map<string, () => void>();
    const mediaDevices = {
      getUserMedia: vi.fn(async () => stream),
      addEventListener: vi.fn((type: string, listener: () => void) => {
        listeners.set(type, listener);
      }),
      removeEventListener: vi.fn(),
    };
    Object.defineProperty(navigator, 'mediaDevices', {
      configurable: true,
      value: mediaDevices,
    });
    vi.stubGlobal('AudioWorkletNode', FakeAudioWorkletNode);
    const { context } = makeContext({
      audioWorklet: { addModule: vi.fn(async () => {}) },
    });
    const onFailure = vi.fn();
    const capture = new MicrophoneCapture();
    await capture.start(context, vi.fn(), onFailure);
    expect(mediaDevices.addEventListener).toHaveBeenCalledWith(
      'devicechange',
      expect.any(Function),
    );

    // Healthy devicechange leaves the call alone.
    listeners.get('devicechange')?.();
    expect(onFailure).not.toHaveBeenCalled();

    track.readyState = 'ended';
    listeners.get('devicechange')?.();
    expect(onFailure).toHaveBeenCalledTimes(1);
    expect(onFailure.mock.calls[0]![0]).toMatchObject({ code: 'mic_unavailable' });
    expect(mediaDevices.removeEventListener).toHaveBeenCalledWith(
      'devicechange',
      expect.any(Function),
    );
  });

  it('removes track and devicechange listeners in stop', async () => {
    const { stream, track } = makeStream();
    const mediaDevices = {
      getUserMedia: vi.fn(async () => stream),
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    };
    Object.defineProperty(navigator, 'mediaDevices', {
      configurable: true,
      value: mediaDevices,
    });
    vi.stubGlobal('AudioWorkletNode', FakeAudioWorkletNode);
    const { context } = makeContext({
      audioWorklet: { addModule: vi.fn(async () => {}) },
    });
    const onFailure = vi.fn();
    const capture = new MicrophoneCapture();
    await capture.start(context, vi.fn(), onFailure);

    capture.stop();
    expect(track.removeEventListener).toHaveBeenCalledWith('ended', expect.any(Function));
    expect(track.removeEventListener).toHaveBeenCalledWith('mute', expect.any(Function));
    expect(track.removeEventListener).toHaveBeenCalledWith('unmute', expect.any(Function));
    expect(mediaDevices.removeEventListener).toHaveBeenCalledWith(
      'devicechange',
      expect.any(Function),
    );
    track.emit('ended');
    expect(onFailure).not.toHaveBeenCalled();
  });
});
