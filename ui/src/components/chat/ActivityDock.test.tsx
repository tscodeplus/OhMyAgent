/**
 * `ActivityDock`'s L0 task strip: one row per running worker job, fed by the
 * same `bots.job.updated` store the board uses, capped at five with a `+N` fold.
 */

import { afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { fireEvent, render, screen } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import i18n from '../../i18n/config';
import ActivityDock from './ActivityDock';
import { clearBotJobEvents, recordBotJobEvent } from '../../state/bot-progress';
import type { BotJobEvent } from '../../types/bots';

beforeAll(async () => {
  await i18n.changeLanguage('en');
});

beforeEach(() => clearBotJobEvents());
afterEach(() => clearBotJobEvents());

function event(overrides: Partial<BotJobEvent> & { jobId: string }): BotJobEvent {
  return {
    phase: 'progress',
    text: '',
    timestamp: Date.now(),
    status: 'running',
    elapsedMs: 0,
    title: `task ${overrides.jobId}`,
    ...overrides,
  };
}

function renderDock(chatId?: string) {
  return render(
    <MemoryRouter>
      <ActivityDock chatId={chatId} />
    </MemoryRouter>,
  );
}

describe('ActivityDock task strip', () => {
  it('lists running tasks newest first, capped at five plus a +N row', () => {
    for (let i = 0; i < 7; i += 1) {
      recordBotJobEvent(
        event({
          jobId: `job_${i}`,
          title: `task ${i}`,
          elapsedMs: i * 1_000,
          stage: `stage ${i}`,
        }),
      );
    }

    renderDock();

    expect(screen.getByText('Running tasks')).toBeInTheDocument();
    expect(screen.getByText('7')).toBeInTheDocument();
    // Newest activity first, five rows: 6 5 4 3 2.
    for (const i of [6, 5, 4, 3, 2]) expect(screen.getByText(`task ${i}`)).toBeInTheDocument();
    for (const i of [1, 0]) expect(screen.queryByText(`task ${i}`)).toBeNull();
    expect(screen.getByText('+2 more')).toBeInTheDocument();

    const link = screen.getByRole('link', { name: /task 6/ });
    expect(link).toHaveAttribute('href', '/bots/jobs/job_6');
  });

  it('folds its rows away while keeping the header', () => {
    recordBotJobEvent(event({ jobId: 'job_1', title: 'task one' }));
    renderDock();

    fireEvent.click(screen.getByRole('button', { name: /Running tasks/ }));

    expect(screen.getByText('Running tasks')).toBeInTheDocument();
    expect(screen.queryByText('task one')).toBeNull();
  });

  it('drops a job once its final frame arrives', () => {
    recordBotJobEvent(
      event({ jobId: 'job_done', title: 'done', phase: 'final', status: 'success' }),
    );
    renderDock();

    expect(screen.queryByText('Running tasks')).toBeNull();
    expect(screen.queryByText('done')).toBeNull();
  });

  it('shows only the tasks dispatched from this conversation', () => {
    recordBotJobEvent(event({ jobId: 'job_here', title: 'mine', chatId: 'webui:p1' }));
    recordBotJobEvent(event({ jobId: 'job_there', title: 'theirs', chatId: 'webui:p2' }));

    renderDock('webui:p1');

    expect(screen.getByText('mine')).toBeInTheDocument();
    expect(screen.queryByText('theirs')).toBeNull();
  });

  it('keeps a task whose frame carries no chat id (older gateway)', () => {
    recordBotJobEvent(event({ jobId: 'job_legacy', title: 'legacy' }));

    renderDock('webui:p1');

    expect(screen.getByText('legacy')).toBeInTheDocument();
  });
});
