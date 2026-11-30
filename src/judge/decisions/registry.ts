/**
 * Decision-point registry — the points that can actually change behavior.
 *
 * Six points were removed from the wired set (`intent.classify`,
 * `turn.completion`, `turn.drift`, `channel.triage`, `notify.routing`,
 * `context.forget`). Each of them asks an abstract-existence question about the
 * conversation ("is this drifting?", "is this notification worth now?") with
 * no concrete pair of objects to compare, and four of the six sit on the reply
 * path or gate an irreversible action (a dropped group message, a withheld
 * notification, a pruned tool result). Measurement agreed: over 29 days of
 * ledger on a Termux instance (163 calls, 0.7 per point per day, 2219 ms mean /
 * 10.6 s p95, 10% timeouts) only 8.6% of calls changed any behavior — the
 * shadow cost bought nothing.
 *
 * The surviving points ask about a concrete pair the caller already holds
 * (chunk + tool output, memory + candidate, answer + prior memory), which is
 * where a judge can beat the rule floor.
 *
 * Note on variable-arity specs (`tool.admission`, `skills.disclosure`,
 * `memory.inject` and the judged `testlog.fold` pass): their question sets
 * depend on the caller's data (chunks / candidates / blocks), so the registered
 * instances are canonical single-question templates and the hooks build per-call
 * specs via the `create*Spec` factories in the spec modules.
 */

import type { DecisionSpec } from '../types.js';
import { toolAdmissionSpec } from './tool-admission.js';
import { testLogFoldSpec } from '../testlog-fold.js';
import { skillsDisclosureSpec } from './skills-disclosure.js';
import { memoryCaptureSpec } from './memory-capture.js';
import { memoryWorthSpec } from './memory-worth.js';
import { memoryMergeSpec } from './memory-merge.js';
import { memoryInjectSpec } from './memory-inject.js';
import { toolPreselectSpec } from '../../tools/tool-search/preselect.js';
import { contextCompactSpec } from './context-compact.js';
import { toolRiskSpec } from './tool-risk.js';
import { injectionScreenSpec } from './injection-screen.js';

export interface DecisionPointInfo {
  id: string;
  /** Question shapes the point uses (rule = no judge call). */
  kind: 'noul' | 'choice' | 'score' | 'rule';
  label: string;
  description: string;
  /** True when a phase-1 DecisionSpec is implemented for this point. */
  implemented: boolean;
}

export const DECISION_POINTS: readonly DecisionPointInfo[] = [
  {
    id: 'tool.admission',
    kind: 'noul',
    label: 'Tool output chunk admission',
    description:
      'Judged admission of long tool results: one noul per chunk, then rank+annotate — chunks below the keep threshold move to the end with a marker. Nothing is ever dropped.',
    implemented: true,
  },
  {
    id: 'testlog.fold',
    kind: 'rule',
    label: 'Test log exact repetition folding',
    description:
      'Pure-rule folding of byte-identical repeated test-log blocks; the judged goal-aware pass runs only in features.testLogFold: jev.',
    implemented: true,
  },
  {
    id: 'skills.disclosure',
    kind: 'noul',
    label: 'Skill disclosure relevance filter',
    description:
      'Relevance noul per trigger-matched candidate skill when hits are multiple or weak; gray keeps the skill.',
    implemented: true,
  },
  {
    id: 'memory.capture',
    kind: 'noul',
    label: 'Memory capture worthiness',
    description:
      'Is this message correcting the agent or setting a rule? Gating judged capture candidates (M2, src/memory).',
    implemented: true,
  },
  {
    id: 'memory.worth',
    kind: 'choice',
    label: 'Memory lesson worth',
    description:
      'useful-again / one-off / already-known for judged capture candidates — only useful-again persists (M2).',
    implemented: true,
  },
  {
    id: 'memory.merge',
    kind: 'choice',
    label: 'Memory merge relation',
    description:
      'duplicate / more-precise / contradicts / unrelated against the similar existing memory (M2, replaces the aux-LLM merge question).',
    implemented: true,
  },
  {
    id: 'memory.inject',
    kind: 'noul',
    label: 'Recalled-memory injection exclusion',
    description:
      'One noul per ranked recalled memory, inverted polarity: exclude it only at P(unrelated) >= 0.9. Never judges the current pool, never drops more than half, gray/timeout keeps all.',
    implemented: true,
  },
  {
    id: 'context.compact',
    kind: 'noul',
    label: 'Pre-compaction pruning',
    description:
      'Judged pruning before the LLM summary compression path; may skip the LLM summary entirely (M2, features.compact: judged).',
    implemented: true,
  },
  {
    id: 'tool.preselect',
    kind: 'noul',
    label: 'Tool preselection for the turn',
    description:
      'One noul per BM25 candidate, inverted polarity: drop a deferred tool from the suggestion block only at P(unrelated) >= 0.9. Never unlocks or removes a tool; gray/timeout keeps the BM25 order (action #3).',
    implemented: true,
  },
  {
    id: 'tool.risk',
    kind: 'noul',
    label: 'Command explicitly requested',
    description:
      'Did the user explicitly ask for this command? Tighten-only: may force an approval card, never auto-approve (M3).',
    implemented: true,
  },
  {
    id: 'injection.screen',
    kind: 'noul',
    label: 'Prompt-injection screening',
    description:
      'Per-paragraph screening of web/MCP results for AI-directed instructions (M3, tool-result ingestion).',
    implemented: true,
  },
];

export const DECISION_POINT_IDS: readonly string[] = DECISION_POINTS.map((p) => p.id);

/** Registered specs (canonical templates for variable-arity points). */
export const DECISION_SPECS: Readonly<Record<string, DecisionSpec>> = {
  'tool.admission': toolAdmissionSpec,
  'testlog.fold': testLogFoldSpec,
  'skills.disclosure': skillsDisclosureSpec,
  'memory.capture': memoryCaptureSpec,
  'memory.worth': memoryWorthSpec,
  'memory.merge': memoryMergeSpec,
  'memory.inject': memoryInjectSpec,
  'context.compact': contextCompactSpec,
  'tool.risk': toolRiskSpec,
  'injection.screen': injectionScreenSpec,
  'tool.preselect': toolPreselectSpec,
};

/** Spec for one point, when one is registered. */
export function decisionSpecFor(pointId: string): DecisionSpec | undefined {
  return DECISION_SPECS[pointId];
}
