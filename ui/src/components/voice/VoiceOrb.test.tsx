import { render } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import VoiceOrb, { resolveVoiceOrbState } from './VoiceOrb';

describe('VoiceOrb', () => {
  it('maps session status, server state and mute to the orb animation state', () => {
    expect(resolveVoiceOrbState('idle', null)).toBe('idle');
    expect(resolveVoiceOrbState('idle', 'speaking')).toBe('idle');
    expect(resolveVoiceOrbState('starting', 'listening')).toBe('connecting');
    expect(resolveVoiceOrbState('active', 'listening')).toBe('listening');
    expect(resolveVoiceOrbState('active', 'thinking')).toBe('thinking');
    expect(resolveVoiceOrbState('active', 'speaking')).toBe('speaking');
    expect(resolveVoiceOrbState('active', 'waiting_user')).toBe('waiting_user');
    expect(resolveVoiceOrbState('idle', null, true)).toBe('connecting');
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

  it('shows a microphone while listening and a speaker while speaking', () => {
    const { rerender, getByRole } = render(
      <VoiceOrb status="active" voiceState="listening" muted={false} label="Listening" />,
    );
    expect(
      getByRole('img', { name: 'Listening' }).querySelector('[data-orb-icon="mic"]'),
    ).not.toBeNull();
    rerender(<VoiceOrb status="active" voiceState="speaking" muted={false} label="Speaking" />);
    expect(
      getByRole('img', { name: 'Speaking' }).querySelector('[data-orb-icon="speaker"]'),
    ).not.toBeNull();
    rerender(<VoiceOrb status="active" voiceState="speaking" muted label="Speaking" />);
    expect(
      getByRole('img', { name: 'Speaking' }).querySelector('[data-orb-icon="speaker-muted"]'),
    ).not.toBeNull();
  });

  it('shows a connecting indicator while connecting or auto-reconnecting, and no glyph while thinking or waiting', () => {
    const { rerender, getByRole, container } = render(
      <VoiceOrb status="starting" voiceState={null} muted={false} label="Connecting…" />,
    );
    expect(
      getByRole('img', { name: 'Connecting…' }).querySelector('[data-orb-icon="connecting"]'),
    ).not.toBeNull();
    rerender(
      <VoiceOrb
        status="idle"
        voiceState={null}
        muted={false}
        autoReconnecting
        label="Reconnecting…"
      />,
    );
    expect(
      getByRole('img', { name: 'Reconnecting…' }).querySelector('[data-orb-icon="connecting"]'),
    ).not.toBeNull();
    for (const voiceState of ['thinking', 'waiting_user'] as const) {
      rerender(
        <VoiceOrb status="active" voiceState={voiceState} muted={false} label={voiceState} />,
      );
      expect(container.querySelector('.voice-orb-icon')).toBeNull();
    }
  });

  it('exposes the smoothed audio level for the listening/speaking motion only', () => {
    const { rerender, getByRole } = render(
      <VoiceOrb
        status="active"
        voiceState="listening"
        muted={false}
        level={0.6}
        label="Listening"
      />,
    );
    expect(getByRole('img', { name: 'Listening' }).getAttribute('data-level')).toBe('0.600');
    rerender(
      <VoiceOrb status="active" voiceState="thinking" muted={false} level={0.6} label="Thinking" />,
    );
    expect(getByRole('img', { name: 'Thinking' }).getAttribute('data-level')).toBe('0.000');
  });
});
