import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { SubscriptionService } from '../../src/app/subscription/subscription-service.js';
import type { AppConfig } from '../../src/app/types.js';
import {
  getOAuthProviders,
  registerOAuthProvider,
  resetOAuthProviders,
} from '../../src/pi-mono/ai/utils/oauth/index.js';
import type {
  OAuthLoginCallbacks,
  OAuthProviderInterface,
} from '../../src/pi-mono/ai/utils/oauth/types.js';

const tempDirs: string[] = [];
const silent = { info() {}, warn() {}, debug() {} };

function tempDir(): string {
  const dir = mkdtempSync(path.join(tmpdir(), 'oma-subscription-test-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  resetOAuthProviders();
  while (tempDirs.length > 0) rmSync(tempDirs.pop()!, { recursive: true, force: true });
});

describe('Google AI Ultra subscription wiring', () => {
  it('registers the provider in the OAuth compatibility registry', () => {
    expect(getOAuthProviders().map((provider) => provider.id)).toContain('google-ai-ultra');
  });

  it('reports a clear error when the OAuth client env is missing', async () => {
    const saved = {
      id: process.env.GOOGLE_AI_ULTRA_CLIENT_ID,
      secret: process.env.GOOGLE_AI_ULTRA_CLIENT_SECRET,
    };
    delete process.env.GOOGLE_AI_ULTRA_CLIENT_ID;
    delete process.env.GOOGLE_AI_ULTRA_CLIENT_SECRET;
    try {
      const provider = getOAuthProviders().find((item) => item.id === 'google-ai-ultra');
      await expect(provider!.login({} as unknown as OAuthLoginCallbacks)).rejects.toThrow(
        /GOOGLE_AI_ULTRA_CLIENT_ID/,
      );
    } finally {
      if (saved.id === undefined) delete process.env.GOOGLE_AI_ULTRA_CLIENT_ID;
      else process.env.GOOGLE_AI_ULTRA_CLIENT_ID = saved.id;
      if (saved.secret === undefined) delete process.env.GOOGLE_AI_ULTRA_CLIENT_SECRET;
      else process.env.GOOGLE_AI_ULTRA_CLIENT_SECRET = saved.secret;
    }
  });

  it('injects the OAuth access token into providerKeys', async () => {
    const dataDir = tempDir();
    writeFileSync(
      path.join(dataDir, 'auth.json'),
      JSON.stringify({
        'google-ai-ultra': {
          type: 'oauth',
          access: 'access-token',
          refresh: 'refresh-token',
          expires: Date.now() + 3_600_000,
        },
      }),
    );
    const service = new SubscriptionService({ dataDir, logger: silent });
    const config = { providerKeys: {} } as unknown as AppConfig;

    await service.applyCredentialsToConfig(config);

    expect(config.providerKeys['google-ai-ultra']?.apiKey).toBe('access-token');
  });

  it('keeps provider-specific credential fields (DPoP key/nonce) on login and refresh', async () => {
    const dpopKey = { kty: 'EC', crv: 'P-256', x: 'x', y: 'y', d: 'd' };
    const fake: OAuthProviderInterface = {
      id: 'google-ai-ultra',
      name: 'Google AI Ultra plan',
      async login() {
        return {
          access: 'a',
          refresh: 'r',
          expires: Date.now() + 3_600_000,
          dpopKey,
          dpopNonce: 'nonce-1',
        };
      },
      async refreshToken(credentials) {
        return {
          ...credentials,
          access: 'a2',
          expires: Date.now() + 7_200_000,
          dpopNonce: 'nonce-2',
        };
      },
      getApiKey(credentials) {
        return credentials.access;
      },
    };
    registerOAuthProvider(fake);
    const service = new SubscriptionService({ dataDir: tempDir(), logger: silent });

    const loggedIn = await service.login('google-ai-ultra', {} as unknown as OAuthLoginCallbacks);
    expect(loggedIn).not.toHaveProperty('type');
    expect(loggedIn.dpopKey).toEqual(dpopKey);
    expect(loggedIn.dpopNonce).toBe('nonce-1');
    expect(service.loadCredentials()['google-ai-ultra'].dpopKey).toEqual(dpopKey);

    const refreshed = await service.refreshCredential('google-ai-ultra');
    expect(refreshed?.dpopKey).toEqual(dpopKey);
    expect(refreshed?.dpopNonce).toBe('nonce-2');
  });

  it('reports whether the Google OAuth client is configured', async () => {
    const saved = {
      id: process.env.GOOGLE_AI_ULTRA_CLIENT_ID,
      secret: process.env.GOOGLE_AI_ULTRA_CLIENT_SECRET,
    };
    delete process.env.GOOGLE_AI_ULTRA_CLIENT_ID;
    delete process.env.GOOGLE_AI_ULTRA_CLIENT_SECRET;
    try {
      const service = new SubscriptionService({ dataDir: tempDir(), logger: silent });
      expect(service.getClientConfig('google-ai-ultra')).toEqual({
        requiresClient: true,
        clientConfigured: false,
      });
      expect(service.getClientConfig('anthropic')).toEqual({
        requiresClient: false,
        clientConfigured: false,
      });

      process.env.GOOGLE_AI_ULTRA_CLIENT_ID = 'id';
      expect(service.getClientConfig('google-ai-ultra').clientConfigured).toBe(false);
      process.env.GOOGLE_AI_ULTRA_CLIENT_SECRET = 'secret';
      expect(service.getClientConfig('google-ai-ultra').clientConfigured).toBe(true);
    } finally {
      if (saved.id === undefined) delete process.env.GOOGLE_AI_ULTRA_CLIENT_ID;
      else process.env.GOOGLE_AI_ULTRA_CLIENT_ID = saved.id;
      if (saved.secret === undefined) delete process.env.GOOGLE_AI_ULTRA_CLIENT_SECRET;
      else process.env.GOOGLE_AI_ULTRA_CLIENT_SECRET = saved.secret;
    }
  });

  it('saves the Google OAuth client to .env and process.env', () => {
    const dataDir = tempDir();
    const envFile = path.join(dataDir, '.env');
    const saved = {
      id: process.env.GOOGLE_AI_ULTRA_CLIENT_ID,
      secret: process.env.GOOGLE_AI_ULTRA_CLIENT_SECRET,
    };
    delete process.env.GOOGLE_AI_ULTRA_CLIENT_ID;
    delete process.env.GOOGLE_AI_ULTRA_CLIENT_SECRET;
    try {
      const service = new SubscriptionService({ dataDir, envFile, logger: silent });
      service.saveOAuthClient('google-ai-ultra', 'client-id', 'client-secret');

      expect(process.env.GOOGLE_AI_ULTRA_CLIENT_ID).toBe('client-id');
      expect(process.env.GOOGLE_AI_ULTRA_CLIENT_SECRET).toBe('client-secret');
      const content = readFileSync(envFile, 'utf-8');
      expect(content).toContain('GOOGLE_AI_ULTRA_CLIENT_ID=client-id');
      expect(content).toContain('GOOGLE_AI_ULTRA_CLIENT_SECRET=client-secret');
      expect(service.getClientConfig('google-ai-ultra').clientConfigured).toBe(true);
    } finally {
      if (saved.id === undefined) delete process.env.GOOGLE_AI_ULTRA_CLIENT_ID;
      else process.env.GOOGLE_AI_ULTRA_CLIENT_ID = saved.id;
      if (saved.secret === undefined) delete process.env.GOOGLE_AI_ULTRA_CLIENT_SECRET;
      else process.env.GOOGLE_AI_ULTRA_CLIENT_SECRET = saved.secret;
    }
  });
});
