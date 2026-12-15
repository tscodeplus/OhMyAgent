// src/computer-use/witness.ts
//
// Witness/diff contract for element actions (A5).
//
// Before an action the host captures the smallest observable state of the
// target (value/toggle/expand/selection/focus/window/element count); after the
// action it reads the state back and diffs. `verified` is only true when the
// diff proves a change the action was supposed to cause, so a no-op action
// cannot masquerade as success. `observedChanges` carries changed fields only.

import type { Action, ActionResult, AppState, UIElement } from './types.js';

export interface WitnessState {
  value?: string;
  toggle?: string;
  expanded?: boolean;
  selected?: boolean;
  focusedElementId?: string;
  windowTitle?: string;
  elementCount?: number;
}

export const WITNESS_KEYS = [
  'value',
  'toggle',
  'expanded',
  'selected',
  'focusedElementId',
  'windowTitle',
  'elementCount',
] as const;

export type WitnessKey = (typeof WITNESS_KEYS)[number];

/** Capture the witness fields that exist in a state (and target element). */
export function captureWitness(
  state: Pick<AppState, 'elements' | 'focusedElementId' | 'windowTitle'>,
  element?: UIElement | null,
): WitnessState {
  const witness: WitnessState = {
    focusedElementId: state.focusedElementId,
    windowTitle: state.windowTitle,
    elementCount: state.elements.length,
  };
  if (element) {
    // A password/secret field's value must never leave the element.
    if (typeof element.value === 'string' && element.sensitive !== true) {
      witness.value = element.value;
    }
    if (element.checked !== undefined) {
      witness.toggle = element.checked === 'mixed' ? 'mixed' : element.checked ? 'on' : 'off';
    }
    if (element.expanded !== undefined) witness.expanded = element.expanded;
    if (element.selected !== undefined) witness.selected = element.selected;
  }
  // Drop undefined so a diff never reports a key that did not exist before.
  return pruneUndefined(witness);
}

/** Changed witness fields only, as a stable plain object. */
export function diffWitness(before: WitnessState, after: WitnessState): Record<string, unknown> {
  const changes: Record<string, unknown> = {};
  for (const key of WITNESS_KEYS) {
    const prev = before[key];
    const next = after[key];
    // A key that disappeared is not a proof of change: recording
    // `changes[key] = undefined` let a vanished target mark the action verified.
    if (next === undefined) continue;
    if (prev !== next) changes[key] = next;
  }
  return changes;
}

/**
 * Witness fields that can prove an action's intent. A click on a control may
 * toggle/expand/select/set a value or move focus; text input must change the
 * value; a key press may commit a value or open a window.
 */
export function witnessIntentForAction(action: Action): WitnessKey[] {
  switch (action.type) {
    case 'type_text':
      return ['value'];
    case 'press_key':
      return ['value', 'focusedElementId', 'windowTitle', 'elementCount'];
    case 'click_element':
    case 'double_click':
    case 'perform_secondary_action':
      // A tooltip/menu opening is not proof that the click did what was
      // intended: only a state change of the target counts.
      return ['toggle', 'expanded', 'selected', 'value', 'focusedElementId'];
    case 'scroll':
      return ['windowTitle', 'elementCount'];
    case 'click_point':
    case 'drag':
      return ['focusedElementId', 'windowTitle', 'elementCount'];
    default:
      return [];
  }
}

export interface WitnessVerification {
  verified: boolean;
  observedChanges?: Record<string, unknown>;
  reason?: string;
}

export function verifyActionWitness(
  action: Action,
  before: WitnessState,
  after: WitnessState,
): WitnessVerification {
  const changes = diffWitness(before, after);
  const changedKeys = Object.keys(changes);
  if (changedKeys.length === 0) {
    return {
      verified: false,
      reason: `no witness field changed (expected one of: ${witnessIntentForAction(action).join(', ') || 'none'})`,
    };
  }
  const intent = witnessIntentForAction(action);
  const intended = changedKeys.filter((key) => (intent as string[]).includes(key));
  if (intended.length === 0) {
    return {
      verified: false,
      observedChanges: changes,
      reason: `changed fields (${changedKeys.join(', ')}) do not prove ${action.type}`,
    };
  }
  return { verified: true, observedChanges: changes };
}

/**
 * Fill witness fields into an action result. Provider-reported evidence
 * (`verified` or `observedChanges`) always wins: the host never overwrites a
 * platform helper's own readback with a weaker generic diff.
 */
export function applyWitnessToResult(
  result: ActionResult,
  action: Action,
  before: WitnessState,
  after: WitnessState,
): ActionResult {
  if (!result.ok) return result;
  if (result.verified !== undefined || result.observedChanges !== undefined) {
    return result;
  }
  const verification = verifyActionWitness(action, before, after);
  return {
    ...result,
    verified: verification.verified,
    ...(verification.observedChanges ? { observedChanges: verification.observedChanges } : {}),
    ...(verification.reason ? { verificationReason: verification.reason } : {}),
  };
}

function pruneUndefined(witness: WitnessState): WitnessState {
  const out: WitnessState = {};
  for (const key of WITNESS_KEYS) {
    if (witness[key] !== undefined) {
      (out as Record<string, unknown>)[key] = witness[key];
    }
  }
  return out;
}
