/**
 * Bot layer config CRUD (`bot-config-routes.ts`).
 *
 * The promise this file pins down is the round trip: what the settings form
 * saves is written into `config.yaml` in the shape the loader reads back, and
 * the hot-reload hook is called only after a successful write. Validation is
 * the config's own schema, so the interesting failures are the cross-entry
 * ones: a duplicate id, an unknown agent, a worker still named by a bot.
 */

import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import Fastify from 'fastify';
import { loadConfig, resetConfig } from '../../../src/app/config';
import { registerBotConfigRoutes } from '../../../src/app/webui/bot-config-routes';
import type { AppConfig } from '../../../src/app/types';

const BASE = `provider:
  primary: openai/gpt-4o
  api_key: sk-test

agents:
  coder:
    name: Coder

workers:
  - id: win-main
    host: "192.168.1.203"
    port: 8022
    user: "ThinkPad"
    key_path: "~/.ssh/id_ed25519_worker"
    runner: "E:/Tools/oma-runner/runner.js"
    harnesses: [codex, claude]
    workspace_roots: ["E:/Code"]

bots:
  enabled: true
  items:
    - id: dev
      name: 小D
      agent: coder
      memory_scope: "bot:dev"
      workers: [win-main]
`;

const cleanups: Array<() => Promise<void> | void> = [];
let configPath = '';
let previousConfigFile: string | undefined;

beforeEach(() => {
  const dir = mkdtempSync(join(tmpdir(), 'oma-bot-config-routes-'));
  configPath = join(dir, 'config.yaml');
  writeFileSync(configPath, BASE);
  previousConfigFile = process.env.CONFIG_FILE;
  process.env.CONFIG_FILE = configPath;
  resetConfig();
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
});

afterEach(async () => {
  while (cleanups.length > 0) await cleanups.pop()!();
  if (previousConfigFile === undefined) delete process.env.CONFIG_FILE;
  else process.env.CONFIG_FILE = previousConfigFile;
  resetConfig();
});

async function setup() {
  const saved: AppConfig[] = [];
  const app = Fastify({ logger: false });
  registerBotConfigRoutes(app, {
    getConfig: () => loadConfig(),
    onConfigSaved: (next) => saved.push(next),
  });
  await app.ready();
  cleanups.push(() => app.close());
  return { app, saved };
}

function file(): string {
  return readFileSync(configPath, 'utf8');
}

const botBody = {
  id: 'ops',
  name: '运维助手',
  agent: 'coder',
  personaAppend: 'keep it short',
  memoryScope: 'bot:ops',
  workers: ['win-main'],
  channels: [{ channel: 'webui', chat: 'webui:*' }],
  policy: { max_concurrency: 3 },
};

describe('GET /api/bots/config', () => {
  it('serves the editable sections with schema defaults for a new bot', async () => {
    const { app } = await setup();
    const body = (await app.inject({ method: 'GET', url: '/api/bots/config' })).json();

    expect(body.enabled).toBe(true);
    expect(body.configured).toBe(true);
    expect(body.bots).toHaveLength(1);
    expect(body.bots[0]).toMatchObject({
      id: 'dev',
      name: '小D',
      agent: 'coder',
      memoryScope: 'bot:dev',
      workers: ['win-main'],
    });
    expect(body.workers[0]).toMatchObject({ id: 'win-main', port: 8022, os: 'windows' });
    // The UI never copies the policy defaults: the schema is the only source.
    expect(body.policyDefaults.max_concurrency).toBe(2);
    expect(body.policyDefaults.allow_elevated).toBe(false);
  });
});

describe('bot writes', () => {
  it('creates a bot, writes config.yaml and reloads', async () => {
    const { app, saved } = await setup();
    const res = await app.inject({
      method: 'POST',
      url: '/api/bots/config/bots',
      payload: botBody,
    });

    expect(res.statusCode).toBe(200);
    expect(saved).toHaveLength(1);
    expect(file()).toContain('id: ops');
    expect(file()).toContain('memory_scope: bot:ops');
    // The policy is completed by the schema, not by the client.
    expect(file()).toContain('max_wall_clock_ms: 1800000');
    // The untouched bot survived the section rewrite.
    expect(file()).toContain('id: dev');
  });

  it('refuses a duplicate id, an unknown agent and an unknown worker', async () => {
    const { app, saved } = await setup();
    const post = (payload: Record<string, unknown>) =>
      app.inject({ method: 'POST', url: '/api/bots/config/bots', payload });

    expect((await post({ ...botBody, id: 'dev' })).statusCode).toBe(409);
    expect((await post({ ...botBody, agent: 'nobody' })).statusCode).toBe(400);
    expect((await post({ ...botBody, workers: ['nobody'] })).statusCode).toBe(400);
    expect(saved).toHaveLength(0);
  });

  it('updates in place and keeps the id from the path', async () => {
    const { app } = await setup();
    const res = await app.inject({
      method: 'PUT',
      url: '/api/bots/config/bots/dev',
      payload: { ...botBody, id: 'ignored', name: '改名了', channels: [] },
    });

    expect(res.statusCode).toBe(200);
    expect(file()).toContain('name: 改名了');
    expect(file()).not.toContain('id: ignored');
  });

  it('deletes a bot', async () => {
    const { app } = await setup();
    const res = await app.inject({ method: 'DELETE', url: '/api/bots/config/bots/dev' });

    expect(res.statusCode).toBe(200);
    expect(file()).not.toContain('id: dev');
    // The section stays (enabled + empty items), so the layer remains configured.
    expect(file()).toContain('enabled: true');
  });
});

describe('worker writes', () => {
  const workerBody = {
    id: 'linux-box',
    host: '192.168.1.204',
    port: 22,
    user: 'ops',
    keyPath: '~/.ssh/id_ed25519',
    hostKeyChecking: 'strict',
    os: 'linux',
    runner: '/opt/oma/runner.js',
    shell: 'node',
    harnesses: ['codex'],
    workspaceRoots: ['/srv/code'],
  };

  it('creates and updates a worker', async () => {
    const { app } = await setup();
    const created = await app.inject({
      method: 'POST',
      url: '/api/bots/config/workers',
      payload: workerBody,
    });
    expect(created.statusCode).toBe(200);
    expect(file()).toContain('id: linux-box');

    const updated = await app.inject({
      method: 'PUT',
      url: '/api/bots/config/workers/linux-box',
      payload: { ...workerBody, port: 2222 },
    });
    expect(updated.statusCode).toBe(200);
    expect(file()).toContain('port: 2222');
  });

  it('refuses to delete a worker a bot still names', async () => {
    const { app } = await setup();
    const res = await app.inject({ method: 'DELETE', url: '/api/bots/config/workers/win-main' });

    expect(res.statusCode).toBe(400);
    expect(res.json().message).toContain('dev');
    expect(file()).toContain('id: win-main');
  });
});

describe('PATCH /api/bots/config/enabled', () => {
  it('writes the switch and reports the restart a flip needs', async () => {
    const { app } = await setup();
    const res = await app.inject({
      method: 'PATCH',
      url: '/api/bots/config/enabled',
      payload: { enabled: false },
    });

    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ ok: true, enabled: false, restartRequired: true });
    expect(file()).toContain('enabled: false');
  });
});

describe('GET /api/bots/config channel option list', () => {
  it('offers base channels plus configured account-scoped keys', async () => {
    writeFileSync(
      configPath,
      `${BASE}channels:
  telegram:
    enabled: true
    accounts:
      - { id: sales, name: Sales, enabled: true, bot_token: "123:abc" }
`,
    );
    resetConfig();
    const { app } = await setup();
    const body = (await app.inject({ method: 'GET', url: '/api/bots/config' })).json();
    expect(body.channelOptions).toEqual(
      expect.arrayContaining(['feishu', 'telegram', 'wechat', 'qq', 'webui', 'telegram:sales']),
    );
  });
});
