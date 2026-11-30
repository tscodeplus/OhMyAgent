/**
 * Judge ledger audit runtime — DIAGNOSTIC, not a control loop.
 *
 * This module used to be the automatic promotion path: it ran the gates in
 * `src/judge/autopilot.ts` over the ledger and wrote `judge.modes` in
 * config.yaml on its own. That loop was retired (action #8): on a real device
 * the gates are unreachable — promotion needs comparable samples AND at least
 * one divergence from the rule floor, and a point that never diverges never
 * accumulates them — so every point sat in shadow forever while still paying
 * for judge calls (163 calls / 29 days, 0.7 per point per day, 10% timeouts,
 * 8.6% of calls changing anything).
 *
 * What remains is the read path: collect the ledger, compute the per-point
 * statistics and gate verdicts, and report them. Nothing here writes
 * config.yaml, flips a point to active, or triggers a config reload. The
 * periodic pass only runs when `judge.autopilot.enabled` is true (default
 * false).
 */

import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { AppConfig } from './types.js';
import type { JudgeSectionConfig, JudgeMode } from '../judge/types.js';
import { defaultJudgeModeFor } from '../judge/types.js';
import {
  collectLedger,
  PROMOTION_WINDOW_DAYS,
  runAudit,
  type AuditDecision,
  type LedgerLike,
  type PointStats,
} from '../judge/autopilot.js';
import { judgeIdsForChain } from '../judge/judge-resolver.js';
import { DECISION_POINT_IDS } from '../judge/decisions/registry.js';

/** Durable trace of the last audit (survives restarts). */
interface AutopilotState {
  /**
   * Last completed audit — written on every pass so "why is this point still
   * shadow" is answerable from disk instead of only from the process log.
   */
  lastRun?: {
    ranAt: string;
    /** Gate verdicts (what the retired loop WOULD have done) — diagnostic only. */
    promote?: string[];
    demote?: string[];
    /** Set when the audit itself failed (e.g. the ledger is unreadable). */
    error?: string;
  };
}

/** Structural logger subset — accepts pino Logger or FastifyBaseLogger. */
export interface AutopilotLogger {
  debug(msg: string, ...o: unknown[]): void;
  info(obj: unknown, msg?: string): void;
  warn(obj: unknown, msg?: string): void;
}

interface AutopilotDeps {
  /** Ledger base directory (same as JudgeLedger's). */
  ledgerDir: string;
  /** Judge section at wiring time (startup gate only — audits themselves
   * always re-read the LIVE config via getConfig()). */
  judge: JudgeSectionConfig | undefined;
  /** LIVE config snapshot at audit time (never a wiring-time copy — the user
   * may pin points active/shadow in the UI while the audit is running). */
  getConfig: () => AppConfig;
  logger: AutopilotLogger;
  /** Interval between audits. Default 6h. */
  intervalMs?: number;
  /** Injectable clock for tests. */
  now?: () => number;
}

const STATE_FILE = 'autopilot.json';

function readState(dir: string): AutopilotState {
  try {
    const raw = JSON.parse(readFileSync(join(dir, STATE_FILE), 'utf8')) as AutopilotState;
    if (raw && typeof raw === 'object' && raw.lastRun && typeof raw.lastRun.ranAt === 'string')
      return { lastRun: raw.lastRun };
  } catch {
    /* first run / corrupt file → start empty */
  }
  return {};
}

function writeState(dir: string, state: AutopilotState, logger?: AutopilotLogger): void {
  try {
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, STATE_FILE), `${JSON.stringify(state, null, 2)}\n`, 'utf8');
  } catch (err) {
    logger?.warn({ err }, 'Judge autopilot state write failed (non-fatal)');
  }
}

/**
 * Effective mode for every registered point
 * (`modes[pointId] ?? modes.default ?? defaultJudgeModeFor(pointId)`), so the
 * report can name the mode a point is actually in rather than a blanket
 * default.
 */
export function effectiveModes(judge: JudgeSectionConfig | undefined): Record<string, JudgeMode> {
  const modes: Record<string, JudgeMode> = {};
  const fallback = judge?.modes?.default;
  const registered = new Set(DECISION_POINT_IDS);
  for (const [point, mode] of Object.entries(judge?.modes ?? {})) {
    // A pruned point can still be named in config.yaml (the file predates the
    // prune). Reporting it would resurrect a dead row in the WebUI panel.
    if (point === 'default' || !registered.has(point)) continue;
    modes[point] = mode;
  }
  for (const point of DECISION_POINT_IDS) {
    modes[point] ??= fallback ?? defaultJudgeModeFor(point);
  }
  return modes;
}

export interface AutopilotReport {
  ranAt: string;
  /** Gate verdicts — what the retired promotion loop would have decided. */
  promote: string[];
  demote: string[];
  /**
   * Always empty: no point is managed by an automatic loop any more. Kept in
   * the payload so the WebUI telemetry panel keeps its "pinned vs managed"
   * distinction (everything is pinned now).
   */
  managed: Record<string, { promotedAt: string; demotedAt?: string }>;
  report: AuditDecision['report'];
  lastRun?: AutopilotState['lastRun'];
}

/**
 * One diagnostic audit pass — used by the interval timer, the manual trigger
 * route and the WebUI telemetry panel. Reads the ledger and reports; the
 * config is never touched.
 */
export async function auditOnce(deps: AutopilotDeps): Promise<AutopilotReport> {
  const now = deps.now ?? (() => Date.now());
  // One snapshot per pass: modes, chain identity and the ledger filter must all
  // come from the same config, or a hot reload mid-audit mixes two policies.
  const appConfig = deps.getConfig();
  if (!appConfig.judge?.enabled) {
    // Kernel disabled (hot-reload race or user off-switch): complete no-op.
    const state = readState(deps.ledgerDir);
    return {
      ranAt: new Date(now()).toISOString(),
      promote: [],
      demote: [],
      managed: {},
      report: [],
      ...(state.lastRun ? { lastRun: state.lastRun } : {}),
    };
  }
  const collected = collectLedger(deps.ledgerDir, promotionFilter(appConfig, now()));
  // Retired points keep their historical ledger lines; the report only covers
  // the points that are still wired.
  const stats = new Map(
    [...collected.stats].filter(([pointId]) => DECISION_POINT_IDS.includes(pointId)),
  );
  const entries = collected.entries.filter((e) => DECISION_POINT_IDS.includes(e.pointId));
  const current = effectiveModes(appConfig.judge);
  const decision: AuditDecision = runAudit({
    stats,
    entries,
    currentModes: current,
    managed: {},
  });

  const lastRun = {
    ranAt: new Date(now()).toISOString(),
    promote: decision.promote,
    demote: decision.demote,
  };
  writeState(deps.ledgerDir, { lastRun }, deps.logger);

  for (const point of decision.report) {
    if (point.decision !== 'hold') {
      deps.logger.info(
        {
          pointId: point.pointId,
          decision: point.decision,
          samples: point.stats.total,
          comparable: point.stats.comparable,
          // One line per point: the English text is the log's own rendering of
          // the structured reasons the WebUI localizes.
          reasons: point.reasons.map((r) => r.message),
        },
        `Judge gate would ${point.decision} decision point (diagnostic only)`,
      );
    }
  }

  return {
    ranAt: lastRun.ranAt,
    promote: decision.promote,
    demote: decision.demote,
    managed: {},
    report: decision.report,
    lastRun,
  };
}

/**
 * Which ledger entries the audit may count: only the last
 * {@link PROMOTION_WINDOW_DAYS} days and only judges the CURRENT chain can
 * produce. A provider/model swap therefore retires the old history instead of
 * letting it vouch for the new model; fallback lines (no judgeId) always stay.
 */
function promotionFilter(
  appConfig: AppConfig,
  now: number,
): { sinceMs: number; judgeIds?: Set<string> } {
  const judgeIds = judgeIdsForChain(appConfig.judge);
  return {
    sinceMs: now - PROMOTION_WINDOW_DAYS * 24 * 60 * 60 * 1000,
    ...(judgeIds ? { judgeIds } : {}),
  };
}

/** Record a failed audit so the WebUI can show it instead of silence. */
export function recordAuditFailure(
  deps: AutopilotDeps,
  err: unknown,
  at = deps.now?.() ?? Date.now(),
): void {
  writeState(
    deps.ledgerDir,
    {
      lastRun: {
        ranAt: new Date(at).toISOString(),
        error: err instanceof Error ? err.message : String(err),
      },
    },
    deps.logger,
  );
}

/**
 * Start the diagnostic audit loop. Returns a stop function. Inert (no timer)
 * unless the kernel is enabled AND `judge.autopilot.enabled` is true — the
 * audit changes nothing, so running it by default would be pure I/O.
 */
export function startJudgeAutopilot(deps: AutopilotDeps): () => void {
  if (!deps.judge?.enabled || deps.judge.autopilot?.enabled !== true) {
    deps.logger.debug('Judge ledger audit not started (judge.enabled/autopilot.enabled off)');
    return () => {};
  }
  const intervalMs = deps.intervalMs ?? 6 * 60 * 60 * 1000;
  const runAuditPass = () =>
    void auditOnce(deps).catch((err: unknown) => {
      recordAuditFailure(deps, err);
      deps.logger.warn({ err }, 'Judge ledger audit failed');
    });
  const initial = setTimeout(runAuditPass, 30_000);
  const timer = setInterval(runAuditPass, intervalMs);
  timer.unref?.();
  initial.unref?.();
  deps.logger.info({ intervalMs }, 'Judge ledger audit started (diagnostic only)');
  return () => {
    clearTimeout(initial);
    clearInterval(timer);
  };
}

/** Re-export for the manual-trigger route. */
export { auditOnce as runAuditOnce };
export type { PointStats, LedgerLike };
