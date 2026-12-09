import { beforeAll, describe, expect, it } from 'vitest';
import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router-dom';
import i18n from '../../i18n/config';
import type { ActivityEntry, ChatActivity } from '../../state/chat-stream-store';
import ActivityTrace from './ActivityTrace';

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

  it('tells the user the turn is paused while a card awaits an answer', () => {
    renderTrace(activity({ phase: 'awaiting_user' }));

    expect(screen.getByText(/Waiting for you/)).toBeInTheDocument();
    expect(screen.getByText('Paused until you answer the card above')).toBeInTheDocument();
  });
});
