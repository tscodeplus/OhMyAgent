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

  it('shows the muted state and swaps the mute control label', () => {
    const { props } = renderSurface({ muted: true, voiceState: 'speaking' });
    expect(screen.getByRole('img', { name: 'Speaking' }).getAttribute('data-state')).toBe('muted');
    expect(screen.getAllByText(/Muted/).length).toBeGreaterThan(0);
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
});
