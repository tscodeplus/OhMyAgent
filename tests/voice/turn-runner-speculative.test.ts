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
import type { AgentService } from '../../src/agent/agent-service.js';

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

  it('deletes speculative rows and rolls back the runtime on discard', async () => {
    const { db, projectStore, projectId } = makeDb();
    const hub = new ChatStreamHub({ finishedRetentionMs: 60_000 });
    const wsManager = { broadcast: vi.fn() };
    const sessionId = 'sess-discard';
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
        repo.create({
          id: 'approval-a1',
          session_id: sessionId,
          role: 'assistant',
          content: '',
          metadata: JSON.stringify({ approval: { approvalId: 'a1', status: 'pending' } }),
          created_at: now + 2,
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
    await handle.done;

    await runner.abort(sessionId);
    await handle.discardSpeculative?.();
    await handle.discardSpeculative?.(); // idempotent

    expect(new MessageRepository(db).findBySessionId(sessionId)).toEqual([]);
    expect(hub.size).toBe(0);
    expect(hub.hasLiveTurn(sessionId)).toBe(false);
    expect(agentService.discardSpeculativeTurn).toHaveBeenCalledWith(sessionId);
    expect(capturedOptions.speculativeControl.cancelled).toBe(true);
    expect(wsManager.broadcast).not.toHaveBeenCalled();
    hub.dispose();
    db.close();
  });
});
