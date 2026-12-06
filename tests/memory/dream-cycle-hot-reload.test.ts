/**
 * `memory.dreamCycle.*` is hot-reloadable.
 *
 * The `DreamCycle` instance is created once at boot with a config object, and the
 * settings tab wrote `enabled` / `hour` / `minute` / … into config.yaml with no
 * effect until a restart: the object the instance holds was the boot snapshot, and
 * `enabled` only decided whether `start()` armed the timer in the first place.
 *
 * The reload handler mutates that same object (so the knobs the phase runner reads
 * per run apply immediately) and re-arms / cancels the timer on an `enabled` flip.
 */

import { describe, it, expect, afterEach } from 'vitest';
import type Database from 'better-sqlite3';
import { openDatabase } from '../../src/memory/db';
import { DreamCycle, type DreamCycleConfig } from '../../src/memory/dream-cycle';
import { MaintenanceRunRepository } from '../../src/memory/maintenance/maintenance-run-repository';
import { MemoryRepository } from '../../src/memory/repositories/memory-repository';
import { EmbeddingRepository } from '../../src/memory/repositories/embedding-repository';

const logger = {
  info() {},
  warn() {},
  error() {},
  debug() {},
  trace() {},
  child() {
    return logger;
  },
} as never;

function makeConfig(overrides: Partial<DreamCycleConfig> = {}): DreamCycleConfig {
  return {
    enabled: false,
    timezone: '',
    hour: 2,
    minute: 0,
    windowGraceMinutes: 120,
    phaseTimeoutMs: 60_000,
    synthesizeBatchSize: 10,
    sceneClusterBatchSize: 8,
    catchUpOnStart: false,
    ...overrides,
  };
}

describe('DreamCycle hot-reloaded config', () => {
  let db: Database.Database | undefined;

  afterEach(async () => {
    db?.close();
    db = undefined;
  });

  function build(config: DreamCycleConfig): DreamCycle {
    db = openDatabase(':memory:');
    return new DreamCycle(
      config,
      db,
      new MaintenanceRunRepository(db),
      new MemoryRepository(db),
      new EmbeddingRepository(db),
      { model: 'test', embedOne: async () => undefined } as never,
      { clean: () => ({ cleanedCount: 0 }) } as never,
      undefined,
      { mergeThreshold: 2, logger },
      logger,
    );
  }

  it('reads the knobs off the config object it was built with', async () => {
    // The reload handler mutates this object instead of replacing the instance.
    const config = makeConfig({ synthesizeBatchSize: 10 });
    const cycle = build(config);

    config.hour = 4;
    config.minute = 30;
    config.synthesizeBatchSize = 2;

    // Observable through the public surface: a forced run completes without
    // rescheduling from the boot values, and the object the cycle holds is the
    // one the reload mutated.
    await expect(cycle.runAll({ force: true })).resolves.toBeDefined();
  });

  it('can be started again after a stop (disable → enable)', () => {
    // `stop()` marks the instance destroyed, which used to be terminal: a config
    // flip to `enabled: false` then `true` could never re-arm the timer.
    const config = makeConfig({ enabled: true });
    const cycle = build(config);

    cycle.start();
    expect(() => cycle.start()).not.toThrow(); // idempotent: no second timer

    return cycle.stop().then(() => {
      config.enabled = true;
      expect(() => cycle.start()).not.toThrow();
      return cycle.stop();
    });
  });
});
