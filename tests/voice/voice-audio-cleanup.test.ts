/**
 * Archived voice WAV cleanup is centralized in the shared deletion helpers so
 * every delete path removes clips, not only the batch sidebar endpoint.
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type Database from 'better-sqlite3';
import { openDatabase } from '../../src/memory/db';
import { deleteSessionCascade } from '../../src/memory/session-delete';
import { ConversationSessions } from '../../src/memory/conversation-sessions';
import { ProjectStore } from '../../src/app/webui/project-store';
import { VoiceAudioHistoryStore } from '../../src/voice/audio-history';

let db: Database.Database;
let dir: string;
let store: VoiceAudioHistoryStore;

beforeEach(() => {
  db = openDatabase(':memory:');
  dir = mkdtempSync(join(tmpdir(), 'oma-voice-cleanup-'));
  store = new VoiceAudioHistoryStore(() => dir);
  db.prepare("INSERT INTO projects (id, name, agent_id) VALUES ('proj-1', 'OMA', 'default')").run();
  db.prepare(
    "INSERT INTO projects (id, name, agent_id) VALUES ('proj-2', 'Other', 'default')",
  ).run();
});

afterEach(() => {
  db.close();
  rmSync(dir, { recursive: true, force: true });
});

function seedSession(
  id: string,
  options: { projectId?: string | null; channel?: string | null; chatId?: string } = {},
): void {
  db.prepare(
    `INSERT INTO sessions
       (id, chat_id, user_id, project_id, channel, external_chat_id, title, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    id,
    options.chatId ?? (options.projectId ? `webui:${options.projectId}` : id),
    options.projectId ? 'webui-user' : 'unknown',
    options.projectId ?? null,
    options.channel ?? null,
    options.chatId ?? id,
    null,
    '1000',
    '1000',
  );
}

async function seedClip(sessionId: string, turnId: string): Promise<void> {
  await store.save({
    sessionId,
    turnId,
    role: 'user',
    pcm16le: Buffer.alloc(1600, 1),
    sampleRate: 16000,
  });
}

describe('centralized voice audio cleanup', () => {
  it('deleteSessionCascade removes archived clips for the deleted session', async () => {
    seedSession('s1', { projectId: 'proj-1' });
    await seedClip('s1', 'turn-1');
    expect(await store.probeAudio('s1', 'turn-1', 'user')).toBeDefined();

    deleteSessionCascade(db, 's1', { audioHistory: store });

    expect(await store.probeAudio('s1', 'turn-1', 'user')).toBeUndefined();
    expect(db.prepare('SELECT id FROM sessions WHERE id = ?').get('s1')).toBeUndefined();
  });

  it('ConversationSessions.forget removes clips through the same cascade', async () => {
    seedSession('oc_1', { channel: 'feishu', chatId: 'oc_1' });
    await seedClip('oc_1', 'turn-im');
    expect(await store.probeAudio('oc_1', 'turn-im', 'user')).toBeDefined();

    const conversations = new ConversationSessions(db, { audioHistory: store });
    const result = conversations.forget('oc_1');

    expect(result.deleted).toBe(true);
    expect(await store.probeAudio('oc_1', 'turn-im', 'user')).toBeUndefined();
    expect(db.prepare('SELECT id FROM sessions WHERE id = ?').get('oc_1')).toBeUndefined();
  });

  it('ProjectStore.cascadeDelete removes clips of every session in the project', async () => {
    seedSession('p1', { projectId: 'proj-2' });
    seedSession('p2', { projectId: 'proj-2' });
    seedSession('other', { projectId: 'proj-1' });
    await seedClip('p1', 'turn-p1');
    await seedClip('p2', 'turn-p2');
    await seedClip('other', 'turn-other');

    const projectStore = new ProjectStore(db, { audioHistory: store });
    const result = projectStore.cascadeDelete('proj-2');

    expect(result.deletedSessions).toBe(2);
    expect(await store.probeAudio('p1', 'turn-p1', 'user')).toBeUndefined();
    expect(await store.probeAudio('p2', 'turn-p2', 'user')).toBeUndefined();
    // Clips of sessions outside the project are untouched.
    expect(await store.probeAudio('other', 'turn-other', 'user')).toBeDefined();
  });
});
