// src/computer-use/effects.ts
//
// Declared side effects of a Computer Use action (A1/A2).
//
// Providers declare what an action will do *before* dispatching it, and report
// what actually happened on the ActionResult. The policy layer reads the same
// declaration instead of guessing from the action type. The whole vocabulary
// lives here so no provider scatters its own focus/clipboard/pointer checks.

import type { ActionEffect, ActionType } from './types.js';

/** Canonical order used for stable output and comparisons. */
export const ACTION_EFFECT_ORDER: readonly ActionEffect[] = [
  'observe',
  'semantic_write',
  'focus_steal',
  'cursor_move',
  'clipboard_write',
  'physical_input',
];

/**
 * Effects that describe a real-world side effect outside the target's
 * accessibility tree. `focus_fallback_policy` constrains these.
 */
export const FOCUS_AFFECTING_EFFECTS: readonly ActionEffect[] = [
  'focus_steal',
  'cursor_move',
  'physical_input',
];

const EFFECT_SET = new Set<string>(ACTION_EFFECT_ORDER);

export function isActionEffect(value: unknown): value is ActionEffect {
  return typeof value === 'string' && EFFECT_SET.has(value);
}

/**
 * Validate and canonicalize a caller/provider supplied effect list.
 * Returns `undefined` when the value is absent so callers can fall back,
 * and `[]` when it is an explicitly empty declaration.
 */
export function normalizeActionEffects(value: unknown): ActionEffect[] | undefined {
  if (value === undefined || value === null) return undefined;
  if (!Array.isArray(value)) return undefined;
  const set = new Set<ActionEffect>();
  for (const item of value) {
    if (isActionEffect(item)) set.add(item);
  }
  return canonicalEffects(set);
}

export function effectsRequireFocusFallback(effects: readonly ActionEffect[]): boolean {
  return effects.some((effect) => FOCUS_AFFECTING_EFFECTS.includes(effect));
}

export function formatActionEffects(effects: readonly ActionEffect[] | undefined): string {
  if (!effects || effects.length === 0) return 'none';
  return canonicalEffects(effects).join('+');
}

// ---------------------------------------------------------------------------
// Declaration table
// ---------------------------------------------------------------------------

export interface EffectDeclarationInput {
  /** Provider platform (`win32` | `darwin` | `linux` | `android` | `sandbox`). */
  platform?: string;
  actionType: ActionType;
  /** An element was targeted (elementId/ref/snapshotElement). */
  hasElement?: boolean;
  /** Explicit coordinates were supplied. */
  hasCoordinates?: boolean;
}

/**
 * Declare the effects an action is expected to have on a platform.
 *
 * This is the single table every provider delegates to: a semantic pattern
 * action is a background write, a coordinate/physical route is pointer +
 * synthesized input, and only the Windows coordinate route additionally
 * activates the foreground window. Observed mechanisms refine the result
 * afterwards in {@link reconcileActionEffects}.
 */
export function declareActionEffects(input: EffectDeclarationInput): ActionEffect[] {
  const { actionType, hasElement } = input;
  const platform = normalizeEffectPlatform(input.platform);
  const windows = platform === 'win32';
  const linux = platform === 'linux';
  const darwin = platform === 'darwin';

  switch (actionType) {
    case 'stop':
      return [];
    case 'click_element':
    case 'perform_secondary_action':
      return ['semantic_write'];
    case 'double_click':
      return hasElement ? ['semantic_write'] : coordinateEffects(windows);
    case 'click_point':
    case 'drag':
      return coordinateEffects(windows);
    case 'type_text':
      if (hasElement) return ['semantic_write'];
      // Windows types through the focused element's UIA pattern/PostMessage;
      // Linux and macOS fall back to real key/clipboard injection.
      return windows ? ['semantic_write'] : ['physical_input'];
    case 'press_key':
      // Synthesized key input on every platform. On Windows the helper may
      // need to foreground the target for apps whose UIA elements have no
      // native hwnd, so the declaration includes focus_steal (approval-gated);
      // the observed PostMessage mechanism reconciles it back off.
      return windows ? ['focus_steal', 'physical_input'] : ['physical_input'];
    case 'scroll':
      if (hasElement) return ['semantic_write'];
      return linux || darwin ? ['physical_input'] : ['semantic_write'];
    default:
      return [];
  }
}

/**
 * The tool surface says `windows`, the provider layer says `win32`; macOS has
 * several spellings too. One canonical value keeps the declaration table exact.
 */
export function normalizeEffectPlatform(platform: string | undefined): string | undefined {
  if (!platform) return undefined;
  const normalized = platform.trim().toLowerCase();
  if (normalized === 'windows' || normalized === 'win' || normalized === 'win32') return 'win32';
  if (
    normalized === 'macos' ||
    normalized === 'osx' ||
    normalized === 'mac' ||
    normalized === 'darwin'
  ) {
    return 'darwin';
  }
  if (normalized === 'linux' || normalized === 'android' || normalized === 'sandbox') {
    return normalized;
  }
  return normalized;
}

function coordinateEffects(windows: boolean): ActionEffect[] {
  return windows
    ? ['focus_steal', 'cursor_move', 'physical_input']
    : ['cursor_move', 'physical_input'];
}

// ---------------------------------------------------------------------------
// Observed-mechanism reconciliation
// ---------------------------------------------------------------------------

export interface ObservedActionFacts {
  mechanism?: string;
  focusStolen?: boolean;
  foregroundRestored?: boolean;
}

const PHYSICAL_MECHANISM_RE = /xdotool|osascript|physical|sendinput|sendkeys|cgevent|postkey/i;
const COORDINATE_MECHANISM_RE = /coordinate|mousemove|mouse_event|click_point/i;
const FOCUS_MECHANISM_RE = /setfocus|setforeground|attachthreadinput|activate|focus/i;
const BACKGROUND_MECHANISM_RE = /^(postmessage|sendmessage)/i;
const CLIPBOARD_MECHANISM_RE = /clipboard|paste/i;

/**
 * Reconcile the pre-dispatch declaration with what the provider reports after
 * execution. A mechanism can add an effect the declaration missed (an
 * osascript fallback is physical input) or remove one it disproves (a
 * background PostMessage did not raise the window).
 */
export function reconcileActionEffects(
  declared: readonly ActionEffect[],
  observed: ObservedActionFacts = {},
): ActionEffect[] {
  const set = new Set<ActionEffect>(declared);
  const mechanism = observed.mechanism ?? '';

  if (PHYSICAL_MECHANISM_RE.test(mechanism)) set.add('physical_input');
  if (COORDINATE_MECHANISM_RE.test(mechanism)) set.add('cursor_move');
  if (CLIPBOARD_MECHANISM_RE.test(mechanism)) set.add('clipboard_write');
  if (FOCUS_MECHANISM_RE.test(mechanism)) set.add('focus_steal');
  if (BACKGROUND_MECHANISM_RE.test(mechanism)) set.delete('focus_steal');

  if (observed.focusStolen === true) {
    set.add('focus_steal');
  } else if (observed.focusStolen === false && !FOCUS_MECHANISM_RE.test(mechanism)) {
    set.delete('focus_steal');
  }

  return canonicalEffects(set);
}

function canonicalEffects(effects: Iterable<ActionEffect>): ActionEffect[] {
  const set = new Set(effects);
  return ACTION_EFFECT_ORDER.filter((effect) => set.has(effect));
}
