import { describe, it, expect } from 'vitest';
import {
  declareActionEffects,
  effectsRequireFocusFallback,
  formatActionEffects,
  normalizeActionEffects,
  reconcileActionEffects,
} from '../../src/computer-use/effects';

describe('declareActionEffects', () => {
  it('treats a semantic element click as a background write', () => {
    const effects = declareActionEffects({
      platform: 'win32',
      actionType: 'click_element',
      hasElement: true,
    });
    expect(effects).toEqual(['semantic_write']);
    expect(effectsRequireFocusFallback(effects)).toBe(false);
  });

  it('declares physical input for a key press on every platform', () => {
    for (const platform of ['win32', 'darwin', 'linux']) {
      const effects = declareActionEffects({ platform, actionType: 'press_key' });
      expect(effects).toContain('physical_input');
      expect(effectsRequireFocusFallback(effects)).toBe(true);
    }
    // Windows may need to foreground the target for its SendKeys fallback, so
    // the declaration is honest about focus_steal (approval-gated).
    expect(declareActionEffects({ platform: 'win32', actionType: 'press_key' })).toContain(
      'focus_steal',
    );
    expect(declareActionEffects({ platform: 'linux', actionType: 'press_key' })).not.toContain(
      'focus_steal',
    );
  });

  it('adds focus_steal to the Windows coordinate route only', () => {
    expect(
      declareActionEffects({ platform: 'win32', actionType: 'click_point', hasCoordinates: true }),
    ).toEqual(['focus_steal', 'cursor_move', 'physical_input']);
    expect(
      declareActionEffects({ platform: 'darwin', actionType: 'click_point', hasCoordinates: true }),
    ).toEqual(['cursor_move', 'physical_input']);
  });

  it('treats an element double-click as semantic and a coordinate one as physical', () => {
    expect(declareActionEffects({ actionType: 'double_click', hasElement: true })).toEqual([
      'semantic_write',
    ]);
    expect(declareActionEffects({ actionType: 'double_click' })).toContain('physical_input');
  });

  it('normalizes the tool platform spelling "windows" to win32', () => {
    expect(
      declareActionEffects({
        platform: 'windows',
        actionType: 'click_point',
        hasCoordinates: true,
      }),
    ).toEqual(['focus_steal', 'cursor_move', 'physical_input']);
    expect(
      declareActionEffects({ platform: 'macos', actionType: 'click_point', hasCoordinates: true }),
    ).toEqual(['cursor_move', 'physical_input']);
  });

  it('declares no effects for stop', () => {
    expect(declareActionEffects({ actionType: 'stop' })).toEqual([]);
  });
});

describe('reconcileActionEffects', () => {
  it('adds physical_input when the observed mechanism is an osascript fallback', () => {
    expect(
      reconcileActionEffects(['semantic_write'], { mechanism: 'osascript:keystroke' }),
    ).toContain('physical_input');
  });

  it('removes a declared focus_steal when PostMessage delivered in the background', () => {
    expect(
      reconcileActionEffects(['focus_steal', 'physical_input'], {
        mechanism: 'postmessage:click',
        focusStolen: false,
      }),
    ).toEqual(['physical_input']);
  });

  it('keeps focus_steal when the provider explicitly reports it', () => {
    expect(
      reconcileActionEffects([], { mechanism: 'postmessage:click', focusStolen: true }),
    ).toContain('focus_steal');
  });

  it('adds clipboard_write for clipboard mechanisms', () => {
    expect(reconcileActionEffects([], { mechanism: 'osascript:clipboard-paste' })).toContain(
      'clipboard_write',
    );
  });
});

describe('effect helpers', () => {
  it('normalizes unknown entries away and keeps canonical order', () => {
    expect(normalizeActionEffects(['physical_input', 'bogus', 'semantic_write'])).toEqual([
      'semantic_write',
      'physical_input',
    ]);
  });

  it('returns undefined for an absent declaration and [] for an explicit empty one', () => {
    expect(normalizeActionEffects(undefined)).toBeUndefined();
    expect(normalizeActionEffects([])).toEqual([]);
  });

  it('formats effects for approval reasons', () => {
    expect(formatActionEffects(['physical_input', 'focus_steal'])).toBe(
      'focus_steal+physical_input',
    );
    expect(formatActionEffects([])).toBe('none');
  });
});
