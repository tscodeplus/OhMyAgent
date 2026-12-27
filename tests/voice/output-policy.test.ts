import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { voiceSectionSchema } from '../../src/voice/config.js';
import { VoiceOutputPolicy, type VoicePolicyOutput } from '../../src/voice/output-policy.js';

function makeOutput(overrides: Record<string, unknown> = {}) {
  return voiceSectionSchema.parse({
    output: {
      filler: {
        firstDelayMs: 900,
        retryDelayMs: 1500,
        progressIntervalMs: 12000,
        maxPerTurn: 3,
      },
      ...(overrides as Record<string, unknown>),
    },
  }).output;
}

function makePolicy(
  overrides: Record<string, unknown> = {},
  language = 'zh-CN',
): { policy: VoiceOutputPolicy; deltas: VoicePolicyOutput[] } {
  const deltas: VoicePolicyOutput[] = [];
  const policy = new VoiceOutputPolicy({
    output: makeOutput(overrides),
    language,
    segmentIdPrefix: 'seg-test',
    sink: (delta) => deltas.push(delta),
  });
  return { policy, deltas };
}

describe('VoiceOutputPolicy', () => {
  let policy: VoiceOutputPolicy | undefined;

  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    policy?.dispose();
    policy = undefined;
    vi.useRealTimers();
  });

  it('never speaks reasoning or tool events; emits a filler after the first delay', () => {
    const ctx = makePolicy();
    policy = ctx.policy;
    policy.onEvent({ type: 'turn_start' });
    policy.onEvent({ type: 'reasoning', data: 'secret chain of thought' });
    policy.onEvent({ type: 'phase', phase: 'reasoning' });
    vi.advanceTimersByTime(900);
    policy.onEvent({ type: 'tool_call_start', toolName: 'web_search' });
    policy.onEvent({ type: 'tool_call_end' });
    const spoken = ctx.deltas.filter((d) => d.kind === 'speak');
    expect(spoken).toHaveLength(0);
    const fillers = ctx.deltas.filter((d) => d.kind === 'filler');
    expect(fillers).toHaveLength(1);
    if (fillers[0]?.kind === 'filler') {
      expect(fillers[0].reason).toBe('thinking');
      expect(fillers[0].text).not.toContain('secret');
      expect(fillers[0].text).not.toContain('web_search');
    }
  });

  it('cancels the first filler when answer text arrives early', () => {
    const ctx = makePolicy();
    policy = ctx.policy;
    policy.onEvent({ type: 'turn_start' });
    vi.advanceTimersByTime(400);
    policy.onEvent({ type: 'text_delta', data: '你好。' });
    vi.advanceTimersByTime(5000);
    expect(ctx.deltas.filter((d) => d.kind === 'filler')).toHaveLength(0);
    expect(ctx.deltas.filter((d) => d.kind === 'speak').map((d) => d.text)).toEqual(['你好。']);
  });

  it('cancels the pending first-delay thinking filler when spoken text is marked', () => {
    const ctx = makePolicy();
    policy = ctx.policy;
    policy.onEvent({ type: 'turn_start' });
    vi.advanceTimersByTime(400);
    policy.markSpokenText();
    vi.advanceTimersByTime(5000);
    expect(ctx.deltas).toHaveLength(0);
    expect(ctx.deltas.filter((d) => d.kind === 'filler')).toHaveLength(0);
  });

  it('stops tool progress fillers once spoken text is marked', () => {
    const ctx = makePolicy();
    policy = ctx.policy;
    policy.onEvent({ type: 'turn_start' });
    policy.onEvent({ type: 'tool_call_start', toolName: 'bash' });
    vi.advanceTimersByTime(900);
    expect(ctx.deltas.filter((d) => d.kind === 'filler')).toHaveLength(1);
    policy.markSpokenText();
    vi.advanceTimersByTime(36_000);
    expect(ctx.deltas.filter((d) => d.kind === 'filler')).toHaveLength(1);
    expect(ctx.deltas.filter((d) => d.kind === 'speak')).toHaveLength(0);
  });

  it('cancels the first filler even when a short unpunctuated clause is still buffered', () => {
    const ctx = makePolicy();
    policy = ctx.policy;
    policy.onEvent({ type: 'turn_start' });
    vi.advanceTimersByTime(400);
    policy.onEvent({ type: 'text_delta', data: '正在生成' });
    vi.advanceTimersByTime(5000);
    expect(ctx.deltas.filter((d) => d.kind === 'filler')).toHaveLength(0);
    policy.onEvent({ type: 'done' });
    expect(ctx.deltas.filter((d) => d.kind === 'speak').map((d) => d.text)).toEqual(['正在生成']);
  });

  it('sanitizes and clause-splits answer text, emitting captions-ready speak deltas', () => {
    const ctx = makePolicy();
    policy = ctx.policy;
    policy.onEvent({ type: 'turn_start' });
    policy.onEvent({ type: 'text_delta', data: '**你好**，世界。' });
    policy.onEvent({ type: 'done' });
    const speaks = ctx.deltas.filter((d) => d.kind === 'speak').map((d) => d.text);
    expect(speaks).toEqual(['你好，', '世界。']);
    expect(speaks.join('')).not.toContain('*');
  });

  it('turns a code block into a single notice, kept in order', () => {
    const ctx = makePolicy();
    policy = ctx.policy;
    policy.onEvent({ type: 'turn_start' });
    policy.onEvent({ type: 'text_delta', data: '前面\n```js\nsecretCode()\n```\n后面。' });
    policy.onEvent({ type: 'done' });
    const kinds = ctx.deltas.map((d) => d.kind);
    const noticeIndex = ctx.deltas.findIndex((d) => d.kind === 'notice');
    expect(noticeIndex).toBeGreaterThanOrEqual(0);
    const notice = ctx.deltas[noticeIndex];
    if (notice?.kind === 'notice') {
      expect(notice.reason).toBe('code');
      expect(notice.text).toBe('代码我放到屏幕上了');
    }
    expect(kinds.filter((k) => k === 'notice')).toHaveLength(1);
    const allText = ctx.deltas
      .filter((d) => d.kind === 'speak' || d.kind === 'notice')
      .map((d) => d.text)
      .join('');
    expect(allText).not.toContain('secretCode');
    expect(ctx.deltas.filter((d) => d.kind === 'speak').map((d) => d.text)).toContain('前面');
  });

  it('emits tool-category progress fillers, dedupes and caps per turn', () => {
    const ctx = makePolicy();
    policy = ctx.policy;
    policy.onEvent({ type: 'turn_start' });
    policy.onEvent({ type: 'tool_call_start', toolName: 'bash' });
    vi.advanceTimersByTime(900);
    vi.advanceTimersByTime(12000);
    vi.advanceTimersByTime(12000);
    vi.advanceTimersByTime(12000);
    const fillers = ctx.deltas.filter((d) => d.kind === 'filler');
    expect(fillers).toHaveLength(3);
    expect(new Set(fillers.map((d) => d.text)).size).toBe(3);
  });

  it('honors per-kind filler switches from config', () => {
    const ctx = makePolicy({ filler: { kinds: { thinking: false } } });
    policy = ctx.policy;
    policy.onEvent({ type: 'turn_start' });
    vi.advanceTimersByTime(5000);
    expect(ctx.deltas.filter((d) => d.kind === 'filler')).toHaveLength(0);

    policy.onEvent({ type: 'tool_call_start', toolName: 'bash' });
    vi.advanceTimersByTime(500);
    const fillers = ctx.deltas.filter((d) => d.kind === 'filler');
    expect(fillers).toHaveLength(1);
    if (fillers[0]?.kind === 'filler') expect(fillers[0].reason).toBe('tool');
  });

  it('emits a one-time retry filler only after the retry delay', () => {
    const ctx = makePolicy();
    policy = ctx.policy;
    policy.onEvent({ type: 'turn_start' });
    const retry = JSON.stringify({
      scope: 'retry',
      attempt: 1,
      maxRetries: 2,
      delayMs: 2000,
      reason: 'transient',
    });
    policy.onEvent({ type: 'stream_retry', data: retry });
    policy.onEvent({ type: 'stream_retry', data: retry });
    vi.advanceTimersByTime(1499);
    expect(ctx.deltas.filter((d) => d.kind === 'filler' && d.reason === 'retry')).toHaveLength(0);
    vi.advanceTimersByTime(1);
    const retries = ctx.deltas.filter((d) => d.kind === 'filler' && d.reason === 'retry');
    expect(retries).toHaveLength(1);
    if (retries[0]?.kind === 'filler') {
      expect(retries[0].text).toBe('稍等，我换个方式试试');
    }
  });

  it('keeps a fast first-attempt 429 retry silent but announces a second retry', () => {
    const ctx = makePolicy({ filler: { kinds: { thinking: false, retry: true } } });
    policy = ctx.policy;
    policy.onEvent({ type: 'turn_start' });
    policy.onEvent({
      type: 'stream_retry',
      data: JSON.stringify({ scope: 'retry', attempt: 1, delayMs: 2000, reason: 'rate_limit' }),
    });
    vi.advanceTimersByTime(2000);
    expect(ctx.deltas.filter((d) => d.kind === 'filler' && d.reason === 'retry')).toHaveLength(0);
    policy.onEvent({
      type: 'stream_retry',
      data: JSON.stringify({ scope: 'retry', attempt: 2, delayMs: 4000, reason: 'rate_limit' }),
    });
    vi.advanceTimersByTime(1500);
    expect(ctx.deltas.filter((d) => d.kind === 'filler' && d.reason === 'retry')).toHaveLength(1);
  });

  it('cancels a pending retry filler when answer text arrives', () => {
    const ctx = makePolicy({ filler: { kinds: { thinking: false, retry: true } } });
    policy = ctx.policy;
    policy.onEvent({ type: 'turn_start' });
    policy.onEvent({
      type: 'stream_retry',
      data: JSON.stringify({ scope: 'retry', attempt: 2, delayMs: 4000, reason: 'rate_limit' }),
    });
    vi.advanceTimersByTime(300);
    policy.onEvent({ type: 'text_delta', data: '好了。' });
    vi.advanceTimersByTime(5000);
    expect(ctx.deltas.filter((d) => d.kind === 'filler' && d.reason === 'retry')).toHaveLength(0);
  });

  it('long answers are truncated with a notice and stop speaking', () => {
    const ctx = makePolicy({ maxSpeakChars: 5 });
    policy = ctx.policy;
    policy.onEvent({ type: 'turn_start' });
    policy.onEvent({ type: 'text_delta', data: '一二三四五六' });
    policy.onEvent({ type: 'text_delta', data: '七八九。' });
    const speaks = ctx.deltas.filter((d) => d.kind === 'speak').map((d) => d.text);
    expect(speaks.join('')).toBe('一二三四五');
    const trunc = ctx.deltas.filter((d) => d.kind === 'notice' && d.reason === 'truncated');
    expect(trunc).toHaveLength(1);
  });

  it('approval only emits a one-time notice + waitUser and never voices approval', () => {
    const ctx = makePolicy();
    policy = ctx.policy;
    policy.onEvent({ type: 'turn_start' });
    policy.onEvent({ type: 'approval_required', approvalId: 'req-1', risk: 'high' });
    policy.onEvent({ type: 'approval_required', approvalId: 'req-1', risk: 'high' });
    const waits = ctx.deltas.filter((d) => d.kind === 'waitUser');
    expect(waits).toEqual([{ kind: 'waitUser', reason: 'approval' }]);
    const notices = ctx.deltas.filter((d) => d.kind === 'notice' && d.reason === 'approval');
    expect(notices).toHaveLength(1);
    // No pending filler leaks while waiting for UI confirmation.
    vi.advanceTimersByTime(5000);
    expect(ctx.deltas.filter((d) => d.kind === 'filler')).toHaveLength(0);

    policy.onEvent({ type: 'approval_resolved', approvalId: 'req-1' });
    policy.onEvent({ type: 'tool_call_start', toolName: 'bash' });
    vi.advanceTimersByTime(12000);
    expect(ctx.deltas.filter((d) => d.kind === 'filler').length).toBeGreaterThan(0);
  });

  it('can disable the approval notice while still waiting for the user', () => {
    const ctx = makePolicy({ speakApprovalNotice: false });
    policy = ctx.policy;
    policy.onEvent({ type: 'turn_start' });
    policy.onEvent({ type: 'approval_required', approvalId: 'req-2' });
    expect(ctx.deltas.filter((d) => d.kind === 'waitUser')).toHaveLength(1);
    expect(ctx.deltas.filter((d) => d.kind === 'notice')).toHaveLength(0);
  });

  it('speaks user questions with up to 4 options and pauses filler', () => {
    const ctx = makePolicy();
    policy = ctx.policy;
    policy.onEvent({ type: 'turn_start' });
    policy.onEvent({
      type: 'user_question',
      requestId: 'q-1',
      question: '**选哪个？**',
      options: [
        { label: '北京', value: 'bj' },
        { label: '上海', value: 'sh' },
        { label: '广州', value: 'gz' },
        { label: '深圳', value: 'sz' },
        { label: '杭州', value: 'hz' },
      ],
    });
    expect(ctx.deltas.some((d) => d.kind === 'waitUser' && d.reason === 'question')).toBe(true);
    const notice = ctx.deltas.find((d) => d.kind === 'notice' && d.reason === 'question');
    expect(notice?.kind).toBe('notice');
    if (notice?.kind === 'notice') {
      expect(notice.text).toContain('选哪个？');
      expect(notice.text).toContain('北京');
      expect(notice.text).toContain('D 深圳');
      expect(notice.text).not.toContain('杭州');
      expect(notice.text).not.toContain('**');
    }
    vi.advanceTimersByTime(5000);
    expect(ctx.deltas.filter((d) => d.kind === 'filler')).toHaveLength(0);
  });

  it('respects speakQuestions=false', () => {
    const ctx = makePolicy({ speakQuestions: false });
    policy = ctx.policy;
    policy.onEvent({ type: 'turn_start' });
    policy.onEvent({
      type: 'user_question',
      requestId: 'q-2',
      question: '继续吗？',
      options: [{ label: '是', value: 'yes' }],
    });
    expect(ctx.deltas.filter((d) => d.kind === 'waitUser')).toHaveLength(1);
    expect(ctx.deltas.filter((d) => d.kind === 'notice')).toHaveLength(0);
  });

  it('speaks a short error notice without provider details, and stays silent on abort', () => {
    const ctx = makePolicy();
    policy = ctx.policy;
    policy.onEvent({ type: 'turn_start' });
    policy.onEvent({ type: 'error', error: 'Provider 500: secret stack trace' });
    const notices = ctx.deltas.filter((d) => d.kind === 'notice');
    expect(notices).toHaveLength(1);
    if (notices[0]?.kind === 'notice') {
      expect(notices[0].reason).toBe('error');
      expect(notices[0].text).not.toContain('secret');
      expect(notices[0].text).not.toContain('500');
    }

    const aborted = makePolicy();
    policy.dispose();
    policy = aborted.policy;
    policy.onEvent({ type: 'turn_start' });
    policy.onEvent({ type: 'aborted' });
    expect(aborted.deltas).toHaveLength(0);
  });

  it('barge-in resets filler counts and clears pending clause text', () => {
    const ctx = makePolicy();
    policy = ctx.policy;
    policy.onEvent({ type: 'turn_start' });
    policy.onEvent({ type: 'text_delta', data: '半句' });
    policy.onBargeIn();
    policy.onEvent({ type: 'phase', phase: 'reasoning' });
    vi.advanceTimersByTime(900);
    expect(ctx.deltas.filter((d) => d.kind === 'filler')).toHaveLength(1);
    // The dropped partial clause is not spoken after barge-in.
    policy.onEvent({ type: 'done' });
    expect(ctx.deltas.filter((d) => d.kind === 'speak')).toHaveLength(0);
  });

  it('flushes buffered text on done and quiet events are silent', () => {
    const ctx = makePolicy();
    policy = ctx.policy;
    policy.onEvent({ type: 'turn_start' });
    policy.onEvent({ type: 'tool_call_start', toolName: 'bash' });
    policy.onEvent({ type: 'tool_call_end' });
    policy.onEvent({ type: 'phase', phase: 'tool' });
    policy.onEvent({ type: 'tool_progress', data: 'secret output' });
    policy.onEvent({ type: 'text_delta', data: '结尾没有标点' });
    policy.onEvent({ type: 'done' });
    const speaks = ctx.deltas.filter((d) => d.kind === 'speak').map((d) => d.text);
    expect(speaks).toEqual(['结尾没有标点']);
    expect(speaks.join('')).not.toContain('secret');
  });
});
