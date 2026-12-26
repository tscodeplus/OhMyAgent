import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  VOICE_CAPTURE_WORKLET_NAME,
  VOICE_CAPTURE_WORKLET_SOURCE,
  createCaptureWorkletModuleUrl,
  revokeWorkletModuleUrl,
} from './pcm-worklet';

const createObjectUrlDescriptor = Object.getOwnPropertyDescriptor(URL, 'createObjectURL');
const revokeObjectUrlDescriptor = Object.getOwnPropertyDescriptor(URL, 'revokeObjectURL');

beforeEach(() => {
  Object.defineProperty(URL, 'createObjectURL', {
    configurable: true,
    writable: true,
    value: vi.fn(() => 'blob:worklet'),
  });
  Object.defineProperty(URL, 'revokeObjectURL', {
    configurable: true,
    writable: true,
    value: vi.fn(),
  });
});

afterEach(() => {
  vi.clearAllMocks();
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

describe('voice capture worklet module', () => {
  it('registers the capture processor under the shared name', () => {
    expect(VOICE_CAPTURE_WORKLET_SOURCE).toContain('class VoiceCaptureProcessor');
    expect(VOICE_CAPTURE_WORKLET_SOURCE).toContain('registerProcessor');
    expect(VOICE_CAPTURE_WORKLET_SOURCE).toContain(JSON.stringify(VOICE_CAPTURE_WORKLET_NAME));
  });

  it('aggregates ~20 ms of capture frames before one transfer with a 1024-frame fallback', () => {
    expect(VOICE_CAPTURE_WORKLET_SOURCE).toContain('sampleRate * 0.02');
    expect(VOICE_CAPTURE_WORKLET_SOURCE).toContain('1024');
    // The worklet accumulates blocks and transfers one buffer when full.
    expect(VOICE_CAPTURE_WORKLET_SOURCE).toContain('VOICE_CAPTURE_CHUNK_FRAMES');
    expect(VOICE_CAPTURE_WORKLET_SOURCE.match(/postMessage/g)).toHaveLength(1);
  });

  it('creates a Blob URL and revokes it when done', () => {
    const url = createCaptureWorkletModuleUrl();
    expect(url).toBe('blob:worklet');
    expect(URL.createObjectURL).toHaveBeenCalledTimes(1);
    const blob = (URL.createObjectURL as unknown as ReturnType<typeof vi.fn>).mock.calls[0]![0];
    expect(blob).toBeInstanceOf(Blob);
    revokeWorkletModuleUrl(url);
    expect(URL.revokeObjectURL).toHaveBeenCalledWith('blob:worklet');
    revokeWorkletModuleUrl(null);
    expect(URL.revokeObjectURL).toHaveBeenCalledTimes(1);
  });

  it('returns null when Blob URLs are unavailable', () => {
    Object.defineProperty(URL, 'createObjectURL', { configurable: true, value: undefined });
    expect(createCaptureWorkletModuleUrl()).toBeNull();
  });
});
