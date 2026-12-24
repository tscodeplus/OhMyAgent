/**
 * Regression tests for review fixes around voice turn ownership:
 *  - WebUIVoiceTurnRunner.steer refuses cross-channel turns it does not own;
 *  - same-channel voice steering still works;
 *  - the SessionBusy race discards the unused ChatStreamHub record so later
 *    voice turns are not blocked forever.
 */

import { describe, expect, it, vi } from 'vitest';
import { WebUIVoiceTurnRunner } from '../../src/voice/turn-runner.js';
import { ChatStreamHub, type ChatStreamEvent } from '../../src/app/webui/chat-stream-hub.js';
import { SessionBusyError, type AgentService } from '../../src/agent/agent-service.js';

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((res) => {
    resolve = res;
  });
  return { promise, resolve };
}

const silentLogger = { warn: vi.fn() };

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
    footer: {
      showAgentName: true,
      showModel: true,
      showCompleted: false,
      showElapsed: true,
      showUsage: false,
      showCacheHitRate: false,
      showReasoning: false,
    },
    showReasoning: true,
  };
}

function makeProjectStore(): any {
  return {
    getById: vi.fn(() => ({ id: 'proj-1', agent_id: 'default', name: 'Voice Test' })),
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
    ...overrides,
  };
  return base as unknown as AgentService;
}

describe('WebUIVoiceTurnRunner voice turn ownership', () => {
  it('refuses to steer an active turn started by another channel', () => {
    const steer = vi.fn(() => true);
    const rejectPendingApprovals = vi.fn(() => 0);
    const agentService = makeAgentService({
      isTurnActive: vi.fn(() => true),
      steer,
      rejectPendingApprovals,
    });
    const runner = new WebUIVoiceTurnRunner({
      agentService,
      projectStore: makeProjectStore(),
      logger: silentLogger as any,
      getConfig: makeConfig,
    });

    expect(runner.steer('sess-cross', '补充一下', 'client-msg-1', { modality: 'voice' })).toBe(
      false,
    );
    expect(steer).not.toHaveBeenCalled();
    expect(rejectPendingApprovals).not.toHaveBeenCalled();
  });

  it('refuses to steer when no turn is active instead of leaking into the next turn', () => {
    const steer = vi.fn(() => true);
    const rejectPendingApprovals = vi.fn(() => 0);
    const agentService = makeAgentService({
      isTurnActive: vi.fn(() => false),
      steer,
      rejectPendingApprovals,
    });
    const runner = new WebUIVoiceTurnRunner({
      agentService,
      projectStore: makeProjectStore(),
      logger: silentLogger as any,
      getConfig: makeConfig,
    });

    expect(runner.steer('sess-idle', '补充一下', 'client-msg-idle')).toBe(false);
    expect(steer).not.toHaveBeenCalled();
    expect(rejectPendingApprovals).not.toHaveBeenCalled();
  });

  it('still steers a turn this runner started, and stops once another channel owns the session', async () => {
    let active = false;
    const gate = deferred<void>();
    const rejectPendingApprovals = vi.fn(() => 0);
    const steer = vi.fn(() => true);
    const agentService = makeAgentService({
      isTurnActive: vi.fn(() => active),
      execute: vi.fn(async () => {
        active = true;
        await gate.promise;
      }),
      rejectPendingApprovals,
      steer,
    });
    const runner = new WebUIVoiceTurnRunner({
      agentService,
      projectStore: makeProjectStore(),
      logger: silentLogger as any,
      wsManager: { broadcast: vi.fn() } as any,
      getConfig: makeConfig,
    });

    const handle = await runner.startTurn({
      sessionId: 'sess-voice',
      projectId: 'proj-1',
      callId: 'call-1',
      utteranceId: 'utt-1',
      transcript: '开始',
      onEvent: vi.fn(),
    });

    expect(runner.steer('sess-voice', '补充一下', 'client-msg-1', { modality: 'voice' })).toBe(
      true,
    );
    expect(rejectPendingApprovals).toHaveBeenCalledWith('sess-voice', 'steered');
    expect(steer).toHaveBeenCalledWith('sess-voice', '补充一下', 'client-msg-1', {
      modality: 'voice',
    });

    gate.resolve(undefined);
    await handle.done;
    await Promise.resolve();

    // After the voice turn settles, an active turn belongs to another channel.
    active = true;
    expect(runner.steer('sess-voice', '跨渠道')).toBe(false);
    expect(steer).toHaveBeenCalledTimes(1);
  });

  it('discards its unused hub record when a steer fallback handles SessionBusy', async () => {
    const steer = vi.fn(() => true);
    const rejectPendingApprovals = vi.fn(() => 0);
    const agentService = makeAgentService({
      execute: vi.fn(async () => {
        throw new SessionBusyError('sess-busy');
      }),
      steer,
      rejectPendingApprovals,
    });
    const hub = new ChatStreamHub({ finishedRetentionMs: 60_000 });
    const runner = new WebUIVoiceTurnRunner({
      agentService,
      projectStore: makeProjectStore(),
      logger: silentLogger as any,
      streamHub: hub,
      wsManager: { broadcast: vi.fn() } as any,
      getConfig: makeConfig,
    });

    const events: Array<Record<string, unknown>> = [];
    const first = await runner.startTurn({
      sessionId: 'sess-busy',
      projectId: 'proj-1',
      callId: 'call-busy',
      utteranceId: 'utt-busy',
      transcript: '插话',
      onEvent: (evt) => events.push(evt),
    });
    await first.done;

    expect(steer).toHaveBeenCalledTimes(1);
    expect(rejectPendingApprovals).toHaveBeenCalledWith('sess-busy', 'steered');
    expect(hub.hasLiveTurn('sess-busy')).toBe(false);
    expect(hub.peek('sess-busy')).toBeUndefined();
    expect(hub.size).toBe(0);
    expect(events.some((evt) => evt.type === 'error')).toBe(false);

    // The discarded record must not block the next voice turn on the session.
    const second = await runner.startTurn({
      sessionId: 'sess-busy',
      projectId: 'proj-1',
      callId: 'call-busy-2',
      utteranceId: 'utt-busy-2',
      transcript: '再来一次',
      onEvent: vi.fn(),
    });
    await second.done;
    expect(steer).toHaveBeenCalledTimes(2);
    expect(hub.size).toBe(0);
    hub.dispose();
  });

  it('discards the unused hub record and reports an error when the busy steer is refused', async () => {
    const steer = vi.fn(() => false);
    const agentService = makeAgentService({
      execute: vi.fn(async () => {
        throw new SessionBusyError('sess-refused');
      }),
      steer,
    });
    const hub = new ChatStreamHub({ finishedRetentionMs: 60_000 });
    const runner = new WebUIVoiceTurnRunner({
      agentService,
      projectStore: makeProjectStore(),
      logger: silentLogger as any,
      streamHub: hub,
      wsManager: { broadcast: vi.fn() } as any,
      getConfig: makeConfig,
    });

    const events: Array<Record<string, unknown>> = [];
    const handle = await runner.startTurn({
      sessionId: 'sess-refused',
      projectId: 'proj-1',
      callId: 'call-refused',
      utteranceId: 'utt-refused',
      transcript: '插话',
      onEvent: (evt) => events.push(evt),
    });
    await handle.done;

    expect(steer).toHaveBeenCalledTimes(1);
    expect(events.some((evt) => evt.type === 'error')).toBe(true);
    expect(hub.hasLiveTurn('sess-refused')).toBe(false);
    expect(hub.peek('sess-refused')).toBeUndefined();
    expect(hub.size).toBe(0);
    hub.dispose();
  });
});

describe('ChatStreamHub discard', () => {
  it('closes subscribers, drops the record immediately and ignores later publishes', () => {
    const hub = new ChatStreamHub({ finishedRetentionMs: 60_000 });
    const close = vi.fn();
    const frames: ChatStreamEvent[] = [];
    const turn = hub.begin('s1');
    turn.subscribe({ write: (event) => frames.push(event), close });
    turn.publish({ type: 'turn_start' });
    expect(hub.hasLiveTurn('s1')).toBe(true);

    turn.discard();

    expect(close).toHaveBeenCalledTimes(1);
    expect(hub.hasLiveTurn('s1')).toBe(false);
    expect(hub.peek('s1')).toBeUndefined();
    expect(hub.size).toBe(0);
    const frameCount = frames.length;
    turn.publish({ type: 'text_delta', data: 'late' });
    expect(frames).toHaveLength(frameCount);

    const attached: ChatStreamEvent[] = [];
    const handle = hub.attach('s1', { write: (event) => attached.push(event) });
    expect(handle.status).toBe('idle');
    expect(attached).toEqual([{ type: 'idle' }]);
    hub.dispose();
  });

  it('leaves normal terminal retention intact', () => {
    const hub = new ChatStreamHub({ finishedRetentionMs: 60_000 });
    const turn = hub.begin('s1');
    turn.publish({ type: 'turn_start' });
    turn.publish({ type: 'done' });

    expect(hub.hasLiveTurn('s1')).toBe(false);
    expect(hub.peek('s1')).toMatchObject({ live: false });
    expect(hub.peek('s1')?.events.map((event) => event.type)).toEqual(['turn_start', 'done']);
    expect(hub.size).toBe(1);
    hub.dispose();
  });
});
