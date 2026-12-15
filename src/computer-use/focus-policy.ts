import type { ComputerUseFocusFallbackPolicy } from '../app/types.js';

export const FOCUS_FALLBACK_APPROVAL_REASON =
  'This action may need to take keyboard focus, raise the target window, or move/inject physical input. computer_use.focus_fallback_policy=require_approval asks for explicit approval for that focus/foreground fallback.';

const FOCUS_FALLBACK_ACTIONS = new Set(['click_point', 'press_key', 'drag']);

/**
 * v1 heuristic for actions that may need foreground/focus or physical input.
 * Semantic element actions (Invoke/Value/AXPress/AT-SPI/PostMessage) are
 * intentionally excluded; provider-declared effects are the follow-up.
 */
export function isComputerUseFocusFallbackAction(args: unknown): boolean {
  if (!args || typeof args !== 'object') return false;
  const record = args as Record<string, unknown>;
  const action =
    typeof record.action === 'string'
      ? record.action
      : typeof record.type === 'string'
        ? record.type
        : '';

  if (FOCUS_FALLBACK_ACTIONS.has(action)) return true;

  // A coordinate double-click has no element ref. An element double-click is
  // still a semantic action until a provider reports a foreground effect.
  if (action === 'double_click') {
    const hasElementRef =
      typeof record.element_id === 'string' || typeof record.elementId === 'string';
    return !hasElementRef;
  }

  return false;
}

export function focusFallbackApprovalRequired(
  policy: ComputerUseFocusFallbackPolicy | undefined,
  args: unknown,
): boolean {
  return (
    (policy ?? 'require_approval') === 'require_approval' && isComputerUseFocusFallbackAction(args)
  );
}
