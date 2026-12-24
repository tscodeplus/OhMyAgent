import { beforeEach, describe, expect, it, vi } from 'vitest';
import { render, waitFor } from '@testing-library/react';

const mocks = vi.hoisted(() => ({
  send: vi.fn(),
  apiRequest: vi.fn(),
}));

vi.mock('react-i18next', async (importOriginal) => {
  const actual = await importOriginal<typeof import('react-i18next')>();
  return {
    ...actual,
    useTranslation: () => ({ t: (key: string) => key }),
  };
});
vi.mock('react-router-dom', () => ({
  useLocation: () => ({ state: { initialMessage: 'hello from voice' } }),
}));
vi.mock('../../utils/api', () => ({
  apiRequest: mocks.apiRequest,
  getToken: () => 'test-token',
}));
vi.mock('../../contexts/SettingsContext', () => ({
  useSettings: () => ({ openSettings: vi.fn() }),
}));
vi.mock('../../utils/useMediaQuery', () => ({ useMediaQuery: () => false }));
vi.mock('../../state/chat-stream-store', () => ({
  chatStreamStore: { send: mocks.send },
}));
vi.mock('../../state/useChatStream', () => ({ useChatSending: () => false }));
vi.mock('../../state/bot-progress', () => ({ useRunningTasks: () => [] }));
vi.mock('../voice/VoiceCallButton', () => ({ default: () => null }));
vi.mock('../voice/VoiceCallSurface', () => ({ VoiceCallSurfaceHost: () => null }));
vi.mock('../voice/VoiceCallProvider', () => ({
  useVoiceCallUi: () => ({ enabled: false, surfaceVisible: false }),
}));

import ChatInput from './ChatInput';

beforeEach(() => {
  localStorage.clear();
  mocks.send.mockReset();
  mocks.apiRequest.mockReset();
  mocks.apiRequest.mockResolvedValue({});
});

describe('ChatInput navigation-state handoff', () => {
  it('auto-sends the initial message and clears only router user state, preserving key/idx', async () => {
    window.history.replaceState(
      { usr: { initialMessage: 'hello from voice' }, key: 'router-key', idx: 4 },
      '',
    );
    const replaceSpy = vi.spyOn(window.history, 'replaceState');
    try {
      render(<ChatInput projectId="p1" sessionId="s1" centered />);
      await waitFor(() => expect(mocks.send).toHaveBeenCalledTimes(1));
      expect(mocks.send.mock.calls[0]!.slice(0, 2)).toEqual(['s1', 'p1']);
      expect(mocks.send.mock.calls[0]![2]).toMatchObject({
        content: 'hello from voice',
      });

      await waitFor(() => expect(replaceSpy).toHaveBeenCalled());
      expect(replaceSpy.mock.calls.at(-1)?.[0]).toEqual({
        usr: null,
        key: 'router-key',
        idx: 4,
      });
    } finally {
      replaceSpy.mockRestore();
      window.history.replaceState(null, '');
    }
  });
});
