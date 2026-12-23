import { beforeAll, describe, expect, it } from 'vitest';
import { render, screen } from '@testing-library/react';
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

  it('renders a voice bar above the text for historical voice messages', () => {
    const { container } = render(
      <MessageBubble
        message={msg({
          id: 'u-voice',
          role: 'user',
          content: '你好',
          voiceAudio: {
            url: '/api/voice/audio?sessionId=s1&turnId=t1&role=user',
            role: 'user',
            durationMs: 2500,
            sampleRate: 16000,
          },
        })}
      />,
    );
    const bar = container.querySelector('.voice-message-bar');
    expect(bar).not.toBeNull();
    expect(bar).toHaveAttribute('data-role', 'user');
    // The bar sits immediately above the user's text inside the bubble.
    expect(bar?.parentElement?.nextElementSibling?.textContent).toContain('你好');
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

  it('renders nothing for a background-job notice: the task card is the record', () => {
    const { container } = render(<MessageBubble message={withGuard('job_result')} />);
    // Neither a warning nor a second summary - the card at the dispatch point
    // already shows the verdict, the clock and the log.
    expect(
      screen.queryByText('A background job settled; the model was woken to answer'),
    ).toBeNull();
    expect(container.querySelector('.text-amber-800')).toBeNull();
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
});
