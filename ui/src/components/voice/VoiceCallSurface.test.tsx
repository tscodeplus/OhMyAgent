import { beforeAll, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen } from '@testing-library/react';
import i18n from '../../i18n/config';
import VoiceCallSurface from './VoiceCallSurface';

beforeAll(async () => {
  await i18n.changeLanguage('en');
});

function renderSurface(overrides: Partial<React.ComponentProps<typeof VoiceCallSurface>> = {}) {
  const props: React.ComponentProps<typeof VoiceCallSurface> = {
    status: 'active',
    voiceState: 'listening',
    muted: false,
    error: null,
    onToggleMute: vi.fn(),
    onHangup: vi.fn(),
    onDismissError: vi.fn(),
    onBackToChat: vi.fn(),
    ...overrides,
  };
  const view = render(<VoiceCallSurface {...props} />);
  return { ...view, props };
}

describe('VoiceCallSurface', () => {
  it('renders the inline orb with a switch-to-chat control and no text input', () => {
    const { container, props } = renderSurface();
    const surface = container.querySelector('.voice-composer');
    expect(surface).not.toBeNull();
    expect(surface).toHaveClass('rounded-xl', 'border', 'min-h-[131px]', 'sm:min-h-[133px]');
    expect(container.querySelector('textarea, input')).toBeNull();
    expect(screen.getByRole('img', { name: 'Listening' }).className).toContain(
      'voice-orb--compact',
    );
    expect(screen.getAllByText('Listening').length).toBeGreaterThan(0);
    // Symmetric row: mute on the left, orb in the centre, hang-up on the right.
    const row = surface!.lastElementChild!;
    expect(row.children).toHaveLength(3);
    expect(row.children[0]).toHaveAttribute('aria-label', 'Mute');
    expect(row.children[1]).toHaveAttribute('role', 'img');
    expect(row.children[2]).toHaveAttribute('aria-label', 'Hang up');

    fireEvent.click(screen.getByRole('button', { name: 'Switch to chat' }));
    expect(props.onBackToChat).toHaveBeenCalledTimes(1);
    fireEvent.click(screen.getByRole('button', { name: 'Mute' }));
    expect(props.onToggleMute).toHaveBeenCalledTimes(1);
    fireEvent.click(screen.getByRole('button', { name: 'Hang up' }));
    expect(props.onHangup).toHaveBeenCalledTimes(1);
  });

  it('shows a microphone glyph while listening, a speaker while speaking and a connecting indicator while connecting', () => {
    const { rerender, props } = renderSurface({ voiceState: 'listening' });
    expect(
      screen.getByRole('img', { name: 'Listening' }).querySelector('[data-orb-icon="mic"]'),
    ).not.toBeNull();
    rerender(<VoiceCallSurface {...props} voiceState="speaking" />);
    expect(
      screen.getByRole('img', { name: 'Speaking' }).querySelector('[data-orb-icon="speaker"]'),
    ).not.toBeNull();
    rerender(<VoiceCallSurface {...props} status="starting" voiceState="listening" />);
    expect(
      screen
        .getByRole('img', { name: 'Connecting…' })
        .querySelector('[data-orb-icon="connecting"]'),
    ).not.toBeNull();
  });

  it('uses the mute button for output mute and exposes the output-device picker when supported', () => {
    const onSelectOutputDevice = vi.fn();
    const { props } = renderSurface({
      muted: false,
      outputDeviceSelectable: true,
      onSelectOutputDevice,
      audioLevel: 0.5,
    });
    expect(screen.getByRole('img', { name: 'Listening' }).getAttribute('data-level')).toBe('0.500');
    const deviceButton = screen.getByRole('button', { name: 'Choose output device' });
    fireEvent.click(deviceButton);
    expect(onSelectOutputDevice).toHaveBeenCalledTimes(1);
    fireEvent.click(screen.getByRole('button', { name: 'Mute' }));
    expect(props.onToggleMute).toHaveBeenCalledTimes(1);
  });

  it('shows the auto-reconnect state without offering a duplicate manual reconnect action', () => {
    const onReconnect = vi.fn();
    renderSurface({
      status: 'idle',
      voiceState: null,
      error: { code: 'connection_lost' },
      autoReconnecting: true,
      onReconnect,
    });
    const orb = screen.getByRole('img', { name: 'Reconnecting…' });
    expect(orb.getAttribute('data-state')).toBe('connecting');
    expect(screen.getAllByText(/Connection lost — reconnecting/).length).toBeGreaterThan(0);
    expect(screen.queryByRole('button', { name: 'Reconnect' })).toBeNull();
  });

  it('keeps the speaking orb blue while output-muted and swaps to a muted speaker glyph', () => {
    const { props } = renderSurface({ muted: true, voiceState: 'speaking' });
    const orb = screen.getByRole('img', { name: 'Speaking' });
    expect(orb.getAttribute('data-state')).toBe('speaking');
    expect(orb.className).toContain('voice-orb--speaking');
    expect(orb.querySelector('[data-orb-icon="speaker-muted"]')).not.toBeNull();
    expect(screen.getAllByText(/Playback muted/).length).toBeGreaterThan(0);
    fireEvent.click(screen.getByRole('button', { name: 'Unmute' }));
    expect(props.onToggleMute).toHaveBeenCalledTimes(1);
  });

  it('keeps the error readable inside the same box and lets the user dismiss it', () => {
    const { props } = renderSurface({
      status: 'idle',
      voiceState: null,
      error: { code: 'mic_denied' },
    });
    expect(screen.getByRole('alert').textContent).toContain('Microphone permission denied');
    expect(screen.queryByRole('button', { name: 'Hang up' })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Dismiss' }));
    expect(props.onDismissError).toHaveBeenCalledTimes(1);
    expect(screen.getByRole('button', { name: 'Switch to chat' })).toBeInTheDocument();
  });

  it('renders the insecure-context hint as a compact centered neutral notice beside the orb', () => {
    const { container } = renderSurface({
      status: 'idle',
      voiceState: null,
      error: { code: 'insecure_context' },
    });
    const alert = screen.getByRole('alert');
    expect(alert.textContent).toContain('Microphone requires HTTPS or localhost');
    expect(alert).toHaveClass(
      'inline-flex',
      'min-h-[56px]',
      'w-fit',
      'items-center',
      'rounded-lg',
      'px-3.5',
      'py-3',
      'text-[13px]',
    );
    expect(alert.className).toContain('border-neutral-200');
    expect(alert.className).toContain('bg-neutral-50');
    expect(alert.className).toContain('dark:border-neutral-700');
    expect(alert.className).toContain('dark:bg-neutral-800/80');
    expect(alert.className).not.toContain('sky-');
    expect(alert.className).not.toContain('blue-');
    expect(alert.querySelector('.line-clamp-2')).toBeNull();
    expect(container.querySelector('.voice-orb')).not.toBeNull();
    const icon = alert.querySelector('svg');
    expect(icon?.getAttribute('class')).toContain('text-red-500');
    expect(screen.getByRole('button', { name: 'Dismiss' })).toBeInTheDocument();
  });

  it('hides the push-to-talk mode toggle when the server reports no ptt capability', () => {
    const onTogglePttMode = vi.fn();
    renderSurface({ pttAvailable: false, onTogglePttMode });
    expect(screen.queryByRole('button', { name: 'Push to talk' })).toBeNull();
  });

  it('renders push-to-talk hold, audio interruption and reconnect affordances', () => {
    const onTogglePttMode = vi.fn();
    const onPttStart = vi.fn();
    const onPttEnd = vi.fn();
    const onResumeAudio = vi.fn();
    const onReconnect = vi.fn();
    const { rerender } = renderSurface({
      pushToTalk: true,
      pttActive: false,
      audioInterrupted: true,
      onTogglePttMode,
      onPttStart,
      onPttEnd,
      onResumeAudio,
      onReconnect,
    });
    fireEvent.click(screen.getByRole('button', { name: 'Push-to-talk on' }));
    expect(onTogglePttMode).toHaveBeenCalledTimes(1);
    const hold = screen.getByRole('button', { name: 'Hold to talk' });
    fireEvent.pointerDown(hold, { pointerId: 1 });
    expect(onPttStart).toHaveBeenCalledTimes(1);
    fireEvent.pointerUp(hold, { pointerId: 1 });
    expect(onPttEnd).toHaveBeenCalledTimes(1);
    fireEvent.click(screen.getByRole('button', { name: 'Resume audio' }));
    expect(onResumeAudio).toHaveBeenCalledTimes(1);

    rerender(
      <VoiceCallSurface
        status="idle"
        voiceState={null}
        muted={false}
        error={{ code: 'connection_lost' }}
        onToggleMute={vi.fn()}
        onHangup={vi.fn()}
        onDismissError={vi.fn()}
        onBackToChat={vi.fn()}
        onReconnect={onReconnect}
      />,
    );
    fireEvent.click(screen.getByRole('button', { name: 'Reconnect' }));
    expect(onReconnect).toHaveBeenCalledTimes(1);
  });

  it('renders a static idle orb and retry/hang-up affordances on idle errors as appropriate', () => {
    const onStart = vi.fn();
    const onHangup = vi.fn();
    const onReconnect = vi.fn();
    const { rerender } = renderSurface({
      status: 'idle',
      voiceState: null,
      error: { code: 'mic_denied' },
      onStart,
      onHangup,
      onReconnect,
    });
    const orb = screen.getByRole('img', { name: 'Not connected' });
    expect(orb).toHaveAttribute('data-state', 'idle');
    expect(orb.className).toContain('voice-orb--idle');
    expect(screen.queryByRole('button', { name: 'Hang up' })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Try again' }));
    expect(onStart).toHaveBeenCalledTimes(1);

    rerender(
      <VoiceCallSurface
        status="idle"
        voiceState={null}
        muted={false}
        error={{ code: 'connection_lost' }}
        onToggleMute={vi.fn()}
        onHangup={onHangup}
        onDismissError={vi.fn()}
        onBackToChat={vi.fn()}
        onReconnect={onReconnect}
        onStart={onStart}
      />,
    );
    expect(screen.getByRole('button', { name: 'Reconnect' })).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Hang up' }));
    expect(onHangup).toHaveBeenCalledTimes(1);

    // Non-retryable errors stay informational (no Start action).
    rerender(
      <VoiceCallSurface
        status="idle"
        voiceState={null}
        muted={false}
        error={{ code: 'insecure_context' }}
        onToggleMute={vi.fn()}
        onHangup={onHangup}
        onDismissError={vi.fn()}
        onBackToChat={vi.fn()}
        onStart={onStart}
      />,
    );
    expect(screen.queryByRole('button', { name: 'Try again' })).toBeNull();
  });

  it('keeps push-to-talk accessible and resilient: aria-pressed, hidden decorative orb, capture guard and blur/lost-capture release', () => {
    const onPttStart = vi.fn();
    const onPttEnd = vi.fn();
    const { rerender } = renderSurface({
      pushToTalk: true,
      pttActive: false,
      onPttStart,
      onPttEnd,
    });
    const hold = screen.getByRole('button', { name: 'Hold to talk' });
    expect(hold).toHaveAttribute('aria-pressed', 'false');
    const nestedOrb = hold.querySelector('.voice-orb');
    expect(nestedOrb).toHaveAttribute('aria-hidden', 'true');
    expect(nestedOrb).not.toHaveAttribute('role');

    // setPointerCapture can throw on some devices; the hold must still start.
    Object.defineProperty(hold, 'setPointerCapture', {
      configurable: true,
      value: () => {
        throw new Error('capture unavailable');
      },
    });
    expect(() => fireEvent.pointerDown(hold, { pointerId: 1 })).not.toThrow();
    expect(onPttStart).toHaveBeenCalledTimes(1);
    fireEvent(hold, new Event('lostpointercapture', { bubbles: true }));
    expect(onPttEnd).toHaveBeenCalledTimes(1);
    fireEvent.blur(hold);
    expect(onPttEnd).toHaveBeenCalledTimes(2);

    rerender(
      <VoiceCallSurface
        status="active"
        voiceState="listening"
        muted={false}
        error={null}
        onToggleMute={vi.fn()}
        onHangup={vi.fn()}
        onDismissError={vi.fn()}
        onBackToChat={vi.fn()}
        pushToTalk
        pttActive
        onPttStart={onPttStart}
        onPttEnd={onPttEnd}
      />,
    );
    const held = screen.getByRole('button', { name: 'Release to send' });
    expect(held).toHaveAttribute('aria-pressed', 'true');
  });

  it('allows resuming interrupted audio from pointerdown as well as click', () => {
    const onResumeAudio = vi.fn();
    renderSurface({ audioInterrupted: true, onResumeAudio });
    const resume = screen.getByRole('button', { name: 'Resume audio' });
    fireEvent.pointerDown(resume, { pointerId: 1 });
    expect(onResumeAudio).toHaveBeenCalledTimes(1);
    fireEvent.click(resume);
    expect(onResumeAudio).toHaveBeenCalledTimes(2);
  });

  it('does not release push-to-talk on a spurious pointerleave while still held', () => {
    const onPttStart = vi.fn();
    const onPttEnd = vi.fn();
    renderSurface({ pushToTalk: true, pttActive: false, onPttStart, onPttEnd });
    const hold = screen.getByRole('button', { name: 'Hold to talk' });

    fireEvent.pointerDown(hold, { pointerId: 1, buttons: 1 });
    expect(onPttStart).toHaveBeenCalledTimes(1);

    // Android/PWA fires pointerleave with the finger still down (capture
    // quirk, a small slide, or orb re-render); that must not end the hold.
    fireEvent.pointerLeave(hold, { pointerId: 1, buttons: 1 });
    expect(onPttEnd).not.toHaveBeenCalled();

    // The real release is pointerup.
    fireEvent.pointerUp(hold, { pointerId: 1, buttons: 0 });
    expect(onPttEnd).toHaveBeenCalledTimes(1);
    expect(onPttEnd).toHaveBeenCalledWith();
  });
});
