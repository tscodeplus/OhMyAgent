/**
 * Claiming a chat from a row menu (§16.6 ①).
 *
 * What the three menus delegate here is the part that must not drift: the
 * `(channel, chatId)` the API is called with, and the fact that a successful
 * claim re-reads the shared bot overview — `/bots` lists each bot's entry points,
 * so the cached overview is stale the moment a binding is added.
 */

import { describe, expect, it, vi, beforeEach } from 'vitest';
import { renderHook, waitFor } from '@testing-library/react';
import type { ReactNode } from 'react';
import '../../i18n/config';
import { ToastProvider } from '../ui/Toast';
import { useClaimBot } from './useClaimBot';

const bindBotChat = vi.fn();
const fetchBots = vi.fn();

vi.mock('../../utils/api', () => ({
  bindBotChat: (...args: unknown[]) => bindBotChat(...args),
  fetchBots: (...args: unknown[]) => fetchBots(...args),
}));

const wrapper = ({ children }: { children: ReactNode }) => (
  <ToastProvider>{children}</ToastProvider>
);

const botsPayload = { enabled: true, configured: true, bots: [] };

describe('useClaimBot', () => {
  beforeEach(() => {
    bindBotChat.mockReset();
    fetchBots.mockReset();
    fetchBots.mockResolvedValue(botsPayload);
  });

  it('binds the resolved channel + chat id and refreshes the bot overview', async () => {
    bindBotChat.mockResolvedValue({ ok: true });
    const { result } = renderHook(() => useClaimBot(), { wrapper });

    await expect(result.current('dev', { channel: 'webui', chatId: 'webui:proj-1' })).resolves.toBe(
      true,
    );

    expect(bindBotChat).toHaveBeenCalledWith('dev', 'webui', 'webui:proj-1');
    // The forced read is what makes /bots show the new entry point immediately.
    await waitFor(() => expect(fetchBots).toHaveBeenCalled());
  });

  it('reports a failed bind and leaves the overview alone', async () => {
    bindBotChat.mockRejectedValue(new Error('nope'));
    const { result } = renderHook(() => useClaimBot(), { wrapper });

    await expect(result.current('dev', { channel: 'feishu', chatId: 'oc_1' })).resolves.toBe(false);
    expect(fetchBots).not.toHaveBeenCalled();
  });
});
