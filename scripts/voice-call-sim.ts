/**
 * voice-call-sim — drive real `/ws/voice` calls with recorded PCM so the
 * gateway's end-to-end voice metrics (and the ASR/LLM/TTS breakdown) can be
 * measured without a human speaking into a browser.
 *
 * It creates a temporary WebUI session (unless --session-id is given), opens a
 * cascade call, streams one recorded utterance in real time (compacted to
 * continuous speech, capped at --max-speech-sec, plus trailing silence to
 * trigger the server endpoint), waits for the reply to finish (state back to
 * listening) and hangs up. Timings come from the real protocol events;
 * transcripts/audio are never stored in the report (character counts and
 * millisecond timings only).
 *
 * Usage (on the device, or against a reachable gateway):
 *   pnpm exec tsx scripts/voice-call-sim.ts \
 *     [--gateway http://127.0.0.1:9191] [--token <webui token>] \
 *     [--project-id <id>] [--session-id <id>] [--keep-session] \
 *     [--clips <wav-or-dir...>] [--max-clips 3] [--calls 3] \
 *     [--max-speech-sec 6] [--frame-ms 50] [--trailing-silence-ms 1200] \
 *     [--ready-timeout-ms 20000] [--turn-timeout-ms 120000] \
 *     [--between-calls-ms 800] [--json] [--out <file>]
 *
 * Auth: WEBUI_TOKEN from the env or --token (the `/ws/voice` query token and
 * the REST API bearer token are the same value).
 */
import fs from 'node:fs';
import path from 'node:path';
import WebSocket from 'ws';
import { compactSpeech, readWavPcm16, sliceToDuration } from './eval-voice-local-stack.js';

const DEFAULT_GATEWAY_URL = 'http://127.0.0.1:9191';
const DEFAULT_FRAME_MS = 50;
const DEFAULT_TRAILING_SILENCE_MS = 1200;
const DEFAULT_READY_TIMEOUT_MS = 20_000;
const DEFAULT_TURN_TIMEOUT_MS = 120_000;
const DEFAULT_BETWEEN_CALLS_MS = 800;
const DEFAULT_MAX_SPEECH_SEC = 6;
const ASR_SAMPLE_RATE = 16_000;
const TTS_SAMPLE_RATE = 24_000;

interface SimArgs {
  gateway: string;
  token?: string;
  projectId?: string;
  sessionId?: string;
  keepSession: boolean;
  clips: string[];
  maxClips: number;
  calls: number;
  maxSpeechSec: number;
  frameMs: number;
  trailingSilenceMs: number;
  readyTimeoutMs: number;
  turnTimeoutMs: number;
  betweenCallsMs: number;
  json: boolean;
  out?: string;
}

function parseArgs(argv: string[]): SimArgs {
  const args: SimArgs = {
    gateway: DEFAULT_GATEWAY_URL,
    keepSession: false,
    clips: [],
    maxClips: 3,
    calls: 3,
    maxSpeechSec: DEFAULT_MAX_SPEECH_SEC,
    frameMs: DEFAULT_FRAME_MS,
    trailingSilenceMs: DEFAULT_TRAILING_SILENCE_MS,
    readyTimeoutMs: DEFAULT_READY_TIMEOUT_MS,
    turnTimeoutMs: DEFAULT_TURN_TIMEOUT_MS,
    betweenCallsMs: DEFAULT_BETWEEN_CALLS_MS,
    json: false,
  };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    const num = (): number | undefined => {
      const value = Number(argv[++i]);
      return Number.isFinite(value) ? value : undefined;
    };
    if (arg === '--gateway') args.gateway = (argv[++i] ?? '').replace(/\/+$/, '');
    else if (arg === '--token') args.token = argv[++i];
    else if (arg === '--project-id') args.projectId = argv[++i];
    else if (arg === '--session-id') args.sessionId = argv[++i];
    else if (arg === '--keep-session') args.keepSession = true;
    else if (arg === '--max-clips') args.maxClips = Math.max(1, Math.round(num() ?? 3));
    else if (arg === '--calls') args.calls = Math.max(1, Math.round(num() ?? 3));
    else if (arg === '--max-speech-sec') args.maxSpeechSec = Math.max(0.5, num() ?? 6);
    else if (arg === '--frame-ms') args.frameMs = Math.max(10, Math.round(num() ?? 50));
    else if (arg === '--trailing-silence-ms')
      args.trailingSilenceMs = Math.max(200, Math.round(num() ?? 1200));
    else if (arg === '--ready-timeout-ms')
      args.readyTimeoutMs = Math.max(1000, Math.round(num() ?? 20_000));
    else if (arg === '--turn-timeout-ms')
      args.turnTimeoutMs = Math.max(1000, Math.round(num() ?? 120_000));
    else if (arg === '--between-calls-ms')
      args.betweenCallsMs = Math.max(0, Math.round(num() ?? 800));
    else if (arg === '--json') args.json = true;
    else if (arg === '--out') args.out = argv[++i];
    else if (!arg.startsWith('-')) args.clips.push(arg);
  }
  args.gateway ||= DEFAULT_GATEWAY_URL;
  return args;
}

// ---------------------------------------------------------------------------
// REST helpers
// ---------------------------------------------------------------------------

async function apiRequest(
  gateway: string,
  token: string,
  method: 'GET' | 'POST',
  pathname: string,
  body?: unknown,
): Promise<unknown> {
  const res = await fetch(`${gateway}${pathname}`, {
    method,
    headers: {
      Authorization: `Bearer ${token}`,
      ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
    },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    signal: AbortSignal.timeout(10_000),
  });
  if (!res.ok) {
    const detail = await res.text().catch(() => '');
    throw new Error(`HTTP ${res.status} ${method} ${pathname}: ${detail.slice(0, 200)}`);
  }
  return res.json();
}

function firstProjectId(payload: unknown): string | undefined {
  const rows = Array.isArray(payload)
    ? payload
    : Array.isArray((payload as { projects?: unknown[] })?.projects)
      ? (payload as { projects: unknown[] }).projects
      : Array.isArray((payload as { items?: unknown[] })?.items)
        ? (payload as { items: unknown[] }).items
        : [];
  for (const row of rows) {
    if (row && typeof row === 'object' && typeof (row as { id?: unknown }).id === 'string') {
      return (row as { id: string }).id;
    }
  }
  return undefined;
}

type MetricsSnapshotLike = {
  counters?: Record<string, number>;
  histograms?: Record<string, { count?: number; p50?: number; p95?: number }>;
  activeCalls?: number;
};

// ---------------------------------------------------------------------------
// Clip helpers (local recordings -> compacted speech slices)
// ---------------------------------------------------------------------------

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

function loadSpeechClips(args: SimArgs): SpeechClip[] {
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
      if (speech.length < 3200) continue; // < 100 ms of speech: unusable
      const sliced = sliceToDuration(speech, ASR_SAMPLE_RATE, args.maxSpeechSec * 1000);
      clips.push({
        file: path.basename(file),
        pcm: sliced.pcm,
        audioMs: Math.round((sliced.pcm.length / 2 / ASR_SAMPLE_RATE) * 1000),
      });
    } catch {
      // Skip unreadable clips; the report lists what was used.
    }
  }
  return clips;
}

// ---------------------------------------------------------------------------
// One simulated call
// ---------------------------------------------------------------------------

type JsonMessage = Record<string, unknown> & { type?: string };

interface CallReport {
  callIndex: number;
  clip: string;
  clipAudioMs: number;
  readyMs?: number;
  speechStartMs?: number;
  speechEndServerMs?: number;
  firstPartialMs?: number;
  partialCount?: number;
  lastPartialChars?: number;
  asrFinalMs?: number;
  asrFinalChars?: number;
  turnStartMs?: number;
  firstCaptionMs?: number;
  firstAnswerChunkMs?: number;
  listeningMs?: number;
  waitingUserMs?: number;
  speechEndToAsrFinalMs?: number;
  asrFinalToTurnStartMs?: number;
  turnStartToFirstAnswerChunkMs?: number;
  speechEndToFirstAnswerChunkMs?: number;
  answerAudioMs?: number;
  answerChunks?: number;
  states: string[];
  finishReason: string;
  error?: string;
}

function simulateCall(
  args: SimArgs,
  token: string,
  projectId: string,
  sessionId: string,
  callIndex: number,
  clip: SpeechClip,
): Promise<CallReport> {
  const report: CallReport = {
    callIndex,
    clip: clip.file,
    clipAudioMs: clip.audioMs,
    states: [],
    finishReason: 'unknown',
  };
  const wsBase = args.gateway.replace(/^http(s?):\/\//, 'ws$1://');
  const url =
    `${wsBase}/ws/voice?token=${encodeURIComponent(token)}` +
    `&projectId=${encodeURIComponent(projectId)}&sessionId=${encodeURIComponent(sessionId)}`;
  const ws = new WebSocket(url);

  return new Promise<CallReport>((resolve) => {
    let t0 = Date.now();
    let finished = false;
    let ready = false;
    let asrFinalSeen = false;
    let turnStarted = false;
    let speechEndAt: number | undefined;
    let asrFinalAt: number | undefined;
    let turnStartAt: number | undefined;
    let firstChunkSeen = false;
    let answerBytes = 0;
    let answerChunks = 0;
    const timers = new Set<ReturnType<typeof setTimeout>>();

    const schedule = (fn: () => void, ms: number): ReturnType<typeof setTimeout> => {
      const timer = setTimeout(() => {
        timers.delete(timer);
        fn();
      }, ms);
      timers.add(timer);
      return timer;
    };

    const mark = <K extends keyof CallReport>(key: K, at: number): void => {
      if (report[key] === undefined) {
        (report as unknown as Record<string, unknown>)[key] = at - t0;
      }
    };

    const noteFirstChunk = (at: number): void => {
      if (firstChunkSeen) return;
      firstChunkSeen = true;
      mark('firstAnswerChunkMs', at);
      if (turnStartAt !== undefined && report.turnStartToFirstAnswerChunkMs === undefined) {
        report.turnStartToFirstAnswerChunkMs = at - turnStartAt;
      }
      if (speechEndAt !== undefined && report.speechEndToFirstAnswerChunkMs === undefined) {
        report.speechEndToFirstAnswerChunkMs = at - speechEndAt;
      }
    };

    const finish = (reason: string): void => {
      if (finished) return;
      report.finishReason = reason;
      report.answerAudioMs = Math.round((answerBytes / 2 / TTS_SAMPLE_RATE) * 1000);
      report.answerChunks = answerChunks;
      finished = true;
      for (const timer of timers) clearTimeout(timer);
      timers.clear();
      try {
        if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify({ type: 'call.end' }));
      } catch {
        /* socket already closing */
      }
      try {
        ws.close();
      } catch {
        /* ignore */
      }
      resolve(report);
    };

    const readyTimer = schedule(() => finish('ready_timeout'), args.readyTimeoutMs);

    ws.on('open', () => {
      t0 = Date.now();
      ws.send(
        JSON.stringify({
          type: 'call.start',
          protocol: 1,
          mode: 'cascade',
          inputFormat: { encoding: 'pcm_s16le', sampleRate: ASR_SAMPLE_RATE, channels: 1 },
          outputFormat: { encoding: 'pcm_s16le', sampleRate: TTS_SAMPLE_RATE, channels: 1 },
          playbackAck: false,
        }),
      );
    });

    const handleJson = (msg: JsonMessage): void => {
      switch (msg.type) {
        case 'ready': {
          if (ready) break;
          ready = true;
          timers.delete(readyTimer);
          clearTimeout(readyTimer);
          mark('readyMs', Date.now());
          void streamUtterance();
          break;
        }
        case 'speech.start': {
          mark('speechStartMs', Date.now());
          break;
        }
        case 'speech.end': {
          const at = Date.now();
          report.speechEndServerMs = at - t0;
          speechEndAt ??= at;
          break;
        }
        case 'asr.partial': {
          const at = Date.now();
          mark('firstPartialMs', at);
          report.partialCount = (report.partialCount ?? 0) + 1;
          if (typeof msg.text === 'string') report.lastPartialChars = [...msg.text].length;
          break;
        }
        case 'asr.final': {
          const at = Date.now();
          mark('asrFinalMs', at);
          asrFinalAt ??= at;
          asrFinalSeen = true;
          report.asrFinalChars = typeof msg.text === 'string' ? [...msg.text].length : 0;
          if (speechEndAt !== undefined && report.speechEndToAsrFinalMs === undefined) {
            report.speechEndToAsrFinalMs = at - speechEndAt;
          }
          break;
        }
        case 'turn.start': {
          const at = Date.now();
          mark('turnStartMs', at);
          turnStartAt ??= at;
          turnStarted = true;
          if (asrFinalAt !== undefined && report.asrFinalToTurnStartMs === undefined) {
            report.asrFinalToTurnStartMs = at - asrFinalAt;
          }
          break;
        }
        case 'caption': {
          mark('firstCaptionMs', Date.now());
          break;
        }
        case 'audio.start': {
          noteFirstChunk(Date.now());
          break;
        }
        case 'state': {
          if (typeof msg.state !== 'string') break;
          report.states.push(msg.state);
          if (msg.state === 'listening' && (asrFinalSeen || turnStarted)) {
            mark('listeningMs', Date.now());
            finish('listening');
          } else if (msg.state === 'waiting_user' && turnStarted) {
            mark('waitingUserMs', Date.now());
            finish('waiting_user');
          }
          break;
        }
        case 'call.end': {
          finish(typeof msg.reason === 'string' ? `call_end:${msg.reason}` : 'call_end');
          break;
        }
        case 'error': {
          report.error = `${String(msg.code ?? 'error')}: ${String(msg.message ?? '')}`.slice(
            0,
            200,
          );
          if (msg.recoverable !== true) finish('error');
          break;
        }
        default:
          break;
      }
    };

    ws.on('message', (data: WebSocket.RawData, isBinary: boolean) => {
      if (isBinary) {
        const bytes = Array.isArray(data)
          ? data.reduce((sum, part) => sum + part.length, 0)
          : data.byteLength;
        if (bytes > 0) {
          noteFirstChunk(Date.now());
          answerChunks += 1;
          answerBytes += bytes;
        }
        return;
      }
      let parsed: unknown;
      try {
        parsed = JSON.parse(Buffer.isBuffer(data) ? data.toString('utf8') : String(data));
      } catch {
        return;
      }
      if (parsed && typeof parsed === 'object') handleJson(parsed as JsonMessage);
    });

    ws.on('close', (code: number) => {
      // A close right after our own call.end carries no status (1005) or a
      // normal going-away (1001) — not a failure.
      if (!finished && code !== 1000 && code !== 1001 && code !== 1005 && !report.error) {
        report.error = `close_${code}`;
      }
      finish(`closed_${code}`);
    });
    ws.on('error', (err: Error) => {
      report.error = `ws_error: ${err.message}`;
      finish('ws_error');
    });

    async function streamUtterance(): Promise<void> {
      const frameBytes = Math.floor((ASR_SAMPLE_RATE * args.frameMs) / 1000) * 2;
      const silence = Buffer.alloc(
        Math.round((args.trailingSilenceMs / 1000) * ASR_SAMPLE_RATE) * 2,
      );
      const frames: Buffer[] = [];
      for (let offset = 0; offset < clip.pcm.length; offset += frameBytes) {
        frames.push(clip.pcm.subarray(offset, Math.min(clip.pcm.length, offset + frameBytes)));
      }
      for (let offset = 0; offset < silence.length; offset += frameBytes) {
        frames.push(silence.subarray(offset, Math.min(silence.length, offset + frameBytes)));
      }
      const streamStart = Date.now();
      schedule(() => finish('turn_timeout'), args.turnTimeoutMs);
      for (let index = 0; index < frames.length; index++) {
        const due = streamStart + index * args.frameMs;
        await new Promise<void>((r) => setTimeout(r, Math.max(0, due - Date.now())));
        if (finished || ws.readyState !== WebSocket.OPEN) break;
        const frame = frames[index];
        if (frame && frame.length > 0) ws.send(frame);
      }
    }
  });
}

// ---------------------------------------------------------------------------
// Main
// ---------------------------------------------------------------------------

function median(values: number[]): number | undefined {
  if (values.length === 0) return undefined;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? sorted[mid] : ((sorted[mid - 1] ?? 0) + (sorted[mid] ?? 0)) / 2;
}

function countDelta(
  before: MetricsSnapshotLike,
  after: MetricsSnapshotLike,
): Record<string, number> {
  const out: Record<string, number> = {};
  const keys = new Set([
    ...Object.keys(after.histograms ?? {}),
    ...Object.keys(before.histograms ?? {}),
  ]);
  for (const key of keys) {
    out[key] = (after.histograms?.[key]?.count ?? 0) - (before.histograms?.[key]?.count ?? 0);
  }
  return out;
}

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2));
  const token = args.token ?? process.env.WEBUI_TOKEN;
  if (!token) throw new Error('Missing token: pass --token or set WEBUI_TOKEN');
  let projectId = args.projectId;
  if (!projectId && !args.sessionId) {
    projectId = firstProjectId(await apiRequest(args.gateway, token, 'GET', '/api/projects'));
    if (!projectId) throw new Error('No project found; pass --project-id');
  }
  let sessionId = args.sessionId;
  let createdSession = false;
  if (!sessionId) {
    if (!projectId) throw new Error('--session-id needs --project-id as well');
    const created = (await apiRequest(
      args.gateway,
      token,
      'POST',
      `/api/projects/${encodeURIComponent(projectId)}/sessions`,
      { baseTitle: `voice-call-sim-${Date.now()}` },
    )) as { id?: string };
    if (typeof created.id !== 'string' || !created.id) {
      throw new Error('Session create response had no id');
    }
    sessionId = created.id;
    createdSession = true;
  }

  const clips = loadSpeechClips(args);
  if (clips.length === 0) throw new Error('No usable recorded speech clips found; pass --clips');

  let before: MetricsSnapshotLike = { histograms: {} };
  let after: MetricsSnapshotLike = { histograms: {} };
  const calls: CallReport[] = [];
  try {
    before = (await apiRequest(
      args.gateway,
      token,
      'GET',
      '/api/voice/metrics',
    )) as MetricsSnapshotLike;
    for (let index = 0; index < args.calls; index++) {
      const clip = clips[index % clips.length]!;
      const report = await simulateCall(args, token, projectId!, sessionId!, index, clip);
      calls.push(report);
      if (index < args.calls - 1) {
        await new Promise((resolve) => setTimeout(resolve, args.betweenCallsMs));
      }
    }
    after = (await apiRequest(
      args.gateway,
      token,
      'GET',
      '/api/voice/metrics',
    )) as MetricsSnapshotLike;
  } finally {
    if (createdSession && !args.keepSession) {
      try {
        await apiRequest(args.gateway, token, 'POST', '/api/sessions/delete', { ids: [sessionId] });
      } catch (err) {
        console.error(
          `warning: failed to delete test session ${sessionId}: ` +
            (err instanceof Error ? err.message : String(err)),
        );
      }
    }
  }

  const pick = (key: keyof CallReport): number[] =>
    calls.map((call) => call[key]).filter((value): value is number => typeof value === 'number');
  const summary = {
    calls: calls.length,
    clips: clips.map((clip) => ({ file: clip.file, audioMs: clip.audioMs })),
    mediansMs: {
      readyMs: median(pick('readyMs')),
      speechStartMs: median(pick('speechStartMs')),
      speechEndServerMs: median(pick('speechEndServerMs')),
      firstPartialMs: median(pick('firstPartialMs')),
      partialCountMedian: median(pick('partialCount')),
      speechEndToAsrFinalMs: median(pick('speechEndToAsrFinalMs')),
      asrFinalToTurnStartMs: median(pick('asrFinalToTurnStartMs')),
      turnStartMs: median(pick('turnStartMs')),
      turnStartToFirstAnswerChunkMs: median(pick('turnStartToFirstAnswerChunkMs')),
      firstAnswerChunkMs: median(pick('firstAnswerChunkMs')),
      speechEndToFirstAnswerChunkMs: median(pick('speechEndToFirstAnswerChunkMs')),
      answerAudioMs: median(pick('answerAudioMs')),
    },
    metricsCountDelta: countDelta(before, after),
  };

  const report = {
    generatedAt: new Date().toISOString(),
    gateway: args.gateway,
    projectId,
    sessionId,
    createdSessionDeleted: createdSession && !args.keepSession,
    options: {
      calls: args.calls,
      maxSpeechSec: args.maxSpeechSec,
      frameMs: args.frameMs,
      trailingSilenceMs: args.trailingSilenceMs,
      turnTimeoutMs: args.turnTimeoutMs,
    },
    summary,
    calls,
    metricsBefore: before,
    metricsAfter: after,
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

  const fmt = (value: number | undefined): string =>
    value === undefined ? 'n/a' : `${Math.round(value)}ms`;
  for (const call of calls) {
    console.log(
      `call#${call.callIndex} ${call.clip} (${call.clipAudioMs}ms speech): finish=${call.finishReason} ` +
        `ready=${fmt(call.readyMs)} speech.end=${fmt(call.speechEndServerMs)} ` +
        `partials=${call.partialCount ?? 0}(first=${fmt(call.firstPartialMs)},${call.lastPartialChars ?? '?'}ch) ` +
        `asr.final=${fmt(call.asrFinalMs)}(${call.asrFinalChars ?? '?'}ch) ` +
        `turn.start=${fmt(call.turnStartMs)} firstChunk=${fmt(call.firstAnswerChunkMs)} ` +
        `audio=${fmt(call.answerAudioMs)}(${call.answerChunks ?? 0} chunks)` +
        (call.error ? ` ERROR ${call.error}` : ''),
    );
  }
  console.log('\nmedians (ms):');
  console.log(JSON.stringify(summary.mediansMs, null, 2));
  console.log('\nhistogram count delta:');
  console.log(JSON.stringify(summary.metricsCountDelta, null, 2));
}

main().catch((err: unknown) => {
  console.error(err instanceof Error ? err.message : String(err));
  process.exit(1);
});
