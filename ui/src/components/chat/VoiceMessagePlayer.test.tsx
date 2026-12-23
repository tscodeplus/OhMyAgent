import { beforeAll, describe, expect, it } from 'vitest';
import { render, screen } from '@testing-library/react';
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
    expect(screen.getByText('0:03')).toBeInTheDocument();
    const bar = container.querySelector('.voice-message-bar');
    expect(bar).toHaveAttribute('data-role', 'user');
    expect(container.querySelectorAll('.voice-bar').length).toBeGreaterThan(20);
    const audio = container.querySelector('audio');
    expect(audio?.getAttribute('src')).toContain('token=tok-2');
    localStorage.removeItem('ohmyagent_token');
  });
});
