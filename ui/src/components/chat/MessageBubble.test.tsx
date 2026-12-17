import { beforeAll, describe, expect, it } from 'vitest';
import { render, screen } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import i18n from '../../i18n/config';
import type { Message } from '../../types/session';
import MessageBubble from './MessageBubble';

beforeAll(async () => {
  await i18n.changeLanguage('en');
});

function msg(over: Partial<Message> & { id: string }): Message {
  return {
    session_id: 's1',
    role: 'assistant',
    content: '',
    created_at: 1_000,
    ...over,
  } as Message;
}

describe('MessageBubble', () => {
  it('renders a user message', () => {
    render(<MessageBubble message={msg({ id: 'u1', role: 'user', content: 'hello there' })} />);
    expect(screen.getByText('hello there')).toBeInTheDocument();
  });

  it('renders assistant markdown rather than the raw source', () => {
    render(<MessageBubble message={msg({ id: 'a1', content: 'a **bold** claim' })} />);
    // The emphasis became an element: the literal delimiters are gone.
    expect(screen.getByText('bold').tagName).toBe('STRONG');
    expect(screen.queryByText(/\*\*bold\*\*/)).not.toBeInTheDocument();
  });

  it('turns a plan block into a labelled blockquote when the turn is not folded', () => {
    render(
      <MessageBubble
        message={msg({
          id: 'a2',
          content: '<plan>### Subtask Decomposition\n- step one</plan>\nAfter the plan.',
        })}
      />,
    );

    // The unknown <plan> tag is converted, not shown literally.
    expect(screen.queryByText(/<\/?plan>/)).not.toBeInTheDocument();
    expect(screen.getByText(/Task Plan/)).toBeInTheDocument();
    expect(screen.getByText('step one')).toBeInTheDocument();
    expect(screen.getByText(/After the plan/)).toBeInTheDocument();
  });

  it('keeps a plan visible when its closing tag has not arrived', () => {
    render(<MessageBubble message={msg({ id: 'a3', content: 'before <plan>- step two' })} />);

    expect(screen.queryByText(/<plan>/)).not.toBeInTheDocument();
    expect(screen.getByText('step two')).toBeInTheDocument();
  });
});

describe('guard notices', () => {
  const withGuard = (kind: string): Message =>
    msg({
      id: `g-${kind}`,
      content: 'answered',
      segments: [
        { type: 'guard', kind, text: '[system] something happened' },
        { type: 'text', content: 'answered' },
      ],
    } as Partial<Message> & { id: string });

  it('renders a background-job notice as information, not as a warning', () => {
    const { container } = render(<MessageBubble message={withGuard('job_result')} />);
    const note = screen.getByText('A background job settled; the model was woken to answer');

    // A finished job is the system working: no amber "went wrong" palette.
    expect(note.parentElement?.className).toContain('text-neutral-600');
    expect(note.parentElement?.className).not.toContain('amber');
    expect(container.querySelector('.text-amber-800')).toBeNull();
  });

  it('shows how long the job took when the row carries the wall clock', () => {
    render(
      <MessageBubble
        message={msg({
          id: 'g-done',
          content: 'answered',
          segments: [
            { type: 'guard', kind: 'job_result', text: '[system] job finished', elapsedMs: 89_000 },
            { type: 'text', content: 'answered' },
          ],
        } as Partial<Message> & { id: string })}
      />,
    );

    // "89s" makes the operator do the division; minutes first is the shape they
    // read at a glance.
    expect(screen.getByText('Background job finished in 1m 29s')).toBeInTheDocument();
  });

  it('keeps the tool-cycle guards in the warning palette', () => {
    render(<MessageBubble message={withGuard('budget_warning')} />);
    const note = screen.getByText('Tool budget nearly used up — the model was told to wrap up');
    expect(note.parentElement?.className).toContain('amber');
  });
});

describe('task anchors', () => {
  it('renders the task card right after its tool call, not at the end', () => {
    const { container } = render(
      <MessageBubble
        message={msg({
          id: 'a-task',
          content: '',
          segments: [
            { type: 'text', content: 'before' },
            {
              type: 'tool_call',
              toolCall: { id: 'tc1', name: 'worker_run', arguments: {}, status: 'success' },
            },
            { type: 'text', content: 'after' },
          ],
          tasks: [{ jobId: 'job_1', title: 'deploy the shop', toolCallId: 'tc1' }],
        })}
      />,
    );

    // The title comes from the anchor, so the card is named before any fetch.
    const text = container.textContent ?? '';
    const anchorAt = text.indexOf('deploy the shop');
    expect(anchorAt).toBeGreaterThan(text.indexOf('before'));
    expect(anchorAt).toBeLessThan(text.indexOf('after'));
  });

  it('shows a dispatch card before the job id is known', () => {
    render(
      <MessageBubble
        message={msg({
          id: 'a-pending',
          content: '',
          segments: [{ type: 'task', toolCallId: 'tc1', title: 'deploy the shop' }],
        })}
      />,
    );

    expect(screen.getByText('deploy the shop')).toBeInTheDocument();
    expect(screen.getAllByText('Dispatching…').length).toBeGreaterThan(0);
  });

  it('renders a live task segment as a card between the text around it', () => {
    const { container } = render(
      <MessageBubble
        message={msg({
          id: 'a-task-seg',
          content: '',
          segments: [
            { type: 'text', content: 'before' },
            { type: 'task', jobId: 'job_live', title: 'deploy the shop' },
            { type: 'text', content: 'after' },
          ],
        })}
      />,
    );

    const text = container.textContent ?? '';
    const at = text.indexOf('deploy the shop');
    expect(at).toBeGreaterThan(text.indexOf('before'));
    expect(at).toBeLessThan(text.indexOf('after'));
  });

  it('falls back to the end when the call is not a segment (folded turn)', () => {
    const { container } = render(
      <MessageBubble
        message={msg({
          id: 'a-task-folded',
          content: 'answer',
          trace: { reasoningMs: 0, toolCount: 1 },
          tool_calls: [{ id: 'tc1', name: 'worker_run', arguments: {}, status: 'success' }],
          tasks: [{ jobId: 'job_1', title: 'deploy the shop', toolCallId: 'tc1' }],
        })}
      />,
    );

    expect(container.textContent).toContain('deploy the shop');
  });

  it('converges a job_result guard into a one-line reference to the task', () => {
    render(
      <MemoryRouter>
        <MessageBubble
          message={msg({
            id: 'g-ref',
            content: 'answered',
            segments: [
              {
                type: 'guard',
                kind: 'job_result',
                text: '[system] job finished',
                id: 'job_9',
                elapsedMs: 89_000,
                status: 'success',
              },
              { type: 'text', content: 'answered' },
            ],
          })}
        />
      </MemoryRouter>,
    );

    const link = screen.getByRole('link', { name: /Open task/ });
    expect(link).toHaveAttribute('href', '/bots/jobs/job_9');
    // Status word, wall clock and the job id survive a reload with no request.
    expect(link.textContent).toContain('Done');
    expect(link.textContent).toContain('1m 29s');
    expect(link.textContent).toContain('job_9');
    // A reference, not a second task card: nothing to expand here.
    expect(screen.queryByRole('button', { name: /job_9/ })).toBeNull();
  });

  it('names the task from the persisted guard title instead of its id', () => {
    render(
      <MemoryRouter>
        <MessageBubble
          message={msg({
            id: 'g-title',
            content: 'answered',
            segments: [
              {
                type: 'guard',
                kind: 'job_result',
                text: '[system] job finished',
                id: 'job_9',
                title: 'deploy the shop',
                elapsedMs: 1_000,
              },
              { type: 'text', content: 'answered' },
            ],
          })}
        />
      </MemoryRouter>,
    );

    const link = screen.getByRole('link', { name: /Open task/ });
    expect(link.textContent).toContain('deploy the shop');
    expect(link.textContent).not.toContain('job_9');
  });

  it('drops the wake reference when the same row already anchors the task', () => {
    render(
      <MemoryRouter>
        <MessageBubble
          message={msg({
            id: 'g-dup',
            content: 'answered',
            segments: [
              { type: 'guard', kind: 'job_result', text: '[system] job finished', id: 'job_1' },
              { type: 'text', content: 'answered' },
            ],
            tasks: [{ jobId: 'job_1', title: 'deploy the shop' }],
          })}
        />
      </MemoryRouter>,
    );

    // The anchor card is the record; the reference would be the same task twice.
    expect(screen.queryByRole('link', { name: /Open task/ })).toBeNull();
    expect(screen.getByText('deploy the shop')).toBeInTheDocument();
  });
});
