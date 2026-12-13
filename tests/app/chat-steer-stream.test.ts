/**
 * Tests for the streaming half of `POST /api/projects/:projectId/chat/steer`.
 *
 * When a wake turn (a finished background job reporting back) runs the
 * conversation, its dispatcher is silent: the operator sees nothing. A steer
 * during that window asks for `stream: true`, and this endpoint becomes the
 * turn's dispatcher so the answer has somewhere to go. The JSON path used by a
 * normal mid-turn steer is unchanged.
 */

import { describe, it, expect, vi } from 'vitest';
import Fastify from 'fastify';
import { registerChatRoutes } from '../../src/app/webui/chat-routes.js';

function makeApp(agentService: Record<string, unknown>) {
  const app = Fastify({ logger: false });
  registerChatRoutes(app, {
    agentService,
    projectStore: {
      getById: (id: string) => (id === 'proj-1' ? { id, agent_id: undefined } : undefined),
    },
  } as any);
  return app;
}

/** Parse the SSE payload of an inject response into frames. */
function framesOf(payload: string): Array<Record<string, unknown>> {
  return payload
    .split('\n')
    .filter((line) => line.startsWith('data: '))
    .map((line) => JSON.parse(line.slice(6)) as Record<string, unknown>);
}

describe('POST /api/projects/:projectId/chat/steer (stream)', () => {
  it('attaches this response to a running silent turn and steers the message', async () => {
    const steer = vi.fn().mockReturnValue(true);
    const attach = vi.fn(async (_sessionId: string, dispatcher: any) => {
      dispatcher.onStart();
      // The turn ends right after: the dispatcher's terminal event is what
      // closes the SSE response, so inject resolves.
      setImmediate(() => dispatcher.onComplete());
      return true;
    });
    const app = makeApp({
      canAttachDispatcher: () => true,
      attachDispatcher: attach,
      onNextAgentEnd: vi.fn(),
      rejectPendingApprovals: vi.fn().mockReturnValue(0),
      steer,
    });

    const res = await app.inject({
      method: 'POST',
      url: '/api/projects/proj-1/chat/steer',
      payload: { sessionId: 's1', message: 'hi there', stream: true },
    });

    expect(res.statusCode).toBe(200);
    expect(res.headers['content-type']).toContain('text/event-stream');
    expect(framesOf(res.payload).map((f) => f.type)).toEqual(['turn_start', 'done']);
    expect(steer).toHaveBeenCalledWith('s1', 'hi there', undefined);
    await app.close();
  });

  it('runs the message as its own turn when the turn ended before the attach', async () => {
    // The attach raced with the end of the wake turn. The message must not be
    // dropped: the same response runs it as a normal turn.
    const steer = vi.fn().mockReturnValue(false);
    const execute = vi.fn().mockResolvedValue(undefined);
    const app = makeApp({
      canAttachDispatcher: () => true,
      attachDispatcher: async () => false,
      onNextAgentEnd: vi.fn(),
      rejectPendingApprovals: vi.fn().mockReturnValue(0),
      steer,
      execute,
      getSessionModel: () => undefined,
      getSessionReasoningLevel: () => undefined,
      getSessionAgentId: () => undefined,
    });

    const res = await app.inject({
      method: 'POST',
      url: '/api/projects/proj-1/chat/steer',
      payload: { sessionId: 's1', message: 'hi', stream: true },
    });

    expect(execute).toHaveBeenCalledTimes(1);
    expect(execute.mock.calls[0][0]).toBe('hi');
    expect(execute.mock.calls[0][1]).toMatchObject({
      sessionId: 's1',
      channel: 'webui',
      eagerPersistUserMessage: true,
    });
    expect(framesOf(res.payload)).toEqual([]);
    await app.close();
  });

  it('delivers into the turn that started while the fallback turn was being set up', async () => {
    const steer = vi.fn().mockReturnValue(true);
    const execute = vi.fn().mockRejectedValue(new Error('Session already has a turn in flight'));
    const app = makeApp({
      canAttachDispatcher: () => true,
      attachDispatcher: async () => false,
      onNextAgentEnd: vi.fn(),
      rejectPendingApprovals: vi.fn().mockReturnValue(0),
      steer,
      execute,
      getSessionModel: () => undefined,
      getSessionReasoningLevel: () => undefined,
      getSessionAgentId: () => undefined,
    });

    const res = await app.inject({
      method: 'POST',
      url: '/api/projects/proj-1/chat/steer',
      payload: { sessionId: 's1', message: 'hi', stream: true },
    });

    expect(framesOf(res.payload)).toEqual([{ type: 'steer_delivered' }]);
    await app.close();
  });

  it('answers steer_delivered when another client already owns the turn', async () => {
    const steer = vi.fn().mockReturnValue(true);
    const app = makeApp({
      canAttachDispatcher: () => false,
      attachDispatcher: vi.fn(),
      onNextAgentEnd: vi.fn(),
      rejectPendingApprovals: vi.fn().mockReturnValue(0),
      steer,
    });

    const res = await app.inject({
      method: 'POST',
      url: '/api/projects/proj-1/chat/steer',
      payload: { sessionId: 's1', message: 'hi', stream: true },
    });

    expect(framesOf(res.payload)).toEqual([{ type: 'steer_delivered' }]);
    expect(steer).toHaveBeenCalledWith('s1', 'hi', undefined);
    await app.close();
  });

  it('keeps the JSON path when the client did not ask for a stream', async () => {
    const steer = vi.fn().mockReturnValue(true);
    const app = makeApp({
      canAttachDispatcher: () => true,
      attachDispatcher: vi.fn(),
      onNextAgentEnd: vi.fn(),
      rejectPendingApprovals: vi.fn().mockReturnValue(0),
      steer,
    });

    const res = await app.inject({
      method: 'POST',
      url: '/api/projects/proj-1/chat/steer',
      payload: { sessionId: 's1', message: 'hi' },
    });

    expect(res.json()).toEqual({ ok: true });
    expect(steer).toHaveBeenCalledWith('s1', 'hi', undefined);
    await app.close();
  });
});
