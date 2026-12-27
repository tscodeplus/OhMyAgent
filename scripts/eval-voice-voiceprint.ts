/**
 * Voiceprint embedding/verify benchmark for the on-device Alkove Timbre model
 * (already vendored in `assets/voice/alkove/`; requires the native addon, no
 * WASM fallback).
 *
 * Measures:
 *   - WAV decode + 16 kHz mono normalization
 *   - Timbre embed latency (P50/P95) and print JSON size per clip
 *   - same-clip verify score and cross-clip (different speaker) scores
 *
 * Recordings stay on the device: the report carries timings, byte counts and
 * scores only — never audio or transcripts.
 *
 * Usage (Termux, from the deployed repo root):
 *   pnpm exec tsx scripts/eval-voice-voiceprint.ts \
 *     [--clips <wav-or-dir...>] [--max-clips 3] [--rounds 3] \
 *     [--level balanced|lenient|strict] [--json] [--out <file>]
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  decodeEnrollmentAudio,
  embedVoiceprintFromPcm16le,
  verifyVoiceprintAgainstAudio,
  type VoiceprintVerifyLevel,
} from '../src/voice/voiceprint/index.js';

interface Args {
  clips: string[];
  maxClips: number;
  rounds: number;
  level: VoiceprintVerifyLevel;
  json: boolean;
  out?: string;
}

function parseArgs(argv: string[]): Args {
  const args: Args = { clips: [], maxClips: 3, rounds: 3, level: 'balanced', json: false };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    const num = (): number | undefined => {
      const value = Number.parseInt(argv[++i] ?? '', 10);
      return Number.isFinite(value) ? value : undefined;
    };
    if (arg === '--max-clips') args.maxClips = Math.max(1, num() ?? 3);
    else if (arg === '--rounds') args.rounds = Math.max(1, num() ?? 3);
    else if (arg === '--level') {
      const value = argv[++i];
      if (value === 'lenient' || value === 'balanced' || value === 'strict') args.level = value;
    } else if (arg === '--json') args.json = true;
    else if (arg === '--out') args.out = argv[++i];
    else if (!arg.startsWith('-')) args.clips.push(arg);
  }
  return args;
}

function collectWavs(inputs: string[]): string[] {
  const out: string[] = [];
  for (const input of inputs) {
    let stat: fs.Stats;
    try {
      stat = fs.statSync(input);
    } catch {
      continue;
    }
    if (stat.isDirectory()) {
      for (const entry of fs.readdirSync(input).sort()) {
        if (/\.wav$/i.test(entry)) out.push(path.join(input, entry));
      }
    } else if (/\.wav$/i.test(input)) {
      out.push(input);
    }
  }
  return out;
}

function summarize(values: number[]): { count: number; p50: number; p95: number; avg: number } {
  if (values.length === 0) return { count: 0, p50: 0, p95: 0, avg: 0 };
  const sorted = [...values].sort((a, b) => a - b);
  const pick = (p: number): number =>
    sorted[Math.min(sorted.length - 1, Math.ceil(sorted.length * p) - 1)]!;
  const round = (v: number): number => Math.round(v * 10) / 10;
  return {
    count: sorted.length,
    p50: round(pick(0.5)),
    p95: round(pick(0.95)),
    avg: round(sorted.reduce((a, b) => a + b, 0) / sorted.length),
  };
}

interface ClipReport {
  file: string;
  durationMs: number;
  pcmBytes: number;
  embedMs: { count: number; p50: number; p95: number; avg: number };
  printBytes: number;
  model: string;
  centers: number;
  sameClipScore: number;
  sameClipMatch: boolean;
}

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2));
  const files = collectWavs(args.clips).slice(0, args.maxClips);
  if (files.length === 0) {
    console.error('Usage: tsx scripts/eval-voice-voiceprint.ts --clips <wav-or-dir...>');
    process.exit(1);
  }

  const clips: Array<{
    file: string;
    decoded: { pcm16le: Buffer; sampleRate: number; durationMs: number };
    print?: Awaited<ReturnType<typeof embedVoiceprintFromPcm16le>>['print'];
  }> = [];
  for (const file of files) {
    try {
      const decoded = decodeEnrollmentAudio({ format: 'wav', buffer: fs.readFileSync(file) });
      clips.push({ file, decoded });
    } catch (err) {
      console.warn(
        `skip ${path.basename(file)}: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }
  if (clips.length === 0) {
    console.error('No usable WAV clips (16-bit PCM, >= 1.5s)');
    process.exit(1);
  }

  const reportClips: ClipReport[] = [];
  const embedTimes: number[] = [];
  for (const clip of clips) {
    const samples: number[] = [];
    let embedded: Awaited<ReturnType<typeof embedVoiceprintFromPcm16le>> | undefined;
    for (let round = 0; round < args.rounds; round++) {
      const t0 = performance.now();
      embedded = await embedVoiceprintFromPcm16le(clip.decoded.pcm16le, clip.decoded.sampleRate);
      const elapsed = performance.now() - t0;
      samples.push(elapsed);
      embedTimes.push(elapsed);
    }
    if (!embedded) continue;
    clip.print = embedded.print;
    const verify = await verifyVoiceprintAgainstAudio(
      embedded.print,
      clip.decoded.pcm16le,
      clip.decoded.sampleRate,
      args.level,
    );
    reportClips.push({
      file: path.basename(clip.file),
      durationMs: clip.decoded.durationMs,
      pcmBytes: clip.decoded.pcm16le.length,
      embedMs: summarize(samples),
      printBytes: JSON.stringify(embedded.print).length,
      model: embedded.print.model,
      centers: embedded.print.centers.length,
      sameClipScore: Math.round(verify.score * 1000) / 1000,
      sameClipMatch: verify.same,
    });
  }

  const crossPairs: Array<{
    a: string;
    b: string;
    level: VoiceprintVerifyLevel;
    score: number;
    same: boolean;
  }> = [];
  for (let i = 0; i < clips.length; i++) {
    for (let j = 0; j < clips.length; j++) {
      if (i === j) continue;
      const a = clips[i]!;
      const b = clips[j]!;
      if (!a.print) continue;
      const verify = await verifyVoiceprintAgainstAudio(
        a.print,
        b.decoded.pcm16le,
        b.decoded.sampleRate,
        args.level,
      );
      crossPairs.push({
        a: path.basename(a.file),
        b: path.basename(b.file),
        level: args.level,
        score: Math.round(verify.score * 1000) / 1000,
        same: verify.same,
      });
    }
  }

  const report = {
    timestamp: new Date().toISOString(),
    environment: {
      platform: process.platform,
      arch: process.arch,
      cpus: os.cpus().length,
      node: process.version,
      totalMemoryMb: Math.round(process.memoryUsage().rss / (1024 * 1024)),
    },
    level: args.level,
    rounds: args.rounds,
    embedSummaryMs: summarize(embedTimes),
    clips: reportClips,
    crossPairs,
    signals: {
      // Same clip should match; cross clips from different speakers should not.
      sameClipMatchOk: reportClips.every((c) => c.sameClipMatch),
      crossClipRejected: crossPairs.length === 0 ? null : crossPairs.every((p) => !p.same),
      embedRealtimeOk: (summarize(embedTimes).p50 ?? 0) <= 500,
    },
  };

  const serialized = JSON.stringify(report, null, 2);
  if (args.out) {
    fs.writeFileSync(args.out, serialized);
    console.log(`Wrote ${args.out}`);
  }
  if (args.json) {
    console.log(serialized);
    return;
  }
  console.log(`Voiceprint embedding (alkove Timbre, ${report.level}):`);
  console.log(`  embed P50/P95 ${report.embedSummaryMs.p50}/${report.embedSummaryMs.p95} ms`);
  for (const clip of reportClips) {
    console.log(
      `  ${clip.file}: ${clip.durationMs} ms audio, embed ${clip.embedMs.avg} ms, ` +
        `print ${clip.printBytes} B, same-clip ${clip.sameClipScore}`,
    );
  }
  for (const pair of crossPairs) {
    console.log(`  cross ${pair.a} vs ${pair.b}: score ${pair.score}, same=${pair.same}`);
  }
  console.log(`  signals: ${JSON.stringify(report.signals)}`);
}

main().catch((err: unknown) => {
  console.error(err instanceof Error ? err.message : String(err));
  process.exit(1);
});
