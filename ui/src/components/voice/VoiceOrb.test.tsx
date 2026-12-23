import { render } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import VoiceOrb, { resolveVoiceOrbState } from './VoiceOrb';

describe('VoiceOrb', () => {
  it('maps session status, server state and mute to the orb animation state', () => {
    expect(resolveVoiceOrbState('idle', null, false)).toBe('connecting');
    expect(resolveVoiceOrbState('starting', 'listening', false)).toBe('connecting');
    expect(resolveVoiceOrbState('active', 'listening', false)).toBe('listening');
    expect(resolveVoiceOrbState('active', 'thinking', false)).toBe('thinking');
    expect(resolveVoiceOrbState('active', 'speaking', false)).toBe('speaking');
    expect(resolveVoiceOrbState('active', 'waiting_user', false)).toBe('waiting_user');
    expect(resolveVoiceOrbState('active', 'speaking', true)).toBe('muted');
  });

  it('renders only the orb visual with an accessible label and no text', () => {
    const { container, getByRole } = render(
      <VoiceOrb status="active" voiceState="speaking" muted={false} label="Speaking" />,
    );
    const orb = getByRole('img', { name: 'Speaking' });
    expect(orb).toHaveAttribute('data-state', 'speaking');
    expect(orb.className).toContain('voice-orb--speaking');
    expect(container.textContent).toBe('');
  });

  it('renders the compact variant used inside the inline composer box', () => {
    const { getByRole } = render(
      <VoiceOrb compact status="active" voiceState="listening" muted={false} label="Listening" />,
    );
    expect(getByRole('img', { name: 'Listening' }).className).toContain('voice-orb--compact');
  });
});
