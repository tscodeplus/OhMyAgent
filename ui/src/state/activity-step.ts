/**
 * What the running strip's one-line header should name, decided from the
 * activity record alone.
 *
 * Kept out of `ActivityTrace` (and out of JSX) so the rule is testable without a
 * DOM — it is the part of the header that kept going wrong:
 *
 *   - The headline used to be "the newest timeline entry, if it is a tool". Any
 *     row appended AFTER a call (a `tool.risk` judge verdict, a skill
 *     activation, the reasoning run that follows the call) took the name away
 *     from a call that was still executing — the timeline knew which call was
 *     running, the header asked the wrong question.
 *   - `activity.toolName` (the phase's own claim) was only consulted while the
 *     timeline was still empty, which is true for the first seconds of a turn
 *     and never again. So a phase that said "tool: bash" rendered "调用工具".
 *
 * Order: the call that is still executing → the newest step when it is a skill
 * (a skill activation *is* where the turn is) → the judge while the kernel is
 * blocking the turn → the tool phase's own name → nothing (the caller falls back
 * to the phase label, which is the honest answer for "the model is thinking").
 */
import type { ActivityTool, ChatActivity } from './chat-stream-store';
import { describeToolCall } from '../utils/toolLabel';

export type CurrentStep =
  | { kind: 'tool'; title: string; label: string }
  | { kind: 'skill'; title: string }
  /** `pointId` is the decision point (`tool.risk`, …); '' when unknown. */
  | { kind: 'judge'; pointId: string };

function toolStep(name: string, args: unknown): CurrentStep {
  return { kind: 'tool', title: name, label: describeToolCall(name, args) };
}

/**
 * The step the header names, or null when no step is current (cold start, or a
 * call that ended and whose result the model is now thinking about).
 */
export function describeCurrentStep(activity: ChatActivity | null | undefined): CurrentStep | null {
  if (!activity) return null;
  const entries = activity.entries ?? [];
  let lastEntry: (typeof entries)[number] | undefined;
  let runningTool: ActivityTool | undefined;
  for (let i = entries.length - 1; i >= 0; i -= 1) {
    const entry = entries[i]!;
    lastEntry ??= entry;
    if (entry.kind === 'tool' && entry.tool.call.status === 'running') {
      runningTool = entry.tool;
      break;
    }
  }

  // A call is still holding the turn up: name it, whatever else the timeline
  // says. This is the tool the user is waiting on, and the one a judge row or a
  // reasoning run must not hide.
  if (runningTool) return toolStep(runningTool.call.name, runningTool.call.arguments);

  if (lastEntry?.kind === 'skill') return { kind: 'skill', title: lastEntry.name };

  if (activity.phase === 'judging') {
    return {
      kind: 'judge',
      pointId: lastEntry?.kind === 'judge' ? lastEntry.pointId : (activity.judgePoint ?? ''),
    };
  }

  if (activity.phase === 'tool') {
    // The newest row when it is the call this phase is about (a settled call the
    // server still reports as the phase), otherwise the phase's own name — the
    // row can be missing entirely (a gated call whose row the pause card
    // closed) or the newest row can be something else (a judge verdict).
    const lastTool = lastEntry?.kind === 'tool' ? lastEntry.tool : undefined;
    if (lastTool) return toolStep(lastTool.call.name, lastTool.call.arguments);
    if (activity.toolName) return toolStep(activity.toolName, null);
  }

  return null;
}
