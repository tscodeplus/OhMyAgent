/**
 * Judge ledger audit runtime (src/app/judge-autopilot.ts) — DIAGNOSTIC.
 *
 * The audit still reads the ledger and computes the per-point statistics and
 * gate verdicts, but it must never write config.yaml, flip a point to active or
 * reload config: the automatic promotion loop is retired. These tests pin that:
 * a gate-passing shadow point is reported and nothing on disk changes.
 */

import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { parse } from 'yaml';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AppConfig } from '../../src/app/types.js';
import { auditOnce, startJudgeAutopilot } from '../../src/app/judge-autopilot.js';

const REAL = 'a1b2c3d4-1111-4222-8333-444455556666';

let root = '';
let configPath = '';
let ledgerDir = '';
let cleanup: (() => void) | undefined;

const CONFIG = [
  'judge:',
  '  enabled: true',
  '  provider: mock',
  '  model_ref: mock-1',
  '  modes:',
  '    memory.capture: shadow',
  '  features:',
  '    test_log_fold: "off"',
  '',
].join('\n');

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'judge-autopilot-run-'));
  configPath = join(root, 'config.yaml');
  ledgerDir = join(root, 'judge-ledger');
  writeFileSync(configPath, CONFIG);
  process.env.CONFIG_FILE = configPath;
  cleanup = () => {
    delete process.env.CONFIG_FILE;
    rmSync(root, { recursive: true, force: true });
  };
});

afterEach(() => cleanup?.());

const appConfig = () =>
  ({
    judge: parse(readFileSync(configPath, 'utf8')).judge,
  }) as unknown as AppConfig;

const silentLogger = () => ({ debug: vi.fn(), info: vi.fn(), warn: vi.fn() });

function seedLedger(entries: Array<Record<string, unknown>>): void {
  const month = '2026-02';
  mkdirSync(join(ledgerDir, month), { recursive: true });
  writeFileSync(
    join(ledgerDir, month, `${REAL}.jsonl`),
    entries.map((e) => JSON.stringify(e)).join('\n') + '\n',
  );
}

function judgedEntry(
  pointId: string,
  extra: Record<string, unknown> = {},
): Record<string, unknown> {
  return {
    pointId,
    sessionId: REAL,
    mode: 'shadow',
    source: 'judge',
    answers: {},
    latencyMs: 900,
    agree: true,
    ts: new Date().toISOString(),
    ...extra,
  };
}

describe('auditOnce (diagnostic)', () => {
  it('reports a gate-passing point WITHOUT writing config.yaml or reloading', async () => {
    const before = readFileSync(configPath, 'utf8');
    seedLedger([
      judgedEntry('memory.capture', { agree: false }),
      ...Array.from({ length: 44 }, () => judgedEntry('memory.capture')),
    ]);
    const report = await auditOnce({
      ledgerDir,
      judge: appConfig().judge,
      getConfig: appConfig,
      logger: silentLogger(),
    });
    // The gate math still runs — it is the diagnostic value of this pass.
    expect(report.promote).toEqual(['memory.capture']);
    // …but the retired control loop is gone: no config write, no mode flip.
    expect(readFileSync(configPath, 'utf8')).toBe(before);
    expect(report.managed).toEqual({});
    const mode = report.report.find((r) => r.pointId === 'memory.capture')?.mode;
    expect(mode).toBe('shadow');
  });

  it('records the audit on disk so the panel can explain a hold', async () => {
    seedLedger([judgedEntry('memory.capture')]);
    const report = await auditOnce({
      ledgerDir,
      judge: appConfig().judge,
      getConfig: appConfig,
      logger: silentLogger(),
    });
    expect(report.promote).toEqual([]);
    const state = JSON.parse(readFileSync(join(ledgerDir, 'autopilot.json'), 'utf8')) as {
      lastRun?: { ranAt: string; promote: string[] };
      managed?: unknown;
    };
    expect(state.lastRun?.ranAt).toBeTruthy();
    expect(state.lastRun?.promote).toEqual([]);
    // No managed map any more: nothing is auto-promoted, so nothing can be
    // auto-demoted either.
    expect(state.managed).toBeUndefined();
  });

  it('ignores history from a judge the current chain no longer uses', async () => {
    writeFileSync(
      configPath,
      [
        'judge:',
        '  enabled: true',
        '  chain:',
        '    - mock/mock-1',
        '  modes:',
        '    memory.capture: shadow',
        '  features:',
        '    test_log_fold: "off"',
        '',
      ].join('\n'),
    );
    seedLedger(
      Array.from({ length: 30 }, () => ({
        ...judgedEntry('memory.capture'),
        judgeId: 'retired/m0',
      })),
    );
    const report = await auditOnce({
      ledgerDir,
      judge: appConfig().judge,
      getConfig: appConfig,
      logger: silentLogger(),
    });
    const point = report.report.find((r) => r.pointId === 'memory.capture')!;
    expect(point.stats.total).toBe(0);
    expect(point.reasons.map((r) => r.code)).toContain('samples');
  });

  it('covers only the points that are still wired', async () => {
    // A retired point keeps its historical ledger lines; the audit must not
    // resurrect it as a promotion candidate.
    seedLedger([
      judgedEntry('channel.triage', { agree: false }),
      ...Array.from({ length: 44 }, () => judgedEntry('channel.triage')),
      judgedEntry('memory.capture'),
    ]);
    const report = await auditOnce({
      ledgerDir,
      judge: appConfig().judge,
      getConfig: appConfig,
      logger: silentLogger(),
    });
    expect(report.report.some((r) => r.pointId === 'channel.triage')).toBe(false);
    expect(report.promote).not.toContain('channel.triage');
  });

  it('covers nothing when no ledger exists', async () => {
    const report = await auditOnce({
      ledgerDir,
      judge: appConfig().judge,
      getConfig: appConfig,
      logger: silentLogger(),
    });
    expect(report.promote).toEqual([]);
    expect(report.report.length).toBeGreaterThan(0); // report shell still built
  });

  it('records a failed audit instead of failing silently', async () => {
    const deps = {
      ledgerDir,
      judge: appConfig().judge,
      getConfig: appConfig,
      logger: silentLogger(),
    };
    const { recordAuditFailure } = await import('../../src/app/judge-autopilot.js');
    recordAuditFailure(deps, new Error('ledger unreadable'));
    const state = JSON.parse(readFileSync(join(ledgerDir, 'autopilot.json'), 'utf8')) as {
      lastRun?: { error?: string };
    };
    expect(state.lastRun?.error).toContain('unreadable');
  });
});

describe('startJudgeAutopilot (inert by default)', () => {
  const deps = () => ({
    ledgerDir,
    judge: appConfig().judge,
    getConfig: appConfig,
    logger: silentLogger(),
    intervalMs: 10,
  });

  it('sets no timer when judge.autopilot.enabled is absent', () => {
    const logger = silentLogger();
    const setTimeoutSpy = vi.spyOn(globalThis, 'setTimeout');
    const stop = startJudgeAutopilot({ ...deps(), logger });
    stop();
    expect(setTimeoutSpy).not.toHaveBeenCalled();
    expect(logger.debug).toHaveBeenCalledWith(
      'Judge ledger audit not started (judge.enabled/autopilot.enabled off)',
    );
    setTimeoutSpy.mockRestore();
  });

  it('runs the diagnostic pass when the operator enables it', () => {
    writeFileSync(
      configPath,
      `${CONFIG.replace('  enabled: true', '  enabled: true\n  autopilot:\n    enabled: true')}`,
    );
    const logger = silentLogger();
    const setTimeoutSpy = vi.spyOn(globalThis, 'setTimeout');
    const stop = startJudgeAutopilot({ ...deps(), logger });
    stop();
    expect(setTimeoutSpy).toHaveBeenCalled();
    expect(logger.info).toHaveBeenCalledWith(
      { intervalMs: 10 },
      'Judge ledger audit started (diagnostic only)',
    );
    setTimeoutSpy.mockRestore();
  });
});
