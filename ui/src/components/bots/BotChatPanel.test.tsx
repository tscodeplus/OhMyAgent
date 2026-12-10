/**
 * `BotChatPanel`'s two honest outcomes, and its one error surface (§16.3).
 *
 * The panel shows the newest IM transcript of the bot's primary binding. A failed
 * read used to render the loading spinner forever (the failure branch sat below the
 * `chat === undefined` branch, and an error leaves `chat` undefined), which is why
 * the first case here asserts the error text instead of a spinner.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import '../../i18n/config';
import BotChatPanel from './BotChatPanel';

const { fetchBotChat } = vi.hoisted(() => ({ fetchBotChat: vi.fn() }));

vi.mock('../../utils/api', () => ({
  fetchBotChat,
  fetchInboxSession: vi.fn(async () => ({ messages: [], hasMore: false })),
}));

function renderPanel() {
  return render(
    <MemoryRouter>
      <BotChatPanel botId="dev" />
    </MemoryRouter>,
  );
}

describe('BotChatPanel', () => {
  beforeEach(() => {
    fetchBotChat.mockReset();
  });

  afterEach(() => {
    vi.clearAllMocks();
  });

  it('shows the failure state instead of a spinner when the read fails', async () => {
    fetchBotChat.mockRejectedValueOnce(new Error('gateway said no'));
    renderPanel();

    await waitFor(() =>
      expect(screen.getByText(/读取会话失败|Could not read the conversation/u)).toBeInTheDocument(),
    );
    expect(document.querySelector('.animate-spin')).toBeNull();
  });

  it('says so when the bot has no IM transcript to show', async () => {
    fetchBotChat.mockResolvedValueOnce({ enabled: true, chat: null });
    renderPanel();

    await waitFor(() =>
      expect(screen.getByText(/只在 WebUI|only answers in WebUI/u)).toBeInTheDocument(),
    );
  });
});
