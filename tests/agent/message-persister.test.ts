import { describe, it, expect, vi } from 'vitest';

import { persistMessages } from '../../src/agent/message-persister';

function makeLogger() {
  return { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() };
}

function makeAgent(messages: unknown[]) {
  return { state: { messages }, ohmyagent_agentName: undefined } as never;
}

function userMsg(text: string, timestamp = Date.now()) {
  return { role: 'user', content: [{ type: 'text', text }], timestamp };
}

function assistantMsg(text: string, timestamp = Date.now()) {
  return {
    role: 'assistant',
    content: [{ type: 'text', text }],
    timestamp,
  };
}

function assistantToolCall(callId: string, timestamp = Date.now()) {
  return {
    role: 'assistant',
    content: [{ type: 'toolCall', id: callId, name: 'echo', arguments: { n: 1 } }],
    timestamp,
  };
}

/** A tool-cycle guard steer (user-role, marked so it never becomes a chat row). */
function guardMsg(kind: string, text: string, timestamp = Date.now()) {
  return { role: 'user', content: [{ type: 'text', text }], timestamp, ohmyagentGuard: kind };
}

function systemMsgWithTools(timestamp = Date.now()) {
  return {
    role: 'system',
    content: [],
    toolsAdded: [{ name: 'read', description: 'd', parameters: { type: 'object' } }],
    toolsRemoved: [],
    timestamp,
  };
}

function toolResult(text: string) {
  return {
    role: 'toolResult',
    toolName: 'webui_send_media',
    toolCallId: 'tc1',
    content: [{ type: 'text', text }],
    timestamp: Date.now(),
  };
}

function setup() {
  const rows: Array<{
    id: string;
    role: string;
    content: string;
    metadata?: unknown;
    created_at?: number;
  }> = [];
  const repo = {
    create: (input: {
      id: string;
      role: string;
      content: string;
      metadata?: unknown;
      created_at?: number;
    }) => {
      rows.push({ ...input });
    },
    /** Pause cards (approvals / questions) the persister must split at. */
    findCardCreatedAts: () => [] as number[],
  } as never;
  return { rows, repo };
}

describe('persistMessages counter semantics', () => {
  it('does not re-persist the eager user message when a system message precedes it (first-turn duplicate bug)', async () => {
    // Fresh-session first turn: the agent loop injected a tool-declaration
    // system message at index 0, so the raw transcript is 3 entries but only
    // 2 are persistable (user + assistant). persistedMessageCount === 1 must
    // skip the user message, not the injected system message.
    const { rows, repo } = setup();
    await persistMessages({
      agent: makeAgent([systemMsgWithTools(), userMsg('hello'), assistantMsg('hi there')]),
      sessionKey: 's1',
      runtime: { persistedMessageCount: 1 },
      messageRepository: repo,
      logger: makeLogger(),
      ensureSession: () => {},
    } as never);
    expect(rows.map((r) => `${r.role}:${r.content}`)).toEqual(['assistant:hi there']);
  });

  it('keeps toolResult image extraction scoped to the current batch with interleaved toolResults', async () => {
    const { rows, repo } = setup();
    const imgText = 'here ![pic](/api/files/serve?path=%2Ftmp%2Fpic.png)';
    // Turn 1 already persisted [u1, a1]; turn 2 appends u2, a2 (tool call is
    // folded away here) plus a toolResult carrying media before final a3.
    await persistMessages({
      agent: makeAgent([
        userMsg('q1'),
        assistantMsg('a1'),
        userMsg('generate an image'),
        toolResult(imgText),
        assistantMsg('done, image is above'),
      ]),
      sessionKey: 's2',
      runtime: { persistedMessageCount: 2 },
      messageRepository: repo,
      logger: makeLogger(),
      ensureSession: () => {},
    } as never);
    const persisted = rows.map((r) => `${r.role}:${(r.content as string).slice(0, 12)}`);
    // user2 + final assistant only — no re-persisted q1/a1.
    expect(persisted.filter((r) => r.startsWith('user:')).length).toBe(1);
  });

  it('writes the measured tool duration onto each persisted tool call and the turn summary', async () => {
    // The history's collapsed row shows per-tool durations; the join key is the
    // tool call id, never the order (a turn can be persisted in several
    // batches, and the dispatcher's map is cumulative for the whole turn).
    const { rows, repo } = setup();
    await persistMessages({
      agent: makeAgent([userMsg('q'), assistantToolCall('tc1'), assistantMsg('done')]),
      sessionKey: 's4',
      runtime: {
        persistedMessageCount: 1,
        turnTrace: {
          reasoningMs: 4_200,
          toolCount: 1,
          tools: new Map([['tc1', 1_234]]),
          steps: [
            { type: 'thinking', ms: 4_200 },
            { type: 'tool', id: 'tc1' },
          ],
        },
      },
      messageRepository: repo,
      logger: makeLogger(),
      ensureSession: () => {},
    } as never);

    const metas = rows.map((r) => (r.metadata ? JSON.parse(String(r.metadata)) : {}));
    const withTools = metas.find((m) => Array.isArray(m.tool_calls));
    expect(withTools.tool_calls[0]).toMatchObject({ id: 'tc1', durationMs: 1_234 });
    // The summary rides on the FINAL row (the one the reply's last bubble is).
    const final = metas[metas.length - 1];
    // The ordered steps are what let the expanded summary replay the turn
    // (thinking → tool) instead of listing totals.
    expect(final.trace).toEqual({
      reasoningMs: 4_200,
      toolCount: 1,
      judgeCount: 0,
      steps: [
        { type: 'thinking', ms: 4_200 },
        { type: 'tool', id: 'tc1' },
      ],
    });
    // Reasoning TEXT is never stored — a step carries its duration only.
    expect(JSON.stringify(metas)).not.toContain('thought about it');
  });

  it('advances the counter so sequential turns do not overlap', async () => {
    const { rows, repo } = setup();
    const runtime = { persistedMessageCount: 1 };
    await persistMessages({
      agent: makeAgent([userMsg('q1'), assistantMsg('a1')]),
      sessionKey: 's3',
      runtime,
      messageRepository: repo,
      logger: makeLogger(),
      ensureSession: () => {},
    } as never);
    await persistMessages({
      agent: makeAgent([userMsg('q1'), assistantMsg('a1'), userMsg('q2'), assistantMsg('a2')]),
      sessionKey: 's3',
      runtime,
      messageRepository: repo,
      logger: makeLogger(),
      ensureSession: () => {},
    } as never);
    expect(rows.map((r) => r.content)).toEqual(['a1', 'q2', 'a2']);
  });

  it('keeps the answer as a text segment when a skill is activated without tool calls', async () => {
    // A segments array holding only the skill card makes the WebUI render the
    // card and drop the reply — the streamed answer then "disappears" once the
    // post-turn refetch swaps in the persisted row.
    const { rows, repo } = setup();
    await persistMessages({
      agent: makeAgent([userMsg('调研一下'), assistantMsg('这是调研结论')]),
      sessionKey: 's-skill',
      runtime: { persistedMessageCount: 1, skillActivatedName: 'Researcher' },
      messageRepository: repo,
      logger: makeLogger(),
      ensureSession: () => {},
    } as never);

    const assistant = rows.find((r) => r.role === 'assistant')!;
    const meta = JSON.parse(String(assistant.metadata)) as {
      segments?: unknown[];
      skill_activated?: string;
    };
    expect(meta.skill_activated).toBe('Researcher');
    expect(meta.segments).toEqual([
      { type: 'skill', name: 'Researcher' },
      { type: 'text', content: '这是调研结论' },
    ]);
    // Flat content keeps the banner for channels that render text only.
    expect(assistant.content).toContain('这是调研结论');
    expect(assistant.content.startsWith('⚡️')).toBe(true);
  });

  it('keeps a tool-cycle guard notice out of the transcript and puts it in the trace', async () => {
    // Guard steers are user-role messages that exist only to stop a looping
    // model. Persisting them as user rows put English "[system] ..." bubbles in
    // the chat; they belong in the trace of the round they steered.
    const { rows, repo } = setup();
    await persistMessages({
      agent: makeAgent([
        userMsg('跑一个长任务'),
        assistantToolCall('tc1'),
        guardMsg('budget_warning', '[system] Tool-call budget: 7 of 10 rounds used.'),
        assistantToolCall('tc2'),
        guardMsg('budget_halt', '[system] The agent has reached its tool-call budget (10 rounds).'),
        assistantMsg('到这里，已有结果如下'),
      ]),
      sessionKey: 's-guard',
      // 0 = persist the whole transcript, so a leaked guard WOULD show up as a
      // second user row and fail the assertion below.
      runtime: { persistedMessageCount: 0 },
      messageRepository: repo,
      logger: makeLogger(),
      ensureSession: () => {},
    } as never);

    // No guard ever became a chat row: exactly the one real prompt, nothing else.
    expect(rows.filter((r) => r.role === 'user').map((r) => r.content)).toEqual(['跑一个长任务']);
    expect(rows.some((r) => r.content.includes('[system]'))).toBe(false);

    // Both notices survive as trace segments, in injection order.
    const segments = rows
      .filter((r) => r.role === 'assistant' && r.metadata)
      .flatMap((r) => (JSON.parse(String(r.metadata)).segments ?? []) as Array<{ type: string }>)
      .filter((seg) => seg.type === 'guard');
    expect(segments).toEqual([
      {
        type: 'guard',
        kind: 'budget_warning',
        text: '[system] Tool-call budget: 7 of 10 rounds used.',
      },
      {
        type: 'guard',
        kind: 'budget_halt',
        text: '[system] The agent has reached its tool-call budget (10 rounds).',
      },
    ]);
  });

  it('writes the same notice once, even when the steer reaches two rows', async () => {
    // A completion steered into a running turn is drained at a round boundary, so
    // the pre-answer row and the answer row both see it: the operator must read
    // "后台作业已结束" once, not once per row.
    const { rows, repo } = setup();
    const notice = guardMsg('job_result', '[system] Background job job_1 has finished.');
    await persistMessages({
      agent: makeAgent([
        userMsg('列一下'),
        notice,
        assistantMsg('继续'),
        { ...notice, timestamp: notice.timestamp + 1 },
        assistantMsg('已经列完了'),
      ]),
      sessionKey: 's-guard-dup',
      runtime: { persistedMessageCount: 0 },
      messageRepository: repo,
      logger: makeLogger(),
      ensureSession: () => {},
    } as never);

    const notices = rows
      .filter((r) => r.role === 'assistant')
      .flatMap((r) => (r.metadata ? (JSON.parse(String(r.metadata)).segments ?? []) : []))
      .filter((seg: { type: string }) => seg.type === 'guard');
    expect(notices).toHaveLength(1);
  });

  it('carries the job wall clock onto the note so the trace can say how long it took', async () => {
    const { rows, repo } = setup();
    const notice = guardMsg(
      'job_result',
      '[system] Background job job_1 has finished: success after 89s',
    );
    await persistMessages({
      agent: makeAgent([
        userMsg('列一下'),
        { ...notice, ohmyagentGuardElapsedMs: 89_000 } as never,
        assistantMsg('已经列完了'),
      ]),
      sessionKey: 's-guard-elapsed',
      runtime: { persistedMessageCount: 0 },
      messageRepository: repo,
      logger: makeLogger(),
      ensureSession: () => {},
    } as never);

    const assistant = rows.find((r) => r.role === 'assistant')!;
    expect(JSON.parse(String(assistant.metadata)).segments[0]).toMatchObject({
      type: 'guard',
      kind: 'job_result',
      elapsedMs: 89_000,
    });
  });

  it('carries the job id onto the guard segment so the live card can be retired', async () => {
    const { rows, repo } = setup();
    await persistMessages({
      agent: makeAgent([
        userMsg('跑一下'),
        {
          ...guardMsg('job_result', '[system] Background job j1 has finished'),
          ohmyagentGuardId: 'j1',
          ohmyagentGuardElapsedMs: 12_000,
        } as never,
        assistantMsg('跑完了'),
      ]),
      sessionKey: 's-guard-id',
      runtime: { persistedMessageCount: 0 },
      messageRepository: repo,
      logger: makeLogger(),
      ensureSession: () => {},
    } as never);

    const assistant = rows.find((r) => r.role === 'assistant')!;
    expect(JSON.parse(String(assistant.metadata)).segments[0]).toMatchObject({
      type: 'guard',
      kind: 'job_result',
      id: 'j1',
      elapsedMs: 12_000,
    });
  });

  it('carries the job verdict onto the guard segment so the header needs no request', async () => {
    const { rows, repo } = setup();
    await persistMessages({
      agent: makeAgent([
        userMsg('跑一下'),
        {
          ...guardMsg('job_result', '[system] Background job j2 has finished'),
          ohmyagentGuardId: 'j2',
          ohmyagentGuardStatus: 'success',
        } as never,
        assistantMsg('跑完了'),
      ]),
      sessionKey: 's-guard-status',
      runtime: { persistedMessageCount: 0 },
      messageRepository: repo,
      logger: makeLogger(),
      ensureSession: () => {},
    } as never);

    const assistant = rows.find((r) => r.role === 'assistant')!;
    expect(JSON.parse(String(assistant.metadata)).segments[0]).toMatchObject({
      type: 'guard',
      kind: 'job_result',
      id: 'j2',
      status: 'success',
    });
  });

  it('dedupes by id, so one job is one note even when its wording changes', async () => {
    const { rows, repo } = setup();
    const t = Date.now();
    await persistMessages({
      agent: makeAgent([
        userMsg('跑一下', t),
        { ...guardMsg('job_result', 'first wording', t + 1), ohmyagentGuardId: 'j1' } as never,
        assistantMsg('中间答复', t + 2),
        { ...guardMsg('job_result', 'second wording', t + 3), ohmyagentGuardId: 'j1' } as never,
        assistantMsg('最终答复', t + 4),
      ]),
      sessionKey: 's-guard-dedupe',
      runtime: { persistedMessageCount: 0 },
      messageRepository: repo,
      logger: makeLogger(),
      ensureSession: () => {},
    } as never);

    const guardSegments = rows
      .filter((r) => r.role === 'assistant')
      .flatMap((r) => JSON.parse(String(r.metadata ?? '{}')).segments ?? [])
      .filter((seg: { type: string }) => seg.type === 'guard');
    expect(guardSegments).toHaveLength(1);
    expect(guardSegments[0]).toMatchObject({ id: 'j1', text: 'first wording' });
  });

  it('gives a guard notice its own row ahead of the answer', async () => {
    // The notice is a point in time. Attaching it to the next assistant group
    // made history read as if the whole later answer had already happened when
    // the job settled, so it is written where it arrived.
    const { rows, repo } = setup();
    await persistMessages({
      agent: makeAgent([
        userMsg('查三次'),
        guardMsg('repeat_success', '[system] The same tool call has succeeded 3 times in a row.'),
        assistantMsg('已经查过了'),
      ]),
      sessionKey: 's-guard-text',
      runtime: { persistedMessageCount: 0 },
      messageRepository: repo,
      logger: makeLogger(),
      ensureSession: () => {},
    } as never);

    const assistantRows = rows.filter((r) => r.role === 'assistant');
    expect(assistantRows.map((r) => r.content)).toEqual(['', '已经查过了']);
    expect(JSON.parse(String(assistantRows[0]!.metadata)).segments).toEqual([
      {
        type: 'guard',
        kind: 'repeat_success',
        text: '[system] The same tool call has succeeded 3 times in a row.',
      },
    ]);
  });

  it('keeps the notice above the work that followed it', async () => {
    // The row that used to absorb the notice also held everything the model did
    // afterwards, so the card rendered above an answer that came much later.
    const { rows, repo } = setup();
    await persistMessages({
      agent: makeAgent([
        userMsg('跑'),
        assistantToolCall('tc1'),
        guardMsg('job_result', '[system] Background job job_1 has finished.'),
        assistantToolCall('tc2'),
        assistantMsg('两步都完成了'),
      ]),
      sessionKey: 's-guard-order',
      runtime: { persistedMessageCount: 0 },
      messageRepository: repo,
      logger: makeLogger(),
      ensureSession: () => {},
    } as never);

    const shapes = rows
      .filter((r) => r.role === 'assistant')
      .map((r) => {
        const meta = r.metadata ? JSON.parse(String(r.metadata)) : {};
        const segs = (meta.segments ?? []) as Array<{ type: string }>;
        return [...segs.map((seg) => seg.type), ...(r.content ? ['text'] : [])].join('+');
      });
    // Notice row first, and the answer row that follows no longer carries it.
    // The notice row also owns the tool call the round above it never wrote
    // (that round had no text): the call's step is in this row's trace, so the
    // row must carry the call or the timeline can only say it is missing.
    expect(shapes[0]).toBe('guard+tool_call');
    expect(shapes.slice(1).some((shape) => shape.includes('guard'))).toBe(false);
    expect(shapes[shapes.length - 1]).toContain('text');
  });
});

describe('persistMessages footer elapsed', () => {
  it('gives each row only its own span, so the numbers do not nest', async () => {
    // Every row of a turn used to carry `turnElapsed`, so two bubbles of a
    // four-minute turn both claimed four minutes and the second contained the
    // first. Each row now reports the time since the previous row ended.
    const { rows, repo } = setup();
    const t0 = 1_700_000_000_000;
    await persistMessages({
      agent: makeAgent([
        userMsg('跑', t0),
        guardMsg('budget_warning', '[system] budget', t0 + 20_000),
        assistantMsg('答复', t0 + 50_000),
      ]),
      sessionKey: 's-row-elapsed',
      runtime: { persistedMessageCount: 0, turnStartedAt: t0, turnElapsed: 50_000 },
      messageRepository: repo,
      logger: makeLogger(),
      ensureSession: () => {},
    } as never);

    const assistantRows = rows.filter((r) => r.role === 'assistant');
    const guardRow = assistantRows.find((r) =>
      (JSON.parse(String(r.metadata ?? '{}')).segments ?? []).some(
        (seg: { type: string }) => seg.type === 'guard',
      ),
    )!;
    expect(JSON.parse(String(guardRow.metadata)).elapsed).toBe(20_000);
    const answerRow = assistantRows[assistantRows.length - 1]!;
    // 50s turn - 20s already reported = this row's own 30s, not the total.
    expect(JSON.parse(String(answerRow.metadata)).elapsed).toBe(30_000);
  });
});

describe('persistMessages row timestamps', () => {
  it('splits an assistant group at an approval card so pre-approval text stays above it', async () => {
    // Live streaming shows "text → approval card → approve → text". The turn is
    // flushed in one pass, and the assistant group used to span the card: the
    // whole row was stamped with its LAST message, so history rendered
    // "approval result → answer" and the text that preceded the pause jumped
    // below the decision it had actually caused.
    const t0 = 1_700_000_700_000;
    const cardAt = t0 + 3_000;
    const { rows, repo } = setup();
    (repo as unknown as { findCardCreatedAts: () => number[] }).findCardCreatedAts = () => [cardAt];

    await persistMessages({
      agent: makeAgent([
        userMsg('帮我把临时目录清掉', t0),
        {
          role: 'assistant',
          content: [
            { type: 'text', text: '需要删掉 /tmp/build' },
            {
              type: 'toolCall',
              id: 'tc1',
              name: 'shell',
              arguments: { command: 'rm -rf /tmp/build' },
            },
          ],
          timestamp: t0 + 1_000,
        },
        assistantMsg('已清理完成', t0 + 5_000),
      ]),
      sessionKey: 's-card',
      // The eager user message for this turn is already persisted.
      runtime: { persistedMessageCount: 1 },
      messageRepository: repo,
      logger: makeLogger(),
      ensureSession: () => {},
    } as never);

    // Two assistant rows: the text before the card, then the answer after it.
    expect(rows.map((r) => r.role)).toEqual(['assistant', 'assistant']);
    expect(rows[0]!.content).toBe('需要删掉 /tmp/build');
    expect(rows[1]!.content).toBe('已清理完成');
    // The pre-approval row is stamped before the card, so it sorts above it.
    expect(rows[0]!.created_at!).toBeLessThan(cardAt);
    expect(rows[1]!.created_at!).toBeGreaterThan(cardAt);
  });

  it('splits the turn summary at the card too, so no row reports work it did not do', async () => {
    // The trace rides on the rows like the text does: counts from before the
    // pause belong to the row above the card, and the row below it starts its
    // own count at zero. Otherwise the answer under an approval claims the tool
    // calls that led to it — and the strip above already showed them.
    const t0 = 1_700_000_900_000;
    const cardAt = t0 + 4_000;
    const { rows, repo } = setup();
    (repo as unknown as { findCardCreatedAts: () => number[] }).findCardCreatedAts = () => [cardAt];

    await persistMessages({
      agent: makeAgent([
        userMsg('清掉临时目录', t0),
        {
          role: 'assistant',
          content: [
            { type: 'text', text: '需要删掉 /tmp/build' },
            {
              type: 'toolCall',
              id: 'tc1',
              name: 'shell',
              arguments: { command: 'rm -rf /tmp/build' },
            },
          ],
          timestamp: t0 + 1_500,
        },
        assistantMsg('已清理完成', t0 + 7_000),
      ]),
      sessionKey: 's-card-trace',
      runtime: {
        persistedMessageCount: 1,
        turnTrace: {
          tools: new Map([['tc1', 900]]),
          steps: [
            { type: 'thinking', ms: 1_200, at: t0 + 1_000 },
            { type: 'tool', id: 'tc1', at: t0 + 1_500 },
            // After the approval: the model thinks about the output, then answers.
            { type: 'thinking', ms: 800, at: t0 + 5_000 },
          ],
        },
      },
      messageRepository: repo,
      logger: makeLogger(),
      ensureSession: () => {},
    } as never);

    const metas = rows.map((r) => JSON.parse(String(r.metadata)));
    expect(rows).toHaveLength(2);
    // Above the card: the thinking and the call that caused it.
    expect(metas[0].trace).toEqual({
      reasoningMs: 1_200,
      toolCount: 1,
      judgeCount: 0,
      steps: [
        { type: 'thinking', ms: 1_200 },
        { type: 'tool', id: 'tc1' },
      ],
    });
    // Below it: only the work that happened after the operator answered.
    expect(metas[1].trace).toEqual({
      reasoningMs: 800,
      toolCount: 0,
      judgeCount: 0,
      steps: [{ type: 'thinking', ms: 800 }],
    });
    // The splitting timestamps never reach storage.
    expect(JSON.stringify(metas)).not.toContain('"at"');
  });
  it('persists a judge decision as its own step, so history shows what gated the turn', async () => {
    // A judge call is work the turn waited on. Without it in the trace, a turn
    // that spent four seconds in `tool.risk` while doing nothing else is
    // indistinguishable from a turn that did nothing at all.
    const t0 = 1_700_000_950_000;
    const { rows, repo } = setup();
    await persistMessages({
      agent: makeAgent([
        userMsg('跑一下', t0),
        {
          role: 'assistant',
          content: [
            { type: 'text', text: '好的' },
            { type: 'toolCall', id: 'tc1', name: 'shell', arguments: { command: 'ls' } },
          ],
          timestamp: t0 + 2_000,
        },
        assistantMsg('跑完了', t0 + 3_000),
      ]),
      sessionKey: 's-judge-trace',
      runtime: {
        persistedMessageCount: 1,
        turnTrace: {
          tools: new Map([['tc1', 900]]),
          steps: [
            {
              type: 'judge',
              id: 'tool.risk',
              ms: 420,
              at: t0 + 1_000,
              action: 'ask',
              source: 'judge',
            },
            { type: 'tool', id: 'tc1', at: t0 + 1_500 },
          ],
        },
      },
      messageRepository: repo,
      logger: makeLogger(),
      ensureSession: () => {},
    } as never);

    const metas = rows.map((r) => JSON.parse(String(r.metadata)));
    expect(metas[0].trace).toEqual({
      reasoningMs: 0,
      toolCount: 1,
      judgeCount: 1,
      steps: [
        // What the judge answered travels with the step: the reloaded card must
        // show `tool.risk → ask`, not just that tool.risk was asked.
        { type: 'judge', id: 'tool.risk', ms: 420, action: 'ask', source: 'judge' },
        { type: 'tool', id: 'tc1' },
      ],
    });
  });

  it('stamps assistant rows with their own generation time, not the flush time', async () => {
    // One turn: prompt at t0, a tool round at t1, a mid-turn steer at t2, the
    // rest of the answer at t3. The batch is written in ONE pass at agent_end,
    // so stamping rows with Date.now() collapsed the whole turn onto its end and
    // every user row (which keeps its own timestamp) sorted above assistant
    // content that was generated before it: the chat rendered as "all of my
    // messages first, then the entire answer" after a reload.
    const t0 = 1_700_000_000_000;
    const { rows, repo } = setup();
    await persistMessages({
      agent: makeAgent([
        userMsg('装一下 Termux:Boot', t0),
        assistantToolCall('tc1', t0 + 5_000),
        userMsg('不要安装 Termux:Boot，我会手动启动 Termux', t0 + 9_000),
        assistantMsg('好，那我跳过这一步', t0 + 12_000),
      ]),
      sessionKey: 's-ts',
      // The eager user message for turn 1 is already persisted.
      runtime: { persistedMessageCount: 1 },
      messageRepository: repo,
      logger: makeLogger(),
      ensureSession: () => {},
    } as never);

    // The interrupted tool round produced no text, so it writes no row of its
    // own (its work is reported by the answer's trace); the steer and the answer
    // keep their own generation times.
    expect(rows.map((r) => r.role)).toEqual(['user', 'assistant']);
    expect(rows.map((r) => r.created_at)).toEqual([t0 + 9_000, t0 + 12_000]);
    // The steer sorts before the answer that followed it — the whole point of
    // the change.
    expect(rows[0]!.created_at!).toBeLessThan(rows[1]!.created_at!);
  });

  it('separates same-millisecond siblings so the write order survives the (created_at, id) tie-break', async () => {
    // The id half of the ordering key is a random string, so rows sharing one
    // millisecond come back in whatever order the index yields — which scrambled
    // tool cards against the text around them.
    const same = 1_700_000_500_000;
    const { rows, repo } = setup();
    await persistMessages({
      agent: makeAgent([
        userMsg('q1', same),
        assistantMsg('a1', same),
        userMsg('q2', same),
        assistantMsg('a2', same),
      ]),
      sessionKey: 's-ts-tie',
      runtime: { persistedMessageCount: 0 },
      messageRepository: repo,
      logger: makeLogger(),
      ensureSession: () => {},
    } as never);

    const stamps = rows.map((r) => r.created_at!);
    expect(stamps).toHaveLength(4);
    expect([...stamps].sort((a, b) => a - b)).toEqual(stamps);
    expect(new Set(stamps).size).toBe(4);
  });

  it('does not re-persist a transcript that shrank since the last write', async () => {
    // Context compaction replaces state.messages with [summary, ...recent], so
    // the counter legitimately exceeds the transcript. Wrapping it back to 0
    // re-wrote the entire surviving conversation — every earlier tool call and
    // answer reappeared a second time at the end of the turn.
    const { rows, repo } = setup();
    const runtime = { persistedMessageCount: 40 };
    await persistMessages({
      agent: makeAgent([
        userMsg('[Context Compression — Earlier Conversation Summary]'),
        userMsg('latest question'),
        assistantMsg('latest answer'),
      ]),
      sessionKey: 's-shrunk',
      runtime,
      messageRepository: repo,
      logger: makeLogger(),
      ensureSession: () => {},
    } as never);

    expect(rows).toEqual([]);
    // The counter re-syncs to the transcript that actually exists, so the next
    // turn's persist starts from its end.
    expect(runtime.persistedMessageCount).toBe(3);
  });

  it('persists the steer row under the WebUI message id so the echo dedupes', async () => {
    const { rows, repo } = setup();
    await persistMessages({
      agent: makeAgent([
        userMsg('start', 1_700_001_000_000),
        {
          role: 'user',
          content: [{ type: 'text', text: 'actually, skip that' }],
          timestamp: 1_700_001_001_000,
          ohmyagentMessageId: 'client-msg-42',
        },
        assistantMsg('ok', 1_700_001_002_000),
      ]),
      sessionKey: 's-steer-id',
      runtime: { persistedMessageCount: 1 },
      messageRepository: repo,
      logger: makeLogger(),
      ensureSession: () => {},
    } as never);

    const steer = rows.find((r) => r.content === 'actually, skip that')!;
    expect(steer.id).toBe('client-msg-42');
  });

  it('marks a steer row so history can explain why it has no reply of its own', async () => {
    const { rows, repo } = setup();
    await persistMessages({
      agent: makeAgent([
        userMsg('start', 1_700_003_000_000),
        {
          role: 'user',
          content: [{ type: 'text', text: 'also check the roster' }],
          timestamp: 1_700_003_001_000,
          ohmyagentSteer: true,
        },
        assistantMsg('ok', 1_700_003_002_000),
      ]),
      sessionKey: 's-steer-meta',
      runtime: { persistedMessageCount: 0 },
      messageRepository: repo,
      logger: makeLogger(),
      ensureSession: () => {},
    } as never);

    const meta = (content: string) => {
      const row = rows.find((r) => r.content === content)!;
      return row.metadata ? JSON.parse(String(row.metadata)) : {};
    };
    expect(meta('also check the roster')).toMatchObject({ steer: true });
    // An ordinary message must not carry the badge.
    expect(meta('start').steer).toBeUndefined();
  });

  it('drops a steered round that produced no text instead of writing an empty row', async () => {
    // A steer splits the turn into several persisted segments. A segment whose
    // only output was tool calls has nothing to say, and writing it left an
    // assistant row whose entire content was the collapsed work summary — in
    // the WebUI that renders as a reply that never arrived.
    const { rows, repo } = setup();
    await persistMessages({
      agent: makeAgent([
        userMsg('when is the next event', 1_700_004_000_000),
        {
          role: 'assistant',
          content: [
            { type: 'text', text: 'let me look that up' },
            { type: 'toolCall', id: 'c1', name: 'web_search', arguments: {} },
          ],
          timestamp: 1_700_004_000_500,
        },
        {
          role: 'user',
          content: [{ type: 'text', text: 'who is playing' }],
          timestamp: 1_700_004_001_000,
          ohmyagentSteer: true,
        },
        // The steered round answered with tool calls only, then the NEXT steer
        // arrived before it wrote anything.
        assistantToolCall('c2', 1_700_004_001_500),
        {
          role: 'user',
          content: [{ type: 'text', text: 'is Fan Zhendong in it' }],
          timestamp: 1_700_004_002_000,
          ohmyagentSteer: true,
        },
        assistantMsg('no', 1_700_004_002_500),
      ]),
      sessionKey: 's-steer-empty',
      runtime: {
        persistedMessageCount: 0,
        turnTrace: {
          steps: [
            { type: 'tool', id: 'c1', at: 1_700_004_000_500 },
            { type: 'tool', id: 'c2', at: 1_700_004_001_500 },
          ],
        },
      },
      messageRepository: repo,
      logger: makeLogger(),
      ensureSession: () => {},
    } as never);

    expect(rows.map((r) => `${r.role}:${r.content}`)).toEqual([
      'user:when is the next event',
      'assistant:let me look that up',
      'user:who is playing',
      'user:is Fan Zhendong in it',
      'assistant:no',
    ]);
    // The dropped segment's work is not lost with it: its steps stay in the
    // remaining trace and the row that DOES get written reports them.
    const final = JSON.parse(String(rows[rows.length - 1]!.metadata));
    expect(final.trace.toolCount).toBe(1);
    // And the call rides along, so the summary's step is joinable: reporting a
    // tool whose parameters/output landed nowhere is what rendered as “tool
    // call (details unavailable)”.
    expect(final.tool_calls).toEqual([
      expect.objectContaining({ id: 'c2', name: 'echo', arguments: { n: 1 } }),
    ]);
    expect(final.segments).toEqual([
      { type: 'tool_call', id: 'c2' },
      { type: 'text', content: 'no' },
    ]);
  });

  it('does not replay the trace when one turn persists twice', async () => {
    // A turn can be persisted more than once (pre-complete, overflow recovery,
    // final flush). Each call used to restart the summary from step 0, so the
    // rows written by the second call reported work the first call's rows
    // already owned - and every replayed tool step landed on a row that did not
    // carry its call, which the WebUI can only render as “details unavailable”.
    const t0 = 1_700_006_000_000;
    const { rows, repo } = setup();
    const runtime = {
      persistedMessageCount: 0,
      turnTrace: {
        steps: [{ type: 'tool', id: 'tc1', at: t0 + 1_000 }],
      },
    };
    const messages = [
      userMsg('q', t0),
      assistantToolCall('tc1', t0 + 500),
      assistantMsg('a1', t0 + 2_000),
    ];

    await persistMessages({
      agent: makeAgent(messages),
      sessionKey: 's-twice',
      runtime,
      messageRepository: repo,
      logger: makeLogger(),
      ensureSession: () => {},
    } as never);

    // The turn continues and persists again with the steps that followed.
    runtime.turnTrace.steps.push({ type: 'tool', id: 'tc2', at: t0 + 3_000 } as never);
    await persistMessages({
      agent: makeAgent([
        ...messages,
        assistantToolCall('tc2', t0 + 2_500),
        assistantMsg('a2', t0 + 4_000),
      ]),
      sessionKey: 's-twice',
      runtime,
      messageRepository: repo,
      logger: makeLogger(),
      ensureSession: () => {},
    } as never);

    const metas = rows.map((r) => (r.metadata ? JSON.parse(String(r.metadata)) : {}));
    const final = metas[metas.length - 1];
    // Only the steps this call's rows own.
    expect(final.trace.steps).toEqual([{ type: 'tool', id: 'tc2' }]);
    expect(final.trace.toolCount).toBe(1);
    expect(final.tool_calls).toEqual([expect.objectContaining({ id: 'tc2' })]);
  });

  it('writes one row per message a merged steer was built from', async () => {
    // Steers typed before the same round boundary are delivered to the model as
    // one merged message, but the transcript must still show what the user
    // actually sent — one row each, under the ids the WebUI echoes, so neither
    // bubble is left dangling after the post-turn refetch.
    const { rows, repo } = setup();
    await persistMessages({
      agent: makeAgent([
        userMsg('start', 1_700_005_000_000),
        {
          role: 'user',
          content: [{ type: 'text', text: '查一下上海天气\n\n改成北京' }],
          timestamp: 1_700_005_002_000,
          ohmyagentSteer: true,
          ohmyagentSteerParts: [
            { text: '查一下上海天气', id: 'client-msg-a', at: 1_700_005_001_000 },
            { text: '改成北京', id: 'client-msg-b', at: 1_700_005_002_000 },
          ],
        },
        assistantMsg('ok', 1_700_005_003_000),
      ]),
      sessionKey: 's-steer-merged',
      runtime: { persistedMessageCount: 0 },
      messageRepository: repo,
      logger: makeLogger(),
      ensureSession: () => {},
    } as never);

    const steers = rows
      .map((r) => ({ ...r, meta: r.metadata ? JSON.parse(String(r.metadata)) : {} }))
      .filter((r) => r.meta.steer === true);
    expect(steers.map((r) => [r.id, r.content, r.created_at])).toEqual([
      ['client-msg-a', '查一下上海天气', 1_700_005_001_000],
      ['client-msg-b', '改成北京', 1_700_005_002_000],
    ]);
    // The merged blob the model saw is not what the user wrote — it never
    // becomes a row.
    expect(rows.some((r) => r.content.includes('\n\n'))).toBe(false);
  });
});

describe('persistMessages task anchors', () => {
  /** A worker tool result: the job rides in `details`, which the model never sees. */
  function workerTaskResult(jobId: string, title: string | undefined, toolCallId: string) {
    return {
      role: 'toolResult',
      toolName: 'worker_run',
      toolCallId,
      content: [{ type: 'text', text: `job ${jobId} running` }],
      details: {
        jobId,
        status: 'running',
        workerTask: { jobId, ...(title ? { title } : {}) },
      },
      timestamp: Date.now(),
    };
  }

  it('writes the task anchor on the row that owns the tool call', async () => {
    const { rows, repo } = setup();
    await persistMessages({
      agent: makeAgent([
        userMsg('跑一下'),
        assistantToolCall('tc1'),
        workerTaskResult('j1', 'deploy the shop', 'tc1'),
        assistantMsg('已派发'),
      ]),
      sessionKey: 's-task',
      runtime: { persistedMessageCount: 0 },
      messageRepository: repo,
      logger: makeLogger(),
      ensureSession: () => {},
    } as never);

    const assistant = rows.find((r) => r.role === 'assistant')!;
    const meta = JSON.parse(String(assistant.metadata));
    expect(meta.tasks).toEqual([{ jobId: 'j1', title: 'deploy the shop', toolCallId: 'tc1' }]);
    // The call itself is on the same row, which is what lets the UI place the card.
    expect(meta.tool_calls.map((tc: { id: string }) => tc.id)).toEqual(['tc1']);
  });

  it('carries a task to the next written row when its group is dropped', async () => {
    // A tool-only round is not a reply, so its row is dropped; the task it
    // started must ride into the next row exactly like the call does, or the
    // dispatch loses its record while the wake notice still arrives.
    const { rows, repo } = setup();
    await persistMessages({
      agent: makeAgent([
        userMsg('q'),
        assistantToolCall('tc1'),
        workerTaskResult('j1', 'deploy', 'tc1'),
        userMsg('steer'),
        assistantMsg('answer'),
      ]),
      sessionKey: 's-task-carried',
      runtime: { persistedMessageCount: 0 },
      messageRepository: repo,
      logger: makeLogger(),
      ensureSession: () => {},
    } as never);

    const assistant = rows.find((r) => r.role === 'assistant')!;
    const meta = JSON.parse(String(assistant.metadata));
    expect(meta.tool_calls.map((tc: { id: string }) => tc.id)).toEqual(['tc1']);
    expect(meta.tasks).toEqual([{ jobId: 'j1', title: 'deploy', toolCallId: 'tc1' }]);
  });

  it('writes one anchor per job, even when two results report it', async () => {
    const { rows, repo } = setup();
    await persistMessages({
      agent: makeAgent([
        userMsg('q'),
        assistantToolCall('tc1'),
        workerTaskResult('j1', 'deploy', 'tc1'),
        assistantToolCall('tc2'),
        workerTaskResult('j1', 'deploy again', 'tc2'),
        assistantMsg('done'),
      ]),
      sessionKey: 's-task-dedupe',
      runtime: { persistedMessageCount: 0 },
      messageRepository: repo,
      logger: makeLogger(),
      ensureSession: () => {},
    } as never);

    const assistant = rows.find((r) => r.role === 'assistant')!;
    const meta = JSON.parse(String(assistant.metadata));
    expect(meta.tasks).toHaveLength(1);
    expect(meta.tasks[0]).toMatchObject({ jobId: 'j1', title: 'deploy' });
  });

  it('ignores a malformed details blob instead of failing the turn', async () => {
    // `details` is JSON from another process: a wrong shape must cost the card,
    // not the transcript.
    const { rows, repo } = setup();
    await persistMessages({
      agent: makeAgent([
        userMsg('q'),
        assistantToolCall('tc1'),
        {
          role: 'toolResult',
          toolName: 'worker_run',
          toolCallId: 'tc1',
          content: [],
          details: 'nope',
        },
        assistantToolCall('tc2'),
        {
          role: 'toolResult',
          toolName: 'worker_run',
          toolCallId: 'tc2',
          content: [],
          details: { workerTask: { title: 'no id' } },
        },
        assistantMsg('done'),
      ]),
      sessionKey: 's-task-malformed',
      runtime: { persistedMessageCount: 0 },
      messageRepository: repo,
      logger: makeLogger(),
      ensureSession: () => {},
    } as never);

    const assistant = rows.find((r) => r.role === 'assistant')!;
    expect(JSON.parse(String(assistant.metadata)).tasks).toBeUndefined();
  });
});
