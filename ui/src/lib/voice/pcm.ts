/**
 * PCM16LE conversion, linear resampling and fixed-size framing helpers.
 *
 * Capture runs at whatever AudioContext rate the browser gives us (often 44.1k
 * or 48k) and must become 16k PCM16LE 40 ms frames; playback arrives as 24k
 * PCM16LE and must become the AudioContext rate. Pure and DOM-free so the
 * streaming math is covered by vitest.
 */

/** Convert one normalized float sample to signed 16-bit PCM. */
export function floatToInt16(sample: number): number {
  const clamped = Math.max(-1, Math.min(1, sample));
  // Asymmetric scaling: negative full-scale maps to -32768, positive to 32767.
  return clamped < 0 ? Math.round(clamped * 0x8000) : Math.round(clamped * 0x7fff);
}

/** Encode mono Float32 samples (-1..1) as a little-endian PCM16 buffer. */
export function encodePcm16(samples: Float32Array): ArrayBuffer {
  const buffer = new ArrayBuffer(samples.length * 2);
  const view = new DataView(buffer);
  for (let i = 0; i < samples.length; i++) {
    view.setInt16(i * 2, floatToInt16(samples[i] ?? 0), true);
  }
  return buffer;
}

/** Decode a little-endian PCM16 byte payload into mono Float32 samples. */
export function decodePcm16(bytes: ArrayBuffer | ArrayBufferView): Float32Array {
  let view: DataView;
  if (bytes instanceof ArrayBuffer) {
    view = new DataView(bytes);
  } else {
    view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  }
  const count = Math.floor(view.byteLength / 2);
  const samples = new Float32Array(count);
  for (let i = 0; i < count; i++) {
    samples[i] = view.getInt16(i * 2, true) / 0x8000;
  }
  return samples;
}

/** Normalize an ArrayBuffer or ArrayBufferView to a Uint8Array over its bytes. */
function asUint8(bytes: ArrayBuffer | ArrayBufferView): Uint8Array {
  if (bytes instanceof ArrayBuffer) return new Uint8Array(bytes);
  return new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength);
}

/**
 * Stateful PCM16LE stream decoder for the binary WebSocket channel.
 *
 * WebSocket messages preserve message boundaries, but the gateway forwards
 * arbitrary-sized chunks from the upstream HTTP/TTS reader: one 2-byte PCM
 * sample can be split across two binary messages. Decoding each message with
 * the stateless {@link decodePcm16} would drop the orphan trailing byte and
 * shift every later sample in that message by one byte, producing a loud
 * garbage/crackle burst until the next sample-aligned frame. This carries the
 * orphan byte across messages so the decoded stream stays aligned — matching
 * the concatenated/recorded WAV.
 */
export class Pcm16StreamDecoder {
  private leftover: Uint8Array | null = null;

  push(bytes: ArrayBuffer | ArrayBufferView): Float32Array {
    const incoming = asUint8(bytes);
    let data: Uint8Array;
    if (this.leftover && this.leftover.length > 0) {
      const joined = new Uint8Array(this.leftover.length + incoming.length);
      joined.set(this.leftover, 0);
      joined.set(incoming, this.leftover.length);
      this.leftover = null;
      data = joined;
    } else {
      data = incoming;
    }

    // PCM16 is two bytes per sample; retain any odd trailing byte for the
    // next message. slice() copies because the incoming view may be detached.
    if ((data.length & 1) === 1) {
      this.leftover = data.slice(data.length - 1);
      data = data.subarray(0, data.length - 1);
    }

    if (data.length === 0) return new Float32Array(0);
    return decodePcm16(data);
  }

  reset(): void {
    this.leftover = null;
  }
}

/**
 * Resample a complete mono Float32 clip with linear interpolation. Used for
 * playback chunks (24k → AudioContext rate), where each PCM frame is an
 * independent clip and no cross-chunk phase is needed.
 */
export function resampleLinear(
  input: Float32Array,
  inputRate: number,
  outputRate: number,
): Float32Array {
  if (inputRate <= 0 || outputRate <= 0) {
    throw new RangeError('sample rates must be positive');
  }
  if (input.length === 0) return new Float32Array(0);
  if (inputRate === outputRate) return input.slice();

  const outputLength = Math.max(1, Math.floor((input.length * outputRate) / inputRate));
  const ratio = inputRate / outputRate;
  const output = new Float32Array(outputLength);
  const lastIndex = input.length - 1;

  for (let i = 0; i < outputLength; i++) {
    const position = Math.min(lastIndex, i * ratio);
    const index = Math.floor(position);
    const fraction = position - index;
    const current = input[index] ?? 0;
    const next = input[Math.min(lastIndex, index + 1)] ?? current;
    output[i] = current + (next - current) * fraction;
  }
  return output;
}

/**
 * Stateful resampler for microphone blocks. Carries the interpolation phase
 * and the last input sample across blocks so block boundaries stay seamless.
 */
export class StreamingResampler {
  private readonly ratio: number;
  private buffer: number[] = [];
  private phase = 0;

  constructor(
    private readonly inputRate: number,
    private readonly outputRate: number,
  ) {
    if (inputRate <= 0 || outputRate <= 0) {
      throw new RangeError('sample rates must be positive');
    }
    this.ratio = inputRate / outputRate;
  }

  push(input: Float32Array): Float32Array {
    if (input.length === 0) return new Float32Array(0);
    if (this.inputRate === this.outputRate) return input.slice();

    for (let i = 0; i < input.length; i++) {
      this.buffer.push(input[i] ?? 0);
    }

    const output: number[] = [];
    // Need both neighbours for interpolation, so stop one short of the end.
    while (this.phase + 1 < this.buffer.length) {
      const index = Math.floor(this.phase);
      const fraction = this.phase - index;
      const current = this.buffer[index] ?? 0;
      const next = this.buffer[index + 1] ?? current;
      output.push(current + (next - current) * fraction);
      this.phase += this.ratio;
    }

    // Keep the last consumed sample as the left neighbour of the next block.
    const keepFrom = Math.min(
      Math.max(0, Math.floor(this.phase)),
      Math.max(0, this.buffer.length - 1),
    );
    if (keepFrom > 0) {
      this.buffer.splice(0, keepFrom);
      this.phase -= keepFrom;
    }
    return Float32Array.from(output);
  }

  reset(): void {
    this.buffer = [];
    this.phase = 0;
  }
}

/**
 * Accumulate resampled 16k samples and emit fixed PCM16LE frames (40 ms by
 * default) for the binary WebSocket channel.
 */
export class PcmFrameAssembler {
  private readonly pending: number[] = [];

  constructor(private readonly frameSamples: number = 640) {
    if (frameSamples <= 0) throw new RangeError('frameSamples must be positive');
  }

  push(samples: Float32Array): ArrayBuffer[] {
    for (let i = 0; i < samples.length; i++) {
      this.pending.push(samples[i] ?? 0);
    }
    const frames: ArrayBuffer[] = [];
    while (this.pending.length >= this.frameSamples) {
      const frame = Float32Array.from(this.pending.splice(0, this.frameSamples));
      frames.push(encodePcm16(frame));
    }
    return frames;
  }

  get pendingSamples(): number {
    return this.pending.length;
  }

  reset(): void {
    this.pending.length = 0;
  }
}

/**
 * Apply a short linear fade at both ends of a clip to avoid clicks when
 * AudioBufferSourceNodes start/stop. Mutates and returns the same array.
 */
export function fadeInOut(samples: Float32Array, sampleRate: number, fadeMs = 8): Float32Array {
  const length = samples.length;
  if (length < 2 || fadeMs <= 0 || sampleRate <= 0) return samples;
  const fadeLength = Math.min(Math.floor((sampleRate * fadeMs) / 1000), Math.floor(length / 2));
  if (fadeLength <= 0) return samples;
  for (let i = 0; i < fadeLength; i++) {
    const gain = i / fadeLength;
    const tail = length - 1 - i;
    samples[i] = (samples[i] ?? 0) * gain;
    samples[tail] = (samples[tail] ?? 0) * gain;
  }
  return samples;
}

/** Apply a short fade-in only (segment start); no fade-out so streamed chunks stay seamless. */
export function fadeIn(samples: Float32Array, sampleRate: number, fadeMs = 4): Float32Array {
  const length = samples.length;
  if (length < 2 || fadeMs <= 0 || sampleRate <= 0) return samples;
  const fadeLength = Math.min(Math.floor((sampleRate * fadeMs) / 1000), length);
  if (fadeLength <= 0) return samples;
  for (let i = 0; i < fadeLength; i++) {
    samples[i] = (samples[i] ?? 0) * (i / fadeLength);
  }
  return samples;
}
