/**
 * Wave 4 integration: foreground dialogue brain wired into the live voice call
 * session (src/voice/session.ts) and service (src/voice/service.ts).
 *
 * Reuses the core.test.ts fake harness style (fake ws / STT / TTS / runner) but
 * self-contained. The FakeTurnRunner does NOT run the real semantic tracker, so
 * tests emit semantic events through `req.onSemanticEvent` in the same
 * tap -> semantic order the real turn-runner publishes.
 */

import { afterEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { voiceSectionSchema } from '../../src/voice/config.js';
import { FillerAudioCache } from '../../src/voice/filler-cache.js';
import { VoiceMetricsCollector } from '../../src/voice/metrics.js';
import { VoiceCallSession, type VoiceCallSessionDeps } from '../../src/voice/session.js';
import type {
  StreamingSTTCallbacks,
  StreamingSTTOptions,
  StreamingSTTProvider,
  StreamingSTTSession,
} from '../../src/media-providers/stt/streaming.js';
import type {
  TTSProvider,
  TTSStream,
  TTSStreamOptions,
} from '../../src/media-providers/tts/types.js';
import type { DialogueLlm, SemanticEvent, TaskDigest } from '../../src/voice/dialogue/types.js';
import type {
  VoiceSocketLike,
  VoiceTurnHandle,
  VoiceTurnRequest,
  VoiceTurnRunner,
  VoiceTurnTapEvent,
} from '../../src/voice/types.js';

// ---------------------------------------------------------------------------
// Fakes (mirrors tests/voice/core.test.ts)
// ---------------------------------------------------------------------------

class FakeWs implements VoiceSocketLike {
  sent: Array<string | Buffer> = [];
  bufferedAmount = 0;
  send(data: string | Buffer): void {
    this.sent.push(data);
  }
  close(): void {}
  json(): Array<Record<string, unknown>> {
    return this.sent
      .filter((item): item is string => typeof item === 'string')
      .map((item) => JSON.parse(item) as Record<string, unknown>);
  }
  messagesOfType(type: string): Array<Record<string, unknown>> {
    return this.json().filter((msg) => msg.type === type);
  }
}

class FakeSttSession implements StreamingSTTSession {
  cb?: StreamingSTTCallbacks;
  pushed: Buffer[] = [];
  endUtterance = vi.fn();
  cancelUtterance = vi.fn();
  close = vi.fn(async () => {});
  pushPcm(frame: Buffer): void {
    this.pushed.push(frame);
  }
  emitFinal(text: string, utteranceId = 'utt-1'): void {
    this.cb?.onFinal?.(text, { utteranceId });
  }
}

class FakeSttProvider implements StreamingSTTProvider {
  id = 'fake-stt';
  readonly session = new FakeSttSession();
  readonly openCalls: Array<{ opts: StreamingSTTOptions; cb: StreamingSTTCallbacks }> = [];
  async open(opts: StreamingSTTOptions, cb: StreamingSTTCallbacks): Promise<StreamingSTTSession> {
    this.openCalls.push({ opts, cb });
    this.session.cb = cb;
    return this.session;
  }
}

interface RecordedTtsCall {
  text: string;
  cancel: ReturnType<typeof vi.fn>;
}

class FakeTtsProvider implements TTSProvider {
  id = 'fake-tts';
  readonly calls: RecordedTtsCall[] = [];

  async synthesizeStream(
    textIterable: AsyncIterable<string>,
    _opts: TTSStreamOptions,
  ): Promise<TTSStream> {
    const cancel = vi.fn();
    const call: RecordedTtsCall = { text: '', cancel };
    this.calls.push(call);
    const chunks: AsyncIterable<Buffer> = {
      [Symbol.asyncIterator]() {
        return (async function* () {
          for await (const part of textIterable) {
            call.text += part;
            if (cancel.mock.calls.length > 0) return;
            yield Buffer.from(`audio:${part}`);
          }
        })();
      },
    };
    return { chunks, cancel };
  }
}

interface PendingTurn {
  turnId: string;
  req: VoiceTurnRequest;
  resolve: () => void;
  reject: (err: unknown) => void;
}

class FakeTurnRunner implements VoiceTurnRunner {
  active = false;
  steerResult = true;
  turnSeq = 0;
  readonly requests: VoiceTurnRequest[] = [];
  readonly turns: PendingTurn[] = [];

  startTurn = vi.fn(async (req: VoiceTurnRequest): Promise<VoiceTurnHandle> => {
    this.active = true;
    this.turnSeq += 1;
    const turnId = `turn-${this.turnSeq}`;
    let resolve!: () => void;
    let reject!: (err: unknown) => void;
    const done = new Promise<void>((res, rej) => {
      resolve = res;
      reject = rej;
    });
    this.requests.push(req);
    this.turns.push({ turnId, req, resolve, reject });
    return { turnId, done };
  });

  steer = vi.fn(
    async (
      _sessionId: string,
      _text: string,
      _clientMsgId?: string,
      _metadata?: Record<string, unknown>,
    ) => this.steerResult,
  );
  abort = vi.fn(async (_sessionId: string) => {
    this.active = false;
  });
  isTurnActive = vi.fn(async (_sessionId: string) => this.active);

  emit(evt: VoiceTurnTapEvent, index = 0): void {
    this.turns[index]?.req.onEvent(evt);
  }

  emitSemantic(evt: SemanticEvent, index = 0): void {
    this.turns[index]?.req.onSemanticEvent?.(evt);
  }

  finish(index = 0): void {
    this.active = false;
    this.turns[index]?.resolve();
  }
}

// ---------------------------------------------------------------------------
// Harness
// ---------------------------------------------------------------------------

const sessions: VoiceCallSession[] = [];
const fillerDirs: string[] = [];

const INPUT_FORMAT = { encoding: 'pcm_s16le', sampleRate: 16000, channels: 1 };
const OUTPUT_FORMAT = { encoding: 'pcm_s16le', sampleRate: 24000, channels: 1 };

const RAW_SCREEN =
  `# 任务执行结果\n\n这是**很长**的原始 Markdown 输出，RAWSCREENTOKEN 出现在这里，` +
  `还包含大量不适合直接朗读的细节内容。`.repeat(3);

function makeConfig(dialogueOverrides?: Record<string, unknown>) {
  return voiceSectionSchema.parse({
    enabled: true,
    stt: { provider: 'fake-stt', model: 'fake-model' },
    ...(dialogueOverrides ? { dialogue: dialogueOverrides } : {}),
  });
}

function makeSession(
  options: {
    dialogue?: Record<string, unknown>;
    writerLlm?: DialogueLlm;
    primaryLlm?: DialogueLlm;
    metrics?: VoiceMetricsCollector;
  } = {},
) {
  const config = makeConfig(options.dialogue);
  const ws = new FakeWs();
  const sttProvider = new FakeSttProvider();
  const ttsProvider = new FakeTtsProvider();
  const runner = new FakeTurnRunner();
  const metrics = options.metrics ?? new VoiceMetricsCollector();
  const fillerDir = mkdtempSync(path.join(tmpdir(), 'voice-dialogue-test-'));
  fillerDirs.push(fillerDir);

  const deps: VoiceCallSessionDeps = {
    callId: 'call-1',
    projectId: 'proj-1',
    sessionId: 'sess-1',
    ws,
    config,
    sttProvider,
    ttsProvider,
    turnRunner: runner,
    sttProviderId: 'fake-stt',
    sttModel: 'fake-model',
    prewarmFiller: false,
    fillerCache: new FillerAudioCache({ baseDir: fillerDir }),
    metrics,
    ...(options.writerLlm ? { dialogueWriterLlm: options.writerLlm } : {}),
    ...(options.primaryLlm ? { dialogueLlm: options.primaryLlm } : {}),
  };
  const session = new VoiceCallSession(deps);
  sessions.push(session);
  return { session, ws, sttProvider, ttsProvider, runner, metrics, config };
}

async function startCall(session: VoiceCallSession): Promise<void> {
  await session.handleJson({
    type: 'call.start',
    protocol: 1,
    mode: 'cascade',
    inputFormat: INPUT_FORMAT,
    outputFormat: OUTPUT_FORMAT,
  });
  await flushAsync();
}

async function flushAsync(rounds = 15): Promise<void> {
  for (let i = 0; i < rounds; i += 1) await Promise.resolve();
}

function digestEvent(turnId: string, screenText: string, status: TaskDigest['status'] = 'success') {
  const digest: TaskDigest = {
    turnId,
    status,
    facts: { files: [], numbers: [] },
    screen: { hasDetails: true },
  };
  return { type: 'task.digest', digest, screenText } as const;
}

function startedEvent(turnId: string, userText: string) {
  return { type: 'task.started', turnId, userText } as const;
}

function toolStartedEvent(turnId: string) {
  return {
    type: 'tool.started',
    turnId,
    toolName: 'shell',
    toolCallId: 'call-1',
  } as const;
}

function jsonWriterLlm(spoken: string, followUp?: string): DialogueLlm {
  const payload = followUp ? JSON.stringify({ spoken, followUp }) : JSON.stringify({ spoken });
  return { complete: vi.fn(async () => payload) };
}

function nullWriterLlm(): DialogueLlm {
  return { complete: vi.fn(async () => null) };
}

afterEach(async () => {
  vi.useRealTimers();
  for (const session of sessions) {
    await session.dispose('test_cleanup');
  }
  sessions.length = 0;
  for (const dir of fillerDirs.splice(0)) {
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {
      // Windows may hold handles briefly; best-effort cleanup.
    }
  }
});

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe('foreground dialogue integration', () => {
  it('1. writer digest is spoken instead of raw screen text; tool filler suppressed; turn finalizes', async () => {
    const writer = jsonWriterLlm('任务已经顺利完成了。', '还需要我做别的吗？');
    const metrics = new VoiceMetricsCollector();
    const { session, runner, ttsProvider } = makeSession({ writerLlm: writer, metrics });
    await startCall(session);

    await session.handleJson({ type: 'text', text: '帮我跑一下任务' });
    await vi.waitFor(() => expect(runner.requests).toHaveLength(1));
    const req = runner.requests[0]!;
    const turnId = runner.turns[0]!.turnId;

    // turn_start -> semantic task.started
    req.onEvent({ type: 'turn_start' });
    req.onSemanticEvent?.(startedEvent(turnId, '帮我跑一下任务'));
    // tool call: tap suppressed (no legacy filler) + semantic narration
    req.onEvent({ type: 'tool_call_start', toolName: 'shell', toolCallId: 'call-1' });
    req.onSemanticEvent?.(toolStartedEvent(turnId));
    // raw answer stream: buffered by semantic tracker, NOT spoken in dialogue mode
    req.onEvent({ type: 'text_delta', data: RAW_SCREEN });
    req.onEvent({ type: 'done' });
    req.onSemanticEvent?.(digestEvent(turnId, RAW_SCREEN));

    runner.finish();
    await vi.waitFor(() => expect(session.getState()).toBe('listening'), { timeout: 5000 });

    const spoken = ttsProvider.calls.map((c) => c.text).join('\n');
    // Grounded template narration played.
    expect(spoken).toContain('我先');
    // Writer digest played, raw markdown screen text never reached TTS.
    expect(spoken).toContain('任务已经顺利完成');
    expect(spoken).toContain('还需要我做别的吗');
    expect(spoken).not.toContain('RAWSCREENTOKEN');
    expect(spoken).not.toContain('**');
    // Writer was used and digest counter incremented.
    expect(writer.complete).toHaveBeenCalledTimes(1);
    expect(metrics.snapshot().counters.dialogueDigests).toBeGreaterThanOrEqual(1);
    // No legacy thinking/tool filler text was synthesized.
    expect(spoken).not.toContain('让我想想');
  });

  it('2. null writer falls back to replaying screen text through the legacy policy path', async () => {
    const writer = nullWriterLlm();
    const metrics = new VoiceMetricsCollector();
    const { session, runner, ttsProvider } = makeSession({ writerLlm: writer, metrics });
    await startCall(session);

    await session.handleJson({ type: 'text', text: '开始' });
    await vi.waitFor(() => expect(runner.requests).toHaveLength(1));
    const req = runner.requests[0]!;
    const turnId = runner.turns[0]!.turnId;

    req.onEvent({ type: 'turn_start' });
    req.onSemanticEvent?.(startedEvent(turnId, '开始'));
    req.onEvent({ type: 'text_delta', data: RAW_SCREEN });
    req.onEvent({ type: 'done' });
    req.onSemanticEvent?.(digestEvent(turnId, RAW_SCREEN));

    runner.finish();
    await vi.waitFor(() => expect(session.getState()).toBe('listening'), { timeout: 5000 });

    const spoken = ttsProvider.calls.map((c) => c.text).join('\n');
    // Fallback sanitize+truncate replay speaks the buffered screen text once.
    expect(spoken).toContain('RAWSCREENTOKEN');
    expect(writer.complete).toHaveBeenCalledTimes(1);
    expect(metrics.snapshot().counters.dialogueDigestFallbacks).toBeGreaterThanOrEqual(1);
  });

  it('2b. requireSpoken=false keeps a missing digest silent instead of replaying raw screen text', async () => {
    const writer = nullWriterLlm();
    const metrics = new VoiceMetricsCollector();
    const { session, runner, ttsProvider } = makeSession({
      writerLlm: writer,
      dialogue: { digest: { requireSpoken: false } },
      metrics,
    });
    await startCall(session);

    await session.handleJson({ type: 'text', text: '开始' });
    await vi.waitFor(() => expect(runner.requests).toHaveLength(1));
    const req = runner.requests[0]!;
    const turnId = runner.turns[0]!.turnId;

    req.onEvent({ type: 'turn_start' });
    req.onSemanticEvent?.(startedEvent(turnId, '开始'));
    req.onEvent({ type: 'text_delta', data: RAW_SCREEN });
    req.onEvent({ type: 'done' });
    req.onSemanticEvent?.(digestEvent(turnId, RAW_SCREEN));

    runner.finish();
    await vi.waitFor(() => expect(session.getState()).toBe('listening'), { timeout: 5000 });

    const spoken = ttsProvider.calls.map((c) => c.text).join('\n');
    expect(spoken).not.toContain('RAWSCREENTOKEN');
    expect(writer.complete).toHaveBeenCalledTimes(1);
    expect(metrics.snapshot().counters.dialogueDigestFallbacks).toBe(0);
  });

  it('3. status query mid-turn does not steer/start; a status notice is enqueued; turn stays active', async () => {
    const writer = jsonWriterLlm('不应在状态查询时调用。');
    const { session, runner, ws, ttsProvider } = makeSession({ writerLlm: writer });
    await startCall(session);

    await session.handleJson({ type: 'text', text: '开始一个长任务' });
    await vi.waitFor(() => expect(runner.requests).toHaveLength(1));
    const req = runner.requests[0]!;
    const turnId = runner.turns[0]!.turnId;
    req.onEvent({ type: 'turn_start' });
    req.onSemanticEvent?.(startedEvent(turnId, '开始一个长任务'));
    runner.active = true;

    await session.handleJson({ type: 'text', text: '怎么样了' });
    await vi.waitFor(() =>
      expect(ws.messagesOfType('caption').some((m) => String(m.text).includes('还在处理'))).toBe(
        true,
      ),
    );

    expect(runner.steer).not.toHaveBeenCalled();
    expect(runner.startTurn).toHaveBeenCalledTimes(1);
    expect(runner.abort).not.toHaveBeenCalled();
    // The original agent turn is still active; no digest writer was triggered.
    expect(runner.active).toBe(true);
    expect(writer.complete).not.toHaveBeenCalled();
    // A notice was synthesized (status ack + answer).
    expect(ttsProvider.calls.length).toBeGreaterThan(0);
  });

  it('4. backchannel mid-turn does not steer or start a turn', async () => {
    const { session, runner, ws } = makeSession({ writerLlm: jsonWriterLlm('x') });
    await startCall(session);

    await session.handleJson({ type: 'text', text: '继续任务' });
    await vi.waitFor(() => expect(runner.requests).toHaveLength(1));
    const req = runner.requests[0]!;
    const turnId = runner.turns[0]!.turnId;
    req.onEvent({ type: 'turn_start' });
    req.onSemanticEvent?.(startedEvent(turnId, '继续任务'));
    runner.active = true;

    await session.handleJson({ type: 'text', text: '嗯' });
    // Backchannel ack caption (idle, no pending barge-in).
    await vi.waitFor(() =>
      expect(ws.messagesOfType('caption').some((m) => String(m.text).includes('我在'))).toBe(true),
    );

    expect(runner.steer).not.toHaveBeenCalled();
    expect(runner.startTurn).toHaveBeenCalledTimes(1);
    expect(runner.abort).not.toHaveBeenCalled();
    expect(session.getState()).not.toBe('listening');
  });

  it('4b. idle presence summon is answered locally without starting a turn', async () => {
    const { session, runner, ws } = makeSession({ writerLlm: jsonWriterLlm('x') });
    await startCall(session);

    await session.handleJson({ type: 'text', text: '在吗' });

    await vi.waitFor(() =>
      expect(ws.messagesOfType('caption').some((m) => String(m.text).includes('我在'))).toBe(true),
    );
    expect(runner.requests).toHaveLength(0);
    expect(runner.steer).not.toHaveBeenCalled();
  });

  it('4c. stream_retry in dialogue mode speaks the local retry line without a new turn', async () => {
    const { session, runner, ttsProvider } = makeSession({ writerLlm: jsonWriterLlm('x') });
    await startCall(session);

    await session.handleJson({ type: 'text', text: '查一下' });
    await vi.waitFor(() => expect(runner.requests).toHaveLength(1));
    const req = runner.requests[0]!;
    const turnId = runner.turns[0]!.turnId;
    req.onEvent({ type: 'turn_start' });
    req.onSemanticEvent?.(startedEvent(turnId, '查一下'));

    // Provider fallback / long retry: a local, model-independent reassurance.
    req.onEvent({
      type: 'stream_retry',
      data: { scope: 'fallback', attempt: 2, delayMs: 0, reason: 'rate_limit' },
    });

    await vi.waitFor(
      () => {
        const spoken = ttsProvider.calls.map((c) => c.text).join('\n');
        expect(spoken).toContain('模型调用遇到点问题');
      },
      { timeout: 5000 },
    );
    // The retry is announced inside the same turn; no new agent request/steer.
    expect(runner.requests).toHaveLength(1);
  });

  it('5. abort intent missed by the old regex aborts the turn, never steers, and acks', async () => {
    const metrics = new VoiceMetricsCollector();
    const { session, runner, ws } = makeSession({
      writerLlm: jsonWriterLlm('x'),
      metrics,
    });
    await startCall(session);

    await session.handleJson({ type: 'text', text: '开始' });
    await vi.waitFor(() => expect(runner.requests).toHaveLength(1));
    const req = runner.requests[0]!;
    const turnId = runner.turns[0]!.turnId;
    req.onEvent({ type: 'turn_start' });
    req.onSemanticEvent?.(startedEvent(turnId, '开始'));
    runner.active = true;

    // "别弄了" is not matched by the legacy STOP_INTENT_RE (which only has 别说了/别讲了).
    await session.handleJson({ type: 'text', text: '别弄了' });
    await vi.waitFor(() => expect(runner.abort).toHaveBeenCalledTimes(1));

    expect(runner.abort.mock.calls[0]?.[0]).toBe('sess-1');
    expect(runner.steer).not.toHaveBeenCalled();
    expect(runner.startTurn).toHaveBeenCalledTimes(1);
    // Abort quick-ack notice.
    await vi.waitFor(() =>
      expect(ws.messagesOfType('caption').some((m) => String(m.text).includes('停下'))).toBe(true),
    );
    expect(metrics.snapshot().counters.dialogueMicroAcks).toBeGreaterThanOrEqual(1);
    // Note: final call state is not asserted here. The ack notice is transiently
    // speaking; the fake runner's abort() does not emit the aborted tap/settle the
    // handle, so currentTurn stays set and queue-idle settles to thinking. In the
    // real flow the aborted tap + onTurnFinished clear the turn and settle listening.
  });

  it('6. dialogue disabled: raw text_delta speaks directly and no writer is used', async () => {
    const writer = jsonWriterLlm('不应被调用。');
    const { session, runner, ttsProvider } = makeSession({
      dialogue: { enabled: false },
      writerLlm: writer,
    });
    await startCall(session);

    await session.handleJson({ type: 'text', text: '直接说' });
    await vi.waitFor(() => expect(runner.requests).toHaveLength(1));
    const req = runner.requests[0]!;

    req.onEvent({ type: 'turn_start' });
    req.onEvent({ type: 'text_delta', data: '这是直接朗读的原始回答内容。' });
    req.onEvent({ type: 'done' });

    runner.finish();
    await vi.waitFor(() => expect(session.getState()).toBe('listening'), { timeout: 5000 });

    const spoken = ttsProvider.calls.map((c) => c.text).join('\n');
    expect(spoken).toContain('这是直接朗读的原始回答内容');
    expect(writer.complete).not.toHaveBeenCalled();
  });

  it('7. turn finish defers while the writer is pending, then finalizes after it resolves', async () => {
    let resolveDigest!: (value: string | null) => void;
    const pendingLlm: DialogueLlm = {
      complete: vi.fn(
        () =>
          new Promise<string | null>((resolve) => {
            resolveDigest = resolve;
          }),
      ),
    };
    const { session, runner, ttsProvider } = makeSession({ writerLlm: pendingLlm });
    await startCall(session);

    await session.handleJson({ type: 'text', text: '开始延迟任务' });
    await vi.waitFor(() => expect(runner.requests).toHaveLength(1));
    const req = runner.requests[0]!;
    const turnId = runner.turns[0]!.turnId;

    req.onEvent({ type: 'turn_start' });
    req.onSemanticEvent?.(startedEvent(turnId, '开始延迟任务'));
    req.onEvent({ type: 'text_delta', data: RAW_SCREEN });
    req.onEvent({ type: 'done' });
    req.onSemanticEvent?.(digestEvent(turnId, RAW_SCREEN));

    // Resolve the agent handle while the writer promise is still pending.
    runner.finish();
    await flushAsync(20);

    // Deferred: onTurnFinished did not endAnswer/armIdle/force listening.
    expect(session.getState()).not.toBe('listening');
    const textsBeforeResolve = ttsProvider.calls.map((c) => c.text).join('');
    expect(textsBeforeResolve).not.toContain('延迟摘要完成');

    // Writer finally resolves; digest is spoken and the turn finalizes to listening.
    resolveDigest(JSON.stringify({ spoken: '延迟摘要完成。' }));
    await vi.waitFor(() => expect(session.getState()).toBe('listening'), { timeout: 5000 });

    const spoken = ttsProvider.calls.map((c) => c.text).join('\n');
    expect(spoken).toContain('延迟摘要完成');
    expect(spoken).not.toContain('RAWSCREENTOKEN');
  });
});
