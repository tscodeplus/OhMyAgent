import type { ComputerUseFocusFallbackPolicy } from '../app/types.js';
import type { ActionEffect, ActionType } from './types.js';
import {
  declareActionEffects,
  effectsRequireFocusFallback,
  formatActionEffects,
  normalizeActionEffects,
  normalizeEffectPlatform,
} from './effects.js';

export const FOCUS_FALLBACK_APPROVAL_REASON =
  'This action may need to take keyboard focus, raise the target window, or move/inject physical input. computer_use.focus_fallback_policy=require_approval asks for explicit approval for that focus/foreground fallback.';

const FOCUS_FALLBACK_ACTIONS = new Set(['click_point', 'press_key', 'drag']);

export const FORCE_OVERRIDE_APPROVAL_REASON =
  'force=true overrides the user-activity guard for this foreground/physical action. It never bypasses the declared focus_steal requirement or the foreground hand-back, and it needs explicit approval regardless of focus_fallback_policy.';

/**
 * True when the tool args ask to override the user-activity guard. `force`
 * is the tool parameter; `forceForeground`/`force_foreground` are accepted
 * aliases so a caller spelling the intent out still gets the approval gate.
 */
export function isComputerUseForceOverride(args: unknown): boolean {
  if (!args || typeof args !== 'object') return false;
  const record = args as Record<string, unknown>;
  return (
    record.force === true || record.forceForeground === true || record.force_foreground === true
  );
}

/** Tool action names mapped onto the provider action vocabulary. */
const TOOL_ACTION_TYPES: Record<string, ActionType> = {
  click: 'click_element',
  click_element: 'click_element',
  click_point: 'click_point',
  double_click: 'double_click',
  type_text: 'type_text',
  press_key: 'press_key',
  scroll: 'scroll',
  drag: 'drag',
  perform_secondary_action: 'perform_secondary_action',
  stop: 'stop',
};

export interface ResolvedActionEffects {
  effects: ActionEffect[];
  /** `declared` = provider/table declaration, `heuristic` = legacy action-type guess. */
  source: 'declared' | 'heuristic';
}

/**
 * Resolve the effects of a tool call.
 *
 * Priority: an explicit `effects`/`declared_effects` array on the args (set by
 * a provider-aware caller) → the shared declaration table for a known tool
 * action → the legacy action-type heuristic for anything unrecognized.
 */
export function resolveComputerUseActionEffects(args: unknown): ResolvedActionEffects {
  if (!args || typeof args !== 'object') {
    return { effects: [], source: 'heuristic' };
  }
  const record = args as Record<string, unknown>;

  const explicit = normalizeActionEffects(record.effects ?? record.declared_effects);
  if (explicit) return { effects: explicit, source: 'declared' };

  const actionName =
    typeof record.action === 'string'
      ? record.action
      : typeof record.type === 'string'
        ? record.type
        : '';
  const actionType = TOOL_ACTION_TYPES[actionName];
  if (actionType) {
    const hasElement =
      typeof record.element_id === 'string' ||
      typeof record.elementId === 'string' ||
      typeof record.ref === 'string';
    const hasCoordinates =
      (typeof record.x === 'number' && typeof record.y === 'number') ||
      (typeof record.to_x === 'number' && typeof record.to_y === 'number') ||
      (typeof record.from_x === 'number' && typeof record.from_y === 'number');
    return {
      effects: declareActionEffects({
        platform: normalizeEffectPlatform(
          typeof record.platform === 'string' ? record.platform : undefined,
        ),
        actionType,
        hasElement,
        hasCoordinates,
      }),
      source: 'declared',
    };
  }

  return { effects: legacyHeuristicEffects(record), source: 'heuristic' };
}

/**
 * Legacy action-type heuristic, kept only as the fallback when no declaration
 * exists (unknown tool action or an older caller that passes no effects).
 */
function legacyHeuristicEffects(record: Record<string, unknown>): ActionEffect[] {
  const action =
    typeof record.action === 'string'
      ? record.action
      : typeof record.type === 'string'
        ? record.type
        : '';

  if (FOCUS_FALLBACK_ACTIONS.has(action)) return ['focus_steal', 'physical_input'];

  // A coordinate double-click has no element ref. An element double-click is
  // still a semantic action until a provider reports a foreground effect.
  if (action === 'double_click') {
    const hasElementRef =
      typeof record.element_id === 'string' ||
      typeof record.elementId === 'string' ||
      typeof record.ref === 'string';
    return hasElementRef ? [] : ['focus_steal', 'physical_input'];
  }

  return [];
}

export function isComputerUseFocusFallbackAction(args: unknown): boolean {
  return effectsRequireFocusFallback(resolveComputerUseActionEffects(args).effects);
}

/** Approval reason that names the declared effects instead of a generic guess. */
export function focusFallbackApprovalReason(effects?: readonly ActionEffect[]): string {
  if (!effects || effects.length === 0) return FOCUS_FALLBACK_APPROVAL_REASON;
  const focusEffects = effects.filter((effect) =>
    ['focus_steal', 'cursor_move', 'physical_input', 'clipboard_write'].includes(effect),
  );
  if (focusEffects.length === 0) return FOCUS_FALLBACK_APPROVAL_REASON;
  return `This action declares ${formatActionEffects(focusEffects)} (possible focus/foreground, pointer, clipboard or synthesized input). ${FOCUS_FALLBACK_APPROVAL_REASON}`;
}

export function focusFallbackApprovalRequired(
  policy: ComputerUseFocusFallbackPolicy | undefined,
  args: unknown,
): boolean {
  return (policy ?? 'allow') === 'require_approval' && isComputerUseFocusFallbackAction(args);
}
