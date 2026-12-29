import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { voiceSectionSchema } from '../../src/voice/config.js';
import { buildTaskDigest } from '../../src/voice/dialogue/facts.js';
import { DialogueSession, type DialogueSessionOptions } from '../../src/voice/dialogue/session.js';
import type {
  DialogueLlm,
  DialogueLlmRequest,
  NarrationMeta,
} from '../../src/voice/dialogue/types.js';

interface SetupOverrides extends Partial<
  Omit<DialogueSessionOptions, 'voiceConfig' | 'onNarration'>
> {
  dialogue?: Record<string, unknown>;
}

function makeConfig(dialogue: Record<string, unknown> = {}) {
  return voiceSectionSchema.parse({
    voiceModelRef: 'fallback/deployment-model',
    dialogue,
  });
}

function setup(overrides: SetupOverrides = {}) {
  const narrations: Array<{ text: string; meta: NarrationMeta }> = [];
  const { dialogue, ...rest } = overrides;
  const session = new DialogueSession({
    voiceConfig: makeConfig(dialogue),
    language: 'zh-CN',
    onNarration: (text, meta) => narrations.push({ text, meta }),
    ...rest,
  });
  return { session, narrations };
}

function scriptedLlm(responses: Array<string | null | Error>) {
  const requests: DialogueLlmRequest[] = [];
  let index = 0;
  const llm: DialogueLlm = {
    complete(req) {
      requests.push(req);
      const next = responses[Math.min(index, responses.length - 1)];
      index++;
      if (next instanceof Error) return Promise.reject(next);
      return Promise.resolve(next ?? null);
    },
  };
  return { llm, requests };
}

function deferredLlm() {
  const requests: DialogueLlmRequest[] = [];
  const resolvers: Array<(value: string | null) => void> = [];
  const llm: DialogueLlm = {
    complete(req) {
      requests.push(req);
      return new Promise<string | null>((resolve) => {
        resolvers.push(resolve);
      });
    },
  };
  return {
    llm,
    requests,
    resolveAt(index: number, value: string | null) {
      resolvers[index]!(value);
    },
  };
}

async function flush(): Promise<void> {
  for (let i = 0; i < 12; i++) await Promise.resolve();
}

describe('DialogueSession', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('beginTurn activates and resets state, is idempotent, and task.started begins a turn implicitly', () => {
    let time = 1000;
    const { session } = setup({ now: () => time, dialogue: { narration: { enabled: false } } });

    expect(session.isTaskActive()).toBe(false);
    expect(session.getStatus()).toMatchObject({
      active: false,
      activeTools: [],
      narrationCount: 0,
    });

    session.beginTurn('turn-1', '查一下日志');
    expect(session.isTaskActive()).toBe(true);
    expect(session.getStatus()).toMatchObject({
      active: true,
      turnId: 'turn-1',
      userText: '查一下日志',
      activeTools: [],
      elapsedMs: 0,
      narrationCount: 0,
    });

    time = 1500;
    session.beginTurn('turn-1', '查一下日志');
    expect(session.getStatus().elapsedMs).toBe(500);

    session.handleEvent({ type: 'task.started', turnId: 'turn-2', userText: '整理配置' });
    expect(session.getStatus()).toMatchObject({
      active: true,
      turnId: 'turn-2',
      userText: '整理配置',
      elapsedMs: 0,
    });

    session.handleEvent({
      type: 'task.digest',
      digest: buildTaskDigest({ turnId: 'turn-2', status: 'success', finalText: 'done' }),
      screenText: 'done',
    });
    expect(session.isTaskActive()).toBe(false);
    expect(session.getStatus().activeTools).toEqual([]);

    const idle = setup({ now: () => time, dialogue: { narration: { enabled: false } } });
    idle.session.handleEvent({ type: 'task.started', turnId: 'turn-x', userText: '开始整理' });
    expect(idle.session.getStatus()).toMatchObject({
      active: true,
      turnId: 'turn-x',
      userText: '开始整理',
    });
  });

  it('forwards narrations and drops them while narration is suppressed', () => {
    const { session, narrations } = setup();

    session.beginTurn('turn-1', '帮我看下日志');
    session.suppressNarrations(2000);
    session.handleEvent({
      type: 'tool.started',
      turnId: 'turn-1',
      toolName: 'read_file',
      argsSummary: 'path=logs/app.log',
    });
    expect(narrations).toEqual([]);

    // The mute expires well before the narrator's 5s minimum interval.
    vi.advanceTimersByTime(5000);
    session.handleEvent({
      type: 'tool.finished',
      turnId: 'turn-1',
      toolName: 'read_file',
      isError: false,
      resultSummary: '找到 3 处报错',
    });
    expect(narrations).toEqual([
      {
        text: '文件看完了',
        meta: { reason: 'finished:tool_file', source: 'template', grounded: true },
      },
    ]);

    session.beginTurn('turn-2', '跑一下测试');
    session.markNarrationSuppressed(2000);
    session.handleEvent({ type: 'tool.started', turnId: 'turn-2', toolName: 'bash' });
    expect(narrations).toHaveLength(1);

    vi.advanceTimersByTime(3000);
    session.handleEvent({
      type: 'tool.finished',
      turnId: 'turn-2',
      toolName: 'bash',
      isError: false,
      resultSummary: '退出码 0',
    });
    expect(narrations).toHaveLength(1);
    vi.advanceTimersByTime(2000);
    expect(narrations).toEqual([
      {
        text: '文件看完了',
        meta: { reason: 'finished:tool_file', source: 'template', grounded: true },
      },
      {
        text: '命令跑完了',
        meta: { reason: 'finished:tool_shell', source: 'template', grounded: true },
      },
    ]);
  });

  it('updates phase, active tools, progress, last finished tool and elapsed from events', () => {
    let time = 0;
    const { session } = setup({ now: () => time, dialogue: { narration: { enabled: false } } });

    session.beginTurn('turn-1', '查一下日志');
    time = 1500;
    session.handleEvent({ type: 'phase.changed', turnId: 'turn-1', phase: 'tool' });
    session.handleEvent({
      type: 'tool.started',
      turnId: 'turn-1',
      toolName: 'read_file',
      toolCallId: 'c1',
      argsSummary: 'path=logs/app.log',
    });
    session.handleEvent({
      type: 'tool.started',
      turnId: 'turn-1',
      toolName: 'bash',
      toolCallId: 'c2',
      argsSummary: 'npm test',
    });
    expect(session.getStatus()).toMatchObject({
      active: true,
      phase: 'tool',
      activeTools: ['read_file', 'bash'],
      elapsedMs: 1500,
    });

    time = 2500;
    session.handleEvent({
      type: 'tool.progress',
      turnId: 'turn-1',
      toolName: 'read_file',
      toolCallId: 'c1',
      summary: '翻到 3 处报错',
    });
    expect(session.getStatus()).toMatchObject({
      progressSummary: '翻到 3 处报错',
      elapsedMs: 2500,
    });

    time = 3000;
    session.handleEvent({
      type: 'tool.finished',
      turnId: 'turn-1',
      toolName: 'read_file',
      toolCallId: 'c1',
      isError: false,
      durationMs: 1500,
      resultSummary: '日志读完',
    });
    expect(session.getStatus()).toMatchObject({
      activeTools: ['bash'],
      lastFinishedTool: 'read_file',
      progressSummary: '日志读完',
      elapsedMs: 3000,
    });

    time = 4000;
    session.handleEvent({
      type: 'tool.finished',
      turnId: 'turn-1',
      toolName: 'bash',
      toolCallId: 'c2',
      isError: false,
      resultSummary: '测试通过',
    });
    expect(session.getStatus()).toMatchObject({
      activeTools: [],
      lastFinishedTool: 'bash',
      progressSummary: '测试通过',
      elapsedMs: 4000,
    });

    session.handleEvent({ type: 'tool.started', turnId: 'turn-old', toolName: 'web_search' });
    expect(session.getStatus().activeTools).toEqual([]);

    time = 5000;
    session.handleEvent({
      type: 'task.digest',
      digest: buildTaskDigest({ turnId: 'turn-1', status: 'success', finalText: 'done' }),
      screenText: 'done',
    });
    expect(session.isTaskActive()).toBe(false);
    expect(session.getStatus()).toMatchObject({
      active: false,
      activeTools: [],
      elapsedMs: 5000,
    });
  });

  it('feeds tool events to the narrator only during an active task', async () => {
    const { llm, requests } = scriptedLlm(['我先看一下相关文件。']);
    const { session, narrations } = setup({ llm });

    session.handleEvent({ type: 'tool.started', turnId: 'turn-0', toolName: 'read_file' });
    await flush();
    expect(requests).toHaveLength(0);
    expect(narrations).toEqual([]);

    session.handleEvent({ type: 'task.started', turnId: 'turn-1', userText: '帮我看下日志' });
    session.handleEvent({
      type: 'tool.started',
      turnId: 'turn-1',
      toolName: 'read_file',
      argsSummary: 'path=logs/app.log',
    });
    await flush();

    expect(requests).toHaveLength(1);
    expect(requests[0]!.prompt).toContain('User request: 帮我看下日志');
    expect(requests[0]!.prompt).toContain('path=logs/app.log');
    expect(narrations).toEqual([
      {
        text: '我先看一下相关文件。',
        meta: { reason: 'started:tool_file', source: 'llm', grounded: true },
      },
    ]);
    expect(session.getStatus().narrationCount).toBe(1);

    session.handleEvent({
      type: 'task.digest',
      digest: buildTaskDigest({ turnId: 'turn-1', status: 'success', finalText: 'done' }),
      screenText: 'done',
    });
    session.handleEvent({ type: 'tool.started', turnId: 'turn-1', toolName: 'web_search' });
    await flush();
    expect(requests).toHaveLength(1);
  });

  it('writeDigest writes spoken digest, attaches result, and appends context', async () => {
    const { llm: writerLlm, requests } = scriptedLlm([
      JSON.stringify({
        spoken: '已经改好 src/pay/retry.ts，从 3 次调到 1 次。',
        followUp: '要不要跑一下测试？',
      }),
    ]);
    const { session } = setup({
      writerLlm,
      dialogue: {
        narration: { enabled: false },
        digest: { maxSpeakChars: 120 },
        style: 'formal',
      },
    });
    const finalText = 'Updated src/pay/retry.ts: retry limit changed from 3 to 1.';
    const digest = buildTaskDigest({ turnId: 'turn-1', status: 'success', finalText });

    const result = await session.writeDigest({
      digest,
      screenText: finalText,
      userText: '把重试上限改小一点',
    });

    expect(result).toEqual({
      spoken: '已经改好 src/pay/retry.ts，从 3 次调到 1 次。',
      followUp: '要不要跑一下测试？',
      source: 'llm',
    });
    expect(digest.spoken).toBe('已经改好 src/pay/retry.ts，从 3 次调到 1 次。');
    expect(digest.followUp).toBe('要不要跑一下测试？');
    expect(digest.facts).toEqual({ files: ['src/pay/retry.ts'], numbers: ['3', '1'] });
    expect(session.getContext()).toEqual([
      {
        turnId: 'turn-1',
        userText: '把重试上限改小一点',
        status: 'success',
        spoken: '已经改好 src/pay/retry.ts，从 3 次调到 1 次。',
        followUp: '要不要跑一下测试？',
      },
    ]);

    expect(requests).toHaveLength(1);
    expect(requests[0]!.prompt).toContain('Target language: zh-CN');
    expect(requests[0]!.prompt).toContain(finalText);
    expect(requests[0]!.prompt).toContain('src/pay/retry.ts');
    expect(requests[0]!.prompt).toContain('at most 120 characters');
    expect(requests[0]!.system).toContain('Speaking style "formal"');
    expect(requests[0]!.system).toContain('formal and professional');
  });

  it('writeDigest records context but returns null for writer failure, error status and disabled/missing writer', async () => {
    const badWriter = scriptedLlm(['{"spoken":"改成了 5 次。"}']);
    const a = setup({ writerLlm: badWriter.llm, dialogue: { narration: { enabled: false } } });
    const digestA = buildTaskDigest({
      turnId: 'turn-a',
      status: 'success',
      finalText: 'Changed retry limit from 3 to 1.',
    });
    const resA = await a.session.writeDigest({
      digest: digestA,
      screenText: 'Changed retry limit from 3 to 1.',
      userText: '改小',
    });
    expect(resA).toBeNull();
    expect(digestA.spoken).toBeUndefined();
    expect(digestA.facts).toEqual({ files: [], numbers: ['3', '1'] });
    expect(a.session.getContext()).toEqual([
      { turnId: 'turn-a', userText: '改小', status: 'success' },
    ]);
    expect(badWriter.requests).toHaveLength(1);

    const errorWriter = scriptedLlm(['不会调用']);
    const b = setup({ writerLlm: errorWriter.llm, dialogue: { narration: { enabled: false } } });
    const digestB = buildTaskDigest({ turnId: 'turn-b', status: 'error', finalText: 'boom' });
    expect(
      await b.session.writeDigest({ digest: digestB, screenText: 'boom', userText: '来个任务' }),
    ).toBeNull();
    expect(errorWriter.requests).toHaveLength(0);
    expect(b.session.getContext()).toEqual([
      { turnId: 'turn-b', userText: '来个任务', status: 'error' },
    ]);

    const disabledWriter = scriptedLlm(['不会调用']);
    const c = setup({
      writerLlm: disabledWriter.llm,
      dialogue: { writer: { enabled: false }, narration: { enabled: false } },
    });
    const digestC = buildTaskDigest({ turnId: 'turn-c', status: 'success', finalText: 'ok' });
    expect(
      await c.session.writeDigest({ digest: digestC, screenText: 'ok', userText: '任务' }),
    ).toBeNull();
    expect(disabledWriter.requests).toHaveLength(0);
    expect(c.session.getContext()).toEqual([
      { turnId: 'turn-c', userText: '任务', status: 'success' },
    ]);

    const d = setup({ dialogue: { narration: { enabled: false } } });
    const digestD = buildTaskDigest({ turnId: 'turn-d', status: 'success', finalText: 'ok' });
    expect(
      await d.session.writeDigest({ digest: digestD, screenText: 'ok', userText: '任务' }),
    ).toBeNull();
    expect(d.session.getContext()).toEqual([
      { turnId: 'turn-d', userText: '任务', status: 'success' },
    ]);
    // Calling again for the same turn id does not append a duplicate entry.
    expect(
      await d.session.writeDigest({ digest: digestD, screenText: 'ok', userText: '任务' }),
    ).toBeNull();
    expect(d.session.getContext()).toHaveLength(1);
  });

  it('keeps the last 8 context entries and passes them to writer and status prompts', async () => {
    const words = [
      'alpha',
      'bravo',
      'charlie',
      'delta',
      'echo',
      'foxtrot',
      'golf',
      'hotel',
      'india',
      'juliet',
    ];
    const writer = scriptedLlm([JSON.stringify({ spoken: '处理好了。' })]);
    const statusLlm = scriptedLlm(['还在处理，暂时没有新的进展。']);
    const { session } = setup({
      writerLlm: writer.llm,
      llm: statusLlm.llm,
      dialogue: { narration: { enabled: false } },
    });

    for (let i = 0; i < 10; i++) {
      const digest = buildTaskDigest({
        turnId: `turn-${i + 1}`,
        status: 'success',
        finalText: 'Done.',
      });
      const result = await session.writeDigest({
        digest,
        screenText: 'Done.',
        userText: words[i]!,
      });
      expect(result).toEqual({ spoken: '处理好了。', source: 'llm' });
    }

    expect(session.getContext()).toHaveLength(8);
    expect(session.getContext().map((entry) => entry.turnId)).toEqual([
      'turn-3',
      'turn-4',
      'turn-5',
      'turn-6',
      'turn-7',
      'turn-8',
      'turn-9',
      'turn-10',
    ]);

    expect(writer.requests).toHaveLength(10);
    expect(writer.requests[1]!.prompt).toContain('user: alpha');
    const prompt10 = writer.requests[9]!.prompt;
    expect(prompt10).toContain('user: bravo');
    expect(prompt10).toContain('user: india');
    expect(prompt10).toContain('spoken: 处理好了。');
    expect(prompt10).not.toContain('user: alpha');

    session.beginTurn('turn-11', '继续处理');
    const answer = await session.answerStatusQuery('怎么样了？');
    expect(answer).toEqual({ text: '还在处理，暂时没有新的进展。', source: 'llm' });

    expect(statusLlm.requests).toHaveLength(1);
    const statusPrompt = statusLlm.requests[0]!.prompt;
    expect(statusPrompt).toContain('user: charlie');
    expect(statusPrompt).toContain('user: juliet');
    expect(statusPrompt).toContain('spoken: 处理好了。');
    expect(statusPrompt).toContain('status: success');
    expect(statusPrompt).not.toContain('user: alpha');
    expect(statusPrompt).not.toContain('user: bravo');
  });

  it('returns localized inactive templates when no task is running', async () => {
    const zh = setup();
    expect(await zh.session.answerStatusQuery('怎么样了')).toEqual({
      text: '现在没有在跑的任务。',
      source: 'template',
    });

    const en = setup({ language: 'en-US' });
    expect(await en.session.answerStatusQuery("what's the status")).toEqual({
      text: 'Nothing is running right now.',
      source: 'template',
    });
  });

  it('answers status queries via the primary LLM with grounded status and context in the prompt', async () => {
    let time = 0;
    const { llm, requests } = scriptedLlm(['还在处理，刚看完文件，找到 3 处报错，现在在查资料。']);
    const { session } = setup({
      llm,
      now: () => time,
      dialogue: { narration: { enabled: false } },
    });

    session.beginTurn('turn-1', '查一下支付日志');
    session.handleEvent({ type: 'phase.changed', turnId: 'turn-1', phase: 'tool' });
    session.handleEvent({
      type: 'tool.started',
      turnId: 'turn-1',
      toolName: 'read_file',
      toolCallId: 'c1',
      argsSummary: 'path=logs/pay.log',
    });
    time = 2000;
    session.handleEvent({
      type: 'tool.finished',
      turnId: 'turn-1',
      toolName: 'read_file',
      toolCallId: 'c1',
      isError: false,
      resultSummary: '找到 3 处报错',
    });
    session.handleEvent({
      type: 'tool.started',
      turnId: 'turn-1',
      toolName: 'web_search',
      toolCallId: 'c2',
      argsSummary: 'query=retry',
    });

    const answer = await session.answerStatusQuery('怎么样了？');
    expect(answer).toEqual({
      text: '还在处理，刚看完文件，找到 3 处报错，现在在查资料。',
      source: 'llm',
    });

    expect(requests).toHaveLength(1);
    const req = requests[0]!;
    expect(req.system).toContain('Never predict');
    expect(req.system).not.toMatch(/openai|anthropic|deepseek|claude|gpt/i);
    expect(req.prompt).toContain('Target language: zh-CN');
    expect(req.prompt).toContain('查一下支付日志');
    expect(req.prompt).toContain('Phase: tool');
    expect(req.prompt).toContain('read_file');
    expect(req.prompt).toContain('web_search');
    expect(req.prompt).toContain('找到 3 处报错');
    expect(req.prompt).toContain('2000 ms (2 s)');
    expect(req.prompt).toContain('怎么样了？');
    expect(req.prompt).toContain('Recent context (for continuity only):');
    expect(req.prompt).toContain('(none)');
    expect(req.timeoutMs).toBe(3000);
    expect(req.maxTokens).toBeTypeOf('number');
    expect(req.temperature).toBeTypeOf('number');
  });

  it('rejects ungrounded, predictive and failed status answers with a grounded template fallback', async () => {
    let time = 0;
    const { llm, requests } = scriptedLlm(['已经处理了 99%。', '马上就好了。', null]);
    const { session } = setup({
      llm,
      now: () => time,
      dialogue: { narration: { enabled: false } },
    });

    session.beginTurn('turn-1', '查一下支付日志');
    session.handleEvent({
      type: 'tool.started',
      turnId: 'turn-1',
      toolName: 'read_file',
      toolCallId: 'c1',
    });
    time = 1000;
    session.handleEvent({
      type: 'tool.finished',
      turnId: 'turn-1',
      toolName: 'read_file',
      toolCallId: 'c1',
      isError: false,
      resultSummary: '日志看完了',
    });
    session.handleEvent({
      type: 'tool.started',
      turnId: 'turn-1',
      toolName: 'web_search',
      toolCallId: 'c2',
    });
    time = 3000;

    const ungrounded = await session.answerStatusQuery('怎么样了？');
    expect(ungrounded).toEqual({
      text: '还在处理，刚做完文件查看，现在在资料查询。已经处理了 3 秒。',
      source: 'template',
    });
    expect(ungrounded.text).not.toContain('99');
    expect(ungrounded.text).not.toContain('read_file');
    expect(ungrounded.text).not.toContain('web_search');

    const predictive = await session.answerStatusQuery('还要多久？');
    expect(predictive.source).toBe('template');
    expect(predictive.text).not.toContain('马上');

    const failed = await session.answerStatusQuery('进度呢？');
    expect(failed.source).toBe('template');
    expect(failed.text).toBe(ungrounded.text);
    expect(requests).toHaveLength(3);
  });

  it('falls back to the status template when the LLM hangs past 3000ms', async () => {
    const hanging: DialogueLlm = { complete: () => new Promise<string | null>(() => {}) };
    const { session } = setup({
      llm: hanging,
      dialogue: { narration: { enabled: false } },
    });
    session.beginTurn('turn-1', '查一下');

    const pending = session.answerStatusQuery('怎么样了？');
    await vi.advanceTimersByTimeAsync(2999);
    await vi.advanceTimersByTimeAsync(1);
    expect(await pending).toEqual({ text: '还在处理。', source: 'template' });
  });

  it('returns localized deterministic quick acks and exposes microAck config', () => {
    const zh = setup({ dialogue: { microAck: { enabled: true, maxDelayMs: 600 } } });
    expect(zh.session.microAckEnabled).toBe(true);
    expect(zh.session.microAckMaxDelayMs).toBe(600);
    const kinds = ['status', 'steer', 'abort', 'backchannel'] as const;
    for (const kind of kinds) {
      const text = zh.session.quickAckText(kind);
      expect(text).toMatch(/[\u4e00-\u9fff]/);
      expect(text).not.toMatch(/[A-Za-z]/);
      expect(zh.session.quickAckText(kind)).toBe(text);
    }
    expect(new Set(kinds.map((kind) => zh.session.quickAckText(kind))).size).toBe(4);

    const en = setup({ language: 'en-US', dialogue: { microAck: { enabled: false } } });
    expect(en.session.microAckEnabled).toBe(false);
    expect(en.session.microAckMaxDelayMs).toBe(400);
    for (const kind of kinds) {
      const text = en.session.quickAckText(kind);
      expect(text).toMatch(/^[\x20-\x7E]+$/);
      expect(en.session.quickAckText(kind)).toBe(text);
    }
  });

  it('classifies interruptions with active-turn and pending flags', () => {
    const { session } = setup({ dialogue: { narration: { enabled: false } } });

    expect(session.classifyInterruption('停')).toMatchObject({
      intent: 'abort',
      confidence: 'high',
    });
    expect(session.classifyInterruption('怎么样了')).toMatchObject({
      intent: 'queryStatus',
      confidence: 'low',
    });

    session.beginTurn('turn-1', '查日志');
    expect(session.classifyInterruption('怎么样了').confidence).toBe('high');
    expect(session.classifyInterruption('嗯')).toMatchObject({
      intent: 'backchannel',
      confidence: 'high',
    });
    expect(session.classifyInterruption('嗯', { pendingApproval: true })).toMatchObject({
      intent: 'backchannel',
      confidence: 'low',
    });
    expect(session.classifyInterruption('不是，是昨天的').intent).toBe('steer');
  });

  it('ignores late writer and narrator results after dispose', async () => {
    const writer = deferredLlm();
    const { session } = setup({
      writerLlm: writer.llm,
      dialogue: { narration: { enabled: false } },
    });
    const digest = buildTaskDigest({ turnId: 'turn-1', status: 'success', finalText: 'Done.' });
    const pending = session.writeDigest({
      digest,
      screenText: 'Done.',
      userText: '处理一下',
    });
    await flush();
    expect(writer.requests).toHaveLength(1);

    session.dispose();
    writer.resolveAt(0, JSON.stringify({ spoken: '处理好了。' }));
    expect(await pending).toBeNull();
    expect(session.getContext()).toEqual([]);
    expect(digest.spoken).toBeUndefined();

    expect(
      await session.writeDigest({ digest, screenText: 'Done.', userText: '处理一下' }),
    ).toBeNull();
    expect(session.getContext()).toEqual([]);
    expect(writer.requests).toHaveLength(1);

    const narr = deferredLlm();
    const narrationSetup = setup({ llm: narr.llm });
    narrationSetup.session.beginTurn('turn-1', '查一下');
    narrationSetup.session.handleEvent({
      type: 'tool.started',
      turnId: 'turn-1',
      toolName: 'read_file',
    });
    await flush();
    expect(narr.requests).toHaveLength(1);
    narrationSetup.session.dispose();
    narr.resolveAt(0, '我先看一下相关文件。');
    await flush();
    expect(narrationSetup.narrations).toEqual([]);
  });

  it('keeps default LLMs off without getAppConfig and does not resolve config at construction', async () => {
    let time = 0;
    const { session, narrations } = setup({ now: () => time });

    session.beginTurn('turn-1', '查一下日志');
    session.handleEvent({ type: 'tool.started', turnId: 'turn-1', toolName: 'read_file' });
    expect(narrations).toEqual([
      {
        text: '我先看一下相关文件',
        meta: { reason: 'started:tool_file', source: 'template', grounded: true },
      },
    ]);

    expect(await session.answerStatusQuery('怎么样了？')).toEqual({
      text: '还在处理，现在在文件查看。',
      source: 'template',
    });

    const digest = buildTaskDigest({ turnId: 'turn-1', status: 'success', finalText: 'Done.' });
    expect(
      await session.writeDigest({ digest, screenText: 'Done.', userText: '查一下日志' }),
    ).toBeNull();
    expect(session.getContext()).toEqual([
      { turnId: 'turn-1', userText: '查一下日志', status: 'success' },
    ]);

    const getAppConfig = vi.fn(() => {
      throw new Error('should not resolve at construction');
    });
    const lazy = setup({
      getAppConfig,
      dialogue: { narration: { enabled: false } },
    });
    expect(getAppConfig).not.toHaveBeenCalled();
    lazy.session.beginTurn('turn-2', '任务');
    expect(getAppConfig).not.toHaveBeenCalled();
    lazy.session.dispose();
  });
});
