import { render } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import VoiceOrb, { resolveVoiceOrbState } from './VoiceOrb';

describe('VoiceOrb', () => {
  it('maps session status, server state and mute to the orb animation state', () => {
    expect(resolveVoiceOrbState('idle', null, false)).toBe('idle');
    expect(resolveVoiceOrbState('idle', 'speaking', true)).toBe('idle');
    expect(resolveVoiceOrbState('starting', 'listening', false)).toBe('connecting');
    expect(resolveVoiceOrbState('active', 'listening', false)).toBe('listening');
    expect(resolveVoiceOrbState('active', 'thinking', false)).toBe('thinking');
    expect(resolveVoiceOrbState('active', 'speaking', false)).toBe('speaking');
    expect(resolveVoiceOrbState('active', 'waiting_user', false)).toBe('waiting_user');
    expect(resolveVoiceOrbState('active', 'speaking', true)).toBe('muted');
  });

  it('renders a static idle orb state when no call is connected', () => {
    const { getByRole } = render(
      <VoiceOrb status="idle" voiceState={null} muted={false} label="Not connected" />,
    );
    const orb = getByRole('img', { name: 'Not connected' });
    expect(orb).toHaveAttribute('data-state', 'idle');
    expect(orb.className).toContain('voice-orb--idle');
  });

  it('can render as a decorative orb hidden from the accessibility tree', () => {
    const { container } = render(
      <VoiceOrb
        decorative
        status="active"
        voiceState="listening"
        muted={false}
        label="Hold to talk"
      />,
    );
    const orb = container.querySelector('.voice-orb');
    expect(orb).toHaveAttribute('aria-hidden', 'true');
    expect(orb).not.toHaveAttribute('role');
    expect(orb).not.toHaveAttribute('aria-label');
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
