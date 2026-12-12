import { beforeAll, describe, expect, it } from 'vitest';
import { render, screen, fireEvent } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter, useLocation } from 'react-router-dom';
import i18n from '../../i18n/config';
import type { ActivityEntry, ChatActivity } from '../../state/chat-stream-store';
import ActivityTrace, { TraceSummaryLine } from './ActivityTrace';

beforeAll(async () => {
  // Pin the language: the assertion strings are the English resources, and the
  // config otherwise picks the language from jsdom's navigator.
  await i18n.changeLanguage('en');
});

function activity(over: Partial<ChatActivity> = {}): ChatActivity {
  return {
    phase: 'reasoning',
    round: 1,
    since: Date.now(),
    turnStartedAt: Date.now(),
    entries: [],
    ...over,
  };
}

function tool(status: 'running' | 'success'): ActivityEntry {
  return {
    kind: 'tool',
    tool: {
      call: { id: 't1', name: 'bash', arguments: { command: 'ls -la' }, status },
      startedAt: Date.now(),
    },
  };
}

function renderTrace(activityProp: ChatActivity, defaultExpanded?: boolean) {
  return render(
    <MemoryRouter>
      <ActivityTrace activity={activityProp} defaultExpanded={defaultExpanded} />
    </MemoryRouter>,
  );
}

describe('ActivityTrace', () => {
  it('names the running tool in the header and shows its row in the body', () => {
    renderTrace(activity({ phase: 'tool', entries: [tool('running')] }));

    const header = screen.getByRole('button', { expanded: true });
    expect(header).toHaveTextContent('Running');
    expect(header).toHaveTextContent('bash');
    // The label appears twice: once in the header headline, once in the row.
    expect(screen.getAllByText('ls -la')).toHaveLength(2);
  });

  it('starts folded when asked, keeping the headline and hiding the body', async () => {
    renderTrace(activity({ phase: 'tool', entries: [tool('running')] }), false);

    const header = screen.getByRole('button', { expanded: false });
    // The headline survives the fold: the strip is the answer to "what is it
    // doing?" in both states.
    expect(header).toHaveTextContent('bash');
    expect(screen.getAllByText('ls -la')).toHaveLength(1);

    await userEvent.click(header);
    expect(screen.getByRole('button', { expanded: true })).toBeInTheDocument();
    expect(screen.getAllByText('ls -la')).toHaveLength(2);
  });

  it('renders a reasoning run with its text', () => {
    renderTrace(
      activity({
        phase: 'reasoning',
        entries: [
          {
            kind: 'reasoning',
            startedAt: Date.now() - 2_000,
            lastAt: Date.now(),
            text: 'weighing options',
          },
        ],
      }),
    );

    expect(screen.getByText('Thought process')).toBeInTheDocument();
    expect(screen.getByText('weighing options')).toBeInTheDocument();
  });

  it('spells out a judge phase that has no row yet', () => {
    renderTrace(activity({ phase: 'judging', judgePoint: 'tool.risk' }));

    // One in the header (the current step), one in the body (the running line).
    expect(screen.getAllByText('Judge · tool.risk')).toHaveLength(2);
  });

  it('renders only the tail of a long reasoning run', () => {
    const text = `${'a'.repeat(5_000)}THE-END`;
    renderTrace(
      activity({
        phase: 'reasoning',
        entries: [{ kind: 'reasoning', startedAt: Date.now(), lastAt: Date.now(), text }],
      }),
    );

    const tail = screen.getByText(/THE-END/);
    // '…' + the last REASONING_TAIL_CHARS (4000) characters: the beginning is
    // dropped, not merely visually clipped.
    expect(tail.textContent).toHaveLength(4_001);
    expect(tail.textContent?.startsWith('…')).toBe(true);
  });

  it('shows a skill activation as a timeline step', () => {
    renderTrace(activity({ entries: [{ kind: 'skill', name: 'deploy', startedAt: Date.now() }] }));

    // Once in the header (newest step) and once in the timeline.
    expect(screen.getAllByText('deploy')).toHaveLength(2);
  });

  it('tells the user the turn is paused while a card awaits an answer', () => {
    renderTrace(activity({ phase: 'awaiting_user' }));

    expect(screen.getByText(/Waiting for you/)).toBeInTheDocument();
    expect(screen.getByText('Paused until you answer the card above')).toBeInTheDocument();
  });
});

describe('TraceSummaryLine', () => {
  function LocationProbe() {
    const location = useLocation();
    return <span data-testid="location">{location.pathname + location.search}</span>;
  }

  it('names a tool step whose call never landed instead of a bare “missing”', () => {
    // The call can be absent from the row (a dropped tool-only round, a row
    // written by an older build). The step still knows which tool ran, so the
    // timeline should say so rather than only that details are gone.
    render(
      <MemoryRouter>
        <TraceSummaryLine
          trace={{
            reasoningMs: 0,
            toolCount: 1,
            judgeCount: 0,
            steps: [{ type: 'tool', id: 'tc1', name: 'worker_exec' }],
          }}
        />
      </MemoryRouter>,
    );

    fireEvent.click(screen.getByRole('button', { expanded: false }));
    expect(screen.getByText(/worker_exec/)).toBeInTheDocument();
  });

  it('opens the ledger for a settled judge step', async () => {
    render(
      <MemoryRouter>
        <TraceSummaryLine
          trace={{
            reasoningMs: 0,
            toolCount: 0,
            judgeCount: 1,
            steps: [{ type: 'judge', id: 'tool.risk' }],
          }}
          sessionId="s 1"
        />
        <LocationProbe />
      </MemoryRouter>,
    );

    await userEvent.click(screen.getByRole('button', { expanded: false }));
    await userEvent.click(screen.getByRole('button', { name: /tool\.risk/ }));

    expect(screen.getByTestId('location')).toHaveTextContent('/dashboard?session=s%201');
  });
});
