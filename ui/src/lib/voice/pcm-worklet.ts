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
class VoiceCaptureProcessor extends AudioWorkletProcessor {
  process(inputs) {
    const channel = inputs[0] && inputs[0][0];
    if (channel && channel.length > 0) {
      const copy = new Float32Array(channel);
      this.port.postMessage(copy, [copy.buffer]);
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
