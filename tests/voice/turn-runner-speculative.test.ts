/**
 * Speculative voice turn persistence/streaming behavior at the runner seam:
 *  - hub events stay buffered until confirmSpeculative flushes them once;
 *  - the provisional user row is marked speculative, then updated/cleared on
 *    confirmation instead of producing a duplicate user message;
 *  - discard removes the speculative user/assistant/card rows and rolls back
 *    the runtime through AgentService.discardSpeculativeTurn.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import Database from 'better-sqlite3';
import { WebUIVoiceTurnRunner } from '../../src/voice/turn-runner.js';
import { ChatStreamHub } from '../../src/app/webui/chat-stream-hub.js';
import { ProjectStore } from '../../src/app/webui/project-store.js';
import { MessageRepository } from '../../src/memory/repositories/message-repository.js';
import {
  SessionBusyError,
  TURN_SETTLE_GRACE_MS,
  type AgentService,
} from '../../src/agent/agent-service.js';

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

function makeDb() {
  const db = new Database(':memory:');
  db.exec('CREATE TABLE sessions (id TEXT PRIMARY KEY, project_id TEXT)');
  db.exec(`CREATE TABLE messages (
    id TEXT PRIMARY KEY,
    session_id TEXT,
    role TEXT,
    content TEXT,
    tool_call_id TEXT,
    metadata TEXT,
    created_at INTEGER
  )`);
  const projectStore = new ProjectStore(db);
  const project = projectStore.create({ name: 'Voice Spec', agent_id: 'default' });
  return { db, projectStore, projectId: project.id };
}

afterEach(() => {
  vi.clearAllMocks();
});

describe('WebUIVoiceTurnRunner speculative turns', () => {
  it('buffers hub events, then confirms the partial row into one final user row', async () => {
    const { db, projectStore, projectId } = makeDb();
    const hub = new ChatStreamHub({ finishedRetentionMs: 60_000 });
    const wsManager = { broadcast: vi.fn() };
    const sessionId = 'sess-spec';
    const tapEvents: Array<Record<string, any>> = [];
    let capturedOptions: any;

    const agentService = makeAgentService({
      execute: vi.fn(async (input: string, options: any) => {
        capturedOptions = options;
        // Mimic AgentService eager persistence for the speculative turn.
        new MessageRepository(db).create({
          id: options.clientMsgId,
          session_id: sessionId,
          role: 'user',
          content: input,
          metadata: JSON.stringify(options.userMessageMetadata),
          created_at: Date.now(),
        });
        options.replyDispatcherOverride.onStart();
        options.replyDispatcherOverride.onTextDelta('旧的部分回答');
        options.replyDispatcherOverride.onComplete();
      }),
    });

    const runner = new WebUIVoiceTurnRunner({
      agentService,
      projectStore,
      db,
      logger: silentLogger as never,
      streamHub: hub,
      wsManager: wsManager as never,
      getConfig: () => makeConfig(),
    });
    const handle = await runner.startTurn({
      sessionId,
      projectId,
      callId: 'call-spec',
      utteranceId: 'spec-1',
      transcript: '帮我查一下明天天气',
      speculative: true,
      onEvent: (evt) => tapEvents.push(evt as Record<string, any>),
      sttProvider: 'mock',
      sttModel: 'mock-stt',
    });

    expect(handle.confirmSpeculative).toBeTypeOf('function');
    expect(handle.discardSpeculative).toBeTypeOf('function');
    expect(capturedOptions.userMessageMetadata).toMatchObject({
      modality: 'voice',
      voiceCallId: 'call-spec',
      utteranceId: 'spec-1',
      voiceTurnId: 'voice-call-spec-spec-1',
      speculative: true,
    });
    expect(capturedOptions.speculativeControl).toEqual({ cancelled: false });
    // Tap listeners see the events so the session can buffer them, while the
    // shared hub stays empty until confirmation.
    expect(tapEvents.map((e) => e.type)).toEqual(['turn_start', 'text_delta', 'done']);
    expect(hub.peek(sessionId)?.events).toEqual([]);
    expect(hub.hasLiveTurn(sessionId)).toBe(true);

    const before = new MessageRepository(db).findBySessionId(sessionId);
    expect(before).toHaveLength(1);
    expect(before[0]).toMatchObject({
      id: 'voice-call-spec-spec-1',
      role: 'user',
      content: '帮我查一下明天天气',
    });
    expect(JSON.parse(String(before[0]?.metadata))).toMatchObject({ speculative: true });

    await handle.done;
    await handle.confirmSpeculative?.('帮我查一下明天天气。');

    const hubEvents = hub.peek(sessionId)?.events ?? [];
    expect(hubEvents.map((e) => e.type)).toEqual(['turn_start', 'text_delta', 'done']);
    const after = new MessageRepository(db).findBySessionId(sessionId);
    expect(after).toHaveLength(1);
    expect(after[0]).toMatchObject({
      id: 'voice-call-spec-spec-1',
      role: 'user',
      content: '帮我查一下明天天气。',
    });
    expect(JSON.parse(String(after[0]?.metadata))).toEqual({
      modality: 'voice',
      voiceTurnId: 'voice-call-spec-spec-1',
      voiceCallId: 'call-spec',
      utteranceId: 'spec-1',
      sttProvider: 'mock',
      sttModel: 'mock-stt',
    });
    expect(wsManager.broadcast).toHaveBeenCalledTimes(1);
    expect(wsManager.broadcast).toHaveBeenCalledWith({
      type: 'agent_turn_complete',
      sessionId,
      status: 'complete',
    });
    hub.dispose();
    db.close();
  });

  it('deletes only rows owned by the discarded speculative turn and rolls back the runtime', async () => {
    const { db, projectStore, projectId } = makeDb();
    const hub = new ChatStreamHub({ finishedRetentionMs: 60_000 });
    const wsManager = { broadcast: vi.fn() };
    const sessionId = 'sess-discard';
    const userQuestionSenderRegistry = new Map<string, any>();
    let capturedOptions: any;

    const agentService = makeAgentService({
      execute: vi.fn(async (input: string, options: any) => {
        capturedOptions = options;
        const repo = new MessageRepository(db);
        const now = Date.now();
        repo.create({
          id: options.clientMsgId,
          session_id: sessionId,
          role: 'user',
          content: input,
          metadata: JSON.stringify(options.userMessageMetadata),
          created_at: now,
        });
        repo.create({
          id: 'assistant-spec-1',
          session_id: sessionId,
          role: 'assistant',
          content: '旧回答',
          metadata: JSON.stringify({ voiceTurnId: 'voice-call-discard-spec-1' }),
          created_at: now + 1,
        });
        // Persist the card through the real approval sender so the runner sees
        // its approval_required tap event and tracks the approval-a1 row.
        await options.channelApprovalSender.sendApprovalMessage(
          'webui:proj-1',
          'a1',
          'ls',
          'low',
          '',
        );
        // Rows from another overlapping turn (created after this turn started,
        // no matching voiceTurnId/card ownership) must survive cleanup.
        repo.create({
          id: 'assistant-other',
          session_id: sessionId,
          role: 'assistant',
          content: '另一轮回答',
          metadata: JSON.stringify({}),
          created_at: now + 2,
        });
        repo.create({
          id: 'approval-other',
          session_id: sessionId,
          role: 'assistant',
          content: '',
          metadata: JSON.stringify({ approval: { approvalId: 'other', status: 'pending' } }),
          created_at: now + 3,
        });
        repo.create({
          id: 'assistant-other-voice',
          session_id: sessionId,
          role: 'assistant',
          content: '另一路语音',
          metadata: JSON.stringify({ voiceTurnId: 'voice-other-utt-9' }),
          created_at: now + 4,
        });
        options.replyDispatcherOverride.onStart();
        options.replyDispatcherOverride.onTextDelta('临时输出');
        options.replyDispatcherOverride.onComplete();
      }),
    });

    const runner = new WebUIVoiceTurnRunner({
      agentService,
      projectStore,
      db,
      logger: silentLogger as never,
      streamHub: hub,
      wsManager: wsManager as never,
      userQuestionSenderRegistry,
      getConfig: () => makeConfig(),
    });
    const handle = await runner.startTurn({
      sessionId,
      projectId,
      callId: 'call-discard',
      utteranceId: 'spec-1',
      transcript: '帮我查一下明天天气',
      speculative: true,
      onEvent: vi.fn(),
    });
    // Persist a question card through the registered sender as well.
    const questionSender = userQuestionSenderRegistry.get(`webui:${sessionId}`);
    await questionSender.sendQuestion('webui:proj-1', 'q1', '选哪个？', [
      { label: 'A', value: 'a' },
    ]);
    await handle.done;

    await handle.discardSpeculative?.();
    await handle.discardSpeculative?.(); // idempotent

    const remaining = new MessageRepository(db)
      .findBySessionId(sessionId)
      .map((row) => row.id)
      .sort();
    expect(remaining).toEqual(['approval-other', 'assistant-other', 'assistant-other-voice']);
    expect(hub.size).toBe(0);
    expect(hub.hasLiveTurn(sessionId)).toBe(false);
    expect(agentService.discardSpeculativeTurn).toHaveBeenCalledWith(sessionId);
    expect(capturedOptions.speculativeControl.cancelled).toBe(true);
    expect(wsManager.broadcast).not.toHaveBeenCalled();
    hub.dispose();
    db.close();
  });

  it('waits the agent abort settle grace before rollback instead of timing out at 1500ms', async () => {
    vi.useFakeTimers();
    try {
      const { db, projectStore, projectId } = makeDb();
      const hub = new ChatStreamHub({ finishedRetentionMs: 60_000 });
      let finishExecute: (() => void) | undefined;
      const agentService = makeAgentService({
        execute: vi.fn((_input: string, options: any) => {
          options.replyDispatcherOverride.onStart();
          return new Promise<void>((resolve) => {
            finishExecute = resolve;
          });
        }),
      });
      const runner = new WebUIVoiceTurnRunner({
        agentService,
        projectStore,
        db,
        logger: silentLogger as never,
        streamHub: hub,
        wsManager: { broadcast: vi.fn() } as never,
        getConfig: () => makeConfig(),
      });
      const handle = await runner.startTurn({
        sessionId: 'sess-slow',
        projectId,
        callId: 'call-slow',
        utteranceId: 'spec-1',
        transcript: '帮我查一下明天天气',
        speculative: true,
        onEvent: vi.fn(),
      });
      const discardPromise = handle.discardSpeculative!();
      await vi.advanceTimersByTimeAsync(0);
      await vi.advanceTimersByTimeAsync(1500);
      // Old 1500ms timeout rolled back here while the turn was still running.
      expect(agentService.discardSpeculativeTurn).not.toHaveBeenCalled();

      finishExecute?.();
      await discardPromise;
      expect(agentService.abort).toHaveBeenCalledWith('sess-slow');
      expect(agentService.discardSpeculativeTurn).toHaveBeenCalledWith('sess-slow');
      hub.dispose();
      db.close();
    } finally {
      vi.useRealTimers();
    }
  });

  it('refuses stale final steering while a discarded speculative turn is still active', async () => {
    vi.useFakeTimers();
    try {
      const { db, projectStore, projectId } = makeDb();
      const hub = new ChatStreamHub({ finishedRetentionMs: 60_000 });
      const steer = vi.fn(() => true);
      let active = false;
      const agentService = makeAgentService({
        isTurnActive: vi.fn(() => active),
        steer,
        execute: vi.fn(async () => new Promise<void>(() => {})),
      });
      const runner = new WebUIVoiceTurnRunner({
        agentService,
        projectStore,
        db,
        logger: silentLogger as never,
        streamHub: hub,
        wsManager: { broadcast: vi.fn() } as never,
        getConfig: () => makeConfig(),
      });
      const handle = await runner.startTurn({
        sessionId: 'sess-stale',
        projectId,
        callId: 'call-stale',
        utteranceId: 'spec-1',
        transcript: '帮我查一下明天天气',
        speculative: true,
        onEvent: vi.fn(),
      });
      active = true;
      const discardPromise = handle.discardSpeculative!();
      await vi.advanceTimersByTimeAsync(TURN_SETTLE_GRACE_MS + 2_000);
      await discardPromise;
      expect(agentService.abort).toHaveBeenCalledWith('sess-stale');
      expect(runner.steer('sess-stale', '帮我查一下后天的天气', 'client-final')).toBe(false);
      expect(steer).not.toHaveBeenCalled();
      hub.dispose();
      db.close();
    } finally {
      vi.useRealTimers();
    }
  });

  it('marks a SessionBusy-lost speculative handle unconfirmable without aborting the other turn', async () => {
    const { db, projectStore, projectId } = makeDb();
    const hub = new ChatStreamHub({ finishedRetentionMs: 60_000 });
    const events: Array<Record<string, any>> = [];
    const abort = vi.fn(async () => undefined);
    const steer = vi.fn(() => true);
    const agentService = makeAgentService({
      execute: vi.fn(async () => {
        throw new SessionBusyError('sess-busy-spec');
      }),
      abort,
      steer,
    });
    const runner = new WebUIVoiceTurnRunner({
      agentService,
      projectStore,
      db,
      logger: silentLogger as never,
      streamHub: hub,
      wsManager: { broadcast: vi.fn() } as never,
      getConfig: () => makeConfig(),
    });
    const handle = await runner.startTurn({
      sessionId: 'sess-busy-spec',
      projectId,
      callId: 'call-busy-spec',
      utteranceId: 'spec-1',
      transcript: '帮我查一下明天天气',
      speculative: true,
      onEvent: (evt) => events.push(evt as Record<string, any>),
    });
    await handle.done;

    // The final must not adopt/replay an error; it falls back to busy -> steer.
    expect(await handle.confirmSpeculative?.('帮我查一下明天的天气')).toBe(false);
    expect(events.some((evt) => evt.type === 'error')).toBe(false);
    expect(runner.steer('sess-busy-spec', '帮我查一下明天的天气', 'client-final')).toBe(false);
    expect(steer).not.toHaveBeenCalled();
    // Discarding the unused handle must not abort/rollback the winning turn.
    await handle.discardSpeculative?.();
    expect(abort).not.toHaveBeenCalled();
    expect(agentService.discardSpeculativeTurn).not.toHaveBeenCalled();
    expect(hub.hasLiveTurn('sess-busy-spec')).toBe(false);
    hub.dispose();
    db.close();
  });
});
