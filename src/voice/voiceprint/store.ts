/**
 * SQLite persistence for voiceprint profiles (migration v49).
 *
 * Only embedding JSON is stored — raw enrollment audio is never written. The
 * normal print uses id `owner`; a separate whisper-domain print uses
 * `owner-whisper` so the two domains never overwrite each other.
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
export const WHISPER_PROFILE_ID = 'owner-whisper';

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

  getById(id: string): VoiceprintProfile | undefined {
    try {
      const row = this.db
        .prepare(
          `SELECT id, name, print_json, model, source, seconds, created_at, updated_at
             FROM voiceprint_profiles WHERE id = ?`,
        )
        .get(id) as ProfileRow | undefined;
      return rowToProfile(row);
    } catch {
      // Table missing (voice never migrated) or corrupt row: behave as unenrolled.
      return undefined;
    }
  }

  getActive(): VoiceprintProfile | undefined {
    return this.getById(OWNER_PROFILE_ID);
  }

  /** Separate enrolled print for whispered speech (same model, whisper domain). */
  getWhisper(): VoiceprintProfile | undefined {
    return this.getById(WHISPER_PROFILE_ID);
  }

  getStatus(id: string = OWNER_PROFILE_ID): VoiceprintStatus {
    return toPublicStatus(this.getById(id));
  }

  /** Insert or replace a profile; returns the stored metadata. */
  save(input: {
    name?: string;
    print: VoiceprintJson;
    seconds?: number;
    id?: string;
  }): VoiceprintProfile {
    const id = input.id ?? OWNER_PROFILE_ID;
    const defaultName = id === WHISPER_PROFILE_ID ? 'owner-whisper' : 'owner';
    const name = (input.name ?? defaultName).trim() || defaultName;
    const now = Date.now();
    const existing = this.getById(id);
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
    const stored = this.getById(id);
    if (!stored) {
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

  clear(id: string = OWNER_PROFILE_ID): boolean {
    const result = this.db.prepare('DELETE FROM voiceprint_profiles WHERE id = ?').run(id);
    return Number(result.changes) > 0;
  }
}
