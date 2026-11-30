/**
 * The pruned judge kernel (action #8): six decision points are gone from the
 * wired set, plus `testlog.fold` (judged pass removed; the pure rule layer
 * stays), and no hook may still subscribe to them.
 *
 * A "wired" point is three things at once: a DECISION_POINTS entry, a
 * registered DecisionSpec, and at least one caller that consults the engine.
 * Leaving the caller behind was the failure mode this test exists for — the
 * point would keep paying for judge calls (and could still be flipped active
 * from config.yaml) while the registry says it does not exist.
 */

import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  DECISION_POINTS,
  DECISION_POINT_IDS,
  DECISION_SPECS,
  decisionSpecFor,
} from '../../src/judge/decisions/registry.js';
import {
  DEFAULT_JUDGE_MODE,
  SHADOW_BY_DEFAULT,
  defaultJudgeModeFor,
  resolveJudgeMode,
} from '../../src/judge/types.js';

/** Point id → the hook symbol that used to consult it. */
const PRUNED = {
  'intent.classify': 'judgeIntentAtTurnStart',
  'turn.completion': 'judgeTurnCompletion',
  'turn.drift': 'judgeTurnDrift',
  'channel.triage': 'triageGroupGateway',
  'notify.routing': 'judgeProactiveNotifyRoute',
  'context.forget': 'judgeContextForget',
  'testlog.fold': 'judgeFoldBlocks',
} as const;

const SURVIVING = [
  'tool.admission',
  'skills.disclosure',
  'memory.capture',
  'memory.worth',
  'memory.merge',
  'memory.inject',
  'context.compact',
  'tool.preselect',
  'tool.risk',
  'injection.screen',
];

const REPO = new URL('../../', import.meta.url).pathname.replace(/^\/([A-Za-z]:)/u, '$1');

/** Every TypeScript source file under src/ and extensions/. */
function sourceFiles(dir: string, out: string[] = []): string[] {
  for (const name of readdirSync(dir)) {
    if (name === 'node_modules' || name === 'pi-mono') continue;
    const full = join(dir, name);
    if (statSync(full).isDirectory()) sourceFiles(full, out);
    else if (name.endsWith('.ts')) out.push(full);
  }
  return out;
}

describe('pruned decision points', () => {
  it('are no longer registered', () => {
    for (const pointId of Object.keys(PRUNED)) {
      expect(DECISION_POINT_IDS).not.toContain(pointId);
      expect(DECISION_SPECS[pointId]).toBeUndefined();
      expect(decisionSpecFor(pointId)).toBeUndefined();
      expect(DECISION_POINTS.some((p) => p.id === pointId)).toBe(false);
    }
    expect(DECISION_POINT_IDS).toEqual(SURVIVING);
  });

  it('no longer have a spec or hook module', () => {
    const files = [
      'src/judge/decisions/intent-classify.ts',
      'src/judge/decisions/turn-drift.ts',
      'src/judge/decisions/turn-completion.ts',
      'src/judge/decisions/channel-triage.ts',
      'src/judge/decisions/notify-routing.ts',
      'src/judge/decisions/context-forget.ts',
      'src/judge/hooks/channel-triage.ts',
      'src/judge/hooks/notify-routing.ts',
      'src/judge/hooks/context-forget.ts',
    ];
    for (const file of files) expect(existsSync(join(REPO, file)), file).toBe(false);
  });

  it('no hook subscribes to them', () => {
    const files = [...sourceFiles(join(REPO, 'src')), ...sourceFiles(join(REPO, 'extensions'))];
    // Guard against a vacuous pass: the scan has to cover the real tree.
    expect(files.length).toBeGreaterThan(100);
    const offenders: string[] = [];
    for (const file of files) {
      const text = readFileSync(file, 'utf8');
      for (const symbol of Object.values(PRUNED)) {
        if (new RegExp(`\\b${symbol}\\b`, 'u').test(text)) {
          offenders.push(`${file}: ${symbol}`);
        }
      }
    }
    expect(offenders).toEqual([]);
  });

  it('default every point to active, except the irreversible ones', () => {
    // mu ships {"modes":{"default":"active"}}: the verdict acts unless config
    // says otherwise, and the ledger — not a shadow period — shows whether the
    // calls pay for themselves.
    expect(DEFAULT_JUDGE_MODE).toBe('active');
    expect(SHADOW_BY_DEFAULT).toEqual(['memory.merge']);
    for (const pointId of SHADOW_BY_DEFAULT) {
      expect(DECISION_POINT_IDS, pointId).toContain(pointId); // never a dead id
      expect(defaultJudgeModeFor(pointId)).toBe('shadow');
    }
    for (const pointId of DECISION_POINT_IDS) {
      if (SHADOW_BY_DEFAULT.includes(pointId)) continue;
      expect(defaultJudgeModeFor(pointId), pointId).toBe('active');
    }
  });
});

describe('resolveJudgeMode — the one precedence rule', () => {
  it('prefers the point entry, then the blanket default, then the point default', () => {
    expect(resolveJudgeMode({ 'tool.risk': 'off' }, 'tool.risk')).toBe('off');
    expect(resolveJudgeMode({ default: 'shadow' }, 'tool.risk')).toBe('shadow');
    // No blanket and no entry → the point's own default, including the
    // irreversible exception that used to drift between panels.
    expect(resolveJudgeMode({}, 'tool.risk')).toBe('active');
    expect(resolveJudgeMode({}, 'memory.merge')).toBe('shadow');
    expect(resolveJudgeMode(undefined, 'memory.merge')).toBe('shadow');
    // A blanket default is bulk statement; the irreversible exception outranks
    // it, so `default: active` cannot enable the merge judge on its own.
    expect(resolveJudgeMode({ default: 'active' }, 'memory.merge')).toBe('shadow');
    expect(resolveJudgeMode({ default: 'active' }, 'tool.risk')).toBe('active');
    expect(resolveJudgeMode({ default: 'active', 'memory.merge': 'active' }, 'memory.merge')).toBe(
      'active',
    );
    // A point entry beats the blanket in both directions.
    expect(resolveJudgeMode({ default: 'shadow', 'tool.risk': 'active' }, 'tool.risk')).toBe(
      'active',
    );
  });
});
