/**
 * Per-turn reasoning strength, kept for footer display.
 *
 * The strength a turn runs at is two values, not one:
 *   - `policy` — what the turn asked for: `auto` or a concrete level;
 *   - `level`  — what it actually runs at.
 *
 * `auto` is a *policy*, never a thinking level: reasoning-policy.ts turns it
 * into a concrete level per turn, and that concrete level is what the footer
 * must show. Reporting only the policy (`自动`) would repeat the user's input;
 * reporting only the level (`高`) would hide that the gateway chose it. The
 * footer therefore composes both (`自动→高`) when they differ.
 *
 * `level` can still be `auto` for a model that decides its own strength on the
 * wire (no explicit level reaches the provider). The record is a plain string
 * pair — never validate it against the concrete-level list, or such a model
 * would lose its footer entry.
 *
 * The values are recorded by the agent factory, which is the only place that
 * knows both (resolveModel returns them together), and read later by the
 * event bridge (live footer), the message persister (history footer) and the
 * channel dispatchers. A WeakMap is used instead of an `agent.ohmyagent_*`
 * field because this is display state, not agent behaviour — it must not
 * survive into pi-mono's `Agent` type surface.
 */

import type { Agent } from '../pi-mono/agent/agent.js';

export interface TurnReasoningStrength {
  /** Policy the turn asked for: `auto` or a concrete level. */
  policy: string;
  /** Level the turn actually runs at. May be `auto` (model decides). */
  level: string;
}

const records = new WeakMap<Agent, TurnReasoningStrength>();

/** Record the turn's strength right after the agent is built. */
export function rememberTurnReasoning(
  agent: Agent,
  policy: string | undefined,
  level: string | undefined,
): void {
  if (!policy || !level) return;
  records.set(agent, { policy, level });
}

/** Strength for the turn this agent is running, or undefined for a bare agent. */
export function getTurnReasoning(agent: Agent | undefined): TurnReasoningStrength | undefined {
  return agent ? records.get(agent) : undefined;
}
