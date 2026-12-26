/**
 * SQLite persistence for voiceprint profiles (migration v49).
 *
 * Only embedding JSON is stored — raw enrollment audio is never written. The
 * active profile id is `owner`; the table supports more profiles later.
 */

import type Database from 'better-sqlite3';
import { parseEpochMs } from '../../shared/timestamp.js';
import {
  isVoiceprintJson,
  type VoiceprintJson,
  type VoiceprintProfile,
  type VoiceprintStatus,
} from './types.js';

export const OWNER_PROFILE_ID = 'owner';

interface ProfileRow {
  id: string;
  name: string;
  print_json: string;
  model: string | null;
  source: string | null;
  seconds: number | null;
  created_at: string | null;
  updated_at: string | null;
}

function rowToProfile(row: ProfileRow | undefined): VoiceprintProfile | undefined {
  if (!row) return undefined;
  let parsed: unknown;
  try {
    parsed = JSON.parse(row.print_json);
  } catch {
    return undefined;
  }
  if (!isVoiceprintJson(parsed)) return undefined;
  return {
    id: row.id,
    name: row.name,
    print: parsed,
    ...(row.model ? { model: row.model } : {}),
    ...(row.source ? { source: row.source } : {}),
    ...(typeof row.seconds === 'number' && Number.isFinite(row.seconds)
      ? { seconds: row.seconds }
      : {}),
    createdAt: parseEpochMs(row.created_at),
    updatedAt: parseEpochMs(row.updated_at),
  };
}

function toPublicStatus(profile: VoiceprintProfile | undefined): VoiceprintStatus {
  if (!profile) return { supported: true, enrolled: false };
  return {
    supported: true,
    enrolled: true,
    profile: {
      id: profile.id,
      name: profile.name,
      ...(profile.model ? { model: profile.model } : {}),
      ...(profile.source ? { source: profile.source } : {}),
      ...(profile.seconds !== undefined ? { seconds: profile.seconds } : {}),
      createdAt: profile.createdAt,
      updatedAt: profile.updatedAt,
    },
  };
}

export class VoiceprintStore {
  constructor(private readonly db: Database.Database) {}

  getActive(): VoiceprintProfile | undefined {
    try {
      const row = this.db
        .prepare(
          `SELECT id, name, print_json, model, source, seconds, created_at, updated_at
             FROM voiceprint_profiles WHERE id = ?`,
        )
        .get(OWNER_PROFILE_ID) as ProfileRow | undefined;
      return rowToProfile(row);
    } catch {
      // Table missing (voice never migrated) or corrupt row: behave as unenrolled.
      return undefined;
    }
  }

  getStatus(): VoiceprintStatus {
    return toPublicStatus(this.getActive());
  }

  /** Insert or replace the active owner profile; returns the stored metadata. */
  save(input: {
    name?: string;
    print: VoiceprintJson;
    seconds?: number;
    id?: string;
  }): VoiceprintProfile {
    const id = input.id ?? OWNER_PROFILE_ID;
    const name = (input.name ?? 'owner').trim() || 'owner';
    const now = Date.now();
    const existing = id === OWNER_PROFILE_ID ? this.getActive() : undefined;
    const createdAt = existing?.createdAt || now;
    const printJson = JSON.stringify(input.print);
    this.db
      .prepare(
        `INSERT INTO voiceprint_profiles
           (id, name, print_json, model, source, seconds, created_at, updated_at)
         VALUES (@id, @name, @printJson, @model, @source, @seconds, @createdAt, @updatedAt)
         ON CONFLICT(id) DO UPDATE SET
           name = excluded.name,
           print_json = excluded.print_json,
           model = excluded.model,
           source = excluded.source,
           seconds = excluded.seconds,
           updated_at = excluded.updated_at`,
      )
      .run({
        id,
        name,
        printJson,
        model: input.print.model,
        source: input.print.source,
        seconds: input.seconds ?? null,
        createdAt: String(createdAt),
        updatedAt: String(now),
      });
    const stored = this.getActive();
    if (!stored && id === OWNER_PROFILE_ID) {
      throw new Error('Voiceprint profile could not be read back after save');
    }
    return (
      stored ?? {
        id,
        name,
        print: input.print,
        model: input.print.model,
        source: input.print.source,
        ...(input.seconds !== undefined ? { seconds: input.seconds } : {}),
        createdAt,
        updatedAt: now,
      }
    );
  }

  clear(): boolean {
    const result = this.db
      .prepare('DELETE FROM voiceprint_profiles WHERE id = ?')
      .run(OWNER_PROFILE_ID);
    return Number(result.changes) > 0;
  }
}
