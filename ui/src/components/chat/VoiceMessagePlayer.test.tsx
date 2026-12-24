import { beforeAll, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen } from '@testing-library/react';
import i18n from '../../i18n/config';
import VoiceMessagePlayer, { formatVoiceTime, resolveVoiceAudioUrl } from './VoiceMessagePlayer';

beforeAll(async () => {
  await i18n.changeLanguage('en');
});

describe('VoiceMessagePlayer', () => {
  it('formats durations as m:ss', () => {
    expect(formatVoiceTime(0)).toBe('0:00');
    expect(formatVoiceTime(7.9)).toBe('0:07');
    expect(formatVoiceTime(65)).toBe('1:05');
  });

  it('appends the WebUI token to API audio URLs', () => {
    localStorage.setItem('ohmyagent_token', 'tok-1');
    const rewritten = resolveVoiceAudioUrl('/api/voice/audio?sessionId=s&turnId=t&role=user');
    expect(rewritten).toContain('token=tok-1');
    expect(resolveVoiceAudioUrl('/dl/abc')).toBe('/dl/abc');
    localStorage.removeItem('ohmyagent_token');
  });

  it('makes a 2s clip visibly shorter than a 15s clip', () => {
    const widthFor = (durationMs: number) => {
      const { unmount } = render(
        <VoiceMessagePlayer
          role="assistant"
          audio={{
            url: `/api/voice/audio?duration=${durationMs}`,
            role: 'assistant',
            durationMs,
            sampleRate: 16000,
          }}
        />,
      );
      const slider = screen.getByRole('slider');
      const width = parseInt(slider.style.width, 10);
      unmount();
      return width;
    };
    const shortWidth = widthFor(2000);
    const longWidth = widthFor(15000);
    expect(longWidth - shortWidth).toBeGreaterThanOrEqual(40);
    expect(shortWidth).toBeGreaterThanOrEqual(32);
  });

  it('scales waveform width with duration and keeps it stable while dragging', () => {
    const { unmount } = render(
      <VoiceMessagePlayer
        role="assistant"
        audio={{
          url: '/api/voice/audio?duration=10m',
          role: 'assistant',
          durationMs: 10 * 60 * 1000,
          sampleRate: 16000,
        }}
      />,
    );
    const shortSlider = screen.getByRole('slider');
    const shortWidth = shortSlider.style.width;
    const shortBars = document.querySelectorAll('.voice-bar').length / 2;
    unmount();

    render(
      <VoiceMessagePlayer
        role="assistant"
        audio={{
          url: '/api/voice/audio?duration=30m',
          role: 'assistant',
          durationMs: 30 * 60 * 1000,
          sampleRate: 16000,
        }}
      />,
    );
    const longSlider = screen.getByRole('slider');
    const longBars = document.querySelectorAll('.voice-bar').length / 2;
    expect(parseInt(longSlider.style.width, 10)).toBeGreaterThan(parseInt(shortWidth, 10));
    expect(longBars).toBeGreaterThan(shortBars);
    expect(longSlider).toHaveClass('min-w-[32px]');
    const bar = longSlider.closest('.voice-message-bar');
    expect(bar).toHaveClass('overflow-hidden');
    expect(bar?.contains(screen.getByTestId('voice-time'))).toBe(true);
  });

  it('renders a compact bar with duration and play control, no transcript text', () => {
    localStorage.setItem('ohmyagent_token', 'tok-2');
    const { container } = render(
      <VoiceMessagePlayer
        role="user"
        audio={{
          url: '/api/voice/audio?sessionId=s&turnId=t&role=user',
          role: 'user',
          durationMs: 3000,
          sampleRate: 16000,
        }}
      />,
    );
    expect(screen.getByRole('button', { name: 'Play voice message' })).toBeInTheDocument();
    expect(screen.getByTestId('voice-time')).toHaveTextContent('0:03');
    const bar = container.querySelector('.voice-message-bar');
    expect(bar).toHaveAttribute('data-role', 'user');
    expect(container.querySelectorAll('.voice-bar').length).toBeGreaterThanOrEqual(16);
    const audio = container.querySelector('audio');
    expect(audio?.getAttribute('src')).toContain('token=tok-2');
    localStorage.removeItem('ohmyagent_token');
  });

  it('seeks by dragging the waveform and shows a vertical drag cursor', () => {
    const { container } = render(
      <VoiceMessagePlayer
        role="assistant"
        audio={{
          url: '/api/voice/audio?sessionId=s&turnId=t&role=assistant',
          role: 'assistant',
          durationMs: 4000,
          sampleRate: 16000,
        }}
      />,
    );
    const slider = screen.getByRole('slider', { name: 'Seek voice message' });
    vi.spyOn(slider, 'getBoundingClientRect').mockReturnValue({
      left: 0,
      top: 0,
      right: 200,
      bottom: 24,
      width: 200,
      height: 24,
      x: 0,
      y: 0,
      toJSON: () => ({}),
    });
    const audioEl = container.querySelector('audio') as HTMLAudioElement;

    expect(screen.getByTestId('voice-time')).toHaveTextContent('0:04');

    fireEvent.pointerDown(slider, { clientX: 50, pointerId: 1, pointerType: 'mouse', button: 0 });
    expect(screen.getByTestId('voice-drag-cursor')).toHaveStyle({ left: '25%' });
    expect(screen.getByTestId('voice-time')).toHaveTextContent('0:01');
    expect(screen.getByTestId('voice-time')).toHaveClass('text-blue-500');
    expect((screen.getByTestId('voice-time') as HTMLElement).style.width).toBe('4ch');
    expect(slider).toHaveAttribute('aria-valuetext', '0:01 / 0:04');

    fireEvent.pointerMove(slider, { clientX: 150, pointerId: 1, pointerType: 'mouse' });
    expect(screen.getByTestId('voice-drag-cursor')).toHaveStyle({ left: '75%' });
    expect(screen.getByTestId('voice-time')).toHaveTextContent('0:03');
    expect((screen.getByTestId('voice-time') as HTMLElement).style.width).toBe('4ch');
    expect(slider).toHaveAttribute('aria-valuetext', '0:03 / 0:04');
    expect(audioEl.currentTime).toBeCloseTo(3, 1);

    fireEvent.pointerUp(slider, { clientX: 150, pointerId: 1, pointerType: 'mouse' });
    expect(screen.queryByTestId('voice-drag-cursor')).not.toBeInTheDocument();
    expect(screen.getByTestId('voice-time')).toHaveTextContent('0:04');
    expect(screen.getByTestId('voice-time')).toHaveClass('text-neutral-400');
    expect((screen.getByTestId('voice-time') as HTMLElement).style.width).toBe('4ch');
    expect(audioEl.currentTime).toBeCloseTo(3, 1);
  });
});
