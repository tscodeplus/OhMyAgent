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
