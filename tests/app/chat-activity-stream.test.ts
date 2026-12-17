/**
 * The POST /chat SSE contract, as the WebUI stream store consumes it.
 *
 * The store is a pure reducer over these frames, so the frames ARE the product:
 * `turn_start` opens the bubble, `phase` drives the running activity strip,
 * `thinking` fills its reasoning lane, `tool_call_*` builds the strip's tool
 * rows, and `done.trace` is the summary the strip collapses to (and the
 * persister writes to `metadata.trace`).
 *
 * A fake agent service drives the real `SSEReplyDispatcher` through one turn, so
 * the assertion covers the layer that actually publishes those events — a change
 * to `onPhase`/`onReasoningDelta`/`onComplete` wiring breaks this test rather
 * than silently freezing the UI again.
 */

import { describe, it, expect } from 'vitest';
import Fastify from 'fastify';
import { registerChatRoutes } from '../../src/app/webui/chat-routes.js';
import { judgeObserverCount, notifyJudgeEnd, notifyJudgeStart } from '../../src/judge/observers.js';

/** Parse the SSE payload of an inject response into frames. */
function framesOf(payload: string): Array<Record<string, any>> {
  return payload
    .split('\n')
    .filter((line) => line.startsWith('data: '))
    .map((line) => JSON.parse(line.slice(6)) as Record<string, any>);
}

/**
 * Build an app whose agent service runs a scripted turn. The dispatcher is the
 * only thing under test, so the "agent" is whatever calls it.
 */
function makeApp(script: (dispatcher: any) => void) {
  const app = Fastify({ logger: false });
  const agentService = {
    getSessionModel: () => undefined,
    getSessionReasoningLevel: () => undefined,
    getSessionAgentId: () => undefined,
    execute: async (_message: string, options: any) => {
      script(options.replyDispatcherOverride);
    },
  };
  registerChatRoutes(app, {
    agentService: agentService as any,
    projectStore: {
      getById: (id: string) => (id === 'proj-1' ? { id, agent_id: undefined } : undefined),
    } as any,
    getFooterConfig: () => ({
      showAgentName: false,
      showModel: true,
      showCompleted: true,
      showElapsed: true,
      showUsage: false,
      showCacheHitRate: false,
      showReasoning: false,
    }),
    getShowSkillCalls: () => true,
  } as any);
  return app;
}

async function runTurn(script: (dispatcher: any) => void) {
  const app = makeApp(script);
  const res = await app.inject({
    method: 'POST',
    url: '/api/projects/proj-1/chat',
    payload: { sessionId: 'sess-1', message: 'hi', clientMsgId: 'client-msg-0001' },
  });
  await app.close();
  return framesOf(res.payload);
}

describe('POST /chat — activity stream contract', () => {
  it('publishes reasoning, phases and a measured trace summary', async () => {
    const frames = await runTurn((d) => {
      d.onStart();
      d.onPhase('reasoning', { round: 1, since: 1_000 });
      d.onReasoningDelta('先看 ');
      d.onReasoningDelta('chat-routes');
      d.onPhase('tool', { round: 1, since: 2_000, toolName: 'shell' });
      d.onToolStart('shell', { command: 'ls' }, 'call-1');
      d.onToolEnd('shell', 'ok', false, 'call-1');
      d.onPhase('reasoning', { round: 2, since: 3_000 });
      d.onPhase('composing', { round: 2, since: 3_500 });
      d.onTextDelta('答案');
      d.onComplete({ input: 10, output: 5, cacheRead: 0, cacheWrite: 0 });
    });

    const types = frames.map((f) => f.type);
    expect(types).toEqual([
      'turn_start',
      'phase',
      'thinking',
      'thinking',
      'phase',
      'tool_call_start',
      'tool_call_end',
      'phase',
      'phase',
      'text_delta',
      'done',
    ]);

    // The reasoning lane reaches the client verbatim — it is the text the strip
    // streams. It is NOT part of the answer and never persisted.
    const reasoning = frames.filter((f) => f.type === 'thinking').map((f) => f.data);
    expect(reasoning).toEqual(['先看 ', 'chat-routes']);

    // A tool phase carries the tool name even before the tool call event.
    const toolPhase = frames.find((f) => f.type === 'phase' && f.phase === 'tool');
    expect(toolPhase).toMatchObject({ toolName: 'shell', round: 1 });

    // The done frame carries the summary the strip collapses to.
    const done = frames.at(-1)!;
    expect(done.trace).toMatchObject({ toolCount: 1 });
    expect(done.trace.reasoningMs).toBeGreaterThan(0);
  });

  it('announces a dispatched job as soon as the tool reports it', async () => {
    const frames = await runTurn((d) => {
      d.onStart();
      d.onToolStart('worker_run', { title: 'deploy' }, 'call-1');
      d.onToolProgress(
        'worker_run',
        { content: [], details: { workerTask: { jobId: 'job_1', title: 'deploy' } } },
        'call-1',
      );
      d.onToolEnd('worker_run', 'dispatched', false, 'call-1');
      d.onComplete({ input: 1, output: 1, cacheRead: 0, cacheWrite: 0 });
    });

    const started = frames.find((f) => f.type === 'task_started')!;
    expect(started).toMatchObject({
      toolCallId: 'call-1',
      task: { jobId: 'job_1', title: 'deploy' },
    });
    // While the call runs - not at its end.
    expect(frames.indexOf(started)).toBeLessThan(
      frames.findIndex((f) => f.type === 'tool_call_end'),
    );
    // A structured announcement is not also a progress line.
    expect(frames.find((f) => f.type === 'tool_progress')).toBeUndefined();
  });

  it('carries the task anchor a dispatch tool reported, and only that', async () => {
    const frames = await runTurn((d) => {
      d.onStart();
      d.onToolStart('worker_run', { prompt: 'deploy' }, 'call-1');
      d.onToolEnd(
        'worker_run',
        {
          content: [{ type: 'text', text: 'dispatched' }],
          details: { workerTask: { jobId: 'job_1', title: 'deploy the shop' } },
        },
        false,
        'call-1',
      );
      d.onToolStart('bash', { command: 'ls' }, 'call-2');
      d.onToolEnd('bash', 'ok', false, 'call-2');
      d.onComplete({ input: 1, output: 1, cacheRead: 0, cacheWrite: 0 });
    });

    const ends = frames.filter((f) => f.type === 'tool_call_end');
    // The live twin of the row's task anchor: same job, same title.
    expect(ends[0].task).toEqual({ jobId: 'job_1', title: 'deploy the shop' });
    // A tool that dispatched nothing carries no anchor.
    expect(ends[1].task).toBeUndefined();
  });

  it('timestamps tool calls so the strip can time them without a local clock', async () => {
    const frames = await runTurn((d) => {
      d.onStart();
      d.onPhase('tool', { round: 1, since: 1_000, toolName: 'bash' });
      d.onToolStart('bash', { command: 'pnpm test' }, 'call-1');
      // Progress is throttled: the second frame inside the window is dropped,
      // and an identical digest is never re-sent.
      d.onToolProgress('bash', { content: [{ type: 'text', text: 'run 1\nrun 2' }] }, 'call-1');
      d.onToolProgress('bash', { content: [{ type: 'text', text: 'run 3' }] }, 'call-1');
      d.onToolEnd('bash', 'ok', false, 'call-1');
      d.onComplete({ input: 1, output: 1, cacheRead: 0, cacheWrite: 0 });
    });

    const start = frames.find((f) => f.type === 'tool_call_start')!;
    // Server clock, so a replayed baseline shows the same duration.
    expect(typeof start.startedAt).toBe('number');

    const end = frames.find((f) => f.type === 'tool_call_end')!;
    expect(typeof end.durationMs).toBe('number');
    expect(end.durationMs).toBeGreaterThanOrEqual(0);

    const progress = frames.filter((f) => f.type === 'tool_progress');
    expect(progress).toHaveLength(1);
    // One line, and the newest one — progress is a ticker, not a log.
    expect(progress[0]).toMatchObject({ toolCallId: 'call-1', data: 'run 2' });
  });

  it('cuts the trace at a pause card, so the answer below it counts only its own work', async () => {
    // A turn is not interrupted by a tool: it is interrupted by a CARD. The
    // bubble above the card must summarise what led to it (that is what the
    // strip showed while it ran), and the summary under it must start at zero —
    // otherwise history reads "approved → this answer took 3 tool calls" while
    // those calls actually ran before the approval.
    let segment: Record<string, any> | undefined;
    const frames = await runTurn((d) => {
      d.onStart();
      d.onPhase('reasoning', { round: 1, since: 1_000 });
      d.onReasoningDelta('先看临时目录');
      d.onPhase('tool', { round: 1, since: 2_000, toolName: 'bash' });
      d.onToolStart('bash', { command: 'rm -rf /tmp/build' }, 'call-1');
      // The approval sender closes the segment exactly here.
      segment = d.notePause();
      d.onToolEnd('bash', 'ok', false, 'call-1');
      d.onPhase('reasoning', { round: 2, since: 4_000 });
      d.onReasoningDelta('批准了，总结一下');
      d.onPhase('composing', { round: 2, since: 5_000 });
      d.onTextDelta('已清理');
      d.onComplete({ input: 1, output: 1, cacheRead: 0, cacheWrite: 0 });
    });

    // Above the card: the thinking and the call that needed approval.
    expect(segment!.toolCount).toBe(1);
    expect(segment!.steps.map((s: any) => s.type)).toEqual(['thinking', 'tool']);
    expect(segment!.reasoningMs).toBeGreaterThan(0);
    // Timestamps are a splitting aid; they never leave the server.
    expect(segment!.steps.some((s: any) => 'at' in s)).toBe(false);

    // Below it: only what happened after the pause.
    const done = frames.at(-1)!;
    expect(done.trace.toolCount).toBe(0);
    expect(done.trace.steps.map((s: any) => s.type)).toEqual(['thinking']);
  });

  it('reports a judge decision as a phase while it runs and a step once it answers', async () => {
    // The kernel's classify blocks the turn for up to judge.timeoutMs. Without
    // these two frames the strip sits on the previous phase and the gateway
    // looks stalled for as long as the judge takes.
    const frames = await runTurn((d) => {
      d.onStart();
      d.onPhase('tool', { round: 1, since: 1_000, toolName: 'shell' });
      d.onToolStart('shell', { command: 'rm -rf /tmp/x' }, 'call-1');
      notifyJudgeStart('sess-1', { pointId: 'tool.risk', mode: 'active' });
      notifyJudgeEnd('sess-1', {
        pointId: 'tool.risk',
        mode: 'active',
        source: 'judge',
        action: 'ask',
        latencyMs: 420,
      });
      d.onToolEnd('shell', 'ok', false, 'call-1');
      d.onComplete({ input: 1, output: 1, cacheRead: 0, cacheWrite: 0 });
    });

    const judging = frames.find((f) => f.type === 'phase' && f.phase === 'judging');
    expect(judging).toMatchObject({ judgePoint: 'tool.risk', round: 1 });

    const decision = frames.find((f) => f.type === 'judge_decision');
    expect(decision).toMatchObject({
      pointId: 'tool.risk',
      mode: 'active',
      source: 'judge',
      action: 'ask',
      latencyMs: 420,
    });
    // Derived from the engine's measurement, so a pause card splits the trace
    // where the call actually ran.
    expect(typeof decision!.startedAt).toBe('number');

    // The decision is part of the turn's work summary, in the order it ran.
    const done = frames.at(-1)!;
    expect(done.trace.judgeCount).toBe(1);
    expect(done.trace.steps.map((s: any) => s.type)).toEqual(['tool', 'judge']);
    expect(done.trace.steps[1]).toEqual({
      type: 'judge',
      id: 'tool.risk',
      ms: 420,
      // The decision itself rides along, so history can replay the row.
      action: 'ask',
      source: 'judge',
    });
    // Timestamps stay on the server.
    expect(done.trace.steps.some((s: any) => 'at' in s)).toBe(false);
  });

  it('stops listening for judge calls once the turn is sealed', async () => {
    // A decision arriving after `done` (a post-turn memory point) must not
    // rewrite a summary the client already rendered.
    let countAfterDone: number | undefined;
    const frames = await runTurn((d) => {
      d.onStart();
      d.onPhase('composing', { round: 1, since: 1_000 });
      d.onTextDelta('done');
      d.onComplete({ input: 1, output: 1, cacheRead: 0, cacheWrite: 0 });
      countAfterDone = judgeObserverCount('sess-1');
    });
    expect(countAfterDone).toBe(0);
    expect(frames.at(-1)!.type).toBe('done');
  });

  it('drops the reasoning text but keeps the timing when show_reasoning is off', async () => {
    const app = Fastify({ logger: false });
    registerChatRoutes(app, {
      agentService: {
        getSessionModel: () => undefined,
        getSessionReasoningLevel: () => undefined,
        execute: async (_m: string, options: any) => {
          const d = options.replyDispatcherOverride;
          d.onStart();
          d.onPhase('reasoning', { round: 1, since: 1_000 });
          d.onReasoningDelta('internal thoughts');
          d.onTextDelta('答案');
          d.onComplete({ input: 1, output: 1, cacheRead: 0, cacheWrite: 0 });
        },
      } as any,
      projectStore: {
        getById: (id: string) => (id === 'proj-1' ? { id, agent_id: undefined } : undefined),
      } as any,
      getShowReasoning: () => false,
    } as any);

    const res = await app.inject({
      method: 'POST',
      url: '/api/projects/proj-1/chat',
      payload: { sessionId: 'sess-1', message: 'hi' },
    });
    await app.close();
    const frames = framesOf(res.payload);

    // No thought text on the wire...
    expect(JSON.stringify(frames)).not.toContain('internal thoughts');
    expect(frames.map((f) => f.type)).not.toContain('thinking');
    // ...but the phase strip still says the model is thinking, and the turn
    // still reports how long it spent (the summary row is not disabled).
    expect(frames.some((f) => f.type === 'phase' && f.phase === 'reasoning')).toBe(true);
    expect(frames.at(-1)!.trace.reasoningMs).toBeGreaterThanOrEqual(0);
  });

  it('carries the tool call and the ordered steps the summary renders', async () => {
    // There is no "hide tool calls" switch any more: a call is visible only
    // through the activity strip and the settled summary, so the stream always
    // carries it — name, timing, progress, and the order the turn ran in.
    const frames: Array<Record<string, any>> = [];
    const app = makeApp((d) => {
      d.onStart();
      d.onPhase('reasoning', { round: 1, since: 1_000 });
      d.onReasoningDelta('look at the repo');
      d.onPhase('tool', { round: 1, since: 1_500, toolName: 'bash' });
      d.onToolStart('bash', { command: 'sleep 1' }, 'call-1');
      d.onToolProgress('bash', { content: [{ type: 'text', text: 'working' }] }, 'call-1');
      d.onToolEnd('bash', 'ok', false, 'call-1');
      d.onPhase('reasoning', { round: 2, since: 2_000 });
      d.onReasoningDelta('now answer');
      d.onComplete({ input: 1, output: 1, cacheRead: 0, cacheWrite: 0 });
    });
    const res = await app.inject({
      method: 'POST',
      url: '/api/projects/proj-1/chat',
      payload: { sessionId: 'sess-1', message: 'hi' },
    });
    await app.close();
    frames.push(...framesOf(res.payload));
    const types = frames.map((f) => f.type);

    expect(types).toContain('tool_call_start');
    expect(types).toContain('tool_progress');
    const start = frames.find((f) => f.type === 'tool_call_start')!;
    expect(start.toolName).toBe('bash');
    expect(start.toolCallId).toBe('call-1');
    expect(typeof start.startedAt).toBe('number');
    expect(frames.find((f) => f.type === 'tool_progress')!.data).toBe('working');

    // The settled summary needs the ORDER, not just the totals: thinking, the
    // call, then the thinking that followed it. The reasoning TEXT never
    // travels in `done` — the strip is its only home.
    const done = frames.at(-1)!;
    expect(done.trace).toMatchObject({ toolCount: 1 });
    expect(done.trace.steps.map((s: { type: string }) => s.type)).toEqual([
      'thinking',
      'tool',
      'thinking',
    ]);
    // The name rides along so a row whose call never landed can still say
    // which tool ran.
    expect(done.trace.steps[1]).toEqual({ type: 'tool', id: 'call-1', name: 'bash' });
    expect(JSON.stringify(done.trace)).not.toContain('look at the repo');
  });
});
