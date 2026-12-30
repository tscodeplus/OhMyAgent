import { describe, expect, it, vi } from 'vitest';
import { evaluateVoiceprintGate } from '../../src/voice/voiceprint/index.js';
import type { VoiceprintJson } from '../../src/voice/voiceprint/index.js';

const fakeAlkove = vi.hoisted(() => {
  function classify(samples: Float32Array): string {
    let sum = 0;
    let crossings = 0;
    for (let i = 0; i < samples.length; i++) {
      const v = samples[i]!;
      sum += v * v;
      if (i > 0 && v >= 0 !== samples[i - 1]! >= 0) crossings++;
    }
    const rms = Math.sqrt(sum / Math.max(1, samples.length));
    const crossingRate = crossings / Math.max(1, samples.length);
    if (rms < 0.002) return 'silence';
    // Unvoiced noise stays whisper-like at any microphone gain.
    if (crossingRate > 0.25 || rms < 0.035) return 'whisper';
    return crossingRate > 0.03 ? 'normal-owner' : 'interloper';
  }
  const mod = {
    Voiceprint: { fromJSON: (json: unknown) => json },
    Timbre: {
      async create() {
        return {
          async embed(samples: Float32Array) {
            return { toJSON: () => ({}), kind: classify(samples) };
          },
          verify(
            enrolled: { model?: string },
            heard: { kind?: string },
            opts?: { level?: string },
          ) {
            if (enrolled.model === 'normal-both-timbre') {
              return { same: true, score: 0.7 };
            }
            if (enrolled.model === 'normal-timbre') {
              return heard.kind === 'normal-owner'
                ? { same: true, score: 0.9 }
                : { same: false, score: 0.2 };
            }
            // Quiet-window fallback cases: balanced fails, lenient accepts.
            if (enrolled.model === 'lenient-only') {
              return opts?.level === 'lenient' && heard.kind === 'whisper'
                ? { same: true, score: 0.35 }
                : { same: false, score: 0.3 };
            }
            if (enrolled.model === 'normal-lenient') {
              return opts?.level === 'lenient' &&
                (heard.kind === 'whisper' || heard.kind === 'normal-owner')
                ? { same: true, score: 0.36 }
                : { same: false, score: 0.3 };
            }
            if (enrolled.model === 'never') return { same: false, score: 0.1 };
            return heard.kind === 'whisper'
              ? { same: true, score: 0.8 }
              : { same: false, score: 0.1 };
          },
        };
      },
    },
  };
  return { mod };
});

vi.mock('../../src/voice/isolation/alkove.js', () => ({
  loadAlkove: async () => fakeAlkove.mod,
}));

const SR = 16000;
function print(model: string): VoiceprintJson {
  return {
    alkove: 'voiceprint',
    model,
    source: 'raw',
    centers: [{ embedding: [0.1, 0.2], id: [0.3], seconds: 1 }],
  };
}
function tone(seconds: number, hz: number, amplitude: number): Buffer {
  const n = Math.round(seconds * SR);
  const pcm = Buffer.alloc(n * 2);
  for (let i = 0; i < n; i++) {
    pcm.writeInt16LE(Math.round(Math.sin((2 * Math.PI * hz * i) / SR) * amplitude * 32767), i * 2);
  }
  return pcm;
}
function whisperNoise(seconds: number, amplitude = 0.02): Buffer {
  const n = Math.round(seconds * SR);
  const pcm = Buffer.alloc(n * 2);
  let seed = 42;
  for (let i = 0; i < n; i++) {
    seed = (seed * 1103515245 + 12345) & 0x7fffffff;
    const value = ((seed / 0x7fffffff) * 2 - 1) * amplitude;
    pcm.writeInt16LE(Math.round(value * 32767), i * 2);
  }
  return pcm;
}

describe('evaluateVoiceprintGate with a separate whisper print', () => {
  it('keeps whisper and owner windows while cutting an interloper normal window', async () => {
    const pcm = Buffer.concat([
      whisperNoise(1),
      tone(1, 120, 0.1), // quiet? no: loud interloper normal speech
      tone(1, 400, 0.1),
    ]);
    const normal = print('normal-timbre');
    const whisper = print('whisper-timbre');

    const without = await evaluateVoiceprintGate(normal, pcm, SR, {});
    expect(without.same).toBe(true);
    expect(without.partial).toBe(true);
    expect(without.keepPcm16le?.length).toBe(SR * 2);

    const withWhisper = await evaluateVoiceprintGate(normal, pcm, SR, { whisperPrint: whisper });
    expect(withWhisper.same).toBe(true);
    expect(withWhisper.partial).toBe(true);
    expect(withWhisper.keepPcm16le?.length).toBe(SR * 4);
    expect(withWhisper.windows?.map((w) => w.same)).toEqual([true, false, true]);
    expect(withWhisper.windows?.[0]?.print).toBe('whisper');
    expect(withWhisper.windows?.[2]?.print).toBe('normal');
  });

  it('cuts a loud interloper that matches neither print', async () => {
    const pcm = Buffer.concat([tone(1, 120, 0.1), whisperNoise(1)]);
    const withWhisper = await evaluateVoiceprintGate(print('normal-timbre'), pcm, SR, {
      whisperPrint: print('whisper-timbre'),
    });
    expect(withWhisper.same).toBe(true);
    expect(withWhisper.partial).toBe(true);
    expect(withWhisper.windows?.map((w) => w.same)).toEqual([false, true]);
  });

  it('verifies loud high-gain owner whispers against the whisper print', async () => {
    // ~ -20 dBFS: far above the old fixed -26 dBFS whisper ceiling.
    const withWhisper = await evaluateVoiceprintGate(
      print('normal-timbre'),
      whisperNoise(1, 0.2),
      SR,
      { whisperPrint: print('whisper-timbre') },
    );
    expect(withWhisper.same).toBe(true);
    expect(withWhisper.partial).toBeUndefined();
    expect(withWhisper.windows?.[0]?.print).toBe('whisper');
  });

  it('ignores silent windows so a trailing pause does not reject or cut speech', async () => {
    const pcm = Buffer.concat([whisperNoise(1, 0.2), Buffer.alloc(SR * 2 * 1)]);
    const withWhisper = await evaluateVoiceprintGate(print('normal-timbre'), pcm, SR, {
      whisperPrint: print('whisper-timbre'),
    });
    expect(withWhisper.same).toBe(true);
    expect(withWhisper.partial).toBeUndefined();
    expect(withWhisper.keepPcm16le).toBeUndefined();
    expect(withWhisper.windows?.map((w) => w.same)).toEqual([true, true]);
  });

  it('prioritizes the whisper print for quiet windows', async () => {
    const withWhisper = await evaluateVoiceprintGate(
      print('normal-both-timbre'),
      whisperNoise(1),
      SR,
      {
        whisperPrint: print('whisper-timbre'),
      },
    );
    expect(withWhisper.same).toBe(true);
    expect(withWhisper.windows?.[0]?.print).toBe('whisper');
  });

  it('accepts a pure whisper as one trimmed clip instead of cutting internal silence', async () => {
    const pcm = Buffer.concat([
      whisperNoise(1, 0.02),
      Buffer.alloc(SR * 2 * 1), // 1 s pause inside the phrase
      whisperNoise(1, 0.02),
    ]);
    const withWhisper = await evaluateVoiceprintGate(print('normal-timbre'), pcm, SR, {
      whisperPrint: print('whisper-timbre'),
      whisperUtterance: true,
    });
    expect(withWhisper.same).toBe(true);
    expect(withWhisper.partial).toBeUndefined();
    expect(withWhisper.windows).toHaveLength(1);
    expect(withWhisper.windows?.[0]?.print).toBe('whisper');
  });

  it('rejects a pure whisper when the whisper print fails instead of using the normal print', async () => {
    const withWhisper = await evaluateVoiceprintGate(
      print('normal-timbre'),
      tone(1, 400, 0.1), // normal print would accept this, whisper print does not
      SR,
      { whisperPrint: print('whisper-timbre'), whisperUtterance: true },
    );
    expect(withWhisper.same).toBe(false);
    expect(withWhisper.partial).toBeUndefined();
    expect(withWhisper.windows?.[0]?.same).toBe(false);
  });

  it('relaxes quiet headset-like windows to the lenient threshold', async () => {
    const quiet = await evaluateVoiceprintGate(
      print('normal-timbre'),
      whisperNoise(1, 0.02), // ~ -39 dBFS: Bluetooth/ANC headset whisper level
      SR,
      { whisperPrint: print('lenient-only') },
    );
    expect(quiet.same).toBe(true);
    expect(quiet.partial).toBeUndefined();
    expect(quiet.windows?.[0]?.print).toBe('whisper');

    const loud = await evaluateVoiceprintGate(print('normal-timbre'), whisperNoise(1, 0.2), SR, {
      whisperPrint: print('lenient-only'),
    });
    expect(loud.same).toBe(false);
    expect(loud.windows?.[0]?.same).toBe(false);
  });

  it('lets a quiet whisper match the normal print at the lenient threshold', async () => {
    const quiet = await evaluateVoiceprintGate(print('normal-lenient'), whisperNoise(1, 0.02), SR, {
      whisperPrint: print('never'),
    });
    expect(quiet.same).toBe(true);
    expect(quiet.windows?.[0]?.print).toBe('normal');
  });

  it('allows a quiet pure whisper to fall back to the normal print', async () => {
    const quiet = await evaluateVoiceprintGate(print('normal-lenient'), whisperNoise(1, 0.02), SR, {
      whisperPrint: print('never'),
      whisperUtterance: true,
    });
    expect(quiet.same).toBe(true);
    expect(quiet.windows?.[0]?.print).toBe('normal');

    const loud = await evaluateVoiceprintGate(print('normal-lenient'), whisperNoise(1, 0.2), SR, {
      whisperPrint: print('never'),
      whisperUtterance: true,
    });
    expect(loud.same).toBe(false);
  });
});
