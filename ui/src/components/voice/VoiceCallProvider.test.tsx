import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import VoiceCallButton from './VoiceCallButton';
import { VoiceCallProvider, useVoiceCallUi } from './VoiceCallProvider';

const mocks = vi.hoisted(() => ({
  controller: {
    status: 'idle' as 'idle' | 'starting' | 'active',
    voiceState: null as string | null,
    muted: false,
    caption: '',
    asrPartial: '',
    asrFinal: '',
    error: null as { code: string; message?: string; recoverable: boolean } | null,
    start: vi.fn(() => Promise.resolve()),
    hangup: vi.fn(),
    toggleMute: vi.fn(),
    sendText: vi.fn(() => false),
    dismissError: vi.fn(),
  },
  apiRequestShared: vi.fn(),
}));

vi.mock('../../utils/api', () => ({ apiRequestShared: mocks.apiRequestShared }));
vi.mock('../../lib/voice/useVoiceSession', () => ({
  useVoiceSession: () => mocks.controller,
}));

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string) =>
      ({
        'voice.start': 'Voice call',
        'voice.returnToCall': 'Return to call',
      })[key] ?? key,
  }),
}));

function Harness() {
  const ui = useVoiceCallUi();
  return (
    <div>
      <VoiceCallButton />
      <span data-testid="surface">{String(ui.surfaceVisible)}</span>
      <button type="button" onClick={ui.backToChat}>
        back
      </button>
      <button type="button" onClick={ui.hangUp}>
        hang
      </button>
    </div>
  );
}

beforeEach(() => {
  mocks.controller.status = 'idle';
  mocks.controller.start.mockClear();
  mocks.controller.hangup.mockClear();
  mocks.apiRequestShared.mockReset();
  mocks.apiRequestShared.mockResolvedValue({ enabled: true });
});

afterEach(() => {
  vi.clearAllMocks();
});

describe('VoiceCallProvider', () => {
  it('reopens an active call surface from the corner button and switches back to chat', async () => {
    mocks.controller.status = 'active';
    mocks.controller.voiceState = 'listening';
    render(
      <VoiceCallProvider projectId="p1" sessionId="s1">
        <Harness />
      </VoiceCallProvider>,
    );
    const button = await screen.findByRole('button', { name: 'Return to call' });
    expect(screen.getByTestId('surface').textContent).toBe('false');
    fireEvent.click(button);
    expect(screen.getByTestId('surface').textContent).toBe('true');
    fireEvent.click(screen.getByRole('button', { name: 'back' }));
    expect(screen.getByTestId('surface').textContent).toBe('false');
    fireEvent.click(screen.getByRole('button', { name: 'hang' }));
    expect(mocks.controller.hangup).toHaveBeenCalledTimes(1);
  });

  it('starts a call from the corner button when idle', async () => {
    mocks.controller.status = 'idle';
    render(
      <VoiceCallProvider projectId="p1" sessionId="s1">
        <Harness />
      </VoiceCallProvider>,
    );
    const button = await screen.findByRole('button', { name: 'Voice call' });
    fireEvent.click(button);
    expect(mocks.controller.start).toHaveBeenCalledTimes(1);
    expect(mocks.controller.hangup).not.toHaveBeenCalled();
  });

  it('hides the trigger when voice is not configured', async () => {
    mocks.apiRequestShared.mockResolvedValue({ enabled: false });
    render(
      <VoiceCallProvider projectId="p1" sessionId="s1">
        <Harness />
      </VoiceCallProvider>,
    );
    await waitFor(() => expect(mocks.apiRequestShared).toHaveBeenCalled());
    expect(screen.queryByRole('button', { name: /Voice call|Return to call/ })).toBeNull();
  });
});
