import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import i18n from '../../i18n/config';
import type { BotJobDetail } from '../../types/bots';

const fetchBotJob = vi.fn();
const fetchBotJobOutput = vi.fn();
const continueBotJob = vi.fn();
const rerunBotJob = vi.fn();
const cancelBotJob = vi.fn();

vi.mock('../../utils/api', () => ({
  fetchBotJob: (...args: unknown[]) => fetchBotJob(...args),
  fetchBotJobOutput: (...args: unknown[]) => fetchBotJobOutput(...args),
  continueBotJob: (...args: unknown[]) => continueBotJob(...args),
  rerunBotJob: (...args: unknown[]) => rerunBotJob(...args),
  cancelBotJob: (...args: unknown[]) => cancelBotJob(...args),
}));

const liveState = vi.hoisted(() => ({
  event: undefined as
    | {
        jobId: string;
        phase: 'progress' | 'final';
        text: string;
        timestamp: number;
        title?: string;
        round?: number;
        status?: string;
        elapsedMs?: number;
        stage?: string | null;
        stageHistory?: Array<{ stage: string; startedAt: number; endedAt?: number }>;
        silenceMs?: number;
        outputChars?: number;
      }
    | undefined,
}));

vi.mock('../../state/bot-progress', () => ({
  useBotJobEvent: () => liveState.event,
  // The real helper's contract: structured stage first, then the last non-empty
  // line of a legacy frame.
  stageLineFromEvent: (event: { stage?: string | null; text: string } | undefined) => {
    if (!event) return null;
    if (event.stage) return event.stage;
    const lines = event.text
      .split('\n')
      .map((line) => line.trim())
      .filter((line) => line.length > 0);
    return lines.length > 0 ? lines[lines.length - 1] : null;
  },
  stageHistoryFromEvent: (event: {
    stage?: string | null;
    timestamp: number;
    stageHistory?: Array<{ stage: string; startedAt: number; endedAt?: number }>;
  }) =>
    event.stageHistory ?? (event.stage ? [{ stage: event.stage, startedAt: event.timestamp }] : []),
}));

import JobNoticeCard from './JobNoticeCard';

beforeAll(async () => {
  await i18n.changeLanguage('en');
});

const detail: BotJobDetail = {
  id: 'job_1',
  botId: 'dev',
  workerId: 'win',
  harness: 'exec',
  cwd: 'E:/Code',
  status: 'success',
  startedAt: 1_700_000_000_000,
  endedAt: 1_700_000_050_000,
  exitCode: 0,
  sessionRef: null,
  channel: 'webui',
  chatId: 'c1',
  requestedBy: 'u1',
  needsApproval: false,
  progressLine: null,
  rejection: null,
  outputBytes: 20,
  prompt: 'do the thing',
  command: 'powershell -File thing.ps1',
  outputHead: null,
  outputTail: null,
  spilled: false,
  triggerMsg: null,
  title: 'deploy the shop',
  rootJobId: 'job_root',
  round: 2,
  stageHistory: [
    { stage: 'thinking', startedAt: 1_700_000_000_000, endedAt: 1_700_000_010_000 },
    { stage: 'tool:bash', startedAt: 1_700_000_010_000, endedAt: 1_700_000_050_000 },
  ],
  timeoutMs: null,
};

describe('JobNoticeCard', () => {
  beforeEach(() => {
    liveState.event = undefined;
    fetchBotJob.mockReset();
    fetchBotJobOutput.mockReset();
    continueBotJob.mockReset();
    rerunBotJob.mockReset();
    cancelBotJob.mockReset();
    cancelBotJob.mockResolvedValue({ ok: true, cancelled: true, status: 'cancelled' });
    fetchBotJob.mockResolvedValue({ enabled: true, job: detail, botId: 'dev' });
  });

  it('fetches the row once but the output only when opened', async () => {
    render(<JobNoticeCard jobId="job_1" elapsedMs={89_000} />);

    // The title falls back to the id, and the id chip repeats it in the meta row.
    expect(screen.getAllByText('job_1').length).toBeGreaterThan(0);
    expect(screen.getByText('1m 29s')).toBeInTheDocument();
    // The row is the summary's source after a reload: one small request on mount.
    await waitFor(() => expect(fetchBotJob).toHaveBeenCalledWith('job_1'));
    expect(fetchBotJob).toHaveBeenCalledTimes(1);
    // The output page is the heavy half and stays behind the click.
    expect(fetchBotJobOutput).not.toHaveBeenCalled();
  });

  it('fills the collapsed header from the fetched row', async () => {
    render(<JobNoticeCard jobId="job_1" />);

    // No live event and no hint on this render: title, verdict and wall clock
    // can only come from the row, and they show without opening the card.
    await waitFor(() => expect(screen.getByText('Done')).toBeInTheDocument());
    expect(screen.getByText('deploy the shop')).toBeInTheDocument();
    expect(screen.getByText('50s')).toBeInTheDocument();
  });

  it('shows the verdict the row carried before the fetch resolves', () => {
    fetchBotJob.mockReturnValue(new Promise(() => {}));
    render(<JobNoticeCard jobId="job_1" elapsedMs={49_000} status="success" />);

    // A reloaded page has no live event: the row's own hint keeps the header
    // from losing "Done" while the detail is still in flight.
    expect(screen.getByText('Done')).toBeInTheDocument();
  });

  it('shows the pushed progress line while the job runs', () => {
    liveState.event = {
      jobId: 'job_1',
      phase: 'progress',
      text: 'job_1 running\ncompiling 12/40',
      timestamp: 1,
    };
    render(<JobNoticeCard jobId="job_1" />);

    expect(screen.getByText(/compiling 12\/40/)).toBeInTheDocument();
  });

  it('drops the tail once the job settled: the last log line is not a summary', () => {
    liveState.event = {
      jobId: 'job_1',
      phase: 'final',
      text: 'job_1 finished\n-- typescript@5.9.2',
      timestamp: 1,
    };
    render(<JobNoticeCard jobId="job_1" elapsedMs={17_000} status="success" />);

    // The verdict and the duration already say what happened; the final frame's
    // last line is whatever the log happened to end with.
    expect(screen.queryByText(/typescript/)).toBeNull();
    expect(screen.getByText('Done')).toBeInTheDocument();
  });

  it('offers continue and rerun on a settled job', async () => {
    fetchBotJob.mockResolvedValue({
      enabled: true,
      job: { ...detail, sessionRef: 'sess_1' },
      botId: 'dev',
    });
    continueBotJob.mockResolvedValue({ ok: true, jobId: 'job_2' });
    render(<JobNoticeCard jobId="job_1" />);

    await waitFor(() => expect(screen.getByText('Done')).toBeInTheDocument());
    fireEvent.click(screen.getByRole('button', { name: /Continue session/ }));
    await waitFor(() => expect(continueBotJob).toHaveBeenCalledWith('job_1'));

    fireEvent.click(screen.getByRole('button', { name: /Rerun/ }));
    await waitFor(() => expect(rerunBotJob).toHaveBeenCalledWith('job_1'));
  });

  it('trusts a settled live frame over a stale fetched row', async () => {
    // The row is fetched once (still `running` here); the frame that says the
    // job ended arrives later. The card must not keep offering "stop".
    fetchBotJob.mockResolvedValue({
      enabled: true,
      botId: 'dev',
      job: { ...detail, status: 'running', endedAt: undefined },
    });
    liveState.event = {
      jobId: 'job_1',
      phase: 'final',
      text: 'done',
      timestamp: Date.now(),
      status: 'success',
      elapsedMs: 50_000,
    };

    render(<JobNoticeCard jobId="job_1" />);

    await waitFor(() => expect(screen.getByText('Done')).toBeInTheDocument());
    expect(screen.queryByRole('button', { name: /^Stop$/u })).toBeNull();
  });

  it('stops a live job on a click', async () => {
    render(<JobNoticeCard jobId="job_1" status="running" />);

    fireEvent.click(screen.getByRole('button', { name: /^Stop$/u }));

    await waitFor(() => expect(cancelBotJob).toHaveBeenCalledWith('job_1'));
  });

  it('follows the task family to its newest round', async () => {
    const roundTwo = { ...detail, id: 'job_2', round: 2, title: 'deploy the shop · rerun round 2' };
    fetchBotJob.mockImplementation((id: string) =>
      Promise.resolve({
        enabled: true,
        botId: 'dev',
        job: id === 'job_2' ? roundTwo : detail,
        family: [roundTwo, detail],
      }),
    );
    fetchBotJobOutput.mockResolvedValue({
      enabled: true,
      text: 'line one\n',
      offset: 0,
      nextOffset: 9,
      totalBytes: 20,
      eof: true,
    });

    render(<JobNoticeCard jobId="job_1" />);

    // It opens on the anchored round, then hops to the newest one.
    await waitFor(() => expect(fetchBotJob).toHaveBeenCalledWith('job_2'));
    expect(await screen.findByText('deploy the shop · rerun round 2')).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: /rerun round 2/ }));
    expect(await screen.findByText('Rounds')).toBeInTheDocument();
  });

  it('opens into the job row and the first output page', async () => {
    fetchBotJobOutput.mockResolvedValue({
      enabled: true,
      text: 'line one\n',
      offset: 0,
      nextOffset: 9,
      totalBytes: 20,
      eof: false,
    });
    render(<JobNoticeCard jobId="job_1" />);

    fireEvent.click(screen.getByRole('button', { name: /job_1/ }));

    await waitFor(() => expect(screen.getAllByText('Done').length).toBeGreaterThan(0));
    expect(fetchBotJob).toHaveBeenCalledWith('job_1');
    expect(fetchBotJobOutput).toHaveBeenCalledWith('job_1', { offset: 0, limit: 4000 });
    expect(screen.getByText('win · exec')).toBeInTheDocument();
    // What the job was actually asked to do, not just its verdict.
    expect(screen.getByText('do the thing')).toBeInTheDocument();
    expect(screen.getByText('powershell -File thing.ps1')).toBeInTheDocument();
    expect(screen.getAllByText('E:/Code').length).toBeGreaterThan(0);
    // The output page is a second request, so it can land after the row.
    await waitFor(() => expect(screen.getByText(/line one/)).toBeInTheDocument());
  });

  it('appends the next page instead of replacing what is shown', async () => {
    fetchBotJobOutput
      .mockResolvedValueOnce({
        enabled: true,
        text: 'line one\n',
        offset: 0,
        nextOffset: 9,
        totalBytes: 20,
        eof: false,
      })
      .mockResolvedValueOnce({
        enabled: true,
        text: 'line two\n',
        offset: 9,
        nextOffset: 18,
        totalBytes: 20,
        eof: true,
      });
    render(<JobNoticeCard jobId="job_1" />);

    fireEvent.click(screen.getByRole('button', { name: /job_1/ }));
    await waitFor(() => expect(screen.getByText(/line one/)).toBeInTheDocument());
    fireEvent.click(screen.getByRole('button', { name: 'Load more' }));

    await waitFor(() => expect(screen.getByText(/line two/)).toBeInTheDocument());
    expect(fetchBotJobOutput).toHaveBeenLastCalledWith('job_1', { offset: 9, limit: 4000 });
    // The first page is still there: the log grows, it does not page over.
    expect(screen.getByText(/line one/)).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Load more' })).toBeNull();
  });

  it('falls back to the notice wording when the job row is gone', async () => {
    fetchBotJob.mockRejectedValue(new Error('HTTP 404'));
    render(<JobNoticeCard jobId="job_old" fallbackText="[system] job finished" />);

    fireEvent.click(screen.getByRole('button', { name: /job_old/ }));

    await waitFor(() =>
      expect(screen.getByText(/This job's details could not be read/)).toBeInTheDocument(),
    );
    expect(screen.getByText('HTTP 404')).toBeInTheDocument();
    expect(screen.getByText('[system] job finished')).toBeInTheDocument();
  });
});
