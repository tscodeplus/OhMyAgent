import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { TaskNarrator, type TaskNarratorOptions } from '../../src/voice/dialogue/narrator.js';
import type {
  DialogueContextEntry,
  DialogueLlm,
  DialogueLlmRequest,
  NarrationMeta,
  SemanticEvent,
} from '../../src/voice/dialogue/types.js';

interface Emitted {
  text: string;
  meta: NarrationMeta;
}

function setup(overrides: Partial<TaskNarratorOptions> = {}) {
  const emitted: Emitted[] = [];
  const narrator = new TaskNarrator({
    llm: null,
    language: 'zh-CN',
    enabled: true,
    minIntervalMs: 5000,
    maxPerTurn: 6,
    requireGrounding: true,
    allowPrediction: false,
    onNarration: (text, meta) => emitted.push({ text, meta }),
    ...overrides,
  });
  return { narrator, emitted };
}

function scriptedLlm(answers: Array<string | null | Error>) {
  const calls: DialogueLlmRequest[] = [];
  let index = 0;
  const llm: DialogueLlm = {
    complete(req) {
      calls.push(req);
      const next = answers[Math.min(index, answers.length - 1)];
      index++;
      if (next instanceof Error) return Promise.reject(next);
      return Promise.resolve(next ?? null);
    },
  };
  return { llm, calls };
}

function deferredLlm() {
  const calls: DialogueLlmRequest[] = [];
  const resolvers: Array<(value: string | null) => void> = [];
  const llm: DialogueLlm = {
    complete(req) {
      calls.push(req);
      return new Promise<string | null>((resolve) => {
        resolvers.push(resolve);
      });
    },
  };
  return {
    llm,
    calls,
    resolveAt(index: number, value: string | null) {
      resolvers[index]!(value);
    },
  };
}

async function flush(): Promise<void> {
  for (let i = 0; i < 12; i++) await Promise.resolve();
}

const startedEvent = (turnId = 'turn-1', argsSummary = 'path=logs/app.log'): SemanticEvent => ({
  type: 'tool.started',
  turnId,
  toolName: 'read_file',
  argsSummary,
});

const finishedEvent = (
  turnId = 'turn-1',
  resultSummary = '找到 3 处报错',
  isError = false,
): SemanticEvent => ({
  type: 'tool.finished',
  turnId,
  toolName: 'read_file',
  isError,
  resultSummary,
});

describe('TaskNarrator', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('emits the first narration immediately, grounded via LLM, and stays quiet without events', async () => {
    const { llm, calls } = scriptedLlm(['我先看了一遍日志，正在核对报错内容。']);
    const { narrator, emitted } = setup({ llm, style: 'concise' });
    narrator.resetTurn('turn-1', '帮我看下日志');

    narrator.handleEvent(startedEvent());

    expect(calls).toHaveLength(1);
    expect(calls[0]!.prompt).toContain('Language: zh-CN');
    expect(calls[0]!.prompt).toContain('User request: 帮我看下日志');
    expect(calls[0]!.prompt).toContain('Event summary:');
    expect(calls[0]!.prompt).toContain('path=logs/app.log');
    expect(calls[0]!.system).toContain('Never predict');
    expect(calls[0]!.system).toContain('Never mention tool names');
    expect(calls[0]!.system).toContain('Speaking style "concise"');
    expect(calls[0]!.system).toContain('brief and direct');
    expect(calls[0]!.timeoutMs).toBe(2500);

    await flush();

    expect(emitted).toEqual([
      {
        text: '我先看了一遍日志，正在核对报错内容。',
        meta: { reason: 'started:tool_file', source: 'llm', grounded: true },
      },
    ]);
    expect(narrator.count).toBe(1);
    // No timer and no further speech just because time passes.
    expect(vi.getTimerCount()).toBe(0);
    await vi.advanceTimersByTimeAsync(60000);
    expect(calls).toHaveLength(1);
    expect(emitted).toHaveLength(1);
  });

  it('throttles to minIntervalMs and coalesces events while the LLM call is in flight', async () => {
    const deferred = deferredLlm();
    const { narrator, emitted } = setup({ llm: deferred.llm });
    narrator.resetTurn('turn-1', '帮我修一下支付重试');

    narrator.handleEvent(startedEvent());
    expect(deferred.calls).toHaveLength(1);

    // Both arrive while the first LLM call is still running: one coalesced slot.
    narrator.handleEvent({
      type: 'tool.progress',
      turnId: 'turn-1',
      toolName: 'read_file',
      summary: '翻到 12 行日志',
    });
    narrator.handleEvent(finishedEvent());
    expect(deferred.calls).toHaveLength(1);

    deferred.resolveAt(0, '我先看一下相关的文件。');
    await flush();
    expect(emitted).toEqual([
      {
        text: '我先看一下相关的文件。',
        meta: { reason: 'started:tool_file', source: 'llm', grounded: true },
      },
    ]);
    // One timer only, waiting out the minimum interval; no second LLM call yet.
    expect(vi.getTimerCount()).toBe(1);
    expect(deferred.calls).toHaveLength(1);

    await vi.advanceTimersByTimeAsync(4000);
    expect(deferred.calls).toHaveLength(1);
    expect(emitted).toHaveLength(1);

    await vi.advanceTimersByTimeAsync(1000);
    expect(deferred.calls).toHaveLength(2);
    // The coalesced slot kept the latest event (finished), not the earlier progress.
    expect(deferred.calls[1]!.prompt).toContain('找到 3 处报错');
    expect(deferred.calls[1]!.prompt).not.toContain('翻到 12 行日志');

    deferred.resolveAt(1, '文件那边看完了，结果是 3 处报错。');
    await flush();
    expect(emitted).toHaveLength(2);
    expect(emitted[1]).toEqual({
      text: '文件那边看完了，结果是 3 处报错。',
      meta: { reason: 'finished:tool_file', source: 'llm', grounded: true },
    });
    expect(vi.getTimerCount()).toBe(0);
  });

  it('enforces maxPerTurn and ignores later events', async () => {
    const { llm, calls } = scriptedLlm(['日志看完了。', '问题找到了。', '不该出现的第三句。']);
    const { narrator, emitted } = setup({ llm, maxPerTurn: 2 });
    narrator.resetTurn('turn-1', '查日志');

    narrator.handleEvent(startedEvent());
    await flush();
    expect(narrator.count).toBe(1);

    await vi.advanceTimersByTimeAsync(5000);
    narrator.handleEvent(finishedEvent());
    await flush();
    expect(narrator.count).toBe(2);

    await vi.advanceTimersByTimeAsync(5000);
    narrator.handleEvent({
      type: 'tool.progress',
      turnId: 'turn-1',
      toolName: 'read_file',
      summary: '仍在读取',
    });
    await flush();

    expect(calls).toHaveLength(2);
    expect(emitted.map((item) => item.text)).toEqual(['日志看完了。', '问题找到了。']);
    expect(narrator.count).toBe(2);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('suppresses duplicate normalized sentences and falls back to a fresh template', async () => {
    const { llm, calls } = scriptedLlm(['正在核对日志。', '正在核对日志', '正在核对日志。']);
    const { narrator, emitted } = setup({ llm });
    narrator.resetTurn('turn-1', '看日志');

    narrator.handleEvent(startedEvent());
    await flush();
    expect(emitted).toHaveLength(1);

    await vi.advanceTimersByTimeAsync(5000);
    narrator.handleEvent(finishedEvent());
    await flush();

    expect(calls).toHaveLength(2);
    expect(emitted[0]).toEqual({
      text: '正在核对日志。',
      meta: { reason: 'started:tool_file', source: 'llm', grounded: true },
    });
    expect(emitted[1]).toEqual({
      text: '文件看完了',
      meta: { reason: 'finished:tool_file', source: 'template', grounded: true },
    });

    // Call-level dedupe survives into the next turn; turn count resets.
    narrator.endTurn();
    expect(narrator.count).toBe(2);
    narrator.resetTurn('turn-2', '再看一遍日志');
    expect(narrator.count).toBe(0);

    narrator.handleEvent(startedEvent('turn-2'));
    await flush();
    expect(calls).toHaveLength(3);
    expect(emitted).toHaveLength(3);
    expect(emitted[2]).toEqual({
      text: '我先看一下相关文件',
      meta: { reason: 'started:tool_file', source: 'template', grounded: true },
    });
    expect(narrator.count).toBe(1);
  });

  it('rejects predictive LLM text (zh-CN and en) and uses localized templates', async () => {
    const zhLlm = scriptedLlm(['马上就好了，很快就能完成。']);
    const zh = setup({ llm: zhLlm.llm });
    zh.narrator.resetTurn('turn-1', '跑一下命令');
    zh.narrator.handleEvent({
      type: 'tool.started',
      turnId: 'turn-1',
      toolName: 'bash',
      argsSummary: 'npm test',
    });
    await flush();
    expect(zhLlm.calls).toHaveLength(1);
    expect(zh.emitted).toEqual([
      {
        text: '我先跑一下这个命令',
        meta: { reason: 'started:tool_shell', source: 'template', grounded: true },
      },
    ]);

    const enLlm = scriptedLlm(['Almost done, just a moment.']);
    const en = setup({ llm: enLlm.llm, language: 'en-US' });
    en.narrator.resetTurn('turn-1', 'check the logs');
    en.narrator.handleEvent(startedEvent());
    await flush();
    expect(en.emitted).toEqual([
      {
        text: 'Let me read the relevant files',
        meta: { reason: 'started:tool_file', source: 'template', grounded: true },
      },
    ]);
    expect(en.emitted[0]!.text).not.toMatch(/almost|moment|soon/i);
  });

  it('accepts predictive text when allowPrediction is true', async () => {
    const { llm, calls } = scriptedLlm(['马上就好了。']);
    const { narrator, emitted } = setup({ llm, allowPrediction: true });
    narrator.resetTurn('turn-1', '任务');
    narrator.handleEvent(startedEvent());
    await flush();
    expect(calls).toHaveLength(1);
    expect(emitted).toEqual([
      {
        text: '马上就好了。',
        meta: { reason: 'started:tool_file', source: 'llm', grounded: true },
      },
    ]);
  });

  it('rejects LLM output that leaks tool names or Markdown', async () => {
    const leaked = scriptedLlm(['read_file 正在读取日志。']);
    const a = setup({ llm: leaked.llm });
    a.narrator.resetTurn('turn-1', '看日志');
    a.narrator.handleEvent(startedEvent());
    await flush();
    expect(a.emitted[0]).toEqual({
      text: '我先看一下相关文件',
      meta: { reason: 'started:tool_file', source: 'template', grounded: true },
    });

    const markdown = scriptedLlm(['**日志**已经看完。']);
    const b = setup({ llm: markdown.llm });
    b.narrator.resetTurn('turn-1', '看日志');
    b.narrator.handleEvent(startedEvent());
    await flush();
    expect(b.emitted[0]!.meta.source).toBe('template');
  });

  it('falls back to templates on LLM error, null, and timeout', async () => {
    const rejected = scriptedLlm([new Error('provider down')]);
    const a = setup({ llm: rejected.llm });
    a.narrator.resetTurn('turn-1', '看日志');
    a.narrator.handleEvent(finishedEvent('turn-1', 'ok'));
    await flush();
    expect(a.emitted).toEqual([
      {
        text: '文件看完了',
        meta: { reason: 'finished:tool_file', source: 'template', grounded: true },
      },
    ]);
    expect(a.narrator.count).toBe(1);

    const empty = scriptedLlm([null]);
    const b = setup({ llm: empty.llm });
    b.narrator.resetTurn('turn-1', '看日志');
    b.narrator.handleEvent(finishedEvent('turn-1', 'ok'));
    await flush();
    expect(b.emitted[0]).toEqual({
      text: '文件看完了',
      meta: { reason: 'finished:tool_file', source: 'template', grounded: true },
    });

    const hanging: DialogueLlm = { complete: () => new Promise<string | null>(() => {}) };
    const c = setup({ llm: hanging });
    c.narrator.resetTurn('turn-1', '查一下');
    c.narrator.handleEvent({
      type: 'tool.progress',
      turnId: 'turn-1',
      toolName: 'web_search',
      summary: '已扫描 2 个来源',
    });
    await flush();
    expect(c.emitted).toHaveLength(0);
    await vi.advanceTimersByTimeAsync(2499);
    expect(c.emitted).toHaveLength(0);
    await vi.advanceTimersByTimeAsync(1);
    await flush();
    expect(c.emitted).toEqual([
      {
        text: '搜索还在进行，我接着看结果',
        meta: { reason: 'progress:tool_search', source: 'template', grounded: true },
      },
    ]);
  });
  it('rejects invented digits and accepts digits present in the event summary', async () => {
    const good = scriptedLlm(['配置里的重试上限是 3 次。']);
    const a = setup({ llm: good.llm });
    a.narrator.resetTurn('turn-1', '改配置');
    a.narrator.handleEvent(finishedEvent('turn-1', 'retry limit is 3', true));
    await flush();
    expect(a.emitted).toEqual([
      {
        text: '配置里的重试上限是 3 次。',
        meta: { reason: 'finished_error:tool_file', source: 'llm', grounded: true },
      },
    ]);

    const invented = scriptedLlm(['配置里的重试上限是 5 次。']);
    const b = setup({ llm: invented.llm });
    b.narrator.resetTurn('turn-1', '改配置');
    b.narrator.handleEvent(finishedEvent('turn-1', 'retry limit is 3', true));
    await flush();
    expect(b.emitted).toEqual([
      {
        text: '文件这边没读成功，我换个方式',
        meta: { reason: 'finished_error:tool_file', source: 'template', grounded: true },
      },
    ]);

    // With requireGrounding disabled the invented digit is allowed but reported ungrounded.
    const unguarded = scriptedLlm(['配置里的重试上限是 5 次。']);
    const c = setup({ llm: unguarded.llm, requireGrounding: false });
    c.narrator.resetTurn('turn-1', '改配置');
    c.narrator.handleEvent(finishedEvent('turn-1', 'retry limit is 3', true));
    await flush();
    expect(c.emitted).toEqual([
      {
        text: '配置里的重试上限是 5 次。',
        meta: { reason: 'finished_error:tool_file', source: 'llm', grounded: false },
      },
    ]);
  });

  it('uses localized zh-CN and en templates keyed by event kind and tool category', async () => {
    const zhStarted = setup({ language: 'zh-CN' });
    zhStarted.narrator.resetTurn('turn-1', '查资料');
    zhStarted.narrator.handleEvent({
      type: 'tool.started',
      turnId: 'turn-1',
      toolName: 'web_search',
      argsSummary: 'query=release notes',
    });
    expect(zhStarted.emitted).toEqual([
      {
        text: '我先查一下相关资料',
        meta: { reason: 'started:tool_search', source: 'template', grounded: true },
      },
    ]);

    const zhProgress = setup({ language: 'zh-CN' });
    zhProgress.narrator.resetTurn('turn-1', '看文件');
    zhProgress.narrator.handleEvent({
      type: 'tool.progress',
      turnId: 'turn-1',
      toolName: 'read_file',
      summary: '读到一半',
    });
    expect(zhProgress.emitted[0]).toEqual({
      text: '文件还在看，我接着读',
      meta: { reason: 'progress:tool_file', source: 'template', grounded: true },
    });

    const zhError = setup({ language: 'zh-CN' });
    zhError.narrator.resetTurn('turn-1', '跑命令');
    zhError.narrator.handleEvent({
      type: 'tool.finished',
      turnId: 'turn-1',
      toolName: 'bash',
      isError: true,
      resultSummary: 'exit code 2',
    });
    expect(zhError.emitted[0]).toEqual({
      text: '刚才的命令没跑成功，我换个办法',
      meta: { reason: 'finished_error:tool_shell', source: 'template', grounded: true },
    });

    const enFinished = setup({ language: 'en', llm: null });
    enFinished.narrator.resetTurn('turn-1', 'search docs');
    enFinished.narrator.handleEvent({
      type: 'tool.finished',
      turnId: 'turn-1',
      toolName: 'web_search',
      isError: false,
      resultSummary: 'found 2 pages',
    });
    expect(enFinished.emitted[0]).toEqual({
      text: 'The search is done',
      meta: { reason: 'finished:tool_search', source: 'template', grounded: true },
    });

    const enError = setup({ language: 'en' });
    enError.narrator.resetTurn('turn-1', 'handle it');
    enError.narrator.handleEvent({
      type: 'tool.finished',
      turnId: 'turn-1',
      toolName: 'mystery_tool',
      isError: true,
      resultSummary: 'failed',
    });
    expect(enError.emitted[0]).toEqual({
      text: "That step didn't work, let me try another way",
      meta: { reason: 'finished_error:tool_generic', source: 'template', grounded: true },
    });

    const enProgress = setup({ language: 'en' });
    enProgress.narrator.resetTurn('turn-1', 'check screen');
    enProgress.narrator.handleEvent({
      type: 'tool.progress',
      turnId: 'turn-1',
      toolName: 'computer_use',
      summary: 'clicked once',
    });
    expect(enProgress.emitted[0]).toEqual({
      text: 'Still checking the screen',
      meta: { reason: 'progress:tool_screen', source: 'template', grounded: true },
    });
  });

  it('rotates deduped templates and skips silently once exhausted', () => {
    const { narrator, emitted } = setup();
    narrator.resetTurn('turn-1', '看文件');

    narrator.handleEvent(finishedEvent('turn-1', 'ok'));
    vi.advanceTimersByTime(5000);
    narrator.handleEvent(finishedEvent('turn-1', 'ok'));
    vi.advanceTimersByTime(5000);
    narrator.handleEvent(finishedEvent('turn-1', 'ok'));
    vi.advanceTimersByTime(5000);
    narrator.handleEvent(finishedEvent('turn-1', 'ok'));

    expect(emitted.map((item) => item.text)).toEqual([
      '文件看完了',
      '这些文件读完了',
      '文档内容看完了',
    ]);
    expect(narrator.count).toBe(3);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('iterates every zh-CN and en template across kinds and categories with safe copy', async () => {
    const categoryTools: Array<[string, string]> = [
      ['tool_search', 'web_search'],
      ['tool_shell', 'bash'],
      ['tool_screen', 'computer_use'],
      ['tool_file', 'read_file'],
      ['tool_memory', 'memory_search'],
      ['tool_media', 'image_ocr'],
      ['tool_generic', 'mystery_tool'],
    ];
    const kinds = ['started', 'progress', 'finished', 'finished_error'] as const;
    const buildEvent = (kind: (typeof kinds)[number], toolName: string): SemanticEvent => {
      switch (kind) {
        case 'started':
          return {
            type: 'tool.started',
            turnId: 'turn-1',
            toolName,
            argsSummary: '检查相关内容',
          };
        case 'progress':
          return {
            type: 'tool.progress',
            turnId: 'turn-1',
            toolName,
            summary: '已完成一部分',
          };
        case 'finished':
          return {
            type: 'tool.finished',
            turnId: 'turn-1',
            toolName,
            isError: false,
            resultSummary: '这一步完成了',
          };
        default:
          return {
            type: 'tool.finished',
            turnId: 'turn-1',
            toolName,
            isError: true,
            resultSummary: '这一步失败了',
          };
      }
    };

    for (const language of ['zh-CN', 'en']) {
      for (const [category, toolName] of categoryTools) {
        for (const kind of kinds) {
          const { narrator, emitted } = setup({
            language,
            llm: null,
            minIntervalMs: 5000,
            maxPerTurn: 20,
          });
          narrator.resetTurn('turn-1', '请处理一下');
          for (let i = 0; i < 8; i++) {
            narrator.handleEvent(buildEvent(kind, toolName));
            await flush();
            await vi.advanceTimersByTimeAsync(5000);
          }

          expect(emitted).toHaveLength(3);
          const texts = emitted.map((item) => item.text);
          expect(new Set(texts).size).toBe(texts.length);
          for (const item of emitted) {
            expect(item.meta).toEqual({
              reason: `${kind}:${category}`,
              source: 'template',
              grounded: true,
            });
            expect(item.text).not.toMatch(/\d/);
            expect(item.text.toLowerCase()).not.toContain(toolName.toLowerCase());
            expect(item.text).not.toMatch(/马上|快好了|快了|很快|稍等|稍候|一会儿|就快|即将/u);
            expect(item.text).not.toMatch(
              /\b(almost|soon|shortly|momentarily|any second|just a moment|one moment|right away)\b/i,
            );
            if (language === 'en') {
              expect(item.text).toMatch(/^[\x20-\x7E]+$/);
            } else {
              expect(item.text).toMatch(/[\u4e00-\u9fff]/);
            }
          }
        }
      }
    }
  });

  it('cancels a pending timer on endTurn, keeps emitted dedupe, and ignores events after endTurn', async () => {
    const { llm, calls } = scriptedLlm(['我先看一下相关的文件。', '文件看完了，我接着处理。']);
    const { narrator, emitted } = setup({ llm });
    narrator.resetTurn('turn-1', '看日志');

    narrator.handleEvent(startedEvent());
    await flush();
    expect(emitted).toHaveLength(1);
    expect(vi.getTimerCount()).toBe(0);

    narrator.handleEvent(finishedEvent());
    expect(calls).toHaveLength(1);
    expect(vi.getTimerCount()).toBe(1);

    narrator.endTurn();
    expect(vi.getTimerCount()).toBe(0);
    expect(narrator.count).toBe(1);

    await vi.advanceTimersByTimeAsync(10000);
    await flush();
    expect(calls).toHaveLength(1);
    expect(emitted).toHaveLength(1);

    // Events after endTurn are ignored until resetTurn starts a new turn.
    narrator.handleEvent(startedEvent());
    await flush();
    expect(calls).toHaveLength(1);
    expect(emitted).toHaveLength(1);

    narrator.resetTurn('turn-2', '继续看');
    expect(narrator.count).toBe(0);
  });

  it('ignores late LLM results after endTurn, resetTurn and dispose', async () => {
    const ended = deferredLlm();
    const a = setup({ llm: ended.llm });
    a.narrator.resetTurn('turn-1', '任务');
    a.narrator.handleEvent(startedEvent());
    expect(ended.calls).toHaveLength(1);
    a.narrator.endTurn();
    ended.resolveAt(0, '迟到的旁白。');
    await flush();
    expect(a.emitted).toHaveLength(0);
    expect(a.narrator.count).toBe(0);

    const disposed = deferredLlm();
    const b = setup({ llm: disposed.llm });
    b.narrator.resetTurn('turn-1', '任务');
    b.narrator.handleEvent(finishedEvent('turn-1', 'ok'));
    b.narrator.dispose();
    disposed.resolveAt(0, '也是迟到的旁白。');
    await flush();
    expect(b.emitted).toHaveLength(0);
    expect(b.narrator.count).toBe(0);
    b.narrator.resetTurn('turn-2', '再试一次');
    b.narrator.handleEvent(startedEvent('turn-2'));
    await flush();
    expect(disposed.calls).toHaveLength(1);
    expect(b.emitted).toHaveLength(0);

    const reset = deferredLlm();
    const c = setup({ llm: reset.llm });
    c.narrator.resetTurn('turn-1', '旧任务');
    c.narrator.handleEvent(startedEvent());
    c.narrator.resetTurn('turn-2', '新任务');
    reset.resolveAt(0, '旧任务的旁白。');
    await flush();
    expect(c.emitted).toHaveLength(0);
    c.narrator.handleEvent(startedEvent('turn-2', 'path=notes.md'));
    expect(reset.calls).toHaveLength(2);
    reset.resolveAt(1, '新任务的旁白。');
    await flush();
    expect(c.emitted).toEqual([
      {
        text: '新任务的旁白。',
        meta: { reason: 'started:tool_file', source: 'llm', grounded: true },
      },
    ]);
  });

  it('ignores non-tool events, mismatched turn ids, disabled narrators and events before resetTurn', async () => {
    const { llm, calls } = scriptedLlm(['我先核对一下。']);
    const { narrator, emitted } = setup({ llm });
    narrator.resetTurn('turn-1', '任务');

    narrator.handleEvent({ type: 'task.started', turnId: 'turn-1', userText: '任务' });
    narrator.handleEvent({ type: 'phase.changed', turnId: 'turn-1', phase: 'tool' });
    narrator.handleEvent({
      type: 'task.digest',
      digest: {
        turnId: 'turn-1',
        status: 'success',
        facts: { files: [], numbers: [] },
        screen: { hasDetails: false },
      },
      screenText: '',
    });
    narrator.handleEvent({ type: 'task.failed', turnId: 'turn-1', error: 'boom' });
    narrator.handleEvent({ type: 'task.aborted', turnId: 'turn-1' });
    narrator.handleEvent(startedEvent('turn-other'));
    await flush();
    expect(calls).toHaveLength(0);
    expect(emitted).toHaveLength(0);

    narrator.handleEvent(startedEvent('turn-1'));
    await flush();
    expect(calls).toHaveLength(1);
    expect(emitted).toHaveLength(1);

    const disabled = setup({ llm: scriptedLlm(['不该出现。']).llm, enabled: false });
    disabled.narrator.resetTurn('turn-1', '任务');
    disabled.narrator.handleEvent(startedEvent());
    await flush();
    expect(disabled.emitted).toHaveLength(0);
    expect(disabled.narrator.count).toBe(0);

    const idle = setup({ llm: scriptedLlm(['不该出现。']).llm });
    idle.narrator.handleEvent(startedEvent());
    await flush();
    expect(idle.emitted).toHaveLength(0);
  });

  it('includes optional getContext data in the narration prompt', async () => {
    const { llm, calls } = scriptedLlm(['我先核对一下相关文件。']);
    const recent: DialogueContextEntry[] = [
      {
        turnId: 'turn-0',
        userText: '上次查了日志',
        spoken: '日志里有两处报错',
        status: 'success',
      },
    ];
    const { narrator, emitted } = setup({
      llm,
      getContext: () => ({ userText: '整理财务数据', recent }),
    });
    narrator.resetTurn('turn-1', '帮我看看');
    narrator.handleEvent(startedEvent('turn-1', 'path=reports/q3.yaml'));
    await flush();

    expect(emitted).toHaveLength(1);
    expect(calls[0]!.prompt).toContain('User request: 整理财务数据');
    expect(calls[0]!.prompt).toContain('path=reports/q3.yaml');
    expect(calls[0]!.prompt).toContain('Earlier task: 上次查了日志 -> 日志里有两处报错');
  });
});
