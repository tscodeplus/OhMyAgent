import { describe, expect, it } from 'vitest';
import {
  Pcm16StreamDecoder,
  PcmFrameAssembler,
  StreamingResampler,
  decodePcm16,
  encodePcm16,
  fadeIn,
  fadeInOut,
  floatToInt16,
  resampleLinear,
} from './pcm';

describe('PCM16 conversion', () => {
  it('clamps float samples into the signed 16-bit range', () => {
    expect(floatToInt16(-2)).toBe(-32768);
    expect(floatToInt16(2)).toBe(32767);
    expect(floatToInt16(-1)).toBe(-32768);
    expect(floatToInt16(1)).toBe(32767);
    expect(floatToInt16(0)).toBe(0);
  });

  it('encodes little-endian PCM16 and decodes it back', () => {
    const encoded = encodePcm16(Float32Array.from([0.5, -0.5, 0]));
    expect(encoded.byteLength).toBe(6);
    const view = new DataView(encoded);
    expect(view.getInt16(0, true)).toBe(Math.round(0.5 * 0x7fff));
    expect(view.getInt16(2, true)).toBe(Math.round(-0.5 * 0x8000));

    const decoded = decodePcm16(encoded);
    expect(Array.from(decoded).map((v) => Math.round(v * 1000) / 1000)).toEqual([0.5, -0.5, 0]);
  });

  it('ignores an odd trailing byte when decoding', () => {
    const decoded = decodePcm16(new Uint8Array([0x00, 0x40, 0xff]));
    expect(decoded).toHaveLength(1);
    expect(decoded[0]).toBeCloseTo(0.5, 3);
  });
});

describe('resampling', () => {
  it('returns a copy at equal rates and handles empty input', () => {
    const input = Float32Array.from([0.1, 0.2]);
    const out = resampleLinear(input, 24000, 24000);
    expect(out).not.toBe(input);
    expect(Array.from(out)).toEqual(Array.from(input));
    expect(resampleLinear(new Float32Array(0), 24000, 48000)).toHaveLength(0);
  });

  it('upsamples 24k to 48k and preserves the ramp values', () => {
    const input = Float32Array.from([0, 1, 2, 3]);
    const out = resampleLinear(input, 24000, 48000);
    expect(out).toHaveLength(8);
    expect(out[0]).toBeCloseTo(0);
    expect(out[2]).toBeCloseTo(1);
    expect(out[4]).toBeCloseTo(2);
    expect(out[6]).toBeCloseTo(3);
    expect(out[7]).toBeCloseTo(3); // clamped at the last input sample
  });

  it('downsamples 48k to 16k to a third of the samples', () => {
    const input = new Float32Array(4800);
    for (let i = 0; i < input.length; i++) input[i] = i / input.length;
    const out = resampleLinear(input, 48000, 16000);
    expect(out).toHaveLength(1600);
    expect(out[0]).toBeCloseTo(0);
    expect(out[1]).toBeCloseTo(3 / 4800, 6);
  });

  it('streams the same ramp across block boundaries as a single clip', () => {
    const input = new Float32Array(4800);
    for (let i = 0; i < input.length; i++) input[i] = i / 4800;
    const expected = resampleLinear(input, 48000, 16000);

    const resampler = new StreamingResampler(48000, 16000);
    const chunks: number[] = [];
    for (let offset = 0; offset < input.length; offset += 128) {
      const block = input.subarray(offset, Math.min(input.length, offset + 128));
      const out = resampler.push(block);
      for (const sample of out) chunks.push(sample);
    }
    expect(chunks).toHaveLength(expected.length);
    for (let i = 0; i < expected.length; i++) {
      expect(chunks[i]).toBeCloseTo(expected[i] ?? 0, 5);
    }
  });

  it('keeps phase continuity for non-integer downsampling (44.1k → 16k)', () => {
    const resampler = new StreamingResampler(44100, 16000);
    const totalInput = 4410; // 100 ms
    const out: number[] = [];
    for (let offset = 0; offset < totalInput; offset += 128) {
      const size = Math.min(128, totalInput - offset);
      const block = new Float32Array(size);
      for (let i = 0; i < size; i++) block[i] = Math.sin((offset + i) * 0.01);
      for (const sample of resampler.push(block)) out.push(sample);
    }
    expect(out.length).toBeGreaterThan(1590);
    expect(out.length).toBeLessThanOrEqual(1600);
  });
});

describe('PcmFrameAssembler', () => {
  it('emits 40 ms frames (640 samples / 1280 bytes) and retains the remainder', () => {
    const assembler = new PcmFrameAssembler(640);
    expect(assembler.push(new Float32Array(500))).toHaveLength(0);
    expect(assembler.pendingSamples).toBe(500);

    const first = assembler.push(new Float32Array(200));
    expect(first).toHaveLength(1);
    expect(first[0]?.byteLength).toBe(1280);
    expect(assembler.pendingSamples).toBe(60);

    const second = assembler.push(new Float32Array(1000));
    expect(second).toHaveLength(1);
    expect(assembler.pendingSamples).toBe(420);
  });

  it('preserves sample values through framing', () => {
    const assembler = new PcmFrameAssembler(4);
    const frames = assembler.push(Float32Array.from([0.25, -0.25, 0.5, -0.5]));
    expect(frames).toHaveLength(1);
    const decoded = decodePcm16(frames[0] ?? new ArrayBuffer(0));
    expect(Array.from(decoded).map((v) => Math.round(v * 100) / 100)).toEqual([
      0.25, -0.25, 0.5, -0.5,
    ]);
  });
});

describe('fadeInOut', () => {
  it('fades both ends to zero while leaving the middle intact', () => {
    const samples = new Float32Array(1000).fill(1);
    fadeInOut(samples, 48000, 8); // 384 samples fade at each end
    expect(samples[0]).toBe(0);
    expect(samples[383]).toBeLessThan(1);
    expect(samples[500]).toBe(1);
    expect(samples[999]).toBe(0);
  });

  it('caps the fade at half the clip for short buffers', () => {
    const samples = Float32Array.from([1, 1, 1]);
    fadeInOut(samples, 48000, 8);
    expect(samples[0]).toBe(0);
    expect(samples[1]).toBe(1);
    expect(samples[2]).toBe(0);
  });
});

describe('fadeIn', () => {
  it('fades only the start of a clip and leaves the tail at full amplitude', () => {
    const samples = new Float32Array(480).fill(1);
    fadeIn(samples, 48000, 4); // 192-sample fade
    expect(samples[0]).toBe(0);
    expect(samples[95]).toBeGreaterThan(0);
    expect(samples[95]).toBeLessThan(1);
    expect(samples[190]).toBeLessThan(1);
    expect(samples[192]).toBe(1);
    expect(samples[479]).toBe(1);
  });

  it('returns short or empty clips unchanged', () => {
    expect(Array.from(fadeIn(Float32Array.from([1]), 48000, 4))).toEqual([1]);
    expect(Array.from(fadeIn(new Float32Array(0), 48000, 4))).toEqual([]);
    const samples = Float32Array.from([1, 1]);
    fadeIn(samples, 48000, 0);
    expect(Array.from(samples)).toEqual([1, 1]);
  });
});

describe('Pcm16StreamDecoder', () => {
  it('decodes an even aligned stream like decodePcm16', () => {
    const pcm = encodePcm16(Float32Array.from([0.25, -0.5, 0.75, -1]));
    const dec = new Pcm16StreamDecoder();
    const out = dec.push(new Uint8Array(pcm));
    expect(out).toHaveLength(4);
    expect(out[0]).toBeCloseTo(0.25, 2);
    expect(out[1]).toBeCloseTo(-0.5, 2);
  });

  it('carries an orphan byte across odd message splits without shifting samples', () => {
    const original = Float32Array.from([0.1, -0.2, 0.3, -0.4, 0.5, -0.6, 0.7, -0.8]);
    const bytes = new Uint8Array(encodePcm16(original)); // 16 bytes
    // Split at odd boundaries (3, then 7, then 6): several messages end
    // mid-sample; the decoder must carry the orphan byte and rejoin it.
    const splits = [3, 7, 6];
    const dec = new Pcm16StreamDecoder();
    const received: number[] = [];
    let offset = 0;
    for (const len of splits) {
      const chunk = bytes.subarray(offset, offset + len);
      offset += len;
      for (const s of dec.push(chunk)) received.push(s);
    }
    expect(offset).toBe(16);
    expect(received).toHaveLength(original.length);
    for (let i = 0; i < original.length; i++) {
      expect(received[i]).toBeCloseTo(original[i] ?? 0, 2);
    }
  });

  it('holds a lone orphan until the next message completes the split sample', () => {
    const original = Float32Array.from([0.5, -0.5]); // 4 bytes: lo0 hi0 lo1 hi1
    const bytes = new Uint8Array(encodePcm16(original));
    const dec = new Pcm16StreamDecoder();
    // First message: 3 bytes = sample0 (2) + low byte of sample1.
    const first = dec.push(bytes.subarray(0, 3));
    expect(first).toHaveLength(1);
    expect(first[0]).toBeCloseTo(0.5, 2);
    // Second message: the remaining high byte of sample1; orphan rejoins it.
    const second = dec.push(bytes.subarray(3, 4));
    expect(second).toHaveLength(1);
    expect(second[0]).toBeCloseTo(-0.5, 2);
  });

  it('reset drops a held orphan so a new segment starts sample-aligned', () => {
    const original = Float32Array.from([0.5, -0.5]);
    const bytes = new Uint8Array(encodePcm16(original));
    const dec = new Pcm16StreamDecoder();
    dec.push(bytes.subarray(0, 3)); // holds the orphan low byte
    dec.reset();
    const out = dec.push(bytes.subarray(0, 2)); // fresh aligned sample
    expect(out).toHaveLength(1);
    expect(out[0]).toBeCloseTo(0.5, 2);
  });
});
