/**
 * Route-level proof that the individual delete endpoints all reach the shared
 * archived-clip cleanup (single project-session delete, inbox delete, batch
 * delete and project cascade delete).
 */
import { beforeEach, afterEach, describe, expect, it, vi } from 'vitest';
import Fastify from 'fastify';
import type Database from 'better-sqlite3';
import { openDatabase } from '../../src/memory/db';
import { ProjectStore } from '../../src/app/webui/project-store';
import { registerProjectRoutes } from '../../src/app/webui/project-routes';
import { registerSessionRoutes } from '../../src/app/webui/session-routes';
import { registerInboxRoutes } from '../../src/app/webui/inbox-routes';
import { registerSessionDeleteRoutes } from '../../src/app/webui/session-delete-routes';

const { deleteSession } = vi.hoisted(() => ({ deleteSession: vi.fn() }));

vi.mock('../../src/voice/audio-history.js', () => ({
  voiceAudioHistory: {
    deleteSession,
    peekInfo: () => undefined,
    readInfoAsync: async () => undefined,
  },
}));

let db: Database.Database;
let app: ReturnType<typeof Fastify>;

beforeEach(async () => {
  deleteSession.mockClear();
  db = openDatabase(':memory:');
  db.prepare("INSERT INTO projects (id, name, agent_id) VALUES ('proj-1', 'OMA', 'default')").run();
  db.prepare(
    "INSERT INTO projects (id, name, agent_id) VALUES ('proj-2', 'Other', 'default')",
  ).run();
  app = Fastify({ logger: false });
  registerProjectRoutes(app, new ProjectStore(db));
  registerSessionRoutes(app, db);
  registerInboxRoutes(app, db);
  registerSessionDeleteRoutes(app, db);
  await app.ready();
});

afterEach(async () => {
  await app.close();
  db.close();
});

function seedSession(id: string, projectId: string | null, channel: string | null = null): void {
  db.prepare(
    `INSERT INTO sessions
       (id, chat_id, user_id, project_id, channel, external_chat_id, title, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    id,
    projectId ? `webui:${projectId}` : id,
    projectId ? 'webui-user' : 'unknown',
    projectId,
    channel,
    id,
    null,
    '1000',
    '1000',
  );
}

describe('delete endpoints clean archived voice clips through shared helpers', () => {
  it('project session DELETE cleans clips', async () => {
    seedSession('s1', 'proj-1');
    const res = await app.inject({ method: 'DELETE', url: '/api/projects/proj-1/sessions/s1' });
    expect(res.statusCode).toBe(200);
    expect(deleteSession).toHaveBeenCalledWith('s1');
  });

  it('inbox DELETE cleans clips', async () => {
    seedSession('oc_1', null, 'feishu');
    const res = await app.inject({ method: 'DELETE', url: '/api/inbox/oc_1' });
    expect(res.statusCode).toBe(200);
    expect(deleteSession).toHaveBeenCalledWith('oc_1');
  });

  it('batch DELETE cleans clips for project chats and IM transcripts', async () => {
    seedSession('p1', 'proj-1');
    seedSession('oc_2', null, 'feishu');
    const res = await app.inject({
      method: 'POST',
      url: '/api/sessions/delete',
      payload: { ids: ['p1', 'oc_2'] },
    });
    expect(res.statusCode).toBe(200);
    expect(deleteSession).toHaveBeenCalledWith('p1');
    expect(deleteSession).toHaveBeenCalledWith('oc_2');
    // One cleanup per deleted id (no batch onDeleted double-delete).
    expect(deleteSession).toHaveBeenCalledTimes(2);
  });

  it('project cascade DELETE cleans clips for every session in the project', async () => {
    seedSession('p1', 'proj-2');
    seedSession('p2', 'proj-2');
    const res = await app.inject({ method: 'DELETE', url: '/api/projects/proj-2' });
    expect(res.statusCode).toBe(200);
    expect(deleteSession).toHaveBeenCalledWith('p1');
    expect(deleteSession).toHaveBeenCalledWith('p2');
  });
});
