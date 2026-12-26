import { afterEach, describe, expect, it } from 'vitest';
import type Database from 'better-sqlite3';
import { openDatabase } from '../../src/memory/db';
import { migrateV49 } from '../../src/memory/migration-v49';

const closers: Array<() => void> = [];

afterEach(() => {
  while (closers.length > 0) closers.pop()!();
});

function openMemoryDb(): Database.Database {
  const db = openDatabase(':memory:');
  closers.push(() => db.close());
  return db;
}

describe('migration v49 (voiceprint profiles)', () => {
  it('creates the voiceprint_profiles table once and is idempotent', () => {
    const db = openMemoryDb();
    db.exec('DROP TABLE IF EXISTS voiceprint_profiles');
    const first = migrateV49(db);
    expect(first.created).toBe(true);
    const cols = db.pragma('table_info(voiceprint_profiles)') as Array<{ name: string }>;
    expect(cols.map((c) => c.name)).toEqual([
      'id',
      'name',
      'print_json',
      'model',
      'source',
      'seconds',
      'created_at',
      'updated_at',
    ]);
    const second = migrateV49(db);
    expect(second.created).toBe(false);
  });
});
