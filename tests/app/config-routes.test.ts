/**
 * Tests for config-routes.ts
 *
 * Verifies /api/providers endpoint.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, readFileSync, rmSync, writeFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parse as parseYaml } from 'yaml';
import Fastify from 'fastify';

// ─── Mock pi-mono compat before importing the routes ───

const mockGetProviders = vi.fn(() => ['openai', 'deepseek', 'nvidia']);
const mockGetBuiltinProviders = vi.fn(() => ['openai', 'deepseek', 'nvidia']);
const mockGetModels = vi.fn((provider: string) => {
  const models: Record<string, any[]> = {
    openai: [{ id: 'gpt-4', baseUrl: 'https://api.openai.com/v1' }],
    deepseek: [{ id: 'deepseek-chat', baseUrl: 'https://api.deepseek.com/v1' }],
    nvidia: [{ id: 'meta/llama-3.1-70b', baseUrl: 'https://integrate.api.nvidia.com/v1' }],
  };
  return models[provider] ?? [];
});

vi.mock('../../src/pi-mono/ai/compat.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/pi-mono/ai/compat.js')>();
  return {
    ...actual,
    getProviders: () => mockGetProviders(),
    getBuiltinProviders: () => mockGetBuiltinProviders(),
    getModels: (provider: string) => mockGetModels(provider),
  };
});

// ─── Import routes after mocks ───

import { stopConfigWatcher } from '../../src/app/config.js';
import { registerConfigRoutes } from '../../src/app/webui/config-routes.js';
import { MASKED_SECRET } from '../../src/mcp/masking.js';

// ─── Tests ───

describe('GET /api/providers', () => {
  let app: ReturnType<typeof Fastify>;

  beforeEach(async () => {
    vi.clearAllMocks();

    app = Fastify({ logger: false });

    registerConfigRoutes(app, {
      getConfig: () => ({ piAi: { provider: 'openai', model: 'gpt-4' } }) as any,
      configPath: '/tmp/test-config.yaml',
    });

    await app.ready();
  });

  it('returns list of providers with ids and names', async () => {
    const res = await app.inject({ method: 'GET', url: '/api/providers' });

    expect(res.statusCode).toBe(200);
    const body = JSON.parse(res.body);
    expect(body.providers).toHaveLength(3);
    expect(body.providers[0]).toEqual({
      id: 'openai',
      name: 'openai',
      baseUrl: 'https://api.openai.com/v1',
    });
  });

  it('includes baseUrl from first model of each provider', async () => {
    const res = await app.inject({ method: 'GET', url: '/api/providers' });
    const body = JSON.parse(res.body);

    expect(body.providers[1].baseUrl).toBe('https://api.deepseek.com/v1');
    expect(body.providers[2].baseUrl).toBe('https://integrate.api.nvidia.com/v1');
  });

  it('returns undefined baseUrl when provider has no models', async () => {
    mockGetBuiltinProviders.mockReturnValue(['empty-provider']);
    mockGetModels.mockReturnValue([]);

    const res = await app.inject({ method: 'GET', url: '/api/providers' });
    const body = JSON.parse(res.body);

    expect(body.providers[0].baseUrl).toBeUndefined();
  });

  it('returns empty providers array when no providers registered', async () => {
    mockGetBuiltinProviders.mockReturnValue([]);

    const res = await app.inject({ method: 'GET', url: '/api/providers' });
    const body = JSON.parse(res.body);

    expect(body.providers).toEqual([]);
  });
});

describe('GET /api/providers/:id/models', () => {
  let app: ReturnType<typeof Fastify>;

  beforeEach(async () => {
    vi.clearAllMocks();

    app = Fastify({ logger: false });

    registerConfigRoutes(app, {
      getConfig: () => ({ piAi: { provider: 'openai', model: 'gpt-4' } }) as any,
      configPath: '/tmp/test-config.yaml',
    });

    await app.ready();
  });

  it('returns serialized model catalog for a known provider', async () => {
    mockGetModels.mockReturnValue([
      {
        id: 'deepseek-v4-flash',
        name: 'DeepSeek V4 Flash',
        api: 'openai-completions',
        baseUrl: 'https://api.deepseek.com',
        reasoning: true,
        input: ['text'],
        contextWindow: 1_000_000,
        maxTokens: 384_000,
        thinkingLevelMap: { low: 'low' },
        cost: { input: 0.14 },
        compat: { maxTokensField: 'max_tokens' },
      },
    ]);

    const res = await app.inject({ method: 'GET', url: '/api/providers/deepseek/models' });

    expect(res.statusCode).toBe(200);
    const body = JSON.parse(res.body);
    expect(body.provider).toBe('deepseek');
    expect(body.models).toHaveLength(1);
    // Known metadata fields are surfaced…
    expect(body.models[0]).toMatchObject({
      id: 'deepseek-v4-flash',
      name: 'DeepSeek V4 Flash',
      api: 'openai-completions',
      baseUrl: 'https://api.deepseek.com',
      reasoning: true,
      input: ['text'],
      contextWindow: 1_000_000,
      maxTokens: 384_000,
    });
    // …while heavy internals (cost/compat) are stripped out.
    expect(body.models[0].cost).toBeUndefined();
    expect(body.models[0].compat).toBeUndefined();
  });

  it('normalizes missing fields (reasoning false, input empty array)', async () => {
    mockGetModels.mockReturnValue([
      { id: 'bare-model', name: undefined, api: 'openai-completions' },
    ]);

    const res = await app.inject({ method: 'GET', url: '/api/providers/x/models' });
    const body = JSON.parse(res.body);

    expect(body.models[0]).toEqual({
      id: 'bare-model',
      name: 'bare-model',
      api: 'openai-completions',
      baseUrl: undefined,
      reasoning: false,
      input: [],
      contextWindow: undefined,
      maxTokens: undefined,
      thinkingLevelMap: undefined,
    });
  });

  it('returns empty models array for unknown provider', async () => {
    mockGetModels.mockImplementation(() => {
      throw new Error('unknown provider');
    });

    const res = await app.inject({ method: 'GET', url: '/api/providers/nope/models' });

    expect(res.statusCode).toBe(200);
    const body = JSON.parse(res.body);
    expect(body.provider).toBe('nope');
    expect(body.models).toEqual([]);
  });
});

describe('GET /api/providers/:id/models with custom_providers config', () => {
  let app: ReturnType<typeof Fastify>;

  const customProvider = {
    provider: 'agnes',
    apiKey: 'sk-agnes',
    baseUrl: 'https://agnes.example.com/v1',
    models: [
      {
        id: 'agnes-1',
        name: 'Agnes One',
        api: 'openai-completions',
        reasoning: true,
        contextWindow: 64000,
        maxTokens: 8000,
        input: ['text', 'image'],
      },
    ],
  };

  beforeEach(async () => {
    vi.clearAllMocks();
    mockGetModels.mockImplementation(() => {
      throw new Error('unknown provider');
    });

    app = Fastify({ logger: false });
    registerConfigRoutes(app, {
      getConfig: () => ({ piAi: {}, customProviders: [customProvider] }) as any,
      configPath: '/tmp/test-config.yaml',
    });

    await app.ready();
  });

  // registerModel() only runs at bootstrap, so a provider+model saved from the
  // settings UI is absent from the process-global registry until a restart. The
  // model dropdown must not depend on that.
  it('serves models declared in config even when the registry does not know them', async () => {
    const res = await app.inject({ method: 'GET', url: '/api/providers/agnes/models' });

    expect(res.statusCode).toBe(200);
    const body = JSON.parse(res.body);
    expect(body.provider).toBe('agnes');
    expect(body.models).toHaveLength(1);
    expect(body.models[0]).toMatchObject({
      id: 'agnes-1',
      name: 'Agnes One',
      api: 'openai-completions',
      baseUrl: 'https://agnes.example.com/v1',
      reasoning: true,
      contextWindow: 64000,
      maxTokens: 8000,
      input: ['text', 'image'],
      thinkingLevelMap: { xhigh: 'xhigh', max: 'max' },
    });
  });

  it('does not duplicate a model already registered at bootstrap', async () => {
    mockGetModels.mockReturnValue([
      { id: 'agnes-1', name: 'Agnes One (registered)', api: 'openai-completions' },
      { id: 'agnes-2', name: 'Agnes Two', api: 'openai-completions' },
    ]);

    const res = await app.inject({ method: 'GET', url: '/api/providers/agnes/models' });
    const body = JSON.parse(res.body);

    expect(body.models.map((m: { id: string }) => m.id)).toEqual(['agnes-1', 'agnes-2']);
    // The config entry wins over the registry copy (name + capabilities).
    expect(body.models[0].name).toBe('Agnes One');
    expect(body.models[0].reasoning).toBe(true);
  });
});

describe('GET /api/providers/models (batch catalog)', () => {
  let app: ReturnType<typeof Fastify>;

  beforeEach(async () => {
    vi.clearAllMocks();
    mockGetModels.mockImplementation((id: string) => {
      if (id !== 'deepseek') throw new Error('unknown provider');
      return [{ id: 'deepseek-chat', name: 'DeepSeek Chat', api: 'openai-completions' }];
    });

    app = Fastify({ logger: false });
    registerConfigRoutes(app, {
      getConfig: () =>
        ({
          // Two providers with a key; the third has none and must not appear.
          providerKeys: { deepseek: { apiKey: 'sk-1' }, nvidia: { apiKey: 'sk-2' }, x: {} },
          piAi: {},
          customProviders: [],
          defaultReasoningLevel: 'high',
        }) as any,
      configPath: '/tmp/test-config.yaml',
    });

    await app.ready();
  });

  // The chat input builds its picker from all configured providers at once; one
  // request is the whole point of the route (`/api/providers/:id/models` per
  // provider cost one round trip each, which a tunnel turns into seconds).
  it('returns every configured provider with its catalog in one response', async () => {
    const res = await app.inject({ method: 'GET', url: '/api/providers/models' });

    expect(res.statusCode).toBe(200);
    const body = JSON.parse(res.body);
    expect(body.defaultReasoningLevel).toBe('high');
    expect(body.providers.map((p: { id: string }) => p.id).sort()).toEqual(['deepseek', 'nvidia']);

    const deepseek = body.providers.find((p: { id: string }) => p.id === 'deepseek');
    expect(deepseek.models.map((m: { id: string }) => m.id)).toEqual(['deepseek-chat']);
    // A provider with a key but no catalog answers with an empty list, not a 500.
    const nvidia = body.providers.find((p: { id: string }) => p.id === 'nvidia');
    expect(nvidia.models).toEqual([]);
  });

  it('agrees with the per-provider route', async () => {
    const batch = JSON.parse(
      (await app.inject({ method: 'GET', url: '/api/providers/models' })).body,
    );
    const single = JSON.parse(
      (await app.inject({ method: 'GET', url: '/api/providers/deepseek/models' })).body,
    );

    const deepseek = batch.providers.find((p: { id: string }) => p.id === 'deepseek');
    expect(deepseek.models).toEqual(single.models);
  });
});

describe('PUT /api/config', () => {
  let app: ReturnType<typeof Fastify>;
  let dir: string;
  let configPath: string;
  let onConfigSaved: ReturnType<typeof vi.fn>;
  let previousConfigFile: string | undefined;

  function readConfig(): Record<string, unknown> {
    return (parseYaml(readFileSync(configPath, 'utf-8')) ?? {}) as Record<string, unknown>;
  }

  beforeEach(async () => {
    vi.clearAllMocks();

    dir = mkdtempSync(join(tmpdir(), 'oma-config-routes-'));
    configPath = join(dir, 'config.yaml');
    previousConfigFile = process.env.CONFIG_FILE;
    process.env.CONFIG_FILE = configPath;
    onConfigSaved = vi.fn();

    app = Fastify({ logger: false });

    registerConfigRoutes(app, {
      getConfig: () => ({ piAi: { provider: 'openai', model: 'gpt-4' } }) as any,
      // Deliberately missing: startConfigWatcher() only watches existing files,
      // so the test does not leave a real watcher behind.
      configPath: join(dir, 'watched-config.yaml'),
      onConfigSaved: (newConfig) => onConfigSaved(newConfig),
    });

    await app.ready();
  });

  afterEach(() => {
    if (previousConfigFile === undefined) {
      delete process.env.CONFIG_FILE;
    } else {
      process.env.CONFIG_FILE = previousConfigFile;
    }
    rmSync(dir, { recursive: true, force: true });
  });

  it('writes updates to config.yaml and preserves comments', async () => {
    writeFileSync(configPath, '# OhMyAgent config\nui_language: zh-CN\n', 'utf-8');

    const res = await app.inject({
      method: 'PUT',
      url: '/api/config',
      payload: { logging: { level: 'debug' } },
    });

    expect(res.statusCode).toBe(200);
    expect(JSON.parse(res.body)).toEqual({ ok: true });
    expect(readConfig()).toEqual({ ui_language: 'zh-CN', log_level: 'debug' });
    expect(readFileSync(configPath, 'utf-8')).toContain('# OhMyAgent config');
    expect(onConfigSaved).toHaveBeenCalled();
  });

  it('rejects a non-object body', async () => {
    const res = await app.inject({
      method: 'PUT',
      url: '/api/config',
      headers: { 'content-type': 'application/json' },
      payload: 'null',
    });

    expect(res.statusCode).toBe(400);
  });

  it('keeps concurrent saves of different fields', async () => {
    writeFileSync(configPath, 'log_level: info\n', 'utf-8');

    const [first, second] = await Promise.all([
      app.inject({
        method: 'PUT',
        url: '/api/config',
        payload: { uiLanguage: 'en' },
      }),
      app.inject({
        method: 'PUT',
        url: '/api/config',
        payload: { logging: { level: 'debug' } },
      }),
    ]);

    expect(first.statusCode).toBe(200);
    expect(second.statusCode).toBe(200);
    expect(readConfig()).toEqual({ log_level: 'debug', ui_language: 'en' });
  });
});

// ─── mcp masking on the generic config endpoint ───

describe('GET /api/config — mcp credential masking', () => {
  let app: ReturnType<typeof Fastify>;
  let dir: string;
  let configPath: string;
  let previousConfigFile: string | undefined;

  const liveConfig = {
    piAi: { provider: 'openai', model: 'gpt-4' },
    mcp: {
      enabled: true,
      connectTimeoutSec: 15,
      requestTimeoutSec: 60,
      maxOutputBytes: 20480,
      maxConcurrentConnects: 4,
      injectSystemPrompt: true,
      allowServers: [],
      denyServers: [],
      servers: {
        filesystem: {
          name: 'filesystem',
          enabled: true,
          exposure: 'deferred',
          toolExposure: {},
          description: 'fs',
          transport: 'stdio',
          command: 'npx',
          args: [],
          env: { GITHUB_TOKEN: 'ghp_realtoken', LOG_LEVEL: 'debug' },
          cwd: '',
        },
        docs: {
          name: 'docs',
          enabled: true,
          exposure: 'deferred',
          toolExposure: {},
          description: 'docs',
          transport: 'http',
          url: 'https://example.com/mcp',
          headers: { Authorization: 'Bearer realtoken' },
        },
      },
    },
  };

  beforeEach(async () => {
    vi.clearAllMocks();

    // `rawMaskedServers()` reads the raw `config.yaml` the process resolves
    // (`CONFIG_FILE`, else CWD) — without an override a developer machine that
    // has a real `mcp:` section would leak its servers into the masked payload
    // and clobber the fixture below. Point it at an empty temp file.
    dir = mkdtempSync(join(tmpdir(), 'oma-config-masking-'));
    configPath = join(dir, 'config.yaml');
    writeFileSync(configPath, '', 'utf-8');
    previousConfigFile = process.env.CONFIG_FILE;
    process.env.CONFIG_FILE = configPath;

    app = Fastify({ logger: false });
    registerConfigRoutes(app, {
      getConfig: () => liveConfig as any,
      configPath,
    });
    await app.ready();
  });

  afterEach(async () => {
    await app.close();
    if (previousConfigFile === undefined) {
      delete process.env.CONFIG_FILE;
    } else {
      process.env.CONFIG_FILE = previousConfigFile;
    }
    rmSync(dir, { recursive: true, force: true });
  });

  it('masks mcp secrets, so /api/config cannot defeat /api/mcp masking', async () => {
    const res = await app.inject({ method: 'GET', url: '/api/config' });
    expect(res.statusCode).toBe(200);
    const body = res.json();

    expect(body.mcp.servers.filesystem.env.GITHUB_TOKEN).toBe(MASKED_SECRET);
    expect(body.mcp.servers.filesystem.env.LOG_LEVEL).toBe('debug');
    expect(body.mcp.servers.docs.headers.Authorization).toBe(MASKED_SECRET);

    // The strongest assertion: no raw secret survives anywhere in the payload.
    const raw = JSON.stringify(body);
    expect(raw).not.toContain('ghp_realtoken');
    expect(raw).not.toContain('Bearer realtoken');
  });

  it('does not mutate the live config object', async () => {
    await app.inject({ method: 'GET', url: '/api/config' });

    // Mutating the live object would silently destroy the user's credentials
    // for the running process, so this is a correctness guarantee, not style.
    expect(liveConfig.mcp.servers.filesystem.env.GITHUB_TOKEN).toBe('ghp_realtoken');
    expect(liveConfig.mcp.servers.docs.headers.Authorization).toBe('Bearer realtoken');
  });
});

// ─── .env-backed secrets ───

describe('PUT /api/config/env', () => {
  let app: ReturnType<typeof Fastify>;
  let dir: string;
  let configPath: string;
  let envPath: string;
  let previousConfigFile: string | undefined;
  let previousToken: string | undefined;

  const liveConfig = {
    piAi: { provider: 'openai', model: 'gpt-4' },
    computerUse: {
      enabled: true,
      devices: {
        desktop: {
          platform: 'windows',
          provider: 'windows-helper',
          url: 'http://100.64.0.2:8765',
          token: 'real-secret',
        },
      },
    },
  };

  function readConfig(): Record<string, any> {
    return (parseYaml(readFileSync(configPath, 'utf-8')) ?? {}) as Record<string, any>;
  }

  beforeEach(async () => {
    vi.clearAllMocks();

    dir = mkdtempSync(join(tmpdir(), 'oma-config-env-'));
    configPath = join(dir, 'config.yaml');
    envPath = join(dir, '.env');
    writeFileSync(
      configPath,
      [
        'computer_use:',
        '  enabled: true',
        '  devices:',
        '    desktop:',
        '      platform: windows',
        '      provider: windows-helper',
        '      url: http://100.64.0.2:8765',
        '      token: ${CUA_HELPER_TOKEN}',
        '',
      ].join('\n'),
      'utf-8',
    );
    previousConfigFile = process.env.CONFIG_FILE;
    previousToken = process.env.CUA_HELPER_TOKEN;
    process.env.CONFIG_FILE = configPath;
    delete process.env.CUA_HELPER_TOKEN;

    app = Fastify({ logger: false });
    registerConfigRoutes(app, {
      getConfig: () => liveConfig as any,
      configPath,
      envPath,
    });
    await app.ready();
  });

  afterEach(async () => {
    await app.close();
    if (previousConfigFile === undefined) delete process.env.CONFIG_FILE;
    else process.env.CONFIG_FILE = previousConfigFile;
    if (previousToken === undefined) delete process.env.CUA_HELPER_TOKEN;
    else process.env.CUA_HELPER_TOKEN = previousToken;
    rmSync(dir, { recursive: true, force: true });
  });

  it('writes the token to .env without touching config.yaml', async () => {
    const res = await app.inject({
      method: 'PUT',
      url: '/api/config/env',
      payload: { CUA_HELPER_TOKEN: 'new-token' },
    });

    expect(res.statusCode).toBe(200);
    // The value is never echoed back.
    expect(res.body).not.toContain('new-token');
    expect(res.json().vars.CUA_HELPER_TOKEN).toEqual({ configured: true });

    const env = readFileSync(envPath, 'utf-8');
    expect(env).toContain('CUA_HELPER_TOKEN=new-token');
    expect(process.env.CUA_HELPER_TOKEN).toBe('new-token');
    // The device keeps its ${CUA_HELPER_TOKEN} reference.
    expect(readConfig().computer_use.devices.desktop.token).toBe('${CUA_HELPER_TOKEN}');
  });

  it('rejects env keys that are not on the write allow-list', async () => {
    const res = await app.inject({
      method: 'PUT',
      url: '/api/config/env',
      payload: { NODE_OPTIONS: '--require ./evil.js' },
    });

    expect(res.statusCode).toBe(400);
    expect(existsSync(envPath)).toBe(false);
  });

  it('rejects an empty token instead of writing a blank env line', async () => {
    const res = await app.inject({
      method: 'PUT',
      url: '/api/config/env',
      payload: { CUA_HELPER_TOKEN: '   ' },
    });

    expect(res.statusCode).toBe(400);
    expect(existsSync(envPath)).toBe(false);
  });
});

// ─── Computer Use devices: raw read + camelCase write ───

describe('GET/PUT /api/config — computer_use.devices', () => {
  let app: ReturnType<typeof Fastify>;
  let dir: string;
  let configPath: string;
  let previousConfigFile: string | undefined;

  // What loadConfig() returns: the ${...} placeholders already expanded.
  const liveConfig = {
    piAi: { provider: 'openai', model: 'gpt-4' },
    computerUse: {
      enabled: true,
      defaultDevice: 'desktop',
      devices: {
        desktop: {
          platform: 'windows',
          provider: 'windows-helper',
          enabled: true,
          url: 'http://100.64.0.2:8765',
          token: 'real-secret',
        },
      },
    },
  };

  function readConfig(): Record<string, any> {
    return (parseYaml(readFileSync(configPath, 'utf-8')) ?? {}) as Record<string, any>;
  }

  beforeEach(async () => {
    vi.clearAllMocks();

    dir = mkdtempSync(join(tmpdir(), 'oma-config-devices-'));
    configPath = join(dir, 'config.yaml');
    writeFileSync(
      configPath,
      [
        'computer_use:',
        '  enabled: true',
        '  default_device: desktop',
        '  devices:',
        '    desktop:',
        '      platform: windows',
        '      provider: windows-helper',
        '      url: http://100.64.0.2:8765',
        '      token: ${CUA_HELPER_TOKEN}',
        '',
      ].join('\n'),
      'utf-8',
    );
    previousConfigFile = process.env.CONFIG_FILE;
    process.env.CONFIG_FILE = configPath;

    app = Fastify({ logger: false });
    registerConfigRoutes(app, {
      getConfig: () => liveConfig as any,
      configPath,
    });
    await app.ready();
  });

  afterEach(async () => {
    await app.close();
    // The device editor saves through the real PUT route, which arms the global
    // config watcher. Stop it before deleting the temp directory; on Windows the
    // pending watch handle otherwise emits an asynchronous EPERM after cleanup.
    stopConfigWatcher();
    if (previousConfigFile === undefined) delete process.env.CONFIG_FILE;
    else process.env.CONFIG_FILE = previousConfigFile;
    rmSync(dir, { recursive: true, force: true });
  });

  it('serves the raw device block so a ${ENV} token is not expanded', async () => {
    const res = await app.inject({ method: 'GET', url: '/api/config' });

    expect(res.statusCode).toBe(200);
    expect(res.json().computerUse.devices).toEqual({
      desktop: {
        platform: 'windows',
        provider: 'windows-helper',
        url: 'http://100.64.0.2:8765',
        token: '${CUA_HELPER_TOKEN}',
      },
    });
    expect(res.body).not.toContain('real-secret');
  });

  it('writes the editor shape as snake_case YAML and keeps the device token', async () => {
    const res = await app.inject({
      method: 'PUT',
      url: '/api/config',
      payload: {
        computerUse: {
          devices: {
            desktop: {
              platform: 'windows',
              provider: 'windows-helper',
              enabled: true,
              label: 'Desktop',
              aliases: ['pc', '台式机'],
              allowedApps: ['*'],
              url: 'http://100.64.0.2:8765',
              token: '${CUA_HELPER_TOKEN}',
            },
            'linux-box': {
              platform: 'linux',
              provider: 'ssh',
              enabled: true,
              host: '10.0.0.5',
              user: 'me',
              port: 2222,
              keyPath: '~/.ssh/id_ed25519',
              display: ':0',
              hostKeyChecking: 'strict',
              knownHostsPath: '/home/me/known_hosts',
            },
          },
          defaultDevice: 'desktop',
        },
      },
    });

    expect(res.statusCode).toBe(200);
    const saved = readConfig().computer_use;
    expect(saved.default_device).toBe('desktop');
    expect(saved.devices.desktop).toEqual({
      platform: 'windows',
      provider: 'windows-helper',
      enabled: true,
      label: 'Desktop',
      aliases: ['pc', '台式机'],
      allowed_apps: ['*'],
      url: 'http://100.64.0.2:8765',
      token: '${CUA_HELPER_TOKEN}',
    });
    expect(saved.devices['linux-box']).toEqual({
      platform: 'linux',
      provider: 'ssh',
      enabled: true,
      host: '10.0.0.5',
      user: 'me',
      port: 2222,
      key_path: '~/.ssh/id_ed25519',
      display: ':0',
      host_key_checking: 'strict',
      known_hosts_path: '/home/me/known_hosts',
    });
  });

  it('deletes the devices block and default_device when the editor clears them', async () => {
    const res = await app.inject({
      method: 'PUT',
      url: '/api/config',
      payload: { computerUse: { devices: {}, defaultDevice: '' } },
    });

    expect(res.statusCode).toBe(200);
    const saved = readConfig().computer_use;
    expect(saved.devices).toBeUndefined();
    expect(saved.default_device).toBeUndefined();
  });
});

// ─── channel account credential placeholders ───

describe('GET/PUT /api/config — channel account placeholders', () => {
  let app: ReturnType<typeof Fastify>;
  let dir: string;
  let configPath: string;
  let previousConfigFile: string | undefined;

  const liveConfig = {
    piAi: { provider: 'openai', model: 'gpt-4' },
    feishu: {
      enabled: true,
      showToolCalls: true,
      showSkillCalls: true,
      botName: '',
      region: 'feishu',
      verificationToken: '',
      encryptKey: '',
      wsEnabled: true,
      allowedUsers: [],
      accounts: [
        {
          id: 'default',
          name: '主助手',
          enabled: true,
          appId: 'cli_a1',
          appSecret: 'expanded-secret',
          botName: '',
          verificationToken: '',
          encryptKey: '',
          wsEnabled: true,
          region: 'feishu',
          allowedUsers: [],
        },
        {
          id: 'sales',
          name: '销售',
          enabled: true,
          appId: 'cli_a2',
          appSecret: 'expanded-sales-secret',
          botName: '',
          verificationToken: '',
          encryptKey: '',
          wsEnabled: true,
          region: 'lark',
          allowedUsers: [],
        },
      ],
    },
  };

  beforeEach(async () => {
    vi.clearAllMocks();
    dir = mkdtempSync(join(tmpdir(), 'oma-config-channels-'));
    configPath = join(dir, 'config.yaml');
    writeFileSync(
      configPath,
      [
        'channels:',
        '  feishu:',
        '    enabled: true',
        '    accounts:',
        '      - id: default',
        '        name: 主助手',
        '        enabled: true',
        '        app_id: cli_a1',
        '        app_secret: ${FEISHU_APP_SECRET}',
        '      - id: sales',
        '        name: 销售',
        '        enabled: true',
        '        app_id: cli_a2',
        '        app_secret: ${FEISHU_SALES_SECRET}',
        '        region: lark',
        '',
      ].join('\n'),
      'utf-8',
    );
    previousConfigFile = process.env.CONFIG_FILE;
    process.env.CONFIG_FILE = configPath;
    app = Fastify({ logger: false });
    registerConfigRoutes(app, { getConfig: () => liveConfig as any, configPath });
    await app.ready();
  });

  afterEach(async () => {
    await app.close();
    stopConfigWatcher();
    if (previousConfigFile === undefined) delete process.env.CONFIG_FILE;
    else process.env.CONFIG_FILE = previousConfigFile;
    rmSync(dir, { recursive: true, force: true });
  });

  it('serves ${ENV} placeholders for channel accounts instead of bakes', async () => {
    const res = await app.inject({ method: 'GET', url: '/api/config' });
    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body.feishu.accounts[0].appSecret).toBe('${FEISHU_APP_SECRET}');
    expect(body.feishu.accounts[1].appSecret).toBe('${FEISHU_SALES_SECRET}');
    // Effective defaults survive the raw overlay.
    expect(body.feishu.accounts[1].wsEnabled).toBe(true);
    expect(res.body).not.toContain('expanded-secret');
  });

  it('round-trips the placeholders when the edited account is saved', async () => {
    const current = (await app.inject({ method: 'GET', url: '/api/config' })).json();
    current.feishu.accounts[0].name = '主助手（改）';
    const res = await app.inject({
      method: 'PUT',
      url: '/api/config',
      payload: { feishu: { accounts: current.feishu.accounts } },
    });
    expect(res.statusCode).toBe(200);
    const raw = readFileSync(configPath, 'utf-8');
    expect(raw).toContain('${FEISHU_APP_SECRET}');
    expect(raw).toContain('${FEISHU_SALES_SECRET}');
    expect(raw).not.toContain('expanded-secret');
  });
});
