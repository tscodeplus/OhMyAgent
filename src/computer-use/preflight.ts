// src/computer-use/preflight.ts
//
// Live actionability check before an element action is dispatched (A4).
//
// The snapshot already passed `validateSnapshot()`, so lease/snapshot validity
// is not re-implemented here. This module answers the remaining question:
// given the element as it exists right now, will the action be meaningful?
// Failures are structured (code + retryable + suggestion) so the model can
// refresh, wait, or switch to a coordinate fallback instead of blindly
// executing against a stale snapshot.

import type { Action, ActionType, UIElement } from './types.js';

export type PreflightFailureCode =
  | 'TARGET_NOT_FOUND'
  | 'ELEMENT_DISABLED'
  | 'ELEMENT_OFFSCREEN'
  | 'ELEMENT_GEOMETRY_INVALID'
  | 'ELEMENT_NO_ACTION';

export interface PreflightFailure {
  ok: false;
  code: PreflightFailureCode;
  error: string;
  retryable: boolean;
  suggestion?: string;
}

export interface PreflightSuccess {
  ok: true;
}

export type PreflightResult = PreflightSuccess | PreflightFailure;

export interface PreflightInput {
  action: Action;
  /** Element resolved from the current snapshot; undefined for coordinate actions. */
  element?: UIElement | null;
  /** Display bounds of the snapshot, when the provider reports them. The
   *  origin is the virtual-desktop corner (negative on a monitor left of /
   *  above the primary one). */
  display?: { x?: number; y?: number; width: number; height: number };
  /** Explicit opt-in for elements outside the visible display. */
  allowOffscreen?: boolean;
}

/**
 * Accessibility action tokens that can satisfy an action type. Compared
 * case-insensitively against `UIElement.actions`; providers that do not expose
 * an action list skip the check rather than guessing.
 */
const ACTION_SUPPORT_TOKENS: Partial<Record<ActionType, RegExp>> = {
  click_element: /invoke|press|click|select|toggle|expand|default|activate/i,
  double_click: /invoke|press|click|default|activate/i,
  type_text: /value|text|editable|set/i,
  scroll: /scroll|wheel/i,
  perform_secondary_action: /expand|collapse|toggle|select|menu|invoke|press|click|show/i,
};

export function preflightAction(input: PreflightInput): PreflightResult {
  const { action, element } = input;

  // Coordinate/physical actions have no element to validate; the capability
  // and focus policy checks in the host cover them.
  if (!element) {
    if (action.elementId || action.ref) {
      return {
        ok: false,
        code: 'TARGET_NOT_FOUND',
        error: `Element ${action.ref ?? action.elementId} is no longer in the current snapshot`,
        retryable: true,
        suggestion:
          'Refresh the screen (view_screen) and retry with a fresh ref, or use a coordinate action if the element is purely visual.',
      };
    }
    return { ok: true };
  }

  if (element.enabled === false) {
    return {
      ok: false,
      code: 'ELEMENT_DISABLED',
      error: `Element "${element.label ?? element.elementId}" (${element.role}) is disabled`,
      retryable: true,
      suggestion:
        'The control may enable after another step (dialog load, permission, prior field). Re-observe and retry, or choose a different element.',
    };
  }

  const { width, height, x, y } = element.bounds ?? { x: 0, y: 0, width: 0, height: 0 };
  if (
    !Number.isFinite(x) ||
    !Number.isFinite(y) ||
    !Number.isFinite(width) ||
    !Number.isFinite(height) ||
    width <= 0 ||
    height <= 0
  ) {
    return {
      ok: false,
      code: 'ELEMENT_GEOMETRY_INVALID',
      error: `Element "${element.label ?? element.elementId}" has invalid bounds (${width}x${height} at ${x},${y})`,
      retryable: true,
      suggestion:
        'The window may be minimized or the element virtualized. Restore the window (focus_app), refresh the snapshot, and retry.',
    };
  }

  if (element.offscreen === true && !input.allowOffscreen) {
    return {
      ok: false,
      code: 'ELEMENT_OFFSCREEN',
      error: `Element "${element.label ?? element.elementId}" is reported offscreen by the provider`,
      retryable: true,
      suggestion:
        'Scroll it into view, maximize the window, or pass allow_offscreen=true for a background semantic action that does not need visibility.',
    };
  }

  if (!input.allowOffscreen && input.display && isEntirelyOffscreen(element, input.display)) {
    return {
      ok: false,
      code: 'ELEMENT_OFFSCREEN',
      error: `Element "${element.label ?? element.elementId}" is outside the visible display`,
      retryable: true,
      suggestion:
        'Scroll it into view, maximize the window, or pass allow_offscreen=true for a background semantic action that does not need visibility.',
    };
  }

  const support = ACTION_SUPPORT_TOKENS[action.type];
  const actions = element.actions ?? [];
  // A text role is a valid text-entry target even without an advertised
  // action: macOS text areas expose only AXShowMenu, yet AXValue is settable.
  const textRole =
    action.type === 'type_text' && /text|editor|search|combo/i.test(element.role ?? '');
  if (support && actions.length > 0 && !textRole && !actions.some((token) => support.test(token))) {
    return {
      ok: false,
      code: 'ELEMENT_NO_ACTION',
      error: `Element "${element.label ?? element.elementId}" (${element.role}) exposes no action for ${action.type}: [${actions.join(', ')}]`,
      retryable: false,
      suggestion:
        action.type === 'click_element'
          ? 'Use type_text for an editable field, or a coordinate click as an explicit fallback.'
          : 'Choose an element that supports this action, or use a coordinate/physical fallback.',
    };
  }

  return { ok: true };
}

export function isEntirelyOffscreen(
  element: UIElement,
  display: { x?: number; y?: number; width: number; height: number },
): boolean {
  const { x, y, width, height } = element.bounds;
  // The display rectangle is the virtual desktop: its origin is non-zero when
  // a monitor sits left of / above the primary one.
  const left = display.x ?? 0;
  const top = display.y ?? 0;
  return (
    x + width <= left || y + height <= top || x >= left + display.width || y >= top + display.height
  );
}
