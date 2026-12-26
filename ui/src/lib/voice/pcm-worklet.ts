/**
 * AudioWorklet module source for microphone capture.
 *
 * Kept as an inline JS string turned into a Blob URL at runtime: Vite's `?url`
 * import of a `.ts` asset is not guaranteed to transpile in dev, and a Blob
 * works identically in dev, production build and Tauri. The processor only
 * forwards raw Float32 channel blocks; resampling, RMS/VAD and PCM16 framing
 * run on the main thread from pure utilities.
 */

export const VOICE_CAPTURE_WORKLET_NAME = 'voice-capture-processor';

export const VOICE_CAPTURE_WORKLET_SOURCE = `
const VOICE_CAPTURE_CHUNK_FRAMES =
  typeof sampleRate === 'number' && sampleRate > 0
    ? Math.max(1, Math.round(sampleRate * 0.02))
    : 1024;

class VoiceCaptureProcessor extends AudioWorkletProcessor {
  constructor() {
    super();
    this.buffer = null;
    this.offset = 0;
  }

  process(inputs) {
    const channel = inputs[0] && inputs[0][0];
    if (!channel || channel.length === 0) return true;
    let read = 0;
    while (read < channel.length) {
      if (!this.buffer) this.buffer = new Float32Array(VOICE_CAPTURE_CHUNK_FRAMES);
      const take = Math.min(this.buffer.length - this.offset, channel.length - read);
      this.buffer.set(channel.subarray(read, read + take), this.offset);
      this.offset += take;
      read += take;
      if (this.offset >= this.buffer.length) {
        const out = this.buffer;
        this.buffer = null;
        this.offset = 0;
        this.port.postMessage(out, [out.buffer]);
      }
    }
    return true;
  }
}
registerProcessor(${JSON.stringify(VOICE_CAPTURE_WORKLET_NAME)}, VoiceCaptureProcessor);
`;

/** Create a Blob URL for `audioWorklet.addModule`; null when Blob URLs are unavailable. */
export function createCaptureWorkletModuleUrl(): string | null {
  try {
    if (
      typeof Blob === 'undefined' ||
      typeof URL === 'undefined' ||
      typeof URL.createObjectURL !== 'function'
    ) {
      return null;
    }
    const blob = new Blob([VOICE_CAPTURE_WORKLET_SOURCE], {
      type: 'application/javascript',
    });
    return URL.createObjectURL(blob);
  } catch {
    return null;
  }
}

export function revokeWorkletModuleUrl(url: string | null): void {
  if (!url) return;
  try {
    if (typeof URL !== 'undefined' && typeof URL.revokeObjectURL === 'function') {
      URL.revokeObjectURL(url);
    }
  } catch {
    /* best effort */
  }
}
