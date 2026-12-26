import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import VoiceCallButton from './VoiceCallButton';
import { VoiceCallProvider, useVoiceCallUi } from './VoiceCallProvider';

const mocks = vi.hoisted(() => ({
  controller: {
    status: 'idle' as 'idle' | 'starting' | 'active',
    voiceState: null as string | null,
    muted: false,
    error: null as { code: string; message?: string; recoverable: boolean } | null,
    start: vi.fn(() => Promise.resolve()),
    hangup: vi.fn(),
    toggleMute: vi.fn(),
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
  mocks.controller.voiceState = null;
  mocks.controller.error = null;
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

  it('shows the trigger in the pre-session composer and asks for a session on click', async () => {
    const onEnsureSession = vi.fn();
    render(
      <VoiceCallProvider projectId="p1" onEnsureSession={onEnsureSession}>
        <Harness />
      </VoiceCallProvider>,
    );
    const button = await screen.findByRole('button', { name: 'Voice call' });
    fireEvent.click(button);
    expect(onEnsureSession).toHaveBeenCalledTimes(1);
    expect(mocks.controller.start).not.toHaveBeenCalled();
  });

  it('auto-starts a call once the created session is available', async () => {
    const onEnsureSession = vi.fn();
    const { rerender } = render(
      <VoiceCallProvider projectId="p1" autoStart onEnsureSession={onEnsureSession}>
        <Harness />
      </VoiceCallProvider>,
    );
    await waitFor(() => expect(mocks.apiRequestShared).toHaveBeenCalled());
    // No session id yet, so the call waits instead of erroring.
    expect(mocks.controller.start).not.toHaveBeenCalled();
    rerender(
      <VoiceCallProvider projectId="p1" sessionId="s1" autoStart onEnsureSession={onEnsureSession}>
        <Harness />
      </VoiceCallProvider>,
    );
    await waitFor(() => expect(mocks.controller.start).toHaveBeenCalledTimes(1));
    rerender(
      <VoiceCallProvider projectId="p1" sessionId="s1" autoStart onEnsureSession={onEnsureSession}>
        <Harness />
      </VoiceCallProvider>,
    );
    expect(mocks.controller.start).toHaveBeenCalledTimes(1);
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

  it('auto-starts again for a second session after autoStart went false', async () => {
    const { rerender } = render(
      <VoiceCallProvider projectId="p1" sessionId="s1" autoStart>
        <Harness />
      </VoiceCallProvider>,
    );
    await waitFor(() => expect(mocks.controller.start).toHaveBeenCalledTimes(1));

    rerender(
      <VoiceCallProvider projectId="p1" sessionId="s1">
        <Harness />
      </VoiceCallProvider>,
    );
    expect(mocks.controller.start).toHaveBeenCalledTimes(1);

    rerender(
      <VoiceCallProvider projectId="p1" sessionId="s2" autoStart>
        <Harness />
      </VoiceCallProvider>,
    );
    await waitFor(() => expect(mocks.controller.start).toHaveBeenCalledTimes(2));
  });

  it('auto-starts a second session even when autoStart stays true across the route change', async () => {
    const { rerender } = render(
      <VoiceCallProvider projectId="p1" sessionId="s1" autoStart>
        <Harness />
      </VoiceCallProvider>,
    );
    await waitFor(() => expect(mocks.controller.start).toHaveBeenCalledTimes(1));
    rerender(
      <VoiceCallProvider projectId="p1" sessionId="s2" autoStart>
        <Harness />
      </VoiceCallProvider>,
    );
    await waitFor(() => expect(mocks.controller.start).toHaveBeenCalledTimes(2));
  });

  it('keeps the trigger and an active surface available when a capability fetch for another project fails', async () => {
    mocks.controller.status = 'active';
    mocks.controller.voiceState = 'listening';
    const { rerender } = render(
      <VoiceCallProvider projectId="p1" sessionId="s1">
        <Harness />
      </VoiceCallProvider>,
    );
    await waitFor(() => expect(mocks.apiRequestShared).toHaveBeenCalledTimes(1));
    const button = await screen.findByRole('button', { name: 'Return to call' });
    fireEvent.click(button);
    expect(screen.getByTestId('surface').textContent).toBe('true');

    mocks.apiRequestShared.mockRejectedValue(new Error('network down'));
    rerender(
      <VoiceCallProvider projectId="p2" sessionId="s2">
        <Harness />
      </VoiceCallProvider>,
    );
    await waitFor(() => expect(mocks.apiRequestShared).toHaveBeenCalledTimes(2));
    expect(screen.getByRole('button', { name: 'Return to call' })).toBeInTheDocument();
    expect(screen.getByTestId('surface').textContent).toBe('true');
  });

  it('caches /api/voice/status per project for 60 s and does not refetch across session switches', async () => {
    let now = 1_000_000;
    const nowSpy = vi.spyOn(Date, 'now').mockImplementation(() => now);
    try {
      const { rerender } = render(
        <VoiceCallProvider projectId="p1" sessionId="s1">
          <Harness />
        </VoiceCallProvider>,
      );
      await waitFor(() => expect(mocks.apiRequestShared).toHaveBeenCalledTimes(1));

      // Same project, new session: cached, no refetch.
      rerender(
        <VoiceCallProvider projectId="p1" sessionId="s2">
          <Harness />
        </VoiceCallProvider>,
      );
      await Promise.resolve();
      expect(mocks.apiRequestShared).toHaveBeenCalledTimes(1);

      // Different project: fetched once, then cached when switching back.
      rerender(
        <VoiceCallProvider projectId="p2" sessionId="s2">
          <Harness />
        </VoiceCallProvider>,
      );
      await waitFor(() => expect(mocks.apiRequestShared).toHaveBeenCalledTimes(2));
      rerender(
        <VoiceCallProvider projectId="p1" sessionId="s2">
          <Harness />
        </VoiceCallProvider>,
      );
      await Promise.resolve();
      expect(mocks.apiRequestShared).toHaveBeenCalledTimes(2);

      // After the 60 s TTL expires, both cached projects refetch on switch.
      now += 60_001;
      rerender(
        <VoiceCallProvider projectId="p2" sessionId="s2">
          <Harness />
        </VoiceCallProvider>,
      );
      await waitFor(() => expect(mocks.apiRequestShared).toHaveBeenCalledTimes(3));
      rerender(
        <VoiceCallProvider projectId="p1" sessionId="s2">
          <Harness />
        </VoiceCallProvider>,
      );
      await waitFor(() => expect(mocks.apiRequestShared).toHaveBeenCalledTimes(4));
    } finally {
      nowSpy.mockRestore();
    }
  });

  it('does not cache status fetch failures so a later project switch retries', async () => {
    mocks.apiRequestShared
      .mockRejectedValueOnce(new Error('first failure'))
      .mockResolvedValue({ enabled: true });
    const { rerender } = render(
      <VoiceCallProvider projectId="p1" sessionId="s1">
        <Harness />
      </VoiceCallProvider>,
    );
    await waitFor(() => expect(mocks.apiRequestShared).toHaveBeenCalledTimes(1));
    rerender(
      <VoiceCallProvider projectId="p2" sessionId="s1">
        <Harness />
      </VoiceCallProvider>,
    );
    await waitFor(() => expect(mocks.apiRequestShared).toHaveBeenCalledTimes(2));
    rerender(
      <VoiceCallProvider projectId="p1" sessionId="s1">
        <Harness />
      </VoiceCallProvider>,
    );
    await waitFor(() => expect(mocks.apiRequestShared).toHaveBeenCalledTimes(3));
  });

  it('keeps the trigger visible for an active call even when status starts as unavailable', async () => {
    mocks.apiRequestShared.mockResolvedValue({ enabled: false });
    mocks.controller.status = 'active';
    render(
      <VoiceCallProvider projectId="p1" sessionId="s1">
        <Harness />
      </VoiceCallProvider>,
    );
    await waitFor(() => expect(mocks.apiRequestShared).toHaveBeenCalled());
    expect(await screen.findByRole('button', { name: 'Return to call' })).toBeInTheDocument();
  });

  it('clears only the router user state when consuming autoStart navigation state', async () => {
    window.history.replaceState({ usr: { startVoice: true }, key: 'router-key', idx: 5 }, '');
    const replaceSpy = vi.spyOn(window.history, 'replaceState');
    try {
      render(
        <VoiceCallProvider projectId="p1" sessionId="s1" autoStart>
          <Harness />
        </VoiceCallProvider>,
      );
      await waitFor(() => expect(replaceSpy).toHaveBeenCalled());
      const lastState = replaceSpy.mock.calls.at(-1)?.[0];
      expect(lastState).toEqual({ usr: null, key: 'router-key', idx: 5 });
    } finally {
      replaceSpy.mockRestore();
      window.history.replaceState(null, '');
    }
  });

  it('keeps the UI context reference stable across live voiceState transitions', async () => {
    const refs = new Set<object>();
    function Probe() {
      const ui = useVoiceCallUi();
      refs.add(ui);
      return <span data-testid="surface">{String(ui.surfaceVisible)}</span>;
    }
    mocks.controller.status = 'active';
    mocks.controller.voiceState = 'listening';
    const children = <Probe />;
    const { rerender } = render(
      <VoiceCallProvider projectId="p1" sessionId="s1">
        {children}
      </VoiceCallProvider>,
    );
    await waitFor(() => expect(mocks.apiRequestShared).toHaveBeenCalled());
    expect(refs.size).toBe(1);

    mocks.controller.voiceState = 'speaking';
    rerender(
      <VoiceCallProvider projectId="p1" sessionId="s1">
        {children}
      </VoiceCallProvider>,
    );
    expect(refs.size).toBe(1);

    // A lifecycle change (idle -> starting -> active) is the only thing that
    // changes the composer-shape context.
    mocks.controller.status = 'starting';
    rerender(
      <VoiceCallProvider projectId="p1" sessionId="s1">
        {children}
      </VoiceCallProvider>,
    );
    expect(refs.size).toBe(2);
  });
});
