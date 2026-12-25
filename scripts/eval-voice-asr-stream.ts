/**
 * Compare local streaming-ASR strategies on the on-device sherpa-onnx sidecar.
 *
 * Modes (all fed the same recorded speech at real-time pace):
 *   full          baseline: no partials, SenseVoice final at endpoint
 *   prefix        SenseVoice re-decode of the growing prefix every
 *                 --prefix-interval-ms (600), SenseVoice final
 *   stream        online zipformer partials via POST /stt/stream every
 *                 --stream-interval-ms (200), SenseVoice final (two-pass)
 *   stream-final  online zipformer partials + its own final (no SenseVoice pass)
 *
 * Per mode and clip it records (no audio or transcripts in the report):
 *   firstPartialMs   time from stream start to the first partial text
 *   partialUpdates   distinct partial texts emitted
 *   finalMs          endpoint -> final transcript latency
 *   cpuMs/loadFactor device CPU time spent by the sidecar over the utterance
 *                    (loadFactor = cpuMs / audioMs; >1 means more CPU than
 *                    realtime on this device, multi-thread CPU time)
 *   cerVsSenseVoice  character error rate against the mode's own final vs the
 *                    SenseVoice final (accuracy proxy for streaming finals)
 *   rssKb            sidecar RSS after the run
 *
 * Usage (on the device):
 *   pnpm exec tsx scripts/eval-voice-asr-stream.ts \
 *     [--sidecar http://127.0.0.1:8788] [--clips <wav-or-dir...>] \
 *     [--max-clips 3] [--max-speech-sec 6] \
 *     [--modes full,prefix,stream,stream-final] \
 *     [--prefix-interval-ms 600] [--stream-interval-ms 200] \
 *     [--sidecar-pid <pid>] [--json] [--out <file>]
 */
import fs from 'node:fs';
import path from 'node:path';
import {
  compactSpeech,
  findPidByCommPrefix,
  parseProcStatTicks,
  readWavPcm16,
  sliceToDuration,
} from './eval-voice-local-stack.js';

const DEFAULT_SIDECAR_URL = 'http://127.0.0.1:8788';
const SAMPLE_RATE = 16_000;
const FRAME_MS = 50;
const REQUEST_TIMEOUT_MS = 30_000;

type Mode = 'full' | 'prefix' | 'stream' | 'stream-final';
const ALL_MODES: Mode[] = ['full', 'prefix', 'stream', 'stream-final'];

interface Args {
  sidecar: string;
  clips: string[];
  maxClips: number;
  maxSpeechSec: number;
  modes: Mode[];
  prefixIntervalMs: number;
  streamIntervalMs: number;
  sidecarPid?: number;
  json: boolean;
  out?: string;
}

function parseArgs(argv: string[]): Args {
  const args: Args = {
    sidecar: DEFAULT_SIDECAR_URL,
    clips: [],
    maxClips: 3,
    maxSpeechSec: 6,
    modes: [...ALL_MODES],
    prefixIntervalMs: 600,
    streamIntervalMs: 200,
    json: false,
  };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    const num = (fallback: number): number => {
      const v = Number(argv[++i]);
      return Number.isFinite(v) ? v : fallback;
    };
    if (arg === '--sidecar') args.sidecar = (argv[++i] ?? '').replace(/\/+$/, '');
    else if (arg === '--max-clips') args.maxClips = Math.max(1, num(3));
    else if (arg === '--max-speech-sec') args.maxSpeechSec = Math.max(0.5, num(6));
    else if (arg === '--prefix-interval-ms') args.prefixIntervalMs = Math.max(100, num(600));
    else if (arg === '--stream-interval-ms') args.streamIntervalMs = Math.max(50, num(200));
    else if (arg === '--sidecar-pid') args.sidecarPid = Math.round(num(0));
    else if (arg === '--modes') {
      const raw = (argv[++i] ?? '').split(',').map((m) => m.trim()) as string[];
      const picked = raw.filter((m): m is Mode => (ALL_MODES as string[]).includes(m));
      if (picked.length > 0) args.modes = picked;
    } else if (arg === '--json') args.json = true;
    else if (arg === '--out') args.out = argv[++i];
    else if (!arg.startsWith('-')) args.clips.push(arg);
  }
  args.sidecar ||= DEFAULT_SIDECAR_URL;
  return args;
}

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

function findWavFiles(dir: string, acc: string[] = []): string[] {
  if (!fs.existsSync(dir)) return acc;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) findWavFiles(full, acc);
    else if (entry.name.endsWith('.wav')) acc.push(full);
  }
  return acc;
}

interface SpeechClip {
  file: string;
  pcm: Buffer;
  audioMs: number;
}

function loadClips(args: Args): SpeechClip[] {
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
  const clips: SpeechClip[] = [];
  for (const file of files) {
    try {
      const wav = readWavPcm16(file);
      const speech = compactSpeech(wav.pcm, wav.sampleRate);
      if (speech.length < 3200) continue;
      const sliced = sliceToDuration(speech, SAMPLE_RATE, args.maxSpeechSec * 1000);
      clips.push({
        file: path.basename(file),
        pcm: sliced.pcm,
        audioMs: Math.round((sliced.pcm.length / 2 / SAMPLE_RATE) * 1000),
      });
    } catch {
      // skip unreadable clips
    }
  }
  return clips;
}

function toBody(buf: Buffer): Uint8Array<ArrayBuffer> {
  const out = new Uint8Array(new ArrayBuffer(buf.byteLength));
  out.set(buf);
  return out;
}

// CPU / RSS readers (/proc; omitted on non-Linux).
function readCpuTicks(pid: number | undefined): number | undefined {
  if (pid === undefined) return undefined;
  try {
    return parseProcStatTicks(fs.readFileSync(`/proc/${pid}/stat`, 'utf8'));
  } catch {
    return undefined;
  }
}

function readRssKb(pid: number | undefined): number | undefined {
  if (pid === undefined) return undefined;
  try {
    const text = fs.readFileSync(`/proc/${pid}/status`, 'utf8');
    const m = /^VmRSS:\s+(\d+)\s+kB/m.exec(text);
    return m ? Number(m[1]) : undefined;
  } catch {
    return undefined;
  }
}

function cpuMsSince(pid: number | undefined, startTicks: number | undefined): number | undefined {
  if (pid === undefined || startTicks === undefined) return undefined;
  const end = readCpuTicks(pid);
  if (end === undefined) return undefined;
  return ((end - startTicks) / 100) * 1000;
}

// ---------------------------------------------------------------------------
// HTTP primitives
// ---------------------------------------------------------------------------

async function postSttFull(baseUrl: string, pcm: Buffer, signal?: AbortSignal): Promise<string> {
  const res = await fetch(`${baseUrl}/stt?sr=${SAMPLE_RATE}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/octet-stream', Accept: 'text/plain' },
    body: toBody(pcm),
    signal: signal ?? AbortSignal.timeout(REQUEST_TIMEOUT_MS),
  });
  if (!res.ok) throw new Error(`/stt HTTP ${res.status}: ${(await res.text()).slice(0, 120)}`);
  return (await res.text()).trim();
}

async function postStreamDelta(
  baseUrl: string,
  id: string,
  pcm: Buffer,
  eof: boolean,
  signal?: AbortSignal,
): Promise<string> {
  const url =
    `${baseUrl}/stt/stream?id=${encodeURIComponent(id)}&sr=${SAMPLE_RATE}` + (eof ? '&eof=1' : '');
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/octet-stream', Accept: 'application/json' },
    body: toBody(pcm),
    signal: signal ?? AbortSignal.timeout(REQUEST_TIMEOUT_MS),
  });
  if (!res.ok)
    throw new Error(`/stt/stream HTTP ${res.status}: ${(await res.text()).slice(0, 120)}`);
  const json = (await res.json()) as { text?: unknown };
  return typeof json.text === 'string' ? json.text.trim() : '';
}

// ---------------------------------------------------------------------------
// Character error rate (Levenshtein over unicode chars)
// ---------------------------------------------------------------------------

function cer(ref: string, hyp: string): number {
  const a = [...ref.trim()];
  const b = [...hyp.trim()];
  const m = a.length;
  const n = b.length;
  if (m === 0) return n === 0 ? 0 : 1;
  let prev = Array.from({ length: n + 1 }, (_, j) => j);
  for (let i = 1; i <= m; i++) {
    const cur = new Array<number>(n + 1);
    cur[0] = i;
    for (let j = 1; j <= n; j++) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      cur[j] = Math.min(prev[j]! + 1, cur[j - 1]! + 1, prev[j - 1]! + cost);
    }
    prev = cur;
  }
  return prev[n]! / m;
}

// ---------------------------------------------------------------------------
// One clip replay in one mode
// ---------------------------------------------------------------------------

interface ModeSample {
  clip: string;
  mode: Mode;
  audioMs: number;
  firstPartialMs?: number;
  partialUpdates: number;
  lastPartialChars?: number;
  finalMs?: number;
  finalChars?: number;
  sensevoiceFinalMs?: number;
  streamFinalMs?: number;
  cerFinalVsSenseVoice?: number;
  cerLastPartialVsFinal?: number;
  cpuMs?: number;
  loadFactor?: number;
  rssKb?: number;
  error?: string;
}

interface RunState {
  partialTimer?: ReturnType<typeof setInterval>;
  partialAbort: AbortController | null;
  partialBusy: boolean;
  partialRun: Promise<void> | null;
  lastPartial: string;
  lastPartialChars: number;
  partialUpdates: number;
  firstPartialAt?: number;
}

async function runMode(
  args: Args,
  pid: number | undefined,
  clip: SpeechClip,
  mode: Mode,
  clipIndex: number,
): Promise<ModeSample> {
  const sample: ModeSample = {
    clip: clip.file,
    mode,
    audioMs: clip.audioMs,
    partialUpdates: 0,
  };
  const streamId = `bench-${mode}-${clipIndex}-${Date.now()}`;
  const startTicks = readCpuTicks(pid);
  const t0 = Date.now();

  const state: RunState = {
    partialAbort: null,
    partialBusy: false,
    partialRun: null,
    lastPartial: '',
    lastPartialChars: 0,
    partialUpdates: 0,
  };

  const chunks: Buffer[] = [];
  let bufferedBytes = 0;
  let streamSent = 0;

  const notePartial = (raw: string): void => {
    const text = raw.trim();
    if (!text || text === state.lastPartial) return;
    state.lastPartial = text;
    state.lastPartialChars = [...text].length;
    state.partialUpdates += 1;
    state.firstPartialAt ??= Date.now() - t0;
  };

  const partialTick = async (): Promise<void> => {
    if (state.partialBusy || bufferedBytes === 0) return;
    const ac = new AbortController();
    state.partialBusy = true;
    state.partialAbort = ac;
    try {
      const all = Buffer.concat(chunks, bufferedBytes);
      if (mode === 'prefix') {
        const text = await postSttFull(args.sidecar, all, ac.signal);
        notePartial(text);
      } else {
        const delta = Buffer.from(all.subarray(streamSent));
        if (delta.length === 0) return;
        const text = await postStreamDelta(args.sidecar, streamId, delta, false, ac.signal);
        streamSent += delta.length;
        notePartial(text);
      }
    } catch {
      // Best-effort, like the adapter.
    } finally {
      if (state.partialAbort === ac) state.partialAbort = null;
      state.partialBusy = false;
    }
  };

  const partialInterval = mode === 'prefix' ? args.prefixIntervalMs : args.streamIntervalMs;
  if (mode === 'prefix' || mode === 'stream' || mode === 'stream-final') {
    state.partialTimer = setInterval(() => {
      if (state.partialBusy) return;
      const run = partialTick().finally(() => {
        if (state.partialRun === run) state.partialRun = null;
      });
      state.partialRun = run;
    }, partialInterval);
  }

  // Feed the utterance at real-time pace.
  const frameBytes = Math.floor((SAMPLE_RATE * FRAME_MS) / 1000) * 2;
  const frames: Buffer[] = [];
  for (let offset = 0; offset < clip.pcm.length; offset += frameBytes) {
    frames.push(clip.pcm.subarray(offset, Math.min(clip.pcm.length, offset + frameBytes)));
  }
  for (let index = 0; index < frames.length; index++) {
    const due = t0 + (index + 1) * FRAME_MS;
    await sleep(Math.max(0, due - Date.now()));
    const frame = frames[index];
    if (frame && frame.length > 0) {
      chunks.push(frame);
      bufferedBytes += frame.length;
    }
  }
  const endpointAt = Date.now();

  if (state.partialTimer) clearInterval(state.partialTimer);
  const pending = state.partialRun;

  try {
    if (mode === 'full' || mode === 'prefix') {
      const finalStart = Date.now();
      const text = await postSttFull(args.sidecar, clip.pcm);
      sample.finalMs = Date.now() - finalStart;
      sample.finalChars = [...text].length;
      sample.cerLastPartialVsFinal = state.lastPartial ? cer(text, state.lastPartial) : undefined;
      if (mode === 'full') sample.sensevoiceFinalMs = sample.finalMs;
    } else {
      const all = Buffer.concat(chunks, bufferedBytes);
      const rest = all.subarray(Math.min(streamSent, all.length));
      // The adapter runs the streaming eof cleanup and the SenseVoice final in
      // parallel (different sidecar mutexes); mirror that here.
      const streamStartedAt = Date.now();
      const streamFinalPromise = (async (): Promise<string> => {
        if (pending) await pending.catch(() => undefined);
        return postStreamDelta(args.sidecar, streamId, rest, true);
      })();
      if (mode === 'stream-final') {
        const streamFinal = await streamFinalPromise;
        sample.streamFinalMs = Date.now() - streamStartedAt;
        sample.finalMs = sample.streamFinalMs;
        sample.finalChars = [...streamFinal].length;
        sample.cerLastPartialVsFinal = streamFinal
          ? cer(streamFinal, state.lastPartial)
          : undefined;
      } else {
        const svStart = Date.now();
        const svPromise = postSttFull(args.sidecar, clip.pcm).then((text) => {
          sample.sensevoiceFinalMs = Date.now() - svStart;
          return text;
        });
        const [svText, streamFinal] = await Promise.all([svPromise, streamFinalPromise]);
        sample.sensevoiceFinalMs ??= Date.now() - svStart;
        sample.streamFinalMs = Date.now() - streamStartedAt;
        sample.finalMs = sample.sensevoiceFinalMs;
        sample.finalChars = [...svText].length;
        sample.cerFinalVsSenseVoice = cer(svText, streamFinal);
        sample.cerLastPartialVsFinal = state.lastPartial
          ? cer(svText, state.lastPartial)
          : undefined;
      }
    }
  } catch (err) {
    sample.error = err instanceof Error ? err.message : String(err);
  }

  sample.firstPartialMs = state.firstPartialAt;
  sample.partialUpdates = state.partialUpdates;
  sample.lastPartialChars = state.lastPartialChars || undefined;
  const cpuMs = cpuMsSince(pid, startTicks);
  if (cpuMs !== undefined) {
    sample.cpuMs = Math.round(cpuMs * 10) / 10;
    sample.loadFactor = Math.round((cpuMs / Math.max(1, clip.audioMs)) * 1000) / 1000;
  }
  const rss = readRssKb(pid);
  if (rss !== undefined) sample.rssKb = rss;
  void endpointAt;
  return sample;
}

// ---------------------------------------------------------------------------
// Main
// ---------------------------------------------------------------------------

function median(values: number[]): number | undefined {
  const filtered = values.filter((v) => Number.isFinite(v));
  if (filtered.length === 0) return undefined;
  const sorted = [...filtered].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? sorted[mid] : ((sorted[mid - 1] ?? 0) + (sorted[mid] ?? 0)) / 2;
}

function round1(v: number): number {
  return Math.round(v * 10) / 10;
}
function round3(v: number): number {
  return Math.round(v * 1000) / 1000;
}

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2));
  const health = (await fetch(`${args.sidecar}/health`, {
    signal: AbortSignal.timeout(5000),
  }).then(async (res) => {
    if (!res.ok) throw new Error(`health HTTP ${res.status}`);
    return (await res.json()) as {
      ok?: boolean;
      tts?: boolean | number;
      asr?: boolean | number;
      stream?: boolean | number;
      tts_threads?: number;
      asr_threads?: number;
      stream_threads?: number;
    };
  })) as {
    ok?: boolean;
    tts?: boolean | number;
    asr?: boolean | number;
    stream?: boolean | number;
    tts_threads?: number;
    asr_threads?: number;
    stream_threads?: number;
  };
  if (args.modes.some((m) => m === 'stream' || m === 'stream-final') && !health.stream) {
    throw new Error('streaming ASR model not loaded on the sidecar (health.stream false)');
  }
  const pid = args.sidecarPid ?? findPidByCommPrefix('sherpa-voice');
  const clips = loadClips(args);
  if (clips.length === 0) throw new Error('No usable speech clips found; pass --clips');
  const rssBefore = readRssKb(pid);

  const samples: ModeSample[] = [];
  for (const clip of clips) {
    for (let index = 0; index < args.modes.length; index++) {
      const mode = args.modes[index]!;
      const sample = await runMode(args, pid, clip, mode, index);
      samples.push(sample);
      await sleep(150);
    }
  }

  const byMode: Record<string, Record<string, unknown>> = {};
  for (const mode of args.modes) {
    const rows = samples.filter((s) => s.mode === mode && !s.error);
    byMode[mode] = {
      runs: rows.length,
      firstPartialMsMedian: median(rows.map((r) => r.firstPartialMs ?? Number.NaN)),
      partialUpdatesMedian: median(rows.map((r) => r.partialUpdates)),
      finalMsMedian: median(rows.map((r) => r.finalMs ?? Number.NaN)),
      streamFinalMsMedian: median(rows.map((r) => r.streamFinalMs ?? Number.NaN)),
      sensevoiceFinalMsMedian: median(rows.map((r) => r.sensevoiceFinalMs ?? Number.NaN)),
      lastPartialCharsMedian: median(rows.map((r) => r.lastPartialChars ?? Number.NaN)),
      cerLastPartialVsFinalMedian: median(rows.map((r) => r.cerLastPartialVsFinal ?? Number.NaN)),
      cerFinalVsSenseVoiceMedian: median(rows.map((r) => r.cerFinalVsSenseVoice ?? Number.NaN)),
      cpuMsMedian: median(rows.map((r) => r.cpuMs ?? Number.NaN)),
      loadFactorMedian: median(rows.map((r) => r.loadFactor ?? Number.NaN)),
      errors: samples.filter((s) => s.mode === mode && s.error).length,
    };
    for (const key of [
      'firstPartialMsMedian',
      'finalMsMedian',
      'streamFinalMsMedian',
      'sensevoiceFinalMsMedian',
      'cpuMsMedian',
    ] as const) {
      const value = byMode[mode]![key];
      if (typeof value === 'number') byMode[mode]![key] = round1(value);
    }
    for (const key of ['cerLastPartialVsFinalMedian', 'cerFinalVsSenseVoiceMedian'] as const) {
      const value = byMode[mode]![key];
      if (typeof value === 'number') byMode[mode]![key] = round3(value);
    }
    const lf = byMode[mode]!['loadFactorMedian'];
    if (typeof lf === 'number') byMode[mode]!['loadFactorMedian'] = round3(lf);
  }

  const report = {
    generatedAt: new Date().toISOString(),
    sidecar: args.sidecar,
    health,
    sidecarPid: pid,
    rssBeforeKb: rssBefore,
    modeCount: args.modes,
    options: {
      prefixIntervalMs: args.prefixIntervalMs,
      streamIntervalMs: args.streamIntervalMs,
      maxSpeechSec: args.maxSpeechSec,
    },
    summary: byMode,
    samples,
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

  console.log(
    `\nsidecar ${args.sidecar} threads: tts=${health.tts_threads} asr=${health.asr_threads} stream=${health.stream_threads} pid=${pid} rssBefore=${rssBefore ? Math.round(rssBefore / 1024) : 'n/a'}MB`,
  );
  console.log(
    '\nmode         runs firstPartial partialUpdates lastChars lastPartialCER finalMs   streamFinalMs svFinalMs   cerVsSV   cpuMs   loadFactor',
  );
  for (const mode of args.modes) {
    const s = byMode[mode]!;
    const f = (v: unknown, digits = 0): string =>
      typeof v === 'number' ? v.toFixed(digits) : 'n/a';
    console.log(
      `${mode.padEnd(12)} ${String(s.runs).padStart(4)} ${f(s.firstPartialMsMedian).padStart(12)} ` +
        `${f(s.partialUpdatesMedian).padStart(13)} ${f(s.lastPartialCharsMedian).padStart(9)} ` +
        `${f(s.cerLastPartialVsFinalMedian, 3).padStart(12)} ${f(s.finalMsMedian).padStart(8)} ` +
        `${f(s.streamFinalMsMedian).padStart(12)} ${f(s.sensevoiceFinalMsMedian).padStart(9)} ` +
        `${f(s.cerFinalVsSenseVoiceMedian, 3).padStart(9)} ${f(s.cpuMsMedian).padStart(7)} ` +
        `${f(s.loadFactorMedian, 3).padStart(10)}`,
    );
  }
  console.log(
    '(medians; finalMs = chosen finalizer latency after endpoint; cpuMs = device CPU time)',
  );
}

main().catch((err: unknown) => {
  console.error(err instanceof Error ? err.message : String(err));
  process.exit(1);
});
