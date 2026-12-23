/**
 * Replay evaluation for voice VAD / target-speaker isolation.
 *
 * Usage:
 *   pnpm exec tsx scripts/eval-voice-vad.ts [--clips <wav...>] [--max-clips 3]
 *        [--backend wasm|native] [--no-ten] [--out /tmp/vad-eval.json]
 *
 * Defaults to the first few 16 kHz `*-user.wav` clips under data/voice-history.
 * It measures normal speech, attenuated (-20/-30/-40 dB) quiet speech and a
 * mixed background-human-speech case, and compares Silero v6 with TEN VAD.
 * Recordings stay local: the report contains only aggregate timing/probability
 * metrics and file basenames, never transcripts.
 */
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';
import {
  createSileroEngine,
  SileroFrameProcessor,
  VadStateMachine,
  VAD_FRAME_MS,
  VAD_FRAME_SAMPLES,
  type ServerVadOptions,
  type SileroBackend,
} from '../src/voice/vad/index.js';

interface WavClip {
  file: string;
  sampleRate: number;
  samples: Float32Array;
}

interface EngineMetrics {
  engine: string;
  backend?: string;
  frames: number;
  durationMs: number;
  speechFrames: number;
  speechRatio: number;
  meanProbability: number;
  firstSpeechMs: number | null;
  transitions: Array<{ type: string; timeMs: number; probability: number; reason?: string }>;
  avgFrameMs: number;
  rtf: number;
}

interface VariantResult {
  variant: string;
  gainDb?: number;
  silero?: EngineMetrics;
  ten?: EngineMetrics;
}

interface ClipReport {
  clip: string;
  durationMs: number;
  variants: VariantResult[];
}

function parseArgs(argv: string[]): {
  clips: string[];
  maxClips: number;
  backend?: 'wasm' | 'native';
  noTen: boolean;
  out?: string;
} {
  const args: string[] = [];
  let maxClips = 3;
  let backend: 'wasm' | 'native' | undefined;
  let noTen = false;
  let out: string | undefined;
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    if (arg === '--clips') {
      const value = argv[++i];
      if (value) args.push(value);
    } else if (arg === '--max-clips') {
      maxClips = Math.max(1, Number.parseInt(argv[++i] ?? '3', 10) || 3);
    } else if (arg === '--backend') {
      const value = argv[++i];
      if (value === 'wasm' || value === 'native') backend = value;
    } else if (arg === '--no-ten') {
      noTen = true;
    } else if (arg === '--out') {
      out = argv[++i];
    } else if (!arg.startsWith('-')) {
      args.push(arg);
    }
  }
  return {
    clips: args,
    maxClips,
    ...(backend ? { backend } : {}),
    noTen,
    ...(out ? { out } : {}),
  };
}

function findWavFiles(dir: string, acc: string[] = []): string[] {
  if (!fs.existsSync(dir)) return acc;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) findWavFiles(full, acc);
    else if (entry.name.endsWith('.wav')) acc.push(full);
  }
  return acc;
}

function readWav(file: string): WavClip {
  const buf = fs.readFileSync(file);
  if (buf.toString('ascii', 0, 4) !== 'RIFF' || buf.toString('ascii', 8, 12) !== 'WAVE') {
    throw new Error(`not a RIFF/WAVE file: ${file}`);
  }
  let offset = 12;
  let format = 1;
  let channels = 1;
  let sampleRate = 16000;
  let bits = 16;
  let data: Buffer | undefined;
  while (offset + 8 <= buf.length) {
    const id = buf.toString('ascii', offset, offset + 4);
    const size = buf.readUInt32LE(offset + 4);
    const start = offset + 8;
    if (id === 'fmt ') {
      format = buf.readUInt16LE(start);
      channels = buf.readUInt16LE(start + 2);
      sampleRate = buf.readUInt32LE(start + 4);
      bits = buf.readUInt16LE(start + 14);
    } else if (id === 'data') {
      data = buf.subarray(start, Math.min(buf.length, start + size));
      break;
    }
    offset = start + size + (size % 2);
  }
  if (!data) throw new Error(`WAV has no data chunk: ${file}`);
  if (format !== 1 || bits !== 16) throw new Error(`only PCM16 WAV supported: ${file}`);
  const frames = Math.floor(data.length / 2 / Math.max(1, channels));
  const mono = new Float32Array(frames);
  for (let i = 0; i < frames; i++) {
    let sum = 0;
    for (let ch = 0; ch < channels; ch++) {
      sum += data.readInt16LE((i * channels + ch) * 2) / 32768;
    }
    mono[i] = sum / channels;
  }
  if (sampleRate === 16000) return { file, sampleRate, samples: mono };
  // Linear resample to 16 kHz for evaluation.
  const ratio = 16000 / sampleRate;
  const out = new Float32Array(Math.max(1, Math.round(mono.length * ratio)));
  for (let i = 0; i < out.length; i++) {
    const src = i / ratio;
    const lo = Math.floor(src);
    const hi = Math.min(mono.length - 1, lo + 1);
    const frac = src - lo;
    out[i] = (mono[lo] ?? 0) * (1 - frac) + (mono[hi] ?? 0) * frac;
  }
  return { file, sampleRate: 16000, samples: out };
}

function floatToPcm16(samples: Float32Array): Buffer {
  const out = Buffer.allocUnsafe(samples.length * 2);
  for (let i = 0; i < samples.length; i++) {
    const value = Math.max(-1, Math.min(1, samples[i] ?? 0));
    out.writeInt16LE(Math.round(value * 32767), i * 2);
  }
  return out;
}

function pcm16ToFloat(samples: Float32Array): Float32Array {
  const out = new Float32Array(samples.length);
  for (let i = 0; i < samples.length; i++) {
    const clamped = Math.max(-1, Math.min(1, samples[i] ?? 0));
    out[i] = Math.round(clamped * 32768) / 32768;
  }
  return out;
}

function attenuate(samples: Float32Array, gainDb: number): Float32Array {
  const gain = 10 ** (gainDb / 20);
  return pcm16ToFloat(Float32Array.from(samples, (s) => s * gain));
}

function rms(samples: Float32Array): number {
  let sum = 0;
  for (let i = 0; i < samples.length; i++) sum += samples[i]! * samples[i]!;
  return Math.sqrt(sum / Math.max(1, samples.length));
}

function normalizeRms(samples: Float32Array, targetRms: number): Float32Array {
  const current = rms(samples);
  if (current <= 1e-7) return samples.slice();
  const gain = targetRms / current;
  return Float32Array.from(samples, (s) => Math.max(-1, Math.min(1, s * gain)));
}

function mixBackground(target: Float32Array, background: Float32Array): Float32Array {
  const targetRms = Math.max(0.005, rms(target));
  const bg = normalizeRms(background, targetRms * 0.8);
  const out = new Float32Array(target.length);
  for (let i = 0; i < target.length; i++) {
    out[i] = Math.max(-1, Math.min(1, (target[i] ?? 0) + (bg[i % Math.max(1, bg.length)] ?? 0)));
  }
  return out;
}

const SILERO_OPTIONS: ServerVadOptions = {
  provider: 'silero',
  model: 'silero_vad_v6.onnx',
  threshold: 0.5,
  exitThreshold: 0.35,
  minSpeechMs: 120,
  endpointSilenceMs: 300,
  prerollMs: 320,
  bargeInThreshold: 0.65,
  bargeInMinSpeechMs: 350,
  maxSpeechMs: 60000,
};

// ---------------------------------------------------------------------------
// TEN VAD (WASM) loaded directly in Node so we can compare on the same clips.
// ---------------------------------------------------------------------------

interface TenModule {
  HEAP16: Int16Array;
  HEAP32: Int32Array;
  HEAPF32: Float32Array;
  _malloc(size: number): number;
  _free(ptr: number): void;
  _ten_vad_create(handlePtr: number, hopSize: number, threshold: number): number;
  _ten_vad_process(
    handle: number,
    audioPtr: number,
    hopSize: number,
    probPtr: number,
    flagPtr: number,
  ): number;
  _ten_vad_destroy(handlePtr: number): number;
}

async function loadTenModule(): Promise<TenModule> {
  const require = createRequire(import.meta.url);
  const pkgDir = path.dirname(require.resolve('ten-vad-lib/package.json'));
  const wasmJs = path.join(pkgDir, 'wasm', 'ten_vad.js');
  const wasmBin = fs.readFileSync(path.join(pkgDir, 'wasm', 'ten_vad.wasm'));
  const previousWindow = (globalThis as { window?: unknown }).window;
  (globalThis as { window?: unknown }).window = globalThis;
  try {
    const imported = (await import(`${pathToFileURL(wasmJs).href}?eval=${Date.now()}`)) as {
      default: (opts: Record<string, unknown>) => Promise<TenModule>;
    };
    const module = await imported.default({
      wasmBinary: wasmBin,
      locateFile: (file: string) => path.join(pkgDir, 'wasm', file),
    });
    return module;
  } finally {
    if (previousWindow === undefined) delete (globalThis as { window?: unknown }).window;
    else (globalThis as { window?: unknown }).window = previousWindow;
  }
}

interface TenInstance {
  process(frame: Int16Array): { probability: number; isVoice: boolean };
  destroy(): void;
}

function createTenInstance(module: TenModule, hopSize = 256, threshold = 0.5): TenInstance {
  const handlePtr = module._malloc(4);
  const createResult = module._ten_vad_create(handlePtr, hopSize, threshold);
  if (createResult !== 0) throw new Error(`TEN VAD create failed: ${createResult}`);
  const handle = module.HEAP32[handlePtr >> 2]!;
  return {
    process(frame: Int16Array) {
      const audioPtr = module._malloc(hopSize * 2);
      const probPtr = module._malloc(4);
      const flagPtr = module._malloc(4);
      try {
        module.HEAP16.set(frame, audioPtr / 2);
        const result = module._ten_vad_process(handle, audioPtr, hopSize, probPtr, flagPtr);
        if (result !== 0) throw new Error(`TEN VAD process failed: ${result}`);
        const probability = module.HEAPF32[probPtr >> 2] ?? 0;
        const flag = module.HEAP32[flagPtr >> 2] ?? 0;
        return { probability, isVoice: flag === 1 };
      } finally {
        module._free(audioPtr);
        module._free(probPtr);
        module._free(flagPtr);
      }
    },
    destroy() {
      try {
        module._ten_vad_destroy(handlePtr);
      } finally {
        module._free(handlePtr);
      }
    },
  };
}

async function evaluateSilero(
  samples: Float32Array,
  enginePromise: Promise<Awaited<ReturnType<typeof createSileroEngine>>>,
): Promise<EngineMetrics> {
  const engine = await enginePromise;
  const processor = new SileroFrameProcessor(engine);
  const detector = new VadStateMachine(SILERO_OPTIONS);
  const pcm = floatToPcm16(samples);
  const probabilities: number[] = [];
  const started = performance.now();
  for (let offset = 0; offset < pcm.length; offset += 1280) {
    probabilities.push(...(await processor.pushPcm(pcm.subarray(offset, offset + 1280))));
  }
  // Flush the evaluation signal with 1s silence so transitions close cleanly
  // and onset/end latency can be compared across engines.
  const silence = Buffer.alloc(32000);
  for (let offset = 0; offset < silence.length; offset += 1280) {
    probabilities.push(...(await processor.pushPcm(silence.subarray(offset, offset + 1280))));
  }
  const elapsed = performance.now() - started;
  const transitions = [];
  for (const probability of probabilities) {
    transitions.push(...detector.process(probability, VAD_FRAME_MS));
  }
  const speechFrames = probabilities.filter((p) => p >= SILERO_OPTIONS.threshold).length;
  const first = transitions.find((t) => t.type === 'speech.start');
  const avgFrameMs = probabilities.length ? elapsed / probabilities.length : 0;
  const durationMs = (samples.length / 16000) * 1000;
  return {
    engine: 'silero_v6',
    backend: engine.backend,
    frames: probabilities.length,
    durationMs: Math.round(durationMs),
    speechFrames,
    speechRatio: probabilities.length ? speechFrames / probabilities.length : 0,
    meanProbability: probabilities.length
      ? probabilities.reduce((sum, p) => sum + p, 0) / probabilities.length
      : 0,
    firstSpeechMs: first ? Math.round(first.timeMs) : null,
    transitions,
    avgFrameMs,
    rtf: durationMs > 0 ? elapsed / durationMs : 0,
  };
}

function evaluateTen(module: TenModule, samples: Float32Array): EngineMetrics {
  const hop = 256;
  const pcm = floatToPcm16(samples);
  const silence = Buffer.alloc(32000);
  const all = Buffer.concat([pcm, silence]);
  const int16 = new Int16Array(Math.floor(all.length / 2));
  for (let i = 0; i < int16.length; i++) int16[i] = all.readInt16LE(i * 2);
  const voc = createTenInstance(module, hop, 0.5);
  const probabilities: number[] = [];
  const transitions: EngineMetrics['transitions'] = [];
  let inSpeech = false;
  const started = performance.now();
  try {
    for (let offset = 0; offset + hop <= int16.length; offset += hop) {
      const frame = int16.subarray(offset, offset + hop);
      const result = voc.process(frame);
      probabilities.push(result.probability);
      const timeMs = ((offset + hop) / 16000) * 1000;
      if (!inSpeech && result.isVoice) {
        inSpeech = true;
        transitions.push({
          type: 'speech.start',
          timeMs: Math.round(timeMs),
          probability: result.probability,
        });
      } else if (inSpeech && !result.isVoice) {
        inSpeech = false;
        transitions.push({
          type: 'speech.end',
          timeMs: Math.round(timeMs),
          probability: result.probability,
        });
      }
    }
  } finally {
    voc.destroy();
  }
  const elapsed = performance.now() - started;
  const speechFrames = probabilities.filter((p) => p >= 0.5).length;
  const first = transitions.find((t) => t.type === 'speech.start');
  const durationMs = (samples.length / 16000) * 1000;
  return {
    engine: 'ten_vad',
    frames: probabilities.length,
    durationMs: Math.round(durationMs),
    speechFrames,
    speechRatio: probabilities.length ? speechFrames / probabilities.length : 0,
    meanProbability: probabilities.length
      ? probabilities.reduce((sum, p) => sum + p, 0) / probabilities.length
      : 0,
    firstSpeechMs: first ? Math.round(first.timeMs) : null,
    transitions,
    avgFrameMs: probabilities.length ? elapsed / probabilities.length : 0,
    rtf: durationMs > 0 ? elapsed / durationMs : 0,
  };
}

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2));
  let files = args.clips.flatMap((entry) => {
    try {
      return fs.statSync(entry).isDirectory() ? findWavFiles(entry) : [entry];
    } catch {
      return [];
    }
  });
  if (files.length === 0) {
    files = findWavFiles(path.resolve(process.cwd(), 'data', 'voice-history')).filter((f) =>
      /-user\.wav$/i.test(f),
    );
  }
  files = files.slice(0, args.maxClips);
  if (files.length === 0) {
    throw new Error('No WAV clips found; pass --clips <file-or-dir>');
  }
  const clips = files.map(readWav);
  const enginePromise = createSileroEngine({
    modelPath: path.resolve(process.cwd(), 'assets', 'voice', 'silero_vad_v6.onnx'),
    ...(args.backend ? { forceBackend: args.backend } : {}),
  });
  const tenModule = args.noTen ? undefined : await loadTenModule();
  const reports: ClipReport[] = [];
  let backgroundIndex = 0;
  for (const clip of clips) {
    const background =
      clips[(backgroundIndex + 1) % Math.max(1, clips.length)]?.samples ?? clip.samples;
    backgroundIndex++;
    const durationMs = (clip.samples.length / 16000) * 1000;
    const variants: VariantResult[] = [];
    const addVariant = async (variant: string, samples: Float32Array, gainDb?: number) => {
      const result: VariantResult = {
        variant,
        ...(gainDb !== undefined ? { gainDb } : {}),
      };
      result.silero = await evaluateSilero(samples, enginePromise);
      if (tenModule) result.ten = evaluateTen(tenModule, samples);
      variants.push(result);
    };
    await addVariant('normal', pcm16ToFloat(clip.samples));
    for (const db of [-20, -30, -40]) {
      await addVariant(`quiet_${Math.abs(db)}db`, attenuate(clip.samples, db), db);
    }
    await addVariant('background_human', mixBackground(pcm16ToFloat(clip.samples), background));
    reports.push({ clip: path.basename(clip.file), durationMs: Math.round(durationMs), variants });
  }
  const report = {
    generatedAt: new Date().toISOString(),
    platform: process.platform,
    arch: process.arch,
    node: process.version,
    sileroBackend: (await enginePromise).backend as SileroBackend,
    options: SILERO_OPTIONS,
    reports,
  };
  const serialized = JSON.stringify(report, null, 2);
  if (args.out) {
    fs.writeFileSync(args.out, serialized + '\n', 'utf8');
    console.log(`wrote ${args.out}`);
  } else {
    console.log(serialized);
  }
  // Compact table for terminal/log capture.
  for (const reportItem of reports) {
    console.log(`\n${reportItem.clip} (${reportItem.durationMs} ms)`);
    for (const v of reportItem.variants) {
      const s = v.silero;
      const t = v.ten;
      console.log(
        `  ${v.variant.padEnd(16)} silero ratio=${s?.speechRatio.toFixed(3)} mean=${s?.meanProbability.toFixed(3)} first=${s?.firstSpeechMs} avg=${s?.avgFrameMs.toFixed(2)}ms` +
          (t
            ? ` | ten ratio=${t.speechRatio.toFixed(3)} mean=${t.meanProbability.toFixed(3)} first=${t.firstSpeechMs} avg=${t.avgFrameMs.toFixed(2)}ms`
            : ''),
      );
    }
  }
}

main().catch((err) => {
  console.error(err instanceof Error ? err.stack || err.message : String(err));
  process.exitCode = 1;
});
