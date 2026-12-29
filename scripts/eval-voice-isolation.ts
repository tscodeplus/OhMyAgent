/**
 * Replay evaluation for target-speaker isolation + the window-level voiceprint
 * gate (companion to scripts/eval-voice-vad.ts).
 *
 * Usage:
 *   pnpm exec tsx scripts/eval-voice-isolation.ts \
 *     [--owner <wav>] [--other <wav>] [--enroll <wav>]
 *     [--clips-dir data/voice-history] [--max-clips 1]
 *     [--strengths 0.5,1] [--levels balanced,strict] [--window-ms 1000]
 *     [--diarize http://127.0.0.1:8788] [--out /tmp/isolation-eval.json]
 *     [--dump /tmp/isolation-dump]
 *
 * Builds three scenarios per clip pair from local 16 kHz `*-user.wav` clips:
 *   owner-only   the owner clip alone;
 *   alternating  owner / other / owner segments back to back (truth is exact);
 *   overlap      the other speaker mixed into the owner's speech (0 dB).
 * For every strength × print variant it runs the production Alkove Focus
 * isolation session, then the window voiceprint gate on the isolated (and, for
 * reference, the raw) audio, reporting ground-truth retention/leakage.
 * Recordings stay local: the report contains aggregate metrics and window
 * verdicts only — never audio or transcripts.
 */
import fs from 'node:fs';
import path from 'node:path';
import { AlkoveIsolationProvider } from '../src/voice/isolation/index.js';
import {
  embedVoiceprintFromPcm16le,
  evaluateVoiceprintGate,
  type VoiceprintGateVerdict,
  type VoiceprintJson,
  type VoiceprintVerifyLevel,
} from '../src/voice/voiceprint/index.js';

interface WavClip {
  file: string;
  sampleRate: number;
  samples: Float32Array;
}

interface Span {
  startMs: number;
  endMs: number;
}

interface IsolationStats {
  durationMs: number;
  rtf: number;
  framesIn: number;
  framesOut: number;
  bypassedFrames: number;
  degraded: boolean;
  degradeReason?: string;
}

interface GateReport {
  verdict: 'owner' | 'other' | 'mixed';
  keptRatio: number;
  cutMs: number;
  windows: Array<{ startMs: number; endMs: number; same: boolean; score: number }>;
  meanScore: number;
  truthRetention: number | null;
  truthLeakage: number | null;
}

interface VariantReport {
  variant: string;
  strength: number;
  withPrint: boolean;
  isolation: IsolationStats;
  gate: GateReport | null;
  rawGate: GateReport | null;
}

interface ScenarioReport {
  scenario: 'owner-only' | 'alternating' | 'overlap';
  durationMs: number;
  ownerSpans: Span[];
  otherSpans: Span[];
  variants: VariantReport[];
}

interface ClipPairReport {
  owner: string;
  other: string;
  enrollSeconds: number;
  scenarios: ScenarioReport[];
}

interface EvalReport {
  generatedAt: string;
  windowMs: number;
  levels: string[];
  diarize?: string;
  pairs: ClipPairReport[];
}

// ---------------------------------------------------------------------------
// WAV helpers (same conventions as scripts/eval-voice-vad.ts)
// ---------------------------------------------------------------------------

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
  if (sampleRate === 16000) return { file, sampleRate: 16000, samples: mono };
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

function pcm16ToFloat(buffer: Buffer): Float32Array {
  const frames = Math.floor(buffer.length / 2);
  const out = new Float32Array(frames);
  for (let i = 0; i < frames; i++) out[i] = buffer.readInt16LE(i * 2) / 32768;
  return out;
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

function writeWav16k(file: string, samples: Float32Array): void {
  const pcm = floatToPcm16(samples);
  const header = Buffer.alloc(44);
  header.write('RIFF', 0);
  header.writeUInt32LE(36 + pcm.length, 4);
  header.write('WAVE', 8);
  header.write('fmt ', 12);
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20);
  header.writeUInt16LE(1, 22);
  header.writeUInt32LE(16000, 24);
  header.writeUInt32LE(16000 * 2, 28);
  header.writeUInt16LE(2, 32);
  header.writeUInt16LE(16, 34);
  header.write('data', 36);
  header.writeUInt32LE(pcm.length, 40);
  fs.writeFileSync(file, Buffer.concat([header, pcm]));
}

// ---------------------------------------------------------------------------
// Scenario construction
// ---------------------------------------------------------------------------

function sliceMs(samples: Float32Array, startMs: number, endMs: number): Float32Array {
  const sr = 16000;
  const start = Math.max(0, Math.round((startMs * sr) / 1000));
  const end = Math.min(samples.length, Math.round((endMs * sr) / 1000));
  return samples.subarray(start, end);
}

interface Scenario {
  name: ScenarioReport['scenario'];
  samples: Float32Array;
  ownerSpans: Span[];
  otherSpans: Span[];
}

function buildScenarios(owner: WavClip, other: WavClip): Scenario[] {
  const sr = 16000;
  const ownerTotalMs = Math.round((owner.samples.length / sr) * 1000);
  const otherTotalMs = Math.round((other.samples.length / sr) * 1000);
  const scenarios: Scenario[] = [];

  // owner-only: the whole owner clip.
  scenarios.push({
    name: 'owner-only',
    samples: owner.samples,
    ownerSpans: [{ startMs: 0, endMs: ownerTotalMs }],
    otherSpans: [],
  });

  // alternating: owner / other / owner, each up to 3 s.
  const segMs = 3000;
  const a1 = sliceMs(owner.samples, 0, segMs);
  const b1 = sliceMs(other.samples, 0, Math.min(segMs, otherTotalMs));
  const a2Start = Math.min(segMs, ownerTotalMs);
  const a2 = sliceMs(owner.samples, a2Start, a2Start + segMs);
  const alt = new Float32Array(a1.length + b1.length + a2.length);
  alt.set(a1, 0);
  alt.set(b1, a1.length);
  alt.set(a2, a1.length + b1.length);
  scenarios.push({
    name: 'alternating',
    samples: alt,
    ownerSpans: [
      { startMs: 0, endMs: Math.round((a1.length / sr) * 1000) },
      {
        startMs: Math.round(((a1.length + b1.length) / sr) * 1000),
        endMs: Math.round((alt.length / sr) * 1000),
      },
    ],
    otherSpans: [
      {
        startMs: Math.round((a1.length / sr) * 1000),
        endMs: Math.round(((a1.length + b1.length) / sr) * 1000),
      },
    ],
  });

  // overlap: the other speaker (level-matched) mixed into the owner's speech.
  const ownerMs = Math.min(ownerTotalMs, 8000);
  const otherSeg = sliceMs(other.samples, 0, Math.min(Math.round(ownerMs / 2), otherTotalMs));
  const mixed = new Float32Array(sliceMs(owner.samples, 0, ownerMs));
  const bg = normalizeRms(otherSeg, Math.max(0.01, rms(mixed)) * 0.9);
  const offsetSamples = Math.round(sr); // start overlapping after 1 s
  for (let i = 0; i < bg.length && offsetSamples + i < mixed.length; i++) {
    mixed[offsetSamples + i] = Math.max(
      -1,
      Math.min(1, (mixed[offsetSamples + i] ?? 0) + (bg[i] ?? 0)),
    );
  }
  scenarios.push({
    name: 'overlap',
    samples: mixed,
    ownerSpans: [{ startMs: 0, endMs: Math.round((mixed.length / sr) * 1000) }],
    otherSpans: [
      {
        startMs: Math.round((offsetSamples / sr) * 1000),
        endMs: Math.round(((offsetSamples + bg.length) / sr) * 1000),
      },
    ],
  });
  return scenarios;
}

// ---------------------------------------------------------------------------
// Isolation + gate evaluation
// ---------------------------------------------------------------------------

let warmedUp = false;

async function runIsolation(
  samples: Float32Array,
  strength: number,
  print: VoiceprintJson | undefined,
): Promise<{ pcm: Buffer; stats: IsolationStats }> {
  const provider = new AlkoveIsolationProvider();
  const chunks: Buffer[] = [];
  let bytes = 0;
  const session = await provider.createSession({
    sampleRate: 16000,
    ...(strength !== 1 ? { strength } : {}),
    ...(print ? { voiceprint: print as unknown as Record<string, unknown> } : {}),
    logger: {
      warn: (msg: string, err?: unknown) => console.log(`    [isolation warn] ${msg}`, err ?? ''),
      info: (msg: string, meta?: unknown) => console.log(`    [isolation info] ${msg}`, meta ?? ''),
      debug: (msg: string, meta?: unknown) =>
        console.log(`    [isolation debug] ${msg}`, meta ?? ''),
    },
    onAudio: (pcm) => {
      chunks.push(pcm);
      bytes += pcm.length;
    },
  });
  if (!warmedUp) {
    // First-load (native addon + models) dominates one session; run one real
    // model pass (non-quiet audio — silence would quiet-bypass without ever
    // touching the model) so measured RTF reflects steady-state inference.
    await provider.prewarm?.();
    const toneMs = 400;
    const warmSamples = 1600 * Math.round(toneMs / 100);
    const warm = Buffer.allocUnsafe(warmSamples * 2);
    for (let i = 0; i < warmSamples; i++) {
      warm.writeInt16LE(Math.round(Math.sin((2 * Math.PI * 220 * i) / 16000) * 8000), i * 2);
    }
    session.pushPcm(warm);
    await new Promise((r) => setTimeout(r, 600));
    await session.close();
    warmedUp = true;
    return runIsolation(samples, strength, print);
  }
  const t0 = Date.now();
  // The WebUI uplink uses ~32 ms packets; larger frames exceed the model's
  // ~1-frame lookahead and structurally trip the 80 ms backlog degrade.
  const frameBytes = 1024; // 32 ms of 16 kHz mono
  const input = floatToPcm16(samples);
  for (let offset = 0; offset < input.length; offset += frameBytes) {
    session.pushPcm(input.subarray(offset, Math.min(offset + frameBytes, input.length)));
    // feed at realtime pace so backlog degradation behaves like production
    const feedMs = (offset / frameBytes) * 32;
    const drift = feedMs - (Date.now() - t0);
    if (drift > 5) await new Promise((r) => setTimeout(r, Math.min(50, drift)));
  }
  await session.close();
  const durationMs = Date.now() - t0;
  const stats = session.getStats?.();
  const audioMs = Math.round((samples.length / 16000) * 1000);
  return {
    pcm: Buffer.concat(chunks, bytes),
    stats: {
      durationMs,
      rtf: Number((durationMs / Math.max(1, audioMs)).toFixed(3)),
      framesIn: stats?.framesIn ?? 0,
      framesOut: stats?.framesOut ?? 0,
      bypassedFrames: stats?.bypassedFrames ?? 0,
      degraded: stats?.degraded ?? false,
      ...(stats?.degradeReason ? { degradeReason: stats.degradeReason } : {}),
    },
  };
}

function spanOverlapMs(a: Span[], b: Span[]): number {
  let total = 0;
  for (const x of a) {
    for (const y of b) {
      const overlap = Math.min(x.endMs, y.endMs) - Math.max(x.startMs, y.startMs);
      if (overlap > 0) total += overlap;
    }
  }
  return total;
}

function spanDurationMs(spans: Span[]): number {
  return spans.reduce((sum, s) => sum + Math.max(0, s.endMs - s.startMs), 0);
}

async function evalGate(
  print: VoiceprintJson,
  pcm: Buffer,
  ownerSpans: Span[],
  otherSpans: Span[],
  opts: {
    level: VoiceprintVerifyLevel;
    windowMs: number;
    diarizeUrl?: string;
  },
): Promise<GateReport> {
  const verdict: VoiceprintGateVerdict = await evaluateVoiceprintGate(print, pcm, 16000, {
    level: opts.level,
    windowMs: opts.windowMs,
    ...(opts.diarizeUrl ? { diarize: { baseUrl: opts.diarizeUrl, timeoutMs: 5000 } } : {}),
  });
  const windows = verdict.windows ?? [];
  const keptSpans: Span[] = windows
    .filter((w) => w.same)
    .map((w) => ({ startMs: w.startMs, endMs: w.endMs }));
  const totalMs = Math.round((pcm.length / 2 / 16000) * 1000);
  const keptMs = spanDurationMs(keptSpans);
  const ownerMs = spanDurationMs(ownerSpans);
  const otherMs = spanDurationMs(otherSpans);
  let verdictKind: GateReport['verdict'];
  if (!verdict.same) verdictKind = 'other';
  else if (verdict.partial) verdictKind = 'mixed';
  else verdictKind = 'owner';
  return {
    verdict: verdictKind,
    keptRatio: totalMs > 0 ? Number((keptMs / totalMs).toFixed(3)) : 0,
    cutMs: Math.max(0, totalMs - keptMs),
    windows: windows.map((w) => ({
      startMs: w.startMs,
      endMs: w.endMs,
      same: w.same,
      score: Number(w.score.toFixed(3)),
    })),
    meanScore: windows.length
      ? Number((windows.reduce((s, w) => s + w.score, 0) / windows.length).toFixed(3))
      : Number(verdict.score.toFixed(3)),
    truthRetention:
      ownerMs > 0 ? Number((spanOverlapMs(keptSpans, ownerSpans) / ownerMs).toFixed(3)) : null,
    truthLeakage:
      otherMs > 0 ? Number((spanOverlapMs(keptSpans, otherSpans) / otherMs).toFixed(3)) : null,
  };
}

// ---------------------------------------------------------------------------
// CLI + main
// ---------------------------------------------------------------------------

function parseArgs(argv: string[]): {
  owner?: string;
  other?: string;
  enroll?: string;
  clipsDir: string;
  maxClips: number;
  strengths: number[];
  levels: VoiceprintVerifyLevel[];
  windowMs: number;
  diarize?: string;
  out?: string;
  dump?: string;
} {
  let owner: string | undefined;
  let other: string | undefined;
  let enroll: string | undefined;
  let clipsDir = 'data/voice-history';
  let maxClips = 1;
  let strengths = [0.5, 1];
  let levels: VoiceprintVerifyLevel[] = ['balanced', 'strict'];
  let windowMs = 1000;
  let diarize: string | undefined;
  let out: string | undefined;
  let dump: string | undefined;
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    if (arg === '--owner') owner = argv[++i];
    else if (arg === '--other') other = argv[++i];
    else if (arg === '--enroll') enroll = argv[++i];
    else if (arg === '--clips-dir') clipsDir = argv[++i] ?? clipsDir;
    else if (arg === '--max-clips')
      maxClips = Math.max(1, Number.parseInt(argv[++i] ?? '1', 10) || 1);
    else if (arg === '--strengths') {
      strengths = (argv[++i] ?? '0.5,1')
        .split(',')
        .map((v) => Number.parseFloat(v))
        .filter((v) => Number.isFinite(v) && v >= 0 && v <= 1);
      if (strengths.length === 0) strengths = [1];
    } else if (arg === '--levels') {
      levels = (argv[++i] ?? 'balanced')
        .split(',')
        .map((v): VoiceprintVerifyLevel | null =>
          v === 'lenient' || v === 'balanced' || v === 'strict' ? v : null,
        )
        .filter((v): v is VoiceprintVerifyLevel => v !== null);
      if (levels.length === 0) levels = ['balanced'];
    } else if (arg === '--window-ms') {
      windowMs = Math.max(0, Number.parseInt(argv[++i] ?? '1000', 10) || 0);
    } else if (arg === '--diarize') diarize = argv[++i];
    else if (arg === '--out') out = argv[++i];
    else if (arg === '--dump') dump = argv[++i];
  }
  return {
    owner,
    other,
    enroll,
    clipsDir,
    maxClips,
    strengths,
    levels,
    windowMs,
    ...(diarize ? { diarize } : {}),
    ...(out ? { out } : {}),
    ...(dump ? { dump } : {}),
  };
}

function findUserClips(dir: string): string[] {
  if (!fs.existsSync(dir)) return [];
  const out: string[] = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...findUserClips(full));
    else if (entry.name.endsWith('-user.wav')) out.push(full);
  }
  return out.sort();
}

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2));
  const clips = findUserClips(args.clipsDir);
  const ownerFile = args.owner ?? clips[0];
  const otherFile = args.other ?? clips[1];
  if (!ownerFile || !otherFile) {
    console.error(
      'need two 16 kHz PCM16 WAV clips: pass --owner/--other or record a few voice turns so data/voice-history has >=2 *-user.wav clips',
    );
    process.exit(1);
  }
  const owner = readWav(ownerFile);
  const other = readWav(otherFile);
  console.log(
    `owner=${path.basename(ownerFile)} (${(owner.samples.length / 16000).toFixed(1)}s) ` +
      `other=${path.basename(otherFile)} (${(other.samples.length / 16000).toFixed(1)}s)`,
  );

  // Enrollment: dedicated clip, else the first 8 s of the owner clip; gate
  // speech starts after the enrollment slice so the print never saw its input.
  const enrollSource = args.enroll
    ? readWav(args.enroll).samples
    : owner.samples.subarray(0, Math.min(owner.samples.length, 8 * 16000));
  const { print } = await embedVoiceprintFromPcm16le(floatToPcm16(enrollSource), 16000);
  console.log(`enrolled print: model=${print.model} centers=${print.centers.length}`);

  let diarizeOk = false;
  if (args.diarize) {
    try {
      const res = await fetch(`${args.diarize.replace(/\/+$/, '')}/health`);
      const body = (await res.json()) as { diarize?: boolean };
      diarizeOk = res.ok && body.diarize === true;
      if (!diarizeOk) {
        console.log(
          'diarize endpoint present but engine not loaded; gate falls back to the fixed grid',
        );
      }
    } catch (err) {
      console.log(
        `diarize endpoint unreachable (${String(err)}); gate falls back to the fixed grid`,
      );
    }
  }

  const pairs: ClipPairReport[] = [];
  const scenarios = buildScenarios(owner, other);
  const scenarioReports: ScenarioReport[] = [];
  for (const scenario of scenarios) {
    const variants: VariantReport[] = [];
    for (const strength of args.strengths) {
      for (const withPrint of scenario.name === 'owner-only' && args.strengths.length > 1
        ? [true]
        : [false, true]) {
        const label = `strength=${strength}${withPrint ? '+print' : ''}`;
        process.stdout.write(`  ${scenario.name} ${label}: isolating... `);
        const { pcm, stats } = await runIsolation(
          scenario.samples,
          strength,
          withPrint ? print : undefined,
        );
        const isolatedSamples = pcm16ToFloat(pcm);
        process.stdout.write(
          `rtf=${stats.rtf}${stats.degraded ? ` degraded(${stats.degradeReason})` : ''}\n`,
        );
        const gates: Array<{
          level: VoiceprintVerifyLevel;
          report: GateReport | null;
          raw: GateReport | null;
        }> = [];
        if (withPrint) {
          for (const level of args.levels) {
            const report = await evalGate(
              print,
              pcm,
              scenario.ownerSpans,
              scenario.name === 'overlap' ? [] : scenario.otherSpans,
              {
                level,
                windowMs: args.windowMs,
                ...(diarizeOk && args.diarize ? { diarizeUrl: args.diarize } : {}),
              },
            );
            const raw = await evalGate(
              print,
              floatToPcm16(scenario.samples),
              scenario.ownerSpans,
              // Overlap mixes the other speaker INTO the owner span, so kept
              // owner audio always "leaks" — only alternating has exclusive
              // other-speaker ground truth.
              scenario.name === 'overlap' ? [] : scenario.otherSpans,
              { level, windowMs: args.windowMs },
            );
            gates.push({ level, report, raw });
            console.log(
              `    gate[${level}] verdict=${report.verdict} kept=${(report.keptRatio * 100).toFixed(0)}% ` +
                `retention=${report.truthRetention ?? '-'} leakage=${report.truthLeakage ?? '-'} ` +
                `(raw: verdict=${raw.verdict} kept=${(raw.keptRatio * 100).toFixed(0)}%)`,
            );
          }
        }
        variants.push({
          variant: label,
          strength,
          withPrint,
          isolation: stats,
          gate: gates[0]?.report ?? null,
          rawGate: gates[0]?.raw ?? null,
        });
        if (args.dump) {
          fs.mkdirSync(args.dump, { recursive: true });
          const base = `${scenario.name}-s${String(strength).replace('.', '_')}${withPrint ? '-print' : ''}`;
          writeWav16k(path.join(args.dump, `${base}-input.wav`), scenario.samples);
          writeWav16k(path.join(args.dump, `${base}-isolated.wav`), isolatedSamples);
          const kept = gates[0]?.report;
          if (kept?.verdict === 'mixed' || kept?.verdict === 'other') {
            const keptSpans = kept.windows.filter((w) => w.same);
            const gated = new Float32Array(isolatedSamples.length);
            for (const span of keptSpans) {
              const start = Math.round((span.startMs * 16000) / 1000);
              const end = Math.min(isolatedSamples.length, Math.round((span.endMs * 16000) / 1000));
              gated.set(isolatedSamples.subarray(start, end), start);
            }
            writeWav16k(path.join(args.dump, `${base}-gated.wav`), gated);
          }
        }
      }
    }
    scenarioReports.push({
      scenario: scenario.name,
      durationMs: Math.round((scenario.samples.length / 16000) * 1000),
      ownerSpans: scenario.ownerSpans,
      otherSpans: scenario.otherSpans,
      variants,
    });
  }
  pairs.push({
    owner: path.basename(ownerFile),
    other: path.basename(otherFile),
    enrollSeconds: Number((enrollSource.length / 16000).toFixed(2)),
    scenarios: scenarioReports,
  });

  const report: EvalReport = {
    generatedAt: new Date().toISOString(),
    windowMs: args.windowMs,
    levels: args.levels,
    ...(diarizeOk && args.diarize ? { diarize: args.diarize } : {}),
    pairs,
  };
  const json = JSON.stringify(report, null, 2);
  if (args.out) {
    fs.writeFileSync(args.out, json);
    console.log(`report written to ${args.out}`);
  } else {
    console.log(json);
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
