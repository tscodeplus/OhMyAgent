/**
 * Gateway/WebUI integration tests for the realtime voice MVP:
 *  - SSEReplyDispatcher extraction preserves the WebUI SSE events;
 *  - WebUIVoiceTurnRunner mirrors the POST /chat flow (hub + tap, approval /
 *    question senders, metadata + clientMsgId forwarding, busy → steer,
 *    agent_turn_complete broadcast, registry cleanup);
 *  - /api/voice/status + /ws/voice upgrade reject disabled/invalid requests
 *    clearly, without exposing secrets.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import Fastify from 'fastify';
import Database from 'better-sqlite3';
import type { Logger } from 'pino';
import { SSEReplyDispatcher } from '../../src/app/webui/sse-dispatcher.js';
import { WebUIVoiceTurnRunner } from '../../src/voice/turn-runner.js';
import { SessionBusyError, type AgentService } from '../../src/agent/agent-service.js';
import { ProjectStore } from '../../src/app/webui/project-store.js';
import { ChatStreamHub } from '../../src/app/webui/chat-stream-hub.js';
import { registerVoiceRoutes, VOICE_WS_PATH } from '../../src/app/webui/voice-routes.js';
import { resetWebUIToken, webuiAuthHook } from '../../src/app/webui-auth.js';
import { VoiceService, VoiceServiceError } from '../../src/voice/service.js';
import { voiceSectionSchema } from '../../src/voice/config.js';

// ─── SSEReplyDispatcher extraction smoke ───

describe('SSEReplyDispatcher (extracted from chat-routes)', () => {
  it('emits the same turn_start / delta / done frames', () => {
    const events: Array<Record<string, unknown>> = [];
    const dispatcher = new SSEReplyDispatcher((evt) => events.push(evt));
    dispatcher.setAgentName('Tester');
    dispatcher.setModel('mock/model');
    dispatcher.onStart();
    dispatcher.onTextDelta('hello');
    dispatcher.onToolStart('bash', { cmd: 'ls' }, 'tc-1');
    dispatcher.onToolEnd('bash', { output: 'ok' }, false, 'tc-1');
    dispatcher.onComplete({
      input: 10,
      output: 5,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 15,
      cost: 0,
    });

    expect(events.map((e) => e.type)).toEqual([
      'turn_start',
      'text_delta',
      'tool_call_start',
      'tool_call_end',
      'done',
    ]);
    expect(events[1].data).toBe('hello');
    expect(events[4].footer).toMatchObject({
      model: 'mock/model',
      agentName: 'Tester',
    });
    expect((events[4].trace as Record<string, unknown>).toolCount).toBe(1);
  });
});

// ─── WebUIVoiceTurnRunner ───

function makeConfig(voiceModelRef = ''): any {
  return {
    voice: {
      enabled: true,
      mode: 'cascade',
      voiceModelRef,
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

function makeProjectStore(): {
  db: Database.Database;
  projectStore: ProjectStore;
  projectId: string;
} {
  const db = new Database(':memory:');
  db.exec('CREATE TABLE sessions (id TEXT PRIMARY KEY, project_id TEXT)');
  const projectStore = new ProjectStore(db);
  const project = projectStore.create({ name: 'Voice Test', agent_id: 'default' });
  return { db, projectStore, projectId: project.id };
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

describe('WebUIVoiceTurnRunner', () => {
  it('mirrors the WebUI chat flow: hub + tap, approval/question events, metadata, cleanup', async () => {
    const { db, projectStore, projectId } = makeProjectStore();
    const sessionId = 'sess-voice-1';
    const callId = 'call-1';
    const utteranceId = 'utt-1';

    const tapEvents: Array<Record<string, any>> = [];
    const hubEvents: Array<Record<string, any>> = [];
    const hubTurn = {
      streamId: 'turn-abc',
      publish: vi.fn((evt: Record<string, any>) => hubEvents.push(evt)),
      subscribe: vi.fn(() => () => {}),
    };
    const streamHub = { begin: vi.fn(() => hubTurn) };
    const wsManager = { broadcast: vi.fn() };
    const userQuestionSenderRegistry = new Map<string, any>();
    const harnessApprovalRegistry = new Map<string, any>();
    let capturedOptions: any;
    let capturedInput: string | undefined;

    const agentService = makeAgentService({
      execute: vi.fn(async (input: string, options: any) => {
        capturedInput = input;
        capturedOptions = options;
        // The sender registry entry must exist for the duration of the turn.
        expect(userQuestionSenderRegistry.has(`webui:${sessionId}`)).toBe(true);
        const questionSender = userQuestionSenderRegistry.get(`webui:${sessionId}`);
        options.replyDispatcherOverride.onStart();
        options.replyDispatcherOverride.onTextDelta('hello');
        await options.channelApprovalSender.sendApprovalMessage(
          `webui:${projectId}`,
          'approval-1',
          'ls',
          'low',
        );
        await questionSender.sendQuestion(`webui:${projectId}`, 'question-1', 'Pick one?', [
          { label: 'Alpha', value: 'a' },
        ]);
        await options.channelApprovalSender.updateApprovalResult(
          `webui:${projectId}`,
          'approval-1',
          'approve_once',
          'ls',
        );
        await questionSender.closeQuestion(`webui:${projectId}`, 'question-1', 'a');
        options.replyDispatcherOverride.onComplete();
      }),
    });

    const runner = new WebUIVoiceTurnRunner({
      agentService,
      projectStore,
      logger: silentLogger,
      streamHub: streamHub as any,
      wsManager: wsManager as any,
      getConfig: () => makeConfig(),
      getFooterConfig: () => makeConfig().footer,
      getShowReasoning: () => true,
      userQuestionSenderRegistry,
      harnessApprovalRegistry,
    });

    const handle = await runner.startTurn({
      sessionId,
      projectId,
      callId,
      utteranceId,
      transcript: 'what is up',
      onEvent: (evt) => tapEvents.push(evt),
      sttProvider: 'mock',
      sttModel: 'mock-stt',
      durationMs: 4321,
    });
    expect(handle.turnId).toBe('turn-abc');
    await handle.done;

    expect(capturedInput).toBe('what is up');
    expect(streamHub.begin).toHaveBeenCalledWith(sessionId);
    expect(capturedOptions).toMatchObject({
      sessionId,
      chatId: `webui:${projectId}`,
      projectId,
      channel: 'webui',
      eagerPersistUserMessage: true,
    });
    expect(capturedOptions.clientMsgId).toEqual(expect.any(String));
    expect(capturedOptions.clientMsgId.length).toBeGreaterThanOrEqual(8);
    expect(capturedOptions.extraTools).toHaveLength(1);
    expect(capturedOptions.channelApprovalSender).toBeDefined();
    expect(capturedOptions.userMessageMetadata).toEqual({
      modality: 'voice',
      voiceTurnId: `voice-${callId}-${utteranceId}`,
      voiceCallId: callId,
      utteranceId,
      sttProvider: 'mock',
      sttModel: 'mock-stt',
      durationMs: 4321,
    });

    const types = tapEvents.map((e) => e.type);
    expect(types).toEqual([
      'turn_start',
      'text_delta',
      'approval_required',
      'user_question',
      'approval_resolved',
      'user_question_resolved',
      'done',
    ]);
    expect(tapEvents[2]).toMatchObject({ approvalId: 'approval-1', risk: 'low' });
    expect(tapEvents[3]).toMatchObject({
      requestId: 'question-1',
      question: 'Pick one?',
      options: [{ label: 'Alpha', value: 'a' }],
    });
    expect(tapEvents[4]).toMatchObject({ approvalId: 'approval-1', decision: 'approve_once' });
    expect(tapEvents[5]).toMatchObject({ requestId: 'question-1', answer: 'a' });
    // The hub receives the same event stream as the voice tap.
    expect(hubEvents.map((e) => e.type)).toEqual(types);

    expect(userQuestionSenderRegistry.has(`webui:${sessionId}`)).toBe(false);
    expect(wsManager.broadcast).toHaveBeenCalledWith({
      type: 'agent_turn_complete',
      sessionId,
      status: 'complete',
    });

    // The tracking entry is removed once `done` settles.
    await Promise.resolve();
    expect(runner.isTurnActive(sessionId)).toBe(false);
    db.close();
  });

  it('applies an explicit voice.reasoningLevel over a session pin', async () => {
    const { db, projectStore, projectId } = makeProjectStore();
    const execute = vi.fn(async () => undefined);
    const agentService = makeAgentService({
      execute,
      getSessionReasoningLevel: vi.fn(() => 'high'),
    });
    const config = makeConfig();
    (config.voice as Record<string, unknown>).reasoningLevel = 'low';
    const runner = new WebUIVoiceTurnRunner({
      agentService,
      projectStore,
      logger: silentLogger,
      wsManager: { broadcast: vi.fn() } as any,
      getConfig: () => config,
    });

    const handle = await runner.startTurn({
      sessionId: 'sess-reasoning',
      projectId,
      callId: 'call-reasoning',
      utteranceId: 'utt-1',
      transcript: 'hello',
      onEvent: vi.fn(),
    });
    await handle.done;

    expect(execute).toHaveBeenCalledWith(
      'hello',
      expect.objectContaining({ reasoningLevel: 'low' }),
    );
    db.close();
  });

  it('handles SessionBusyError by falling back to steer', async () => {
    const { db, projectStore, projectId } = makeProjectStore();
    const sessionId = 'sess-busy';
    const rejectPendingApprovals = vi.fn(() => 0);
    const steer = vi.fn(() => true);
    const agentService = makeAgentService({
      execute: vi.fn(async () => {
        throw new SessionBusyError(sessionId);
      }),
      rejectPendingApprovals,
      steer,
    });
    const wsManager = { broadcast: vi.fn() };
    const userQuestionSenderRegistry = new Map<string, any>();

    const runner = new WebUIVoiceTurnRunner({
      agentService,
      projectStore,
      logger: silentLogger,
      wsManager: wsManager as any,
      getConfig: () => makeConfig(),
      userQuestionSenderRegistry,
    });

    const handle = await runner.startTurn({
      sessionId,
      projectId,
      callId: 'call-busy',
      utteranceId: 'utt-busy',
      transcript: 'follow up while running',
      onEvent: vi.fn(),
    });
    await handle.done;

    expect(rejectPendingApprovals).toHaveBeenCalledWith(sessionId, 'steered');
    expect(steer).toHaveBeenCalledWith(sessionId, 'follow up while running', expect.any(String), {
      modality: 'voice',
      voiceTurnId: 'voice-call-busy-utt-busy',
      voiceCallId: 'call-busy',
      utteranceId: 'utt-busy',
    });
    expect(wsManager.broadcast).toHaveBeenCalledWith({
      type: 'agent_turn_complete',
      sessionId,
      status: 'complete',
    });
    expect(userQuestionSenderRegistry.has(`webui:${sessionId}`)).toBe(false);
    db.close();
  });

  it('resolves done on execute errors instead of rejecting and reports status=error', async () => {
    const { db, projectStore, projectId } = makeProjectStore();
    const sessionId = 'sess-error';
    const events: Array<Record<string, any>> = [];
    const agentService = makeAgentService({
      execute: vi.fn(async () => {
        throw new Error('boom');
      }),
    });
    const wsManager = { broadcast: vi.fn() };
    const runner = new WebUIVoiceTurnRunner({
      agentService,
      projectStore,
      logger: silentLogger,
      wsManager: wsManager as any,
      getConfig: () => makeConfig(),
    });

    const handle = await runner.startTurn({
      sessionId,
      projectId,
      callId: 'call-err',
      utteranceId: 'utt-err',
      transcript: 'fail please',
      onEvent: (evt) => events.push(evt),
    });
    await expect(handle.done).resolves.toBeUndefined();
    expect(events.some((e) => e.type === 'error' && e.error === 'boom')).toBe(true);
    expect(wsManager.broadcast).toHaveBeenCalledWith({
      type: 'agent_turn_complete',
      sessionId,
      status: 'error',
    });
    db.close();
  });

  it('delegates steer, abort and resolveUserQuestion to AgentService for an owned turn', async () => {
    const { db, projectStore, projectId } = makeProjectStore();
    const rejectPendingApprovals = vi.fn(() => 0);
    const rejectPendingQuestions = vi.fn(() => 0);
    const steer = vi.fn(() => true);
    const abort = vi.fn(async () => undefined);
    const resolveUserQuestion = vi.fn(() => true);
    let releaseExecute: (() => void) | undefined;
    const agentService = makeAgentService({
      execute: vi.fn(
        () =>
          new Promise<void>((resolve) => {
            releaseExecute = resolve;
          }),
      ),
      rejectPendingApprovals,
      rejectPendingQuestions,
      steer,
      abort,
      resolveUserQuestion,
      isTurnActive: vi.fn(() => false),
    });
    const runner = new WebUIVoiceTurnRunner({
      agentService,
      projectStore,
      logger: silentLogger,
      getConfig: () => makeConfig(),
    });

    // Ownership requires an in-flight voice turn; an idle session must not
    // accept a steer that would leak into the next turn.
    expect(runner.steer('sess-1', 'more detail', 'client-msg-1')).toBe(false);
    expect(steer).not.toHaveBeenCalled();

    const handle = await runner.startTurn({
      sessionId: 'sess-1',
      projectId,
      callId: 'call-delegate',
      utteranceId: 'utt-delegate',
      transcript: 'start',
      onEvent: vi.fn(),
    });
    expect(runner.steer('sess-1', 'more detail', 'client-msg-1')).toBe(true);
    expect(rejectPendingApprovals).toHaveBeenCalledWith('sess-1', 'steered');
    expect(steer).toHaveBeenCalledWith('sess-1', 'more detail', 'client-msg-1');

    await runner.abort('sess-1');
    expect(rejectPendingApprovals).toHaveBeenCalledWith('sess-1', 'stopped_by_user');
    expect(rejectPendingQuestions).toHaveBeenCalledWith('sess-1');
    expect(abort).toHaveBeenCalledWith('sess-1');

    expect(runner.resolveUserQuestion('sess-1', 'question-1', 'a')).toBe(true);
    expect(resolveUserQuestion).toHaveBeenCalledWith('question-1', 'a');
    releaseExecute?.();
    await handle.done;
    await Promise.resolve();
    expect(runner.isTurnActive('sess-1')).toBe(false);
    db.close();
  });
});

// ─── VoiceService ───

describe('VoiceService', () => {
  const turnRunner = {
    startTurn: vi.fn(),
    steer: vi.fn(() => true),
    abort: vi.fn(async () => undefined),
    isTurnActive: vi.fn(() => false),
    resolveUserQuestion: vi.fn(() => true),
  };

  function makeWs() {
    const sent: any[] = [];
    const ws = {
      send: vi.fn((data: string | Buffer) => {
        sent.push(data);
      }),
      close: vi.fn(),
      bufferedAmount: 0,
    };
    return { ws, sent };
  }

  function makeService(voice: any) {
    return new VoiceService({
      getConfig: () => ({ voice }) as any,
      logger: silentLogger,
      turnRunner,
    });
  }

  it('refuses calls while disabled without creating providers', () => {
    const service = makeService(voiceSectionSchema.parse({ enabled: false }));
    const { ws } = makeWs();
    let err: unknown;
    try {
      service.openCall(ws, { projectId: 'p', sessionId: 's' });
    } catch (e) {
      err = e;
    }
    expect(err).toBeInstanceOf(VoiceServiceError);
    expect((err as VoiceServiceError).code).toBe('disabled');
    expect(service.activeCallCount).toBe(0);
  });

  it('validates configured providers and reports an unknown provider readably', () => {
    const service = makeService(
      voiceSectionSchema.parse({
        enabled: true,
        stt: { provider: 'no-such-stt', model: 'm' },
        tts: { provider: 'mock' },
      }),
    );
    const { ws } = makeWs();
    expect(() => service.openCall(ws, { projectId: 'p', sessionId: 's' })).toThrowError(
      /no-such-stt.*unavailable/,
    );

    const missingTts = makeService(
      voiceSectionSchema.parse({
        enabled: true,
        stt: { provider: 'mock', model: 'm' },
      }),
    );
    expect(() => missingTts.openCall(ws, { projectId: 'p', sessionId: 's' })).toThrowError(
      /voice\.tts\.provider/,
    );
  });

  it('opens a session around the configured providers, enforces one call per session, and disposes', async () => {
    const voice = voiceSectionSchema.parse({
      enabled: true,
      stt: { provider: 'mock', model: 'mock-stt' },
      tts: { provider: 'mock', sampleRate: 24000 },
    });
    const service = makeService(voice);
    const { ws, sent } = makeWs();
    const handle = service.openCall(ws, { projectId: 'proj-1', sessionId: 'sess-1' });
    expect(handle.callId).toEqual(expect.any(String));
    expect(handle.session).toBeDefined();
    expect(handle.getState()).toBe('listening');
    expect(service.activeCallCount).toBe(1);
    expect(service.hasActiveCallForSession('sess-1')).toBe(true);

    // Same session cannot open a second concurrent call.
    expect(() =>
      service.openCall(makeWs().ws, { projectId: 'proj-1', sessionId: 'sess-1' }),
    ).toThrowError(/already has an active voice call/);

    await handle.handleJson({
      type: 'call.start',
      protocol: 1,
      mode: 'cascade',
      inputFormat: { encoding: 'pcm_s16le', sampleRate: 16000, channels: 1 },
      outputFormat: { encoding: 'pcm_s16le', sampleRate: 24000, channels: 1 },
    });
    const ready = sent
      .filter((d) => typeof d === 'string')
      .map((d) => JSON.parse(d as string))
      .find((m) => m.type === 'ready');
    expect(ready).toMatchObject({
      callId: handle.callId,
      state: 'listening',
      inputFormat: { encoding: 'pcm_s16le', sampleRate: 16000, channels: 1 },
    });

    await handle.dispose('test_end');
    expect(service.activeCallCount).toBe(0);
    expect(ws.close).toHaveBeenCalled();
  });

  it('reattaches the same call without duplicating it, validates ownership, and disposes on call.end', async () => {
    const voice = voiceSectionSchema.parse({
      enabled: true,
      stt: { provider: 'mock', model: 'mock-stt' },
      tts: { provider: 'mock', sampleRate: 24000 },
      output: { filler: { enabled: false } },
    });
    const service = makeService(voice);
    const { ws: oldWs, sent: oldSent } = makeWs();
    const handle = service.openCall(oldWs, { projectId: 'proj-1', sessionId: 'sess-1' });
    await handle.handleJson({
      type: 'call.start',
      protocol: 1,
      mode: 'cascade',
      inputFormat: { encoding: 'pcm_s16le', sampleRate: 16000, channels: 1 },
      outputFormat: { encoding: 'pcm_s16le', sampleRate: 24000, channels: 1 },
    });
    const callId = handle.callId;

    // Unexpected socket drop keeps the active call during the grace window.
    handle.handleSocketDrop(oldWs, 'ws_close');
    expect(service.activeCallCount).toBe(1);
    expect(service.getActiveCallInfo(callId)).toEqual({
      projectId: 'proj-1',
      sessionId: 'sess-1',
      resumable: true,
    });

    let ownershipError: unknown;
    try {
      service.reattachCall(makeWs().ws, {
        projectId: 'proj-2',
        sessionId: 'sess-1',
        callId,
      });
    } catch (err) {
      ownershipError = err;
    }
    expect((ownershipError as VoiceServiceError).code).toBe('call_ownership_mismatch');
    let sessionError: unknown;
    try {
      service.reattachCall(makeWs().ws, {
        projectId: 'proj-1',
        sessionId: 'sess-2',
        callId,
      });
    } catch (err) {
      sessionError = err;
    }
    expect((sessionError as VoiceServiceError).code).toBe('call_ownership_mismatch');
    let missingError: unknown;
    try {
      service.reattachCall(makeWs().ws, {
        projectId: 'proj-1',
        sessionId: 'sess-1',
        callId: 'no-such-call',
      });
    } catch (err) {
      missingError = err;
    }
    expect((missingError as VoiceServiceError).code).toBe('call_not_found');

    const { ws: newWs, sent: newSent } = makeWs();
    const reattached = service.reattachCall(newWs, {
      projectId: 'proj-1',
      sessionId: 'sess-1',
      callId,
    });
    expect(reattached.session).toBe(handle.session);
    expect(service.activeCallCount).toBe(1);
    expect(service.hasActiveCallForSession('sess-1')).toBe(true);
    expect(oldWs.close).toHaveBeenCalledWith(4001, 'call_reassigned');
    const newReady = newSent
      .filter((d) => typeof d === 'string')
      .map((d) => JSON.parse(d as string))
      .find((m) => m.type === 'ready');
    expect(newReady).toMatchObject({ callId, state: 'listening', resumed: true });
    // The old connection never received audio/session frames after the swap.
    expect(oldSent.filter((d) => typeof d === 'string').length).toBeGreaterThan(0);
    const oldSentBefore = oldSent.length;
    reattached.handleSocketDrop(oldWs, 'ws_close');
    expect(service.activeCallCount).toBe(1);
    expect(service.getActiveCallInfo(callId)?.resumable).toBe(true);
    expect(oldSent).toHaveLength(oldSentBefore);

    // Explicit call.end disposes immediately and frees the session mutex even
    // without a subsequent socket-close callback.
    await reattached.handleJson({ type: 'call.end' });
    expect(service.activeCallCount).toBe(0);
    expect(service.getActiveCallInfo(callId)).toBeUndefined();
    expect(() =>
      service.reattachCall(makeWs().ws, {
        projectId: 'proj-1',
        sessionId: 'sess-1',
        callId,
      }),
    ).toThrowError(/No active voice call/);
  });
});

// ─── Voice routes ───

const TEST_TOKEN = 'voice-route-test-token';
const silentLogger = { warn: vi.fn() } as unknown as Logger;

interface UpgradeHarness {
  listener: (...args: any[]) => void;
  socket: { write: ReturnType<typeof vi.fn>; destroy: ReturnType<typeof vi.fn> };
  request: (url: string) => any;
}

function makeUpgradeHarness(app: ReturnType<typeof Fastify>): UpgradeHarness {
  const listeners = app.server.listeners('upgrade') as Array<(...args: any[]) => void>;
  const listener = listeners.at(-1)!;
  const socket = {
    write: vi.fn(() => true),
    destroy: vi.fn(),
  };
  const request = (url: string) => ({
    url,
    method: 'GET',
    headers: { host: 'localhost' },
  });
  return { listener, socket, request };
}

describe('voice routes', () => {
  let app: ReturnType<typeof Fastify>;
  let currentConfig: any;
  let configError: Error | undefined;
  let db: any;
  let projectStore: any;
  let voiceService: any;
  let previousToken: string | undefined;

  beforeEach(async () => {
    previousToken = process.env.WEBUI_TOKEN;
    process.env.WEBUI_TOKEN = TEST_TOKEN;
    resetWebUIToken();
    currentConfig = { voice: undefined };
    configError = undefined;
    db = {
      prepare: vi.fn(() => ({
        get: vi.fn((sessionId: string) =>
          sessionId === 'sess-1' ? { project_id: 'proj-1' } : undefined,
        ),
      })),
    };
    projectStore = {
      getById: vi.fn((id: string) => (id === 'proj-1' ? { id, agent_id: 'a' } : undefined)),
    };
    voiceService = {
      hasActiveCallForSession: vi.fn(() => false),
      getActiveCallInfo: vi.fn(() => undefined),
      reattachCall: vi.fn(),
    };
    app = Fastify({ logger: false });
    app.addHook('onRequest', webuiAuthHook);
    registerVoiceRoutes(app, {
      voiceService: voiceService as any,
      getConfig: () => {
        if (configError) throw configError;
        return currentConfig;
      },
      projectStore: projectStore as any,
      db,
      logger: silentLogger,
    });
    await app.ready();
  });

  afterEach(async () => {
    await app.close();
    if (previousToken === undefined) delete process.env.WEBUI_TOKEN;
    else process.env.WEBUI_TOKEN = previousToken;
    resetWebUIToken();
  });

  it('GET /api/voice/status is auth-protected and reports disabled from live config', async () => {
    const unauth = await app.inject({ method: 'GET', url: '/api/voice/status' });
    expect(unauth.statusCode).toBe(401);

    const res = await app.inject({
      method: 'GET',
      url: '/api/voice/status',
      headers: { authorization: `Bearer ${TEST_TOKEN}` },
    });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({
      enabled: false,
      capabilities: {
        protocol: 1,
        mode: 'cascade',
        voiceApproval: false,
      },
    });
  });

  it('GET /api/voice/status follows live config and never leaks provider secrets', async () => {
    currentConfig = {
      voice: {
        enabled: true,
        mode: 'cascade',
        stt: { provider: 'mock', model: 'stt-model', apiKey: 'super-secret-stt-key' },
        tts: { provider: 'mock', sampleRate: 24000, apiKey: 'super-secret-tts-key' },
        output: { speakQuestions: true, answerQuestionsByVoice: 'options' },
      },
    };
    const res = await app.inject({
      method: 'GET',
      url: '/api/voice/status',
      headers: { authorization: `Bearer ${TEST_TOKEN}` },
    });
    expect(res.statusCode).toBe(200);
    const body = res.body;
    expect(res.json().enabled).toBe(true);
    expect(res.json().capabilities).toMatchObject({
      sttConfigured: true,
      ttsConfigured: true,
      uplinkPrerollMs: 320,
      inputFormat: { encoding: 'pcm_s16le', sampleRate: 16000, channels: 1 },
    });
    expect(body).not.toContain('super-secret-stt-key');
    expect(body).not.toContain('super-secret-tts-key');
    expect(body).not.toContain('apiKey');
  });

  it('GET /api/voice/status reports enabled only when both STT and TTS are configured', async () => {
    currentConfig = {
      voice: {
        enabled: true,
        stt: { provider: 'mock', model: 'stt-model' },
      },
    };
    const noTts = await app.inject({
      method: 'GET',
      url: '/api/voice/status',
      headers: { authorization: `Bearer ${TEST_TOKEN}` },
    });
    expect(noTts.statusCode).toBe(200);
    expect(noTts.json()).toMatchObject({
      enabled: false,
      capabilities: {
        sttConfigured: true,
        ttsConfigured: false,
        voiceApproval: false,
      },
    });

    currentConfig = {
      voice: {
        enabled: true,
        tts: { provider: 'mock', sampleRate: 24000 },
      },
    };
    const noStt = await app.inject({
      method: 'GET',
      url: '/api/voice/status',
      headers: { authorization: `Bearer ${TEST_TOKEN}` },
    });
    expect(noStt.statusCode).toBe(200);
    expect(noStt.json()).toMatchObject({
      enabled: false,
      capabilities: {
        sttConfigured: false,
        ttsConfigured: true,
        voiceApproval: false,
      },
    });

    currentConfig = {
      voice: {
        enabled: false,
        stt: { provider: 'mock', model: 'stt-model' },
        tts: { provider: 'mock', sampleRate: 24000 },
      },
    };
    const disabled = await app.inject({
      method: 'GET',
      url: '/api/voice/status',
      headers: { authorization: `Bearer ${TEST_TOKEN}` },
    });
    expect(disabled.json()).toMatchObject({
      enabled: false,
      capabilities: { sttConfigured: true, ttsConfigured: true },
    });
  });

  it('GET /api/voice/status falls back to disabled when live config throws', async () => {
    configError = new Error('broken config');
    const res = await app.inject({
      method: 'GET',
      url: '/api/voice/status',
      headers: { authorization: `Bearer ${TEST_TOKEN}` },
    });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ enabled: false });
  });

  it('GET /api/voice/metrics exposes semantic max-wait and eval sample counters', async () => {
    voiceService.activeCallCount = 1;
    voiceService.getMetricsSnapshot = vi.fn(() => ({
      timestamp: 123,
      counters: {
        bargeIns: 2,
        falseBargeIns: 1,
        semanticMaxWaits: 3,
        evalSamplesRecorded: 1,
      },
      histograms: { semanticEndpointWaitMs: { count: 3, p50: 200, p95: 240 } },
      errors: {},
    }));
    const res = await app.inject({
      method: 'GET',
      url: '/api/voice/metrics',
      headers: { authorization: `Bearer ${TEST_TOKEN}` },
    });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({
      activeCalls: 1,
      counters: {
        bargeIns: 2,
        falseBargeIns: 1,
        semanticMaxWaits: 3,
        evalSamplesRecorded: 1,
      },
      histograms: { semanticEndpointWaitMs: { count: 3, p95: 240 } },
    });
  });

  it('Ignores upgrade requests for other paths (leaves Vite HMR / /ws untouched)', () => {
    const { listener, socket, request } = makeUpgradeHarness(app);
    listener(request('/webui/@vite/client'), socket, Buffer.alloc(0));
    expect(socket.write).not.toHaveBeenCalled();
    expect(socket.destroy).not.toHaveBeenCalled();
  });

  it('rejects /ws/voice without a valid token with 401', () => {
    currentConfig = {
      voice: { enabled: true, stt: { provider: 'mock' }, tts: { provider: 'mock' } },
    };
    const { listener, socket, request } = makeUpgradeHarness(app);
    listener(
      request(`${VOICE_WS_PATH}?projectId=proj-1&sessionId=sess-1`),
      socket,
      Buffer.alloc(0),
    );
    expect(socket.write.mock.calls[0][0]).toContain('401 Unauthorized');
    expect(socket.destroy).toHaveBeenCalled();
  });

  it('rejects /ws/voice with 503 when voice is disabled (disabled works cleanly)', () => {
    const { listener, socket, request } = makeUpgradeHarness(app);
    listener(
      request(`${VOICE_WS_PATH}?token=${TEST_TOKEN}&projectId=proj-1&sessionId=sess-1`),
      socket,
      Buffer.alloc(0),
    );
    expect(socket.write.mock.calls[0][0]).toContain('503 Service Unavailable');
    expect(socket.write.mock.calls[0][0]).toContain('voice_disabled');
    expect(socket.destroy).toHaveBeenCalled();
  });

  it('validates project/session query and session ownership before upgrading', () => {
    currentConfig = {
      voice: { enabled: true, stt: { provider: 'mock' }, tts: { provider: 'mock' } },
    };
    const { listener, socket, request } = makeUpgradeHarness(app);

    listener(
      request(`${VOICE_WS_PATH}?token=${TEST_TOKEN}&projectId=proj-1`),
      socket,
      Buffer.alloc(0),
    );
    expect(socket.write.mock.calls.at(-1)![0]).toContain('400 Bad Request');

    listener(
      request(`${VOICE_WS_PATH}?token=${TEST_TOKEN}&projectId=missing&sessionId=sess-1`),
      socket,
      Buffer.alloc(0),
    );
    expect(socket.write.mock.calls.at(-1)![0]).toContain('404 Not Found');

    listener(
      request(`${VOICE_WS_PATH}?token=${TEST_TOKEN}&projectId=proj-1&sessionId=missing`),
      socket,
      Buffer.alloc(0),
    );
    expect(socket.write.mock.calls.at(-1)![0]).toContain('session_not_found');
  });

  it('rejects with 500 instead of throwing when live config read fails in the upgrade listener', () => {
    currentConfig = {
      voice: { enabled: true, stt: { provider: 'mock' }, tts: { provider: 'mock' } },
    };
    configError = new Error('broken config');
    const { listener, socket, request } = makeUpgradeHarness(app);
    expect(() =>
      listener(
        request(`${VOICE_WS_PATH}?token=${TEST_TOKEN}&projectId=proj-1&sessionId=sess-1`),
        socket,
        Buffer.alloc(0),
      ),
    ).not.toThrow();
    expect(socket.write.mock.calls.at(-1)![0]).toContain('500 Internal Server Error');
    expect(socket.write.mock.calls.at(-1)![0]).toContain('internal_error');
    expect(socket.destroy).toHaveBeenCalled();
  });

  it('rejects with 500 instead of throwing when project lookup fails in the upgrade listener', () => {
    currentConfig = {
      voice: { enabled: true, stt: { provider: 'mock' }, tts: { provider: 'mock' } },
    };
    projectStore.getById = vi.fn(() => {
      throw new Error('sqlite busy');
    });
    const { listener, socket, request } = makeUpgradeHarness(app);
    expect(() =>
      listener(
        request(`${VOICE_WS_PATH}?token=${TEST_TOKEN}&projectId=proj-1&sessionId=sess-1`),
        socket,
        Buffer.alloc(0),
      ),
    ).not.toThrow();
    expect(socket.write.mock.calls.at(-1)![0]).toContain('500 Internal Server Error');
    expect(socket.write.mock.calls.at(-1)![0]).toContain('internal_error');
    expect(socket.destroy).toHaveBeenCalled();
  });

  it('rejects a cross-project session and an already-active call clearly', () => {
    currentConfig = {
      voice: { enabled: true, stt: { provider: 'mock' }, tts: { provider: 'mock' } },
    };
    db.prepare = vi.fn(() => ({ get: vi.fn(() => ({ project_id: 'other-project' })) }));
    const { listener, socket, request } = makeUpgradeHarness(app);
    listener(
      request(`${VOICE_WS_PATH}?token=${TEST_TOKEN}&projectId=proj-1&sessionId=sess-1`),
      socket,
      Buffer.alloc(0),
    );
    expect(socket.write.mock.calls.at(-1)![0]).toContain('403 Forbidden');

    db.prepare = vi.fn(() => ({ get: vi.fn(() => ({ project_id: 'proj-1' })) }));
    voiceService.hasActiveCallForSession = vi.fn(() => true);
    listener(
      request(`${VOICE_WS_PATH}?token=${TEST_TOKEN}&projectId=proj-1&sessionId=sess-1`),
      socket,
      Buffer.alloc(0),
    );
    expect(socket.write.mock.calls.at(-1)![0]).toContain('409 Conflict');
  });

  it('validates reconnect callId ownership and resumability before upgrading', () => {
    currentConfig = {
      voice: { enabled: true, stt: { provider: 'mock' }, tts: { provider: 'mock' } },
    };
    const { listener, socket, request } = makeUpgradeHarness(app);
    const url = `${VOICE_WS_PATH}?token=${TEST_TOKEN}&projectId=proj-1&sessionId=sess-1&callId=call-1`;

    voiceService.getActiveCallInfo.mockReturnValueOnce(undefined);
    listener(request(url), socket, Buffer.alloc(0));
    expect(socket.write.mock.calls.at(-1)![0]).toContain('404 Not Found');
    expect(socket.write.mock.calls.at(-1)![0]).toContain('call_not_found');

    voiceService.getActiveCallInfo.mockReturnValueOnce({
      projectId: 'other-project',
      sessionId: 'sess-1',
      resumable: true,
    });
    listener(request(url), socket, Buffer.alloc(0));
    expect(socket.write.mock.calls.at(-1)![0]).toContain('403 Forbidden');
    expect(socket.write.mock.calls.at(-1)![0]).toContain('call_ownership_mismatch');

    voiceService.getActiveCallInfo.mockReturnValueOnce({
      projectId: 'proj-1',
      sessionId: 'other-session',
      resumable: true,
    });
    listener(request(url), socket, Buffer.alloc(0));
    expect(socket.write.mock.calls.at(-1)![0]).toContain('403 Forbidden');
    expect(socket.write.mock.calls.at(-1)![0]).toContain('call_ownership_mismatch');

    voiceService.getActiveCallInfo.mockReturnValueOnce({
      projectId: 'proj-1',
      sessionId: 'sess-1',
      resumable: false,
    });
    listener(request(url), socket, Buffer.alloc(0));
    expect(socket.write.mock.calls.at(-1)![0]).toContain('409 Conflict');
    expect(socket.write.mock.calls.at(-1)![0]).toContain('call_not_resumable');
    // Reconnect attempts are not new calls: admission/record are skipped.
    expect(voiceService.reattachCall).not.toHaveBeenCalled();
  });
});
