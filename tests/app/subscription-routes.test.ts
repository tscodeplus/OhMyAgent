import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import Fastify from 'fastify';
import { afterEach, describe, expect, it } from 'vitest';
import { SubscriptionService } from '../../src/app/subscription/subscription-service.js';
import { registerSubscriptionRoutes } from '../../src/app/subscription/subscription-routes.js';
import type { WebSocketManager } from '../../src/app/webui/websocket.js';

const tempDirs: string[] = [];
const silent = { info() {}, warn() {}, debug() {} };
const authHeaders = { Authorization: 'Bearer test-token', 'Content-Type': 'application/json' };

function tempDir(): string {
  const dir = mkdtempSync(path.join(tmpdir(), 'oma-subscription-routes-test-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) rmSync(tempDirs.pop()!, { recursive: true, force: true });
});

function buildApp(envFile: string) {
  const app = Fastify({ logger: false });
  const subscriptionService = new SubscriptionService({
    dataDir: path.dirname(envFile),
    envFile,
    logger: silent,
  });
  registerSubscriptionRoutes(app, {
    subscriptionService,
    wsManager: { broadcastToChannel() {} } as unknown as WebSocketManager,
  });
  return app;
}

describe('subscription client routes', () => {
  it('rejects a login that has no client configured yet', async () => {
    const saved = {
      id: process.env.GOOGLE_AI_ULTRA_CLIENT_ID,
      secret: process.env.GOOGLE_AI_ULTRA_CLIENT_SECRET,
    };
    delete process.env.GOOGLE_AI_ULTRA_CLIENT_ID;
    delete process.env.GOOGLE_AI_ULTRA_CLIENT_SECRET;
    const app = buildApp(path.join(tempDir(), '.env'));
    try {
      const response = await app.inject({
        method: 'POST',
        url: '/api/subscriptions/login',
        headers: authHeaders,
        payload: { providerId: 'google-ai-ultra' },
      });
      expect(response.statusCode).toBe(400);
      expect(response.json().error).toMatch(/OAuth client/);
    } finally {
      await app.close();
      if (saved.id === undefined) delete process.env.GOOGLE_AI_ULTRA_CLIENT_ID;
      else process.env.GOOGLE_AI_ULTRA_CLIENT_ID = saved.id;
      if (saved.secret === undefined) delete process.env.GOOGLE_AI_ULTRA_CLIENT_SECRET;
      else process.env.GOOGLE_AI_ULTRA_CLIENT_SECRET = saved.secret;
    }
  });

  it('saves both client fields to .env and exposes the configured state', async () => {
    const saved = {
      id: process.env.GOOGLE_AI_ULTRA_CLIENT_ID,
      secret: process.env.GOOGLE_AI_ULTRA_CLIENT_SECRET,
    };
    delete process.env.GOOGLE_AI_ULTRA_CLIENT_ID;
    delete process.env.GOOGLE_AI_ULTRA_CLIENT_SECRET;
    const envFile = path.join(tempDir(), '.env');
    const app = buildApp(envFile);
    try {
      const partial = await app.inject({
        method: 'PUT',
        url: '/api/subscriptions/google-ai-ultra/client',
        headers: authHeaders,
        payload: { clientId: 'only-id' },
      });
      expect(partial.statusCode).toBe(400);

      const savedPair = await app.inject({
        method: 'PUT',
        url: '/api/subscriptions/google-ai-ultra/client',
        headers: authHeaders,
        payload: { clientId: 'client-id', clientSecret: 'client-secret' },
      });
      expect(savedPair.statusCode).toBe(200);
      expect(savedPair.json()).toMatchObject({
        ok: true,
        requiresClient: true,
        clientConfigured: true,
      });
      expect(readFileSync(envFile, 'utf-8')).toContain('GOOGLE_AI_ULTRA_CLIENT_ID=client-id');

      const status = await app.inject({
        method: 'GET',
        url: '/api/subscriptions',
        headers: authHeaders,
      });
      const google = status
        .json()
        .subscriptions.find(
          (item: { providerId: string }) => item.providerId === 'google-ai-ultra',
        );
      expect(google).toMatchObject({ requiresClient: true, clientConfigured: true });
    } finally {
      await app.close();
      if (saved.id === undefined) delete process.env.GOOGLE_AI_ULTRA_CLIENT_ID;
      else process.env.GOOGLE_AI_ULTRA_CLIENT_ID = saved.id;
      if (saved.secret === undefined) delete process.env.GOOGLE_AI_ULTRA_CLIENT_SECRET;
      else process.env.GOOGLE_AI_ULTRA_CLIENT_SECRET = saved.secret;
    }
  });
});
