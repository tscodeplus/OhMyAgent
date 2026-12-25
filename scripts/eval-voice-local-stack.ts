/**
 * Local voice-stack benchmark for the on-device Termux sherpa-onnx sidecar
 * (MeloTTS + SenseVoice) plus the live gateway's voice metrics.
 *
 * Measures the numbers needed to decide whether/how to make the on-device
 * ASR/TTS streaming, with phone CPU and memory as first-class results:
 *   - TTS per-clause time-to-first-audio, RTF, chunk cadence, sidecar CPU + RSS
 *   - ASR decode latency/RTF vs utterance duration, sidecar CPU + RSS
 *   - pseudo-streaming cost: re-decoding growing prefixes with SenseVoice
 *   - ASR-under-TTS contention (does the sidecar's single mutex serialize them?)
 *   - system memory headroom, idle sidecar CPU, gateway voice histograms
 *
 * Usage (Termux, from the deployed repo root):
 *   pnpm exec tsx scripts/eval-voice-local-stack.ts \
 *     [--sidecar http://127.0.0.1:8788] [--gateway http://127.0.0.1:9191] \
 *     [--clips <wav-or-dir...>] [--max-clips 3] [--rounds 3] \
 *     [--max-utterance-sec 8] [--sidecar-pid <pid>] [--gateway-pid <pid>] \
 *     [--gateway-token <webui token>] [--note <device state>] \
 *     [--skip-contention] [--skip-pseudo] [--json] [--out <file>]
 *
 * Like eval-voice-vad, recordings stay on the device: the report carries
 * timings, byte counts and character counts only — never audio or transcripts.
 * Linux-only process metrics (/proc) are omitted gracefully on Windows.
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const DEFAULT_SIDECAR_URL = 'http://127.0.0.1:8788';
const DEFAULT_GATEWAY_URL = 'http://127.0.0.1:9191';
const DEFAULT_TTS_SAMPLE_RATE = 24_000;
const DEFAULT_ASR_SAMPLE_RATE = 16_000;
const REQUEST_TIMEOUT_MS = 60_000;
const TTS_CLAUSE_TEXTS = [
  '好的',
  '我现在出发',
  '今天下午三点开会',
  '现在这个功能已经准备完成了',
  '如果需要我还可以提供更详细的说明和额外帮助',
];
const ASR_DURATION_TARGETS_MS = [500, 1000, 2000, 4000, 8000];
const PSEUDO_CADENCES_MS = [400, 600];
const PSEUDO_UTTERANCE_TARGET_MS = 4000;
const CONTENTION_TTS_TEXT = '现在这个功能已经准备完成了，我马上继续帮你处理';
const CONTENTION_ASR_MS = 2000;
const CONTENTION_TTS_LEAD_MS = 150;

/** Heuristic decision thresholds, documented in docs/REALTIME_VOICE.md. */
const THRESHOLDS = {
  memoryHeadroomMb: 512,
  engineRtf: 0.5,
  lockContentionRatio: 1.5,
  pseudoStreamLoadFactor: 1.0,
};

interface Args {
  sidecar: string;
  gateway: string;
  clips: string[];
  maxClips: number;
  rounds: number;
  maxUtteranceSec: number;
  sidecarPid?: number;
  gatewayPid?: number;
  gatewayToken?: string;
  note?: string;
  skipContention: boolean;
  skipPseudo: boolean;
  json: boolean;
  out?: string;
}

function parseArgs(argv: string[]): Args {
  const args: Args = {
    sidecar: DEFAULT_SIDECAR_URL,
    gateway: DEFAULT_GATEWAY_URL,
    clips: [],
    maxClips: 3,
    rounds: 3,
    maxUtteranceSec: 8,
    skipContention: false,
    skipPseudo: false,
    json: false,
  };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    const num = (): number | undefined => {
      const value = Number.parseInt(argv[++i] ?? '', 10);
      return Number.isFinite(value) ? value : undefined;
    };
    if (arg === '--sidecar') args.sidecar = (argv[++i] ?? '').replace(/\/+$/, '');
    else if (arg === '--gateway') args.gateway = (argv[++i] ?? '').replace(/\/+$/, '');
    else if (arg === '--max-clips') args.maxClips = Math.max(1, num() ?? 3);
    else if (arg === '--rounds') args.rounds = Math.max(1, num() ?? 3);
    else if (arg === '--max-utterance-sec') args.maxUtteranceSec = Math.max(1, num() ?? 8);
    else if (arg === '--sidecar-pid') args.sidecarPid = num();
    else if (arg === '--gateway-pid') args.gatewayPid = num();
    else if (arg === '--gateway-token') args.gatewayToken = argv[++i];
    else if (arg === '--note') args.note = argv[++i];
    else if (arg === '--skip-contention') args.skipContention = true;
    else if (arg === '--skip-pseudo') args.skipPseudo = true;
    else if (arg === '--json') args.json = true;
    else if (arg === '--out') args.out = argv[++i];
    else if (!arg.startsWith('-')) args.clips.push(arg);
  }
  args.sidecar ||= DEFAULT_SIDECAR_URL;
  args.gateway ||= DEFAULT_GATEWAY_URL;
  return args;
}

// ---------------------------------------------------------------------------
// /proc helpers (Linux/Termux only; every helper returns undefined when the
// file is unavailable, so the script still runs on Windows against a mock).
// ---------------------------------------------------------------------------

/** USER_HZ for /proc/<pid>/stat utime/stime; Android/Termux and x86 Linux use 100. */
function readTicksPerSecond(): number {
  const env = Number(process.env.CLK_TCK);
  return Number.isFinite(env) && env > 0 ? env : 100;
}
const TICKS_PER_SECOND = readTicksPerSecond();

export function parseProcStatTicks(stat: string): number | undefined {
  const close = stat.lastIndexOf(')');
  if (close < 0) return undefined;
  // After "comm)" fields start at field 3 (state); utime is field 14, stime 15.
  const fields = stat
    .slice(close + 2)
    .trim()
    .split(/\s+/);
  const utime = Number(fields[11]);
  const stime = Number(fields[12]);
  if (!Number.isFinite(utime) || !Number.isFinite(stime)) return undefined;
  return utime + stime;
}

function readProcCpuTicks(pid: number): number | undefined {
  try {
    return parseProcStatTicks(fs.readFileSync(`/proc/${pid}/stat`, 'utf8'));
  } catch {
    return undefined;
  }
}

function cpuMsSince(pid: number | undefined, startTicks: number | undefined): number | undefined {
  if (pid === undefined || startTicks === undefined) return undefined;
  const end = readProcCpuTicks(pid);
  if (end === undefined) return undefined;
  return ((end - startTicks) / TICKS_PER_SECOND) * 1000;
}

function readProcStatus(pid: number): { rssKb?: number; hwmKb?: number } {
  try {
    const text = fs.readFileSync(`/proc/${pid}/status`, 'utf8');
    const out: { rssKb?: number; hwmKb?: number } = {};
    for (const line of text.split('\n')) {
      const rss = /^VmRSS:\s+(\d+)\s+kB/.exec(line);
      if (rss) out.rssKb = Number(rss[1]);
      const hwm = /^VmHWM:\s+(\d+)\s+kB/.exec(line);
      if (hwm) out.hwmKb = Number(hwm[1]);
    }
    return out;
  } catch {
    return {};
  }
}

export function findPidByCommPrefix(prefix: string): number | undefined {
  let entries: string[];
  try {
    entries = fs.readdirSync('/proc');
  } catch {
    return undefined;
  }
  for (const entry of entries) {
    if (!/^\d+$/.test(entry)) continue;
    try {
      const comm = fs.readFileSync(`/proc/${entry}/comm`, 'utf8').trim();
      if (comm.startsWith(prefix)) return Number(entry);
    } catch {
      // Process exited between readdir and read.
    }
  }
  return undefined;
}

function readMemInfoKb(): { totalKb?: number; availableKb?: number } {
  try {
    const text = fs.readFileSync('/proc/meminfo', 'utf8');
    const out: { totalKb?: number; availableKb?: number } = {};
    const total = /^MemTotal:\s+(\d+)\s+kB/m.exec(text);
    if (total) out.totalKb = Number(total[1]);
    const avail = /^MemAvailable:\s+(\d+)\s+kB/m.exec(text);
    if (avail) out.availableKb = Number(avail[1]);
    return out;
  } catch {
    return {};
  }
}

function readLoadAvg(): number[] | undefined {
  try {
    const parts = fs.readFileSync('/proc/loadavg', 'utf8').trim().split(/\s+/);
    const values = parts.slice(0, 3).map(Number);
    return values.every(Number.isFinite) ? values : undefined;
  } catch {
    return undefined;
  }
}

// ---------------------------------------------------------------------------
// WAV + PCM helpers (mirrors scripts/eval-voice-vad.ts)
// ---------------------------------------------------------------------------

interface PcmClip {
  file: string;
  sampleRate: number;
  pcm: Buffer;
  durationMs: number;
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

export function readWavPcm16(file: string): PcmClip {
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
    for (let ch = 0; ch < channels; ch++) sum += data.readInt16LE((i * channels + ch) * 2) / 32768;
    mono[i] = sum / channels;
  }
  const targetRate = 16000;
  const resampled =
    sampleRate === targetRate ? mono : resampleLinear(mono, targetRate / sampleRate);
  const pcm = Buffer.allocUnsafe(resampled.length * 2);
  for (let i = 0; i < resampled.length; i++) {
    const value = Math.max(-1, Math.min(1, resampled[i] ?? 0));
    pcm.writeInt16LE(Math.round(value * 32767), i * 2);
  }
  return {
    file,
    sampleRate: targetRate,
    pcm,
    durationMs: Math.round((resampled.length / targetRate) * 1000),
  };
}

function resampleLinear(samples: Float32Array, ratio: number): Float32Array {
  const out = new Float32Array(Math.max(1, Math.round(samples.length * ratio)));
  for (let i = 0; i < out.length; i++) {
    const src = i / ratio;
    const lo = Math.floor(src);
    const hi = Math.min(samples.length - 1, lo + 1);
    const frac = src - lo;
    out[i] = (samples[lo] ?? 0) * (1 - frac) + (samples[hi] ?? 0) * frac;
  }
  return out;
}

/** Slice or tile the clip to exactly `targetMs` of audio (tiled = clip was shorter). */
export function sliceToDuration(
  pcm: Buffer,
  sampleRate: number,
  targetMs: number,
): { pcm: Buffer; durationMs: number; tiled: boolean } {
  const bytesNeeded = Math.floor((targetMs / 1000) * sampleRate) * 2;
  if (pcm.length >= bytesNeeded) {
    return { pcm: pcm.subarray(0, bytesNeeded), durationMs: targetMs, tiled: false };
  }
  const parts: Buffer[] = [];
  let filled = 0;
  while (filled < bytesNeeded && pcm.length > 0) {
    const take = Math.min(pcm.length, bytesNeeded - filled);
    parts.push(pcm.subarray(0, take));
    filled += take;
  }
  return { pcm: Buffer.concat(parts, filled), durationMs: targetMs, tiled: true };
}

/**
 * Keep speech frames plus ~100 ms of adjacent silence, then concatenate. The
 * sweep source should be continuous speech: a hold-open recording carries long
 * silence (its first seconds can be silence, which would distort the
 * RTF-vs-duration sweep).
 */
export function compactSpeech(pcm: Buffer, sampleRate: number): Buffer {
  const frameSamples = Math.round(sampleRate * 0.02);
  const padFrames = 5;
  const frameCount = Math.floor(pcm.length / 2 / frameSamples);
  if (frameCount === 0) return pcm;
  const active = new Uint8Array(frameCount);
  for (let f = 0; f < frameCount; f++) {
    let sum = 0;
    for (let i = 0; i < frameSamples; i++) {
      const value = pcm.readInt16LE((f * frameSamples + i) * 2) / 32768;
      sum += value * value;
    }
    if (Math.sqrt(sum / frameSamples) > 0.01) active[f] = 1;
  }
  const keep = new Uint8Array(frameCount);
  for (let f = 0; f < frameCount; f++) {
    if (!active[f]) continue;
    const lo = Math.max(0, f - padFrames);
    const hi = Math.min(frameCount - 1, f + padFrames);
    for (let k = lo; k <= hi; k++) keep[k] = 1;
  }
  const parts: Buffer[] = [];
  let filled = 0;
  let runStart = -1;
  for (let f = 0; f <= frameCount; f++) {
    const kept = f < frameCount && keep[f] === 1;
    if (kept && runStart < 0) runStart = f;
    if (!kept && runStart >= 0) {
      const part = pcm.subarray(runStart * frameSamples * 2, f * frameSamples * 2);
      parts.push(part);
      filled += part.length;
      runStart = -1;
    }
  }
  return Buffer.concat(parts, filled);
}

// ---------------------------------------------------------------------------
// Measurement primitives
// ---------------------------------------------------------------------------

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

function toBody(pcm: Buffer): Uint8Array<ArrayBuffer> {
  // Copy into a fresh ArrayBuffer-backed view: Node's Buffer<ArrayBufferLike>
  // is not assignable to fetch's BodyInit (SharedArrayBuffer generic).
  const out = new Uint8Array(new ArrayBuffer(pcm.byteLength));
  out.set(pcm);
  return out;
}

interface TtsSample {
  textChars: number;
  firstChunkMs?: number;
  totalMs: number;
  audioDurationMs?: number;
  rtf?: number;
  chunkCount: number;
  maxChunkGapMs?: number;
  bytes: number;
  cpuMs?: number;
  cpuPercent?: number;
  rssKb?: number;
  error?: string;
}

async function measureTtsOnce(
  sidecar: string,
  text: string,
  sampleRate: number,
  pid: number | undefined,
): Promise<TtsSample> {
  const startTicks = pid !== undefined ? readProcCpuTicks(pid) : undefined;
  const t0 = performance.now();
  let firstChunkMs: number | undefined;
  let lastChunkMs: number | undefined;
  let maxChunkGapMs: number | undefined;
  let chunkCount = 0;
  let bytes = 0;
  let error: string | undefined;
  try {
    const res = await fetch(`${sidecar}/tts?sr=${sampleRate}&sid=0&speed=1.0`, {
      method: 'POST',
      headers: { 'Content-Type': 'text/plain; charset=utf-8', Accept: 'audio/pcm' },
      body: text,
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
    if (!res.ok || !res.body) {
      error = `HTTP ${res.status}: ${(await res.text().catch(() => '')).slice(0, 120)}`;
    } else {
      const reader = res.body.getReader();
      for (;;) {
        const { done, value } = await reader.read();
        const now = performance.now();
        if (done) break;
        if (value && value.length > 0) {
          if (firstChunkMs === undefined) firstChunkMs = now - t0;
          if (lastChunkMs !== undefined) {
            maxChunkGapMs = Math.max(maxChunkGapMs ?? 0, now - lastChunkMs);
          }
          lastChunkMs = now;
          chunkCount++;
          bytes += value.length;
        }
      }
    }
  } catch (err) {
    error = err instanceof Error ? err.message : String(err);
  }
  const totalMs = performance.now() - t0;
  const cpuMs = cpuMsSince(pid, startTicks);
  const status = pid !== undefined ? readProcStatus(pid) : {};
  const audioDurationMs = bytes > 0 ? (bytes / 2 / sampleRate) * 1000 : undefined;
  return {
    textChars: [...text].length,
    ...(firstChunkMs !== undefined ? { firstChunkMs: roundMs(firstChunkMs) } : {}),
    totalMs: roundMs(totalMs),
    ...(audioDurationMs !== undefined
      ? { audioDurationMs: roundMs(audioDurationMs), rtf: round4(totalMs / audioDurationMs) }
      : {}),
    chunkCount,
    ...(maxChunkGapMs !== undefined ? { maxChunkGapMs: roundMs(maxChunkGapMs) } : {}),
    bytes,
    ...(cpuMs !== undefined
      ? {
          cpuMs: roundMs(cpuMs),
          cpuPercent: roundMs((cpuMs / Math.max(1, totalMs)) * 100),
        }
      : {}),
    ...(status.rssKb !== undefined ? { rssKb: status.rssKb } : {}),
    ...(error ? { error } : {}),
  };
}

interface AsrSample {
  audioDurationMs: number;
  tiled?: boolean;
  decodeMs: number;
  rtf?: number;
  chars?: number;
  cpuMs?: number;
  cpuPercent?: number;
  rssKb?: number;
  error?: string;
}

async function measureAsrOnce(
  sidecar: string,
  pcm: Buffer,
  sampleRate: number,
  pid: number | undefined,
  meta: { audioDurationMs: number; tiled?: boolean } = {
    audioDurationMs: (pcm.length / 2 / 16000) * 1000,
  },
): Promise<AsrSample> {
  const startTicks = pid !== undefined ? readProcCpuTicks(pid) : undefined;
  const t0 = performance.now();
  let chars: number | undefined;
  let error: string | undefined;
  try {
    const res = await fetch(`${sidecar}/stt?sr=${sampleRate}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/octet-stream', Accept: 'text/plain' },
      body: toBody(pcm),
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
    if (!res.ok) {
      error = `HTTP ${res.status}: ${(await res.text().catch(() => '')).slice(0, 120)}`;
    } else {
      const text = (await res.text()).trim();
      chars = [...text].length;
    }
  } catch (err) {
    error = err instanceof Error ? err.message : String(err);
  }
  const decodeMs = performance.now() - t0;
  const cpuMs = cpuMsSince(pid, startTicks);
  const status = pid !== undefined ? readProcStatus(pid) : {};
  const rtf =
    !error && meta.audioDurationMs > 0 ? round4(decodeMs / meta.audioDurationMs) : undefined;
  return {
    audioDurationMs: roundMs(meta.audioDurationMs),
    ...(meta.tiled ? { tiled: true } : {}),
    decodeMs: roundMs(decodeMs),
    ...(rtf !== undefined ? { rtf } : {}),
    ...(chars !== undefined ? { chars } : {}),
    ...(cpuMs !== undefined
      ? {
          cpuMs: roundMs(cpuMs),
          cpuPercent: roundMs((cpuMs / Math.max(1, decodeMs)) * 100),
        }
      : {}),
    ...(status.rssKb !== undefined ? { rssKb: status.rssKb } : {}),
    ...(error ? { error } : {}),
  };
}

interface PseudoPartialReport {
  cadenceMs: number;
  audioDurationMs: number;
  partials: number;
  totalDecodeMs: number;
  maxDecodeMs: number;
  loadFactor: number;
  rssKb?: number;
  error?: string;
}

async function measurePseudoPartial(
  sidecar: string,
  pcm: Buffer,
  sampleRate: number,
  pid: number | undefined,
  cadenceMs: number,
): Promise<PseudoPartialReport> {
  const audioDurationMs = (pcm.length / 2 / sampleRate) * 1000;
  let totalDecodeMs = 0;
  let maxDecodeMs = 0;
  let partials = 0;
  let error: string | undefined;
  for (let ms = cadenceMs; ms <= audioDurationMs + 1; ms += cadenceMs) {
    const frames = Math.min(pcm.length / 2, Math.floor((ms / 1000) * sampleRate));
    const prefix = pcm.subarray(0, frames * 2);
    const sample = await measureAsrOnce(sidecar, prefix, sampleRate, pid, {
      audioDurationMs: (prefix.length / 2 / sampleRate) * 1000,
    });
    if (sample.error) {
      error = sample.error;
      break;
    }
    partials++;
    totalDecodeMs += sample.decodeMs;
    maxDecodeMs = Math.max(maxDecodeMs, sample.decodeMs);
  }
  const status = pid !== undefined ? readProcStatus(pid) : {};
  return {
    cadenceMs,
    audioDurationMs: roundMs(audioDurationMs),
    partials,
    totalDecodeMs: roundMs(totalDecodeMs),
    maxDecodeMs: roundMs(maxDecodeMs),
    loadFactor: round4(totalDecodeMs / Math.max(1, audioDurationMs)),
    ...(status.rssKb !== undefined ? { rssKb: status.rssKb } : {}),
    ...(error ? { error } : {}),
  };
}

interface ContentionRound {
  baselineAsrMs?: number;
  asrUnderTtsMs?: number;
  deltaMs?: number;
  ratio?: number;
  ttsMs?: number;
  error?: string;
}

async function measureContention(
  sidecar: string,
  pcm: Buffer,
  sampleRate: number,
  pid: number | undefined,
  rounds: number,
): Promise<ContentionRound[]> {
  const results: ContentionRound[] = [];
  for (let round = 0; round < rounds; round++) {
    const baseline = await measureAsrOnce(sidecar, pcm, sampleRate, pid, {
      audioDurationMs: (pcm.length / 2 / sampleRate) * 1000,
    });
    await sleep(200);
    const ttsPromise = measureTtsOnce(sidecar, CONTENTION_TTS_TEXT, DEFAULT_TTS_SAMPLE_RATE, pid);
    await sleep(CONTENTION_TTS_LEAD_MS);
    const under = await measureAsrOnce(sidecar, pcm, sampleRate, pid, {
      audioDurationMs: (pcm.length / 2 / sampleRate) * 1000,
    });
    const tts = await ttsPromise;
    const err = baseline.error ?? under.error ?? tts.error;
    if (err) {
      results.push({ error: err });
      continue;
    }
    const deltaMs = under.decodeMs - baseline.decodeMs;
    results.push({
      baselineAsrMs: baseline.decodeMs,
      asrUnderTtsMs: under.decodeMs,
      deltaMs: roundMs(deltaMs),
      ratio: round4(under.decodeMs / Math.max(1, baseline.decodeMs)),
      ttsMs: tts.totalMs,
    });
  }
  return results;
}

// ---------------------------------------------------------------------------
// Small math helpers
// ---------------------------------------------------------------------------

function roundMs(value: number): number {
  return Math.round(value * 10) / 10;
}
function round4(value: number): number {
  return Math.round(value * 10000) / 10000;
}
export function median(values: number[]): number | undefined {
  if (values.length === 0) return undefined;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? sorted[mid] : ((sorted[mid - 1] ?? 0) + (sorted[mid] ?? 0)) / 2;
}
function p95(values: number[]): number | undefined {
  if (values.length === 0) return undefined;
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.min(sorted.length - 1, Math.ceil(sorted.length * 0.95) - 1)];
}

interface Summary {
  count: number;
  medianMs?: number;
  p95Ms?: number;
}

function summarizeMs(values: number[]): Summary {
  if (values.length === 0) return { count: 0 };
  return {
    count: values.length,
    medianMs: roundMs(median(values) ?? 0),
    p95Ms: roundMs(p95(values) ?? 0),
  };
}

// ---------------------------------------------------------------------------
// Environment sampling
// ---------------------------------------------------------------------------

interface EnvironmentReport {
  platform: string;
  arch: string;
  node: string;
  cpuCount: number;
  memTotalKb?: number;
  memAvailableKb?: number;
  loadavg?: number[];
  sidecarPid?: number;
  sidecarRssKb?: number;
  sidecarVmHwmKb?: number;
  idleSidecarCpuPercent?: number;
  gatewayPid?: number;
  gatewayRssKb?: number;
  ticksPerSecond: number;
}

async function sampleEnvironment(
  sidecarPid: number | undefined,
  gatewayPid: number | undefined,
): Promise<EnvironmentReport> {
  const mem = readMemInfoKb();
  const loadavg = readLoadAvg();
  const report: EnvironmentReport = {
    platform: process.platform,
    arch: process.arch,
    node: process.version,
    cpuCount: osCpus(),
    ...(mem.totalKb !== undefined ? { memTotalKb: mem.totalKb } : {}),
    ...(mem.availableKb !== undefined ? { memAvailableKb: mem.availableKb } : {}),
    ...(loadavg ? { loadavg } : {}),
    ...(sidecarPid !== undefined ? { sidecarPid } : {}),
    ...(gatewayPid !== undefined ? { gatewayPid } : {}),
    ticksPerSecond: TICKS_PER_SECOND,
  };
  if (sidecarPid !== undefined) {
    const status = readProcStatus(sidecarPid);
    if (status.rssKb !== undefined) report.sidecarRssKb = status.rssKb;
    if (status.hwmKb !== undefined) report.sidecarVmHwmKb = status.hwmKb;
    // Idle CPU over a 1 s window: the engine's baseline cost between turns.
    const startTicks = readProcCpuTicks(sidecarPid);
    if (startTicks !== undefined) {
      await sleep(1000);
      const cpuMs = cpuMsSince(sidecarPid, startTicks);
      if (cpuMs !== undefined) report.idleSidecarCpuPercent = roundMs(cpuMs / 10);
    }
  }
  if (gatewayPid !== undefined) {
    const status = readProcStatus(gatewayPid);
    if (status.rssKb !== undefined) report.gatewayRssKb = status.rssKb;
  }
  return report;
}

function osCpus(): number {
  try {
    const text = fs.readFileSync('/proc/cpuinfo', 'utf8');
    const count = (text.match(/^processor\s*:/gm) ?? []).length;
    return count > 0 ? count : 1;
  } catch {
    return 1;
  }
}

// ---------------------------------------------------------------------------
// Gateway metrics
// ---------------------------------------------------------------------------

async function fetchJson(url: string, timeoutMs: number, token?: string): Promise<unknown> {
  const headers: Record<string, string> = token ? { Authorization: `Bearer ${token}` } : {};
  const res = await fetch(url, { headers, signal: AbortSignal.timeout(timeoutMs) });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return res.json();
}

// ---------------------------------------------------------------------------
// Main
// ---------------------------------------------------------------------------

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2));

  // Sidecar reachability check first: everything local depends on it.
  const health = (await fetchJson(`${args.sidecar}/health`, 5000).catch((err: unknown) => {
    throw new Error(
      `sidecar not reachable at ${args.sidecar} (${err instanceof Error ? err.message : String(err)}); ` +
        'is the sherpa-voice service running?',
    );
  })) as { ok?: boolean; tts?: number; asr?: number; tts_sr?: number };

  const sidecarPid = args.sidecarPid ?? findPidByCommPrefix('sherpa-voice');
  const gatewayPid = args.gatewayPid;
  const environment = await sampleEnvironment(sidecarPid, gatewayPid);

  // ── TTS: per-clause first-audio, RTF, chunk cadence, CPU/RSS ──
  const ttsSamples: TtsSample[] = [];
  for (const text of TTS_CLAUSE_TEXTS) {
    for (let round = 0; round < args.rounds; round++) {
      const sample = await measureTtsOnce(args.sidecar, text, DEFAULT_TTS_SAMPLE_RATE, sidecarPid);
      ttsSamples.push(sample);
      await sleep(50);
    }
  }
  const ttsOk = ttsSamples.filter((sample) => !sample.error);

  // ── Clips for ASR ──
  let files = args.clips.flatMap((entry) => {
    try {
      return fs.statSync(entry).isDirectory() ? findWavFiles(entry) : [entry];
    } catch {
      return [];
    }
  });
  if (files.length === 0) {
    files = findWavFiles(path.resolve(process.cwd(), 'data', 'voice-history')).filter((file) =>
      /-user\.wav$/i.test(file),
    );
  }
  files = files.slice(0, args.maxClips);
  const clipsRead: PcmClip[] = [];
  for (const file of files) {
    try {
      clipsRead.push(readWavPcm16(file));
    } catch {
      // Skip unreadable/unsupported clips; report the count below.
    }
  }
  // Stitch the speech segments of every clip into one continuous source.
  const compactedParts = clipsRead.map((clip) => compactSpeech(clip.pcm, clip.sampleRate));
  const speechPcm = Buffer.concat(compactedParts);
  const speechDurationMs = Math.round((speechPcm.length / 2 / 16000) * 1000);
  const speechSource: PcmClip = {
    file: 'compacted-speech',
    sampleRate: 16000,
    pcm: speechPcm,
    durationMs: speechDurationMs,
  };
  const asrClips = clipsRead.map((clip) => path.basename(clip.file));

  // ── ASR: RTF vs utterance duration ──
  const asrSamples: AsrSample[] = [];
  if (clipsRead.length > 0) {
    const maxMs = args.maxUtteranceSec * 1000;
    for (const targetMs of ASR_DURATION_TARGETS_MS) {
      if (targetMs > maxMs) continue;
      const slice = sliceToDuration(speechSource.pcm, speechSource.sampleRate, targetMs);
      for (let round = 0; round < args.rounds; round++) {
        asrSamples.push(
          await measureAsrOnce(args.sidecar, slice.pcm, speechSource.sampleRate, sidecarPid, {
            audioDurationMs: targetMs,
            ...(slice.tiled ? { tiled: true } : {}),
          }),
        );
        await sleep(50);
      }
    }
  }

  // ── Pseudo-streaming cost: SenseVoice re-decode of growing prefixes ──
  const pseudoPartial: PseudoPartialReport[] = [];
  if (!args.skipPseudo && clipsRead.length > 0) {
    const targetMs = Math.min(PSEUDO_UTTERANCE_TARGET_MS, args.maxUtteranceSec * 1000);
    const slice = sliceToDuration(speechSource.pcm, speechSource.sampleRate, targetMs);
    for (const cadenceMs of PSEUDO_CADENCES_MS) {
      pseudoPartial.push(
        await measurePseudoPartial(
          args.sidecar,
          slice.pcm,
          speechSource.sampleRate,
          sidecarPid,
          cadenceMs,
        ),
      );
    }
  }

  // ── Contention: does the sidecar mutex serialize ASR under TTS load? ──
  const contention: { tried: boolean; rounds: ContentionRound[] } = { tried: false, rounds: [] };
  if (!args.skipContention && clipsRead.length > 0) {
    const slice = sliceToDuration(
      speechSource.pcm,
      speechSource.sampleRate,
      Math.min(CONTENTION_ASR_MS, args.maxUtteranceSec * 1000),
    );
    contention.tried = true;
    contention.rounds = await measureContention(
      args.sidecar,
      slice.pcm,
      speechSource.sampleRate,
      sidecarPid,
      Math.min(2, args.rounds),
    );
  }

  // ── Gateway voice metrics (skipped gracefully if not running) ──
  let voiceStatus: unknown;
  let voiceMetrics: unknown;
  let gatewayError: string | undefined;
  try {
    const token = args.gatewayToken ?? process.env.WEBUI_TOKEN;
    voiceStatus = await fetchJson(`${args.gateway}/api/voice/status`, 5000, token);
    voiceMetrics = await fetchJson(`${args.gateway}/api/voice/metrics`, 5000, token);
  } catch (err) {
    gatewayError = err instanceof Error ? err.message : String(err);
  }

  // ── Signals ──
  const ttsRtfMedian = median(ttsOk.map((sample) => sample.rtf).filter(isNumber));
  const asrRtfMedian = median(
    asrSamples
      .filter((sample) => !sample.error)
      .map((sample) => sample.rtf)
      .filter(isNumber),
  );
  const memoryHeadroomMb =
    environment.memAvailableKb !== undefined
      ? Math.round(environment.memAvailableKb / 1024)
      : undefined;
  const contentionRatios = contention.rounds.map((round) => round.ratio).filter(isNumber);
  const contentionRatioMedian = median(contentionRatios);
  const pseudoLoadFactors = pseudoPartial.map((report) => report.loadFactor);
  const pseudoLoadFactorMin =
    pseudoLoadFactors.length > 0 ? Math.min(...pseudoLoadFactors) : undefined;

  const signals = {
    thresholds: THRESHOLDS,
    summary: {
      ttsRtfMedian: ttsRtfMedian !== undefined ? round4(ttsRtfMedian) : undefined,
      asrRtfMedian: asrRtfMedian !== undefined ? round4(asrRtfMedian) : undefined,
      memoryHeadroomMb,
      contentionRatioMedian:
        contentionRatioMedian !== undefined ? round4(contentionRatioMedian) : undefined,
      pseudoLoadFactorMin:
        pseudoLoadFactorMin !== undefined ? round4(pseudoLoadFactorMin) : undefined,
      ttsTiming: {
        firstChunkMs: summarizeMs(ttsOk.map((s) => s.firstChunkMs ?? 0)),
        totalMs: summarizeMs(ttsOk.map((s) => s.totalMs)),
      },
      asrTiming: {
        decodeMs: summarizeMs(asrSamples.filter((s) => !s.error).map((s) => s.decodeMs)),
      },
    },
    flags: {
      memoryHeadroomOk:
        memoryHeadroomMb !== undefined && memoryHeadroomMb >= THRESHOLDS.memoryHeadroomMb,
      ttsHeadroomOk: ttsRtfMedian !== undefined && ttsRtfMedian <= THRESHOLDS.engineRtf,
      asrHeadroomOk: asrRtfMedian !== undefined && asrRtfMedian <= THRESHOLDS.engineRtf,
      mutexContention:
        contentionRatioMedian !== undefined &&
        contentionRatioMedian >= THRESHOLDS.lockContentionRatio,
      pseudoStreamAffordable:
        pseudoLoadFactorMin !== undefined &&
        pseudoLoadFactorMin <= THRESHOLDS.pseudoStreamLoadFactor,
    },
  };

  const report = {
    generatedAt: new Date().toISOString(),
    ...(args.note ? { note: args.note } : {}),
    sidecar: {
      baseUrl: args.sidecar,
      health,
      ttsSampleRate: DEFAULT_TTS_SAMPLE_RATE,
      asrSampleRate: DEFAULT_ASR_SAMPLE_RATE,
    },
    environment,
    tts: { rounds: args.rounds, clauseTexts: TTS_CLAUSE_TEXTS, samples: ttsSamples },
    asr: {
      clips: asrClips,
      compactedSpeechMs: speechDurationMs,
      rounds: args.rounds,
      samples: asrSamples,
    },
    pseudoPartial,
    contention,
    gateway: gatewayError
      ? { skipped: gatewayError }
      : { status: voiceStatus, metrics: voiceMetrics },
    signals,
  };

  const serialized = JSON.stringify(report, null, 2);
  if (args.out) {
    fs.writeFileSync(args.out, serialized + '\n', 'utf8');
    console.log(`wrote ${args.out}`);
  }
  if (args.json) {
    if (!args.out) console.log(serialized);
    return;
  }

  // Compact terminal summary (the device log is the cheapest place to read it).
  const fmt = (value: number | undefined): string => (value === undefined ? 'n/a' : String(value));
  console.log('\n== local voice stack ==');
  console.log(
    `sidecar ${args.sidecar} tts=${health.tts} asr=${health.asr} pid=${fmt(environment.sidecarPid)}`,
  );
  console.log(
    `memory total=${fmt(environment.memTotalKb ? Math.round(environment.memTotalKb / 1024) : undefined)}MB ` +
      `available=${fmt(memoryHeadroomMb)}MB sidecarRSS=${fmt(environment.sidecarRssKb ? Math.round(environment.sidecarRssKb / 1024) : undefined)}MB ` +
      `sidecarPeak=${fmt(environment.sidecarVmHwmKb ? Math.round(environment.sidecarVmHwmKb / 1024) : undefined)}MB ` +
      `idleCpu=${fmt(environment.idleSidecarCpuPercent)}%`,
  );
  console.log('\n-- TTS per clause --');
  for (const sample of ttsSamples) {
    if (sample.error) {
      console.log(`chars=${sample.textChars} ERROR ${sample.error}`);
      continue;
    }
    console.log(
      `chars=${sample.textChars} firstChunk=${fmt(sample.firstChunkMs)}ms total=${fmt(sample.totalMs)}ms ` +
        `audio=${fmt(sample.audioDurationMs)}ms rtf=${fmt(sample.rtf)} chunks=${sample.chunkCount} ` +
        `maxGap=${fmt(sample.maxChunkGapMs)}ms cpu=${fmt(sample.cpuMs)}ms (${fmt(sample.cpuPercent)}%)`,
    );
  }
  console.log(
    `\n-- ASR per utterance duration (${asrClips.length} clip(s), compacted speech ${fmt(speechDurationMs)}ms) --`,
  );
  for (const sample of asrSamples) {
    if (sample.error) {
      console.log(`audio=${fmt(sample.audioDurationMs)}ms ERROR ${sample.error}`);
      continue;
    }
    console.log(
      `audio=${fmt(sample.audioDurationMs)}ms decode=${fmt(sample.decodeMs)}ms rtf=${fmt(sample.rtf)} ` +
        `chars=${fmt(sample.chars)} cpu=${fmt(sample.cpuMs)}ms (${fmt(sample.cpuPercent)}%)`,
    );
  }
  if (pseudoPartial.length > 0) {
    console.log('\n-- pseudo-streaming cost (SenseVoice prefix re-decode) --');
    for (const item of pseudoPartial) {
      console.log(
        `cadence=${item.cadenceMs}ms partials=${item.partials} totalDecode=${fmt(item.totalDecodeMs)}ms ` +
          `max=${fmt(item.maxDecodeMs)}ms loadFactor=${fmt(item.loadFactor)}` +
          (item.error ? ` ERROR ${item.error}` : ''),
      );
    }
  }
  if (contention.tried) {
    console.log('\n-- ASR under TTS load (sidecar mutex contention) --');
    for (const round of contention.rounds) {
      if (round.error) {
        console.log(`ERROR ${round.error}`);
        continue;
      }
      console.log(
        `baseline=${fmt(round.baselineAsrMs)}ms under=${fmt(round.asrUnderTtsMs)}ms ` +
          `delta=${fmt(round.deltaMs)}ms ratio=${fmt(round.ratio)} tts=${fmt(round.ttsMs)}ms`,
      );
    }
  }
  console.log('\n-- signals --');
  console.log(JSON.stringify(signals, null, 2));
  if (gatewayError) console.log(`\ngateway metrics skipped: ${gatewayError}`);
  else console.log(`\ngateway status+metrics fetched from ${args.gateway}`);
  if (!args.out) console.log('\n(pass --out <file> to keep the full JSON report)');
}

function isNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value);
}

// Only run when invoked directly as a script; voice-call-sim imports the WAV helper.
const invokedDirectly =
  process.argv[1] !== undefined && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (invokedDirectly) {
  main().catch((err: unknown) => {
    console.error(err instanceof Error ? err.message : String(err));
    process.exit(1);
  });
}
