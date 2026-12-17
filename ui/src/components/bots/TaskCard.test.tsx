/**
 * `TaskCard`'s shared promises: the title falls back to the job id, the status is
 * localized rather than echoed, and the stage timeline is behind its own toggle.
 */

import { beforeAll, describe, expect, it } from 'vitest';
import { fireEvent, render, screen } from '@testing-library/react';
import i18n from '../../i18n/config';
import TaskCard, { StageTimeline } from './TaskCard';

beforeAll(async () => {
  await i18n.changeLanguage('en');
});

describe('TaskCard', () => {
  it('shows the title, and falls back to the job id when a row has none', () => {
    const { rerender } = render(<TaskCard title="fix the build" jobId="job_1" />);
    expect(screen.getByText('fix the build')).toBeInTheDocument();
    // The id stays visible as the chip even when a title exists.
    expect(screen.getByText('job_1')).toBeInTheDocument();

    rerender(<TaskCard title={null} jobId="job_1" />);
    // Title line + id chip both read the id now.
    expect(screen.getAllByText('job_1')).toHaveLength(2);
  });

  it('localizes the status word and shows the elapsed time', () => {
    render(<TaskCard jobId="job_1" status="running" elapsedMs={89_000} />);
    expect(screen.getByText('Running')).toBeInTheDocument();
    expect(screen.getByText('1m 29s')).toBeInTheDocument();
  });

  it('draws an elapsed/budget bar only when a budget is known', () => {
    const { rerender } = render(<TaskCard jobId="job_1" elapsedMs={300_000} budgetMs={600_000} />);

    const bar = screen.getByRole('progressbar');
    expect(bar).toHaveAttribute('aria-valuenow', '300000');
    expect(bar).toHaveAttribute('aria-valuemax', '600000');
    expect(screen.getByText('5m 00s / limit 10m 00s')).toBeInTheDocument();
    expect(screen.getByText('5m 00s left')).toBeInTheDocument();

    // No budget: elapsed only. A percentage is never recovered from the log.
    rerender(<TaskCard jobId="job_1" elapsedMs={300_000} />);
    expect(screen.queryByRole('progressbar')).toBeNull();
    expect(screen.getByText('5m 00s')).toBeInTheDocument();
  });

  it('says how far over the budget a job is once it passed it', () => {
    render(<TaskCard jobId="job_1" elapsedMs={1_010_000} budgetMs={1_000_000} />);
    expect(screen.getByText('10s over')).toBeInTheDocument();
    // Clamped, never wider than the track.
    expect(screen.getByRole('progressbar')).toHaveAttribute('aria-valuenow', '1000000');
  });

  it('hides the silence hint once the job is settled', () => {
    const { rerender } = render(<TaskCard jobId="job_1" status="running" silenceMs={40_000} />);
    expect(screen.getByText('No new output for 40s')).toBeInTheDocument();

    rerender(<TaskCard jobId="job_1" status="success" silenceMs={40_000} />);
    // A finished job cannot be quiet: the same number would read as a stall.
    expect(screen.queryByText('No new output for 40s')).toBeNull();
  });

  it('spins next to the stage count while the job is still running', () => {
    const { container, rerender } = render(
      <TaskCard
        jobId="job_1"
        status="running"
        stageHistory={[{ stage: 'tool:bash', startedAt: 0 }]}
      />,
    );
    // An SVG: its class is an attribute, not the element's `className`.
    const spinner = container.querySelector('.animate-spin')!;
    expect(spinner.getAttribute('class')).toContain('text-blue-500');

    rerender(
      <TaskCard
        jobId="job_1"
        status="success"
        stageHistory={[{ stage: 'tool:bash', startedAt: 0, endedAt: 5_000 }]}
      />,
    );
    // Settled: the timeline is final, nothing to spin for.
    expect(container.querySelector('.animate-spin')).toBeNull();
  });

  it('escalates the silence hint once a minute passes', () => {
    const { rerender } = render(
      <TaskCard jobId="job_1" status="running" silenceMs={15_000} outputChars={100} />,
    );
    expect(screen.getByText(/No new output/).parentElement?.className).toContain(
      'text-neutral-400',
    );

    rerender(<TaskCard jobId="job_1" status="running" silenceMs={70_000} outputChars={100} />);
    expect(screen.getByText(/No new output/).parentElement?.className).toContain('text-amber-600');

    // A minute of silence with nothing ever printed: the one shape that may
    // really be stuck. It stays a hint - amber, never an automatic kill.
    rerender(<TaskCard jobId="job_1" status="running" silenceMs={70_000} />);
    expect(screen.getByText(/Possibly stuck/)).toBeInTheDocument();
  });

  it('keeps a short silence to itself', () => {
    // A live frame carries silenceMs on every tick; under the threshold it is
    // noise, not a hint.
    render(<TaskCard jobId="job_1" status="running" silenceMs={2_000} />);
    expect(screen.queryByText(/No new output/)).toBeNull();
  });

  it('keeps the stage timeline collapsed until asked, then lists its segments', () => {
    render(
      <TaskCard
        jobId="job_1"
        stage="tool:bash"
        round={2}
        silenceMs={15_000}
        stageHistory={[
          { stage: 'thinking', startedAt: 0, endedAt: 10_000 },
          { stage: 'tool:bash', startedAt: 10_000 },
        ]}
      />,
    );

    expect(screen.getByText('tool:bash')).toBeInTheDocument();
    expect(screen.getByText('Round 2')).toBeInTheDocument();
    expect(screen.getByText('No new output for 15s')).toBeInTheDocument();
    // Only the current stage is visible; the timeline is one click away.
    expect(screen.queryByText('thinking')).toBeNull();

    fireEvent.click(screen.getByRole('button', { name: /Stages/ }));

    expect(screen.getByText('thinking')).toBeInTheDocument();
    // A closed segment shows its duration, an open one says it is still running.
    expect(screen.getByText('10s')).toBeInTheDocument();
    expect(screen.getByText('running')).toBeInTheDocument();
  });

  it('exposes the timeline on its own for the detail page', () => {
    render(<StageTimeline segments={[{ stage: 'review', startedAt: 0, endedAt: 5_000 }]} />);
    expect(screen.getByText('review')).toBeInTheDocument();
    expect(screen.getByText('5s')).toBeInTheDocument();
  });
});
