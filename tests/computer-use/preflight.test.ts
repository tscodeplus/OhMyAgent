import { describe, it, expect } from 'vitest';
import { preflightAction } from '../../src/computer-use/preflight';
import type { UIElement } from '../../src/computer-use/types';

function element(overrides?: Partial<UIElement>): UIElement {
  return {
    elementId: 'win-1:0:0',
    role: 'button',
    label: 'Save',
    bounds: { x: 10, y: 10, width: 80, height: 24 },
    enabled: true,
    actions: ['Invoke'],
    ...overrides,
  };
}

const DISPLAY = { width: 1920, height: 1080 };

describe('preflightAction', () => {
  it('passes an enabled, visible, supported element', () => {
    expect(
      preflightAction({
        action: { type: 'click_element', elementId: 'win-1:0:0' },
        element: element(),
        display: DISPLAY,
      }),
    ).toEqual({ ok: true });
  });

  it('rejects a disabled element as retryable', () => {
    const result = preflightAction({
      action: { type: 'click_element', elementId: 'e' },
      element: element({ enabled: false }),
      display: DISPLAY,
    });
    expect(result).toMatchObject({ ok: false, code: 'ELEMENT_DISABLED', retryable: true });
  });

  it('rejects zero geometry with a restore suggestion', () => {
    const result = preflightAction({
      action: { type: 'click_element', elementId: 'e' },
      element: element({ bounds: { x: 0, y: 0, width: 0, height: 0 } }),
      display: DISPLAY,
    });
    expect(result).toMatchObject({ ok: false, code: 'ELEMENT_GEOMETRY_INVALID', retryable: true });
    if (!result.ok) expect(result.suggestion).toMatch(/Restore the window/);
  });

  it('rejects an offscreen element unless explicitly allowed', () => {
    const offscreen = element({ bounds: { x: 5000, y: 10, width: 80, height: 24 } });
    expect(
      preflightAction({
        action: { type: 'click_element', elementId: 'e' },
        element: offscreen,
        display: DISPLAY,
      }),
    ).toMatchObject({ ok: false, code: 'ELEMENT_OFFSCREEN' });
    expect(
      preflightAction({
        action: { type: 'click_element', elementId: 'e' },
        element: offscreen,
        display: DISPLAY,
        allowOffscreen: true,
      }),
    ).toEqual({ ok: true });
  });

  it('uses the display origin for a monitor left of the primary', () => {
    const onLeftMonitor = element({ bounds: { x: -1500, y: 100, width: 200, height: 40 } });
    expect(
      preflightAction({
        action: { type: 'click_element', elementId: 'e' },
        element: onLeftMonitor,
        display: { x: -1920, y: 0, width: 3840, height: 1080 },
      }),
    ).toEqual({ ok: true });
    // Without the origin the same element looks offscreen (legacy behaviour).
    expect(
      preflightAction({
        action: { type: 'click_element', elementId: 'e' },
        element: onLeftMonitor,
        display: DISPLAY,
      }),
    ).toMatchObject({ ok: false, code: 'ELEMENT_OFFSCREEN' });
  });

  it('rejects a provider-reported offscreen element regardless of display bounds', () => {
    const offscreen = element({ offscreen: true });
    expect(
      preflightAction({
        action: { type: 'click_element', elementId: 'e' },
        element: offscreen,
        display: DISPLAY,
      }),
    ).toMatchObject({ ok: false, code: 'ELEMENT_OFFSCREEN' });
    expect(
      preflightAction({
        action: { type: 'click_element', elementId: 'e' },
        element: offscreen,
        display: DISPLAY,
        allowOffscreen: true,
      }),
    ).toEqual({ ok: true });
  });

  it('rejects an element whose action list cannot satisfy the request', () => {
    const result = preflightAction({
      action: { type: 'click_element', elementId: 'e' },
      element: element({ role: 'textbox', actions: ['ValuePattern'] }),
      display: DISPLAY,
    });
    expect(result).toMatchObject({ ok: false, code: 'ELEMENT_NO_ACTION', retryable: false });
  });

  it('allows text entry on a text role whose action list has no value action', () => {
    // macOS text areas expose only AXShowMenu, but AXValue is settable.
    expect(
      preflightAction({
        action: { type: 'type_text', elementId: 'e', text: 'hi' },
        element: element({ role: 'AXTextArea', actions: ['AXShowMenu'] }),
        display: DISPLAY,
      }),
    ).toEqual({ ok: true });
  });

  it('does not enforce the action list when the provider exposes none', () => {
    expect(
      preflightAction({
        action: { type: 'click_element', elementId: 'e' },
        element: element({ actions: [] }),
        display: DISPLAY,
      }),
    ).toEqual({ ok: true });
  });

  it('reports a missing ref target', () => {
    const result = preflightAction({
      action: { type: 'click_element', ref: '@snap-1:e1' },
      element: null,
      display: DISPLAY,
    });
    expect(result).toMatchObject({ ok: false, code: 'TARGET_NOT_FOUND', retryable: true });
  });

  it('lets coordinate actions through without an element', () => {
    expect(
      preflightAction({ action: { type: 'click_point', x: 10, y: 20 }, element: null }),
    ).toEqual({ ok: true });
  });
});
