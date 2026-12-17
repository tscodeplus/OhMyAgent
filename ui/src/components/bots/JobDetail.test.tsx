/**
 * `RoundsTimeline`: the family of one task, as the detail page shows it.
 */

import { beforeAll, describe, expect, it } from 'vitest';
import { render, screen } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import i18n from '../../i18n/config';
import { RoundsTimeline } from './JobDetail';
import type { BotJobSummary } from '../../types/bots';

beforeAll(async () => {
  await i18n.changeLanguage('en');
});

function round(over: Partial<BotJobSummary> & { id: string; round: number }): BotJobSummary {
  return {
    botId: 'dev',
    workerId: 'win',
    harness: 'exec',
    cwd: 'E:/Code',
    status: 'success',
    startedAt: 1_000,
    endedAt: 2_000,
    exitCode: 0,
    sessionRef: null,
    channel: 'webui',
    chatId: 'c1',
    requestedBy: 'u1',
    needsApproval: false,
    progressLine: null,
    rejection: null,
    outputBytes: 0,
    title: `task ${over.round}`,
    rootJobId: 'job_1',
    stageHistory: [],
    timeoutMs: null,
    ...over,
  };
}

describe('RoundsTimeline', () => {
  it('lists the rounds oldest first and marks the one on screen', () => {
    render(
      <MemoryRouter>
        <RoundsTimeline
          rounds={[
            round({ id: 'job_3', round: 3 }),
            round({ id: 'job_1', round: 1 }),
            round({ id: 'job_2', round: 2 }),
          ]}
          currentId="job_2"
          now={5_000}
        />
      </MemoryRouter>,
    );

    const links = screen.getAllByRole('link');
    // The chain reads forward: round 1 → round 2 → round 3.
    expect(links.map((link) => link.getAttribute('href'))).toEqual([
      '/bots/jobs/job_1',
      '/bots/jobs/job_2',
      '/bots/jobs/job_3',
    ]);
    expect(links[1]).toHaveAttribute('aria-current', 'page');
    expect(links[0]).not.toHaveAttribute('aria-current');
  });

  it('renders nothing for a task with a single round', () => {
    const { container } = render(
      <MemoryRouter>
        <RoundsTimeline rounds={[round({ id: 'job_1', round: 1 })]} currentId="job_1" now={5_000} />
      </MemoryRouter>,
    );
    expect(container.textContent).toBe('');
  });
});
