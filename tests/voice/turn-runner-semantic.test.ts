import { afterEach, describe, expect, it, vi } from 'vitest';
import { WebUIVoiceTurnRunner } from '../../src/voice/turn-runner.js';
import { ChatStreamHub } from '../../src/app/webui/chat-stream-hub.js';
import type { AgentService } from '../../src/agent/agent-service.js';
import type { SemanticEvent } from '../../src/voice/dialogue/types.js';

const silentLogger = { warn: vi.fn(), debug: vi.fn(), info: vi.fn(), error: vi.fn() };

function makeConfig(): any {
  return {
    voice: {
      enabled: true,
      mode: 'cascade',
      voiceModelRef: '',
      output: {
        filler: { enabled: true, firstDelayMs: 900, progressIntervalMs: 12000, maxPerTurn: 3 },
        maxSpeakChars: 1200,
        speakQuestions: true,
        speakApprovalNotice: true,
        answerQuestionsByVoice: 'options',
      },
      stt: { provider: 'mock', model: 'mock-stt' },
      tts: { provider: 'mock', sampleRate: 24000 },
    },
    footer: {},
    showReasoning: true,
  };
}

function makeProjectStore(): any {
  return {
    getById: vi.fn(() => ({ id: 'proj-1', agent_id: 'default', name: 'Voice Semantic' })),
  };
}

function makeAgentService(overrides: Record<string, any> = {}): AgentService {
  const base: Record<string, any> = {
    execute: vi.fn(async () => undefined),
    isTurnActive: vi.fn(() => false),
    getSessionAgentId: vi.fn(() => undefined),
    getSessionModel: vi.fn(() => undefined),
    getSessionReasoningLevel: vi.fn(() => undefined),
    rejectPendingApprovals: vi.fn(() => 0),
    rejectPendingQuestions: vi.fn(() => 0),
    steer: vi.fn(() => true),
    abort: vi.fn(async () => undefined),
    resolveUserQuestion: vi.fn(() => true),
    discardSpeculativeTurn: vi.fn(() => true),
    ...overrides,
  };
  return base as unknown as AgentService;
}

afterEach(() => {
  vi.clearAllMocks();
});

describe('WebUIVoiceTurnRunner semantic events', () => {
  it('maps delivered tap events to semantic events without changing hub events', async () => {
    const hub = new ChatStreamHub({ finishedRetentionMs: 60_000 });
    const tapEvents: Array<Record<string, unknown>> = [];
    const semanticEvents: SemanticEvent[] = [];
    const agentService = makeAgentService({
      execute: vi.fn(async (_input: string, options: any) => {
        const dispatcher = options.replyDispatcherOverride;
        dispatcher.onStart();
        dispatcher.onToolStart('read_file', { path: 'src/a.ts' }, 'tc-1');
        dispatcher.onToolEnd('read_file', '3 lines', false, 'tc-1');
        dispatcher.onTextDelta('Updated src/a.ts with 3 lines.');
        dispatcher.onComplete();
      }),
    });
    const runner = new WebUIVoiceTurnRunner({
      agentService,
      projectStore: makeProjectStore(),
      logger: silentLogger as never,
      streamHub: hub,
      getConfig: () => makeConfig(),
    });

    const handle = await runner.startTurn({
      sessionId: 'sess-sem',
      projectId: 'proj-1',
      callId: 'call-sem',
      utteranceId: 'utt-1',
      transcript: '改一下 src/a.ts',
      onEvent: (evt) => tapEvents.push(evt as Record<string, unknown>),
      onSemanticEvent: (evt) => semanticEvents.push(evt),
    });
    await handle.done;

    expect(tapEvents.map((evt) => evt.type)).toEqual([
      'turn_start',
      'tool_call_start',
      'tool_call_end',
      'text_delta',
      'done',
    ]);
    expect(semanticEvents.map((evt) => evt.type)).toEqual([
      'task.started',
      'tool.started',
      'tool.finished',
      'task.digest',
    ]);
    expect(semanticEvents[0]).toEqual({
      type: 'task.started',
      turnId: handle.turnId,
      userText: '改一下 src/a.ts',
    });
    const digestEvt = semanticEvents[3]!;
    if (digestEvt.type !== 'task.digest') throw new Error('expected digest');
    expect(digestEvt.screenText).toBe('Updated src/a.ts with 3 lines.');
    expect(digestEvt.digest).toMatchObject({
      turnId: handle.turnId,
      status: 'success',
      screen: { hasDetails: true },
    });
    expect(digestEvt.digest.facts.files).toEqual(['src/a.ts']);
    expect(digestEvt.digest.facts.numbers).toEqual(['3']);

    // Semantic events never leak into the WebUI stream hub / tapped SSE stream.
    const hubTypes = (hub.peek('sess-sem')?.events ?? []).map((evt) => evt.type);
    expect(hubTypes).toEqual(tapEvents.map((evt) => evt.type));
    expect(
      tapEvents.some(
        (evt) =>
          typeof evt.type === 'string' &&
          (evt.type.startsWith('task.') || evt.type.startsWith('tool.')),
      ),
    ).toBe(false);
    hub.dispose();
  });

  it('emits task.failed on turn error and finish does not append a duplicate terminal event', async () => {
    const semanticEvents: SemanticEvent[] = [];
    const agentService = makeAgentService({
      execute: vi.fn(async () => {
        throw new Error('explode');
      }),
    });
    const runner = new WebUIVoiceTurnRunner({
      agentService,
      projectStore: makeProjectStore(),
      logger: silentLogger as never,
      getConfig: () => makeConfig(),
    });
    const handle = await runner.startTurn({
      sessionId: 'sess-err',
      projectId: 'proj-1',
      callId: 'call-err',
      utteranceId: 'utt-err',
      transcript: '跑一下',
      onEvent: vi.fn(),
      onSemanticEvent: (evt) => semanticEvents.push(evt),
    });
    await handle.done;

    expect(semanticEvents.map((evt) => evt.type)).toEqual(['task.started', 'task.failed']);
    expect(semanticEvents[1]).toEqual({
      type: 'task.failed',
      turnId: handle.turnId,
      error: 'explode',
    });
  });

  it('uses finish() as a safety net when execute resolves without a done tap event', async () => {
    const semanticEvents: SemanticEvent[] = [];
    const agentService = makeAgentService({
      execute: vi.fn(async (_input: string, options: any) => {
        options.replyDispatcherOverride.onStart();
        options.replyDispatcherOverride.onTextDelta('partial answer');
      }),
    });
    const runner = new WebUIVoiceTurnRunner({
      agentService,
      projectStore: makeProjectStore(),
      logger: silentLogger as never,
      getConfig: () => makeConfig(),
    });
    const handle = await runner.startTurn({
      sessionId: 'sess-finish',
      projectId: 'proj-1',
      callId: 'call-finish',
      utteranceId: 'utt-finish',
      transcript: '帮我看看',
      onEvent: vi.fn(),
      onSemanticEvent: (evt) => semanticEvents.push(evt),
    });
    await handle.done;

    expect(semanticEvents.map((evt) => evt.type)).toEqual(['task.started', 'task.digest']);
    const digestEvt = semanticEvents[1]!;
    if (digestEvt.type !== 'task.digest') throw new Error('expected digest');
    expect(digestEvt.screenText).toBe('partial answer');
    expect(digestEvt.digest.status).toBe('success');
  });

  it('logs and swallows semantic listener failures while keeping the turn running', async () => {
    const logger = { warn: vi.fn(), debug: vi.fn(), info: vi.fn(), error: vi.fn() };
    const tapTypes: string[] = [];
    const onSemanticEvent = vi.fn(() => {
      throw new Error('semantic listener boom');
    });
    const agentService = makeAgentService({
      execute: vi.fn(async (_input: string, options: any) => {
        options.replyDispatcherOverride.onStart();
        options.replyDispatcherOverride.onTextDelta('ok');
        options.replyDispatcherOverride.onComplete();
      }),
    });
    const runner = new WebUIVoiceTurnRunner({
      agentService,
      projectStore: makeProjectStore(),
      logger: logger as never,
      getConfig: () => makeConfig(),
    });
    const handle = await runner.startTurn({
      sessionId: 'sess-listener-err',
      projectId: 'proj-1',
      callId: 'call-listener-err',
      utteranceId: 'utt-listener-err',
      transcript: '你好',
      onEvent: (evt) => tapTypes.push(evt.type),
      onSemanticEvent,
    });
    await handle.done;

    expect(tapTypes).toEqual(['turn_start', 'text_delta', 'done']);
    expect(onSemanticEvent).toHaveBeenCalledTimes(2);
    const semanticWarnings = logger.warn.mock.calls.filter(
      (call) => call[1] === '[voice] semantic event listener failed',
    );
    expect(semanticWarnings).toHaveLength(2);
  });

  it('withholds semantic events for a speculative turn until confirm, then flushes them once', async () => {
    const semanticEvents: SemanticEvent[] = [];
    const agentService = makeAgentService({
      execute: vi.fn(async (_input: string, options: any) => {
        const dispatcher = options.replyDispatcherOverride;
        dispatcher.onStart();
        dispatcher.onToolStart('bash', 'ls', 'tc-spec');
        dispatcher.onToolEnd('bash', 'a.txt', false, 'tc-spec');
        dispatcher.onTextDelta('speculative answer');
        dispatcher.onComplete();
      }),
    });
    const runner = new WebUIVoiceTurnRunner({
      agentService,
      projectStore: makeProjectStore(),
      logger: silentLogger as never,
      getConfig: () => makeConfig(),
    });
    const handle = await runner.startTurn({
      sessionId: 'sess-spec-sem',
      projectId: 'proj-1',
      callId: 'call-spec-sem',
      utteranceId: 'utt-spec-sem',
      transcript: '帮我看下目录',
      speculative: true,
      onEvent: vi.fn(),
      onSemanticEvent: (evt) => semanticEvents.push(evt),
    });
    await handle.done;

    expect(semanticEvents).toEqual([]);
    await handle.confirmSpeculative?.('帮我看下目录。');

    expect(semanticEvents.map((evt) => evt.type)).toEqual([
      'task.started',
      'tool.started',
      'tool.finished',
      'task.digest',
    ]);
    expect(semanticEvents[0]).toEqual({
      type: 'task.started',
      turnId: handle.turnId,
      userText: '帮我看下目录',
    });
    // Confirming after done runs the finish safety net, but the digest already
    // emitted by the done event must not appear twice.
    expect(semanticEvents.filter((evt) => evt.type === 'task.digest')).toHaveLength(1);
  });

  it('drops buffered semantic events when a speculative turn is discarded', async () => {
    const semanticEvents: SemanticEvent[] = [];
    const agentService = makeAgentService({
      execute: vi.fn(async (_input: string, options: any) => {
        const dispatcher = options.replyDispatcherOverride;
        dispatcher.onStart();
        dispatcher.onTextDelta('speculative answer');
        dispatcher.onComplete();
      }),
    });
    const runner = new WebUIVoiceTurnRunner({
      agentService,
      projectStore: makeProjectStore(),
      logger: silentLogger as never,
      getConfig: () => makeConfig(),
    });
    const handle = await runner.startTurn({
      sessionId: 'sess-spec-drop',
      projectId: 'proj-1',
      callId: 'call-spec-drop',
      utteranceId: 'utt-spec-drop',
      transcript: '查一下天气',
      speculative: true,
      onEvent: vi.fn(),
      onSemanticEvent: (evt) => semanticEvents.push(evt),
    });
    await handle.done;
    expect(semanticEvents).toEqual([]);

    await handle.discardSpeculative?.();
    expect(semanticEvents).toEqual([]);
    // Confirm after discard must not replay withheld events.
    const confirmed = await handle.confirmSpeculative?.('查一下天气。');
    expect(confirmed).toBe(false);
    expect(semanticEvents).toEqual([]);
  });
});
