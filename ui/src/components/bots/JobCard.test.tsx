/**
 * `JobCard`'s three promises (§16.4): no full output in the card, a tail of at most
 * 20 lines behind the expander, and a stop control that answers a long press — not
 * a click, and not a modal.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import '../../i18n/config';
import JobCard from './JobCard';
import type { BotJobSummary } from '../../types/bots';

const fetchBotJobOutput = vi.fn();
const continueBotJob = vi.fn();
const rerunBotJob = vi.fn();

vi.mock('../../utils/api', async () => ({
  fetchBotJobOutput: (...args: unknown[]) => fetchBotJobOutput(...args),
  continueBotJob: (...args: unknown[]) => continueBotJob(...args),
  rerunBotJob: (...args: unknown[]) => rerunBotJob(...args),
}));

function job(overrides: Partial<BotJobSummary> = {}): BotJobSummary {
  return {
    id: 'job_7f3a',
    botId: 'dev',
    workerId: 'win-main',
    harness: 'codex',
    cwd: 'E:/Code/shop',
    status: 'running',
    startedAt: Date.now() - 12 * 60_000,
    endedAt: null,
    exitCode: null,
    sessionRef: null,
    channel: 'feishu',
    chatId: 'oc_1',
    requestedBy: 'ou_owner',
    needsApproval: false,
    progressLine: '正在跑测试 (4/7)',
    rejection: null,
    outputBytes: 5_000,
    title: 'fix the build',
    rootJobId: 'job_root',
    round: 2,
    stageHistory: [
      { stage: 'thinking', startedAt: Date.now() - 60_000, endedAt: Date.now() - 30_000 },
      { stage: 'tool:bash', startedAt: Date.now() - 30_000 },
    ],
    timeoutMs: null,
    ...overrides,
  };
}

function renderCard(props: Partial<Parameters<typeof JobCard>[0]> = {}) {
  const onStop = vi.fn();
  const view = render(
    <MemoryRouter>
      <JobCard job={job()} now={Date.now()} onStop={onStop} {...props} />
    </MemoryRouter>,
  );
  return { ...view, onStop };
}

/** A touch gesture long enough to arm `useLongPress`. */
function longPress(element: HTMLElement) {
  fireEvent.touchStart(element, { touches: [{ clientX: 10, clientY: 10 }] });
  act(() => {
    vi.advanceTimersByTime(500);
  });
  fireEvent.touchEnd(element, { touches: [] as unknown as Touch[] });
}

describe('JobCard', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    fetchBotJobOutput.mockReset();
    continueBotJob.mockReset();
    rerunBotJob.mockReset();
    continueBotJob.mockResolvedValue({ ok: true, jobId: 'job_next' });
    rerunBotJob.mockResolvedValue({ ok: true, jobId: 'job_next' });
    fetchBotJobOutput.mockResolvedValue({
      enabled: true,
      text: Array.from({ length: 40 }, (_, i) => `line ${i + 1}`).join('\n'),
      offset: 0,
      nextOffset: 100,
      totalBytes: 5_000,
      eof: true,
    });
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.clearAllMocks();
  });

  it('shows the title, one progress line, no output body, and the harness/cwd facts', () => {
    renderCard();
    expect(screen.getByText('fix the build')).toBeInTheDocument();
    expect(screen.getByText('正在跑测试 (4/7)')).toBeInTheDocument();
    expect(screen.getByText('codex')).toBeInTheDocument();
    expect(screen.getByText('E:/Code/shop')).toBeInTheDocument();
    // Nothing is expanded yet, so no output block exists at all.
    expect(document.querySelector('pre')).toBeNull();
  });

  it('a short click on stop does nothing, a long press stops without a dialog', () => {
    const { onStop } = renderCard();
    const stop = screen.getByRole('button', { name: /长按停止|Long-press/iu });

    fireEvent.click(stop);
    expect(onStop).not.toHaveBeenCalled();

    longPress(stop);
    expect(onStop).toHaveBeenCalledTimes(1);
    expect(onStop.mock.calls[0]?.[0]).toMatchObject({ id: 'job_7f3a' });
    // The 0-approval design rules out a confirmation dialog (§15).
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  it('expands to at most 20 lines and links to the detail page', async () => {
    // Real timers: this case waits on a promise, and `waitFor` cannot advance a
    // faked clock — only the long-press test needs one.
    vi.useRealTimers();
    renderCard();
    fireEvent.click(screen.getByRole('button', { name: /fix the build/ }));

    await waitFor(() => expect(fetchBotJobOutput).toHaveBeenCalled());
    // The tail is requested from the end of the log, not from byte 0.
    expect(fetchBotJobOutput).toHaveBeenCalledWith('job_7f3a', { offset: 904, limit: 4096 });

    const pre = document.querySelector('pre');
    expect(pre).not.toBeNull();
    const lines = (pre?.textContent ?? '').split('\n');
    expect(lines).toHaveLength(20);
    expect(lines[lines.length - 1]).toBe('line 40');
    // The earlier 20 lines of the page are not rendered.
    expect(pre?.textContent).not.toContain('line 20\n');

    const link = screen.getByRole('link', { name: /详情|Details/iu });
    expect(link).toHaveAttribute('href', '/bots/dev/jobs/job_7f3a');
  });

  it('has no stop control once the job has settled', () => {
    renderCard({ job: job({ status: 'success', endedAt: Date.now() }) });
    expect(screen.queryByRole('button', { name: /长按停止|Long-press/iu })).toBeNull();
  });

  it('continues a settled job that has a session, then refreshes the board', async () => {
    vi.useRealTimers();
    const onRefresh = vi.fn();
    renderCard({
      job: job({ status: 'success', endedAt: Date.now(), sessionRef: 'sess_1' }),
      onRefresh,
    });

    fireEvent.click(screen.getByRole('button', { name: /Continue session/ }));

    await waitFor(() => expect(continueBotJob).toHaveBeenCalledWith('job_7f3a'));
    await waitFor(() => expect(onRefresh).toHaveBeenCalled());
  });

  it('offers rerun for a settled job without a session, and no continue', async () => {
    vi.useRealTimers();
    const onRefresh = vi.fn();
    renderCard({
      job: job({ status: 'error', endedAt: Date.now(), sessionRef: null }),
      onRefresh,
    });

    expect(screen.queryByRole('button', { name: /Continue session/ })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: /Rerun/ }));

    await waitFor(() => expect(rerunBotJob).toHaveBeenCalledWith('job_7f3a'));
    await waitFor(() => expect(onRefresh).toHaveBeenCalled());
  });
});
