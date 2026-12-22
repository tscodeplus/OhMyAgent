/**
 * Config API Routes
 *
 * GET /api/config — return current config (with secret fields redacted)
 * PUT /api/config — update config.yaml via the YAML file
 * POST /api/config/reload — trigger hot reload
 * GET/PUT /api/config/env — status of / write to `.env`-backed settings
 */

import { resolve } from 'node:path';
import type { FastifyInstance } from 'fastify';
import type { AppConfig } from '../types.js';
import { getModels, getProviders, getBuiltinProviders } from '@earendil-works/pi-ai';
import { ensureV1BaseUrl } from '../../utils/base-url.js';
import { loadConfig, resetConfig, startConfigWatcher } from '../config.js';
import { jsConfigToYaml } from '../config-loader.js';
import { maskMcpSection } from '../../mcp/masking.js';
import { upsertEnvFile } from '../subscription/env-file.js';
import { maskRawServerEntry, readRawMcpServers } from './mcp-routes.js';
import {
  applyConfigObject,
  mutateConfigYaml,
  readConfigObject,
  readRawConfigFile,
} from './yaml-mutation.js';

/** True for a plain object (a YAML mapping), not an array or a scalar. */
function isMapping(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * Environment variables the WebUI may write.
 *
 * Deliberately an allow-list rather than "any key": an unrestricted writer
 * would let a settings request set `NODE_OPTIONS`, `LD_PRELOAD` or `PATH`, i.e.
 * run code on the next start. Add a key here (and a UI field) when a setting
 * genuinely has to live in `.env`.
 */
export const WRITABLE_ENV_KEYS = ['CUA_HELPER_TOKEN'] as const;

type WritableEnvKey = (typeof WRITABLE_ENV_KEYS)[number];

function isWritableEnvKey(key: string): key is WritableEnvKey {
  return (WRITABLE_ENV_KEYS as readonly string[]).includes(key);
}

/** Which writable variables are currently non-empty. Never returns values. */
function writableEnvStatus(): Record<string, { configured: boolean }> {
  const vars: Record<string, { configured: boolean }> = {};
  for (const key of WRITABLE_ENV_KEYS) {
    vars[key] = { configured: Boolean(process.env[key]?.trim()) };
  }
  return vars;
}

const SECRET_FIELDS = [
  'apiKey',
  'appSecret',
  'botToken',
  'clientSecret',
  'verificationToken',
  'encryptKey',
  'aesKey',
  'tavilyApiKey',
  'exaApiKey',
  'baiduApiKey',
  'anysearchApiKey',
];

function deepMerge(target: Record<string, unknown>, source: Record<string, unknown>): void {
  for (const [key, value] of Object.entries(source)) {
    if (value && typeof value === 'object' && !Array.isArray(value)) {
      if (!target[key] || typeof target[key] !== 'object') {
        target[key] = {};
      }
      deepMerge(target[key] as Record<string, unknown>, value as Record<string, unknown>);
    } else if (!(SECRET_FIELDS.includes(key) && value === '')) {
      // Preserve existing secret values when the incoming value is empty
      target[key] = value;
    }
  }
}

/** Map provider_keys inner entries from camelCase (used by WebUI) to snake_case (YAML convention). */
/** Map CustomProvider array from camelCase (WebUI) to snake_case (YAML convention). */
/**
 * Expand dot-notation keys into nested objects.
 * Example: { "piAi.provider": "deepseek" } → { piAi: { provider: "deepseek" } }
 */
function expandDotKeys(body: Record<string, unknown>): Record<string, unknown> {
  const result: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(body)) {
    if (key.includes('.')) {
      const parts = key.split('.');
      let current = result;
      for (let i = 0; i < parts.length - 1; i++) {
        if (
          !current[parts[i]] ||
          typeof current[parts[i]] !== 'object' ||
          Array.isArray(current[parts[i]])
        ) {
          current[parts[i]] = {};
        }
        current = current[parts[i]] as Record<string, unknown>;
      }
      current[parts[parts.length - 1]] = value;
    } else {
      result[key] = value;
    }
  }
  return result;
}

/**
 * Masked RAW `mcp.servers` entries — what the MCP edit form and the detail
 * drawer read `GET /api/config` for.
 *
 * `undefined` (config.yaml unreadable, or no raw server at all) tells the caller
 * to keep the normalised section it already has: a broken file must not turn the
 * whole settings page into a 500. Masking goes through the shared
 * `maskRawServerEntry()`, so a name-based secret is hidden here exactly as it is
 * in `GET /api/mcp/servers/:name/raw`, and a pure `${VAR}` placeholder survives
 * both.
 */
function rawMaskedServers(
  app: FastifyInstance,
): Record<string, Record<string, unknown>> | undefined {
  let raw: Record<string, unknown> | undefined;
  try {
    raw = readRawMcpServers();
  } catch (err) {
    app.log.warn({ err }, '[config] config.yaml is unreadable; serving the loaded MCP section');
    return undefined;
  }
  if (!raw) return undefined;

  const servers: Record<string, Record<string, unknown>> = {};
  for (const [name, entry] of Object.entries(raw)) {
    if (isMapping(entry)) servers[name] = maskRawServerEntry(entry);
  }
  return Object.keys(servers).length > 0 ? servers : undefined;
}

/**
 * Raw `computer_use.devices` as written in `config.yaml` (un-interpolated).
 *
 * The device editor writes the whole block back, so every `${ENV}` placeholder
 * inside it (node/helper tokens) must survive the read. Serving the normalised
 * devices would expand them and bake the secret into `config.yaml` on save.
 *
 * `undefined` keeps the normalised section (no file, no devices, unreadable).
 */
function rawComputerUseDevices(): Record<string, Record<string, unknown>> | undefined {
  try {
    const root = readRawConfigFile();
    const cu = root.computer_use ?? root.computerUse;
    if (!isMapping(cu)) return undefined;
    const devices = cu.devices;
    if (!isMapping(devices)) return undefined;
    const out: Record<string, Record<string, unknown>> = {};
    for (const [id, entry] of Object.entries(devices)) {
      if (isMapping(entry)) out[id] = entry;
    }
    return Object.keys(out).length > 0 ? out : undefined;
  } catch {
    return undefined;
  }
}

/**
 * CamelCase spellings accepted for channel YAML keys (manual snake_case and the
 * WebUI's camelCase saves).
 */
const CHANNEL_RAW_KEY_ALIASES: Record<string, string> = {
  app_id: 'appId',
  app_secret: 'appSecret',
  bot_token: 'botToken',
  client_secret: 'clientSecret',
  bot_name: 'botName',
  verification_token: 'verificationToken',
  encrypt_key: 'encryptKey',
  ws_enabled: 'wsEnabled',
  connection_mode: 'wsEnabled',
  webhook_url: 'webhookUrl',
  webhook_port: 'webhookPort',
  webhook_secret: 'webhookSecret',
  allowed_users: 'allowedUsers',
  allowed_groups: 'allowedGroups',
  proxy_url: 'proxyUrl',
  stream_mode: 'streamMode',
  text_limit: 'textLimit',
  stream_interval_ms: 'streamIntervalMs',
  stream_interval: 'streamIntervalMs',
  api_base: 'apiBase',
  cursor_dir: 'cursorDir',
  aes_key: 'aesKey',
  show_tool_calls: 'showToolCalls',
  show_skill_calls: 'showSkillCalls',
};

const CHANNEL_COMMON_FIELDS = [
  'enabled',
  'showToolCalls',
  'showSkillCalls',
  'accounts',
  'botName',
  'region',
  'verificationToken',
  'encryptKey',
  'wsEnabled',
  'allowedUsers',
  'allowedGroups',
  'botToken',
  'mode',
  'webhookUrl',
  'webhookPort',
  'webhookSecret',
  'proxyUrl',
  'streamMode',
  'textLimit',
  'streamIntervalMs',
  'apiBase',
  'cursorDir',
  'aesKey',
  'appId',
  'appSecret',
  'clientSecret',
  'sandbox',
  'id',
  'name',
];

const CHANNEL_ACCOUNT_FIELDS: Record<string, readonly string[]> = {
  feishu: [
    'id',
    'name',
    'enabled',
    'appId',
    'appSecret',
    'botName',
    'verificationToken',
    'encryptKey',
    'wsEnabled',
    'region',
    'allowedUsers',
  ],
  telegram: [
    'id',
    'name',
    'enabled',
    'botToken',
    'botName',
    'mode',
    'webhookUrl',
    'webhookPort',
    'webhookSecret',
    'allowedUsers',
    'allowedGroups',
    'proxyUrl',
    'streamMode',
    'textLimit',
    'streamIntervalMs',
  ],
  wechat: [
    'id',
    'name',
    'enabled',
    'botToken',
    'apiBase',
    'cursorDir',
    'textLimit',
    'aesKey',
    'allowedUsers',
  ],
  qq: [
    'id',
    'name',
    'enabled',
    'appId',
    'clientSecret',
    'sandbox',
    'allowedUsers',
    'allowedGroups',
    'textLimit',
  ],
};

function mapRawChannelFields(
  raw: Record<string, unknown>,
  allowed: readonly string[],
): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [rawKey, rawValue] of Object.entries(raw)) {
    if (rawKey === 'accounts') continue;
    const canonical = CHANNEL_RAW_KEY_ALIASES[rawKey] ?? rawKey;
    if (!allowed.includes(canonical)) continue;
    if (rawKey === 'connection_mode') {
      out.wsEnabled = rawValue !== 'webhook';
    } else {
      out[canonical] = rawValue;
    }
  }
  return out;
}

/**
 * Overlay the raw config.yaml channel sections onto the effective config so
 * credentials written as ${ENV} placeholders stay placeholders in the
 * settings form. The effective config has already interpolated them; serving
 * that would bake the expanded secret into config.yaml on the next account
 * edit/save (the same reason mcp.servers and computer_use are served raw).
 */
function overlayRawChannelSections(body: Record<string, unknown>): void {
  let rawRoot: Record<string, unknown>;
  try {
    rawRoot = readRawConfigFile();
  } catch {
    return;
  }
  const rawChannels = rawRoot.channels;
  if (!isMapping(rawChannels)) return;

  for (const base of ['feishu', 'telegram', 'wechat', 'qq'] as const) {
    const rawSection = rawChannels[base];
    const effectiveSection = body[base];
    if (!isMapping(rawSection) || !isMapping(effectiveSection)) continue;

    const section: Record<string, unknown> = { ...effectiveSection };
    const mapped = mapRawChannelFields(rawSection, CHANNEL_COMMON_FIELDS);
    for (const [key, value] of Object.entries(mapped)) section[key] = value;

    if (Array.isArray(rawSection.accounts) && Array.isArray(section.accounts)) {
      const accountFields = CHANNEL_ACCOUNT_FIELDS[base];
      const merged = (section.accounts as Array<Record<string, unknown>>).map((account) => ({
        ...account,
      }));
      const indexById = new Map<string, number>();
      merged.forEach((account, index) => {
        if (typeof account.id === 'string') indexById.set(account.id, index);
      });
      for (const rawAccount of rawSection.accounts) {
        if (!isMapping(rawAccount) || typeof rawAccount.id !== 'string') continue;
        const index = indexById.get(rawAccount.id);
        if (index === undefined) continue;
        const mappedAccount = mapRawChannelFields(rawAccount, accountFields);
        merged[index] = { ...merged[index], ...mappedAccount };
      }
      section.accounts = merged;
    }

    body[base] = section;
  }
}

interface ConfigRouteConfig {
  getConfig: () => AppConfig;
  configPath: string;
  /**
   * `.env` written by `PUT /api/config/env`. Defaults to `cwd/.env`, the same
   * file bootstrap's env watcher reads. Tests point this at a temp file.
   */
  envPath?: string;
  /** Called after config is saved via PUT — triggers hot-reload of services. */
  onConfigSaved?: (newConfig: AppConfig) => void;
}

export function registerConfigRoutes(app: FastifyInstance, cfg: ConfigRouteConfig): void {
  // Get current config (full values — endpoint requires auth)
  app.get('/api/config', async (_request, reply) => {
    const config = cfg.getConfig();

    // Enrich providerKeys with resolved base URLs from model catalog
    if (config.providerKeys && Object.keys(config.providerKeys).length > 0) {
      const enriched: Record<string, { apiKey?: string; baseUrl?: string }> = {};
      for (const [name, entry] of Object.entries(config.providerKeys)) {
        let baseUrl = entry.baseUrl;
        if (!baseUrl) {
          // Look up actual base URL from the first registered model for this provider
          const models = getModels(name as any);
          baseUrl = (models[0] as any)?.baseUrl || undefined;
        }
        enriched[name] = { apiKey: entry.apiKey, baseUrl };
      }
      config.providerKeys = enriched;
    }

    // `mcp` carries env values, HTTP Authorization headers and OAuth client
    // secrets. `/api/mcp/*` masks those, so this endpoint must too — otherwise
    // the masking is trivially defeated by calling the generic config route.
    // Build a copy: `config` is the live object and must not be mutated.
    //
    // `mcp.servers` is additionally served RAW (un-interpolated, snake_case, no
    // defaults filled in): the MCP edit form and the detail drawer both read it
    // from here, and a normalised value round-trips its `${ENV}` expansion into
    // `config.yaml` on the next save — `X-Team: ${TEAM_ID}` would come back as
    // `X-Team: acme` and the placeholder would be gone for good (§13.7). The
    // source and the masking are shared with `GET /api/mcp/servers/:name/raw`,
    // so the two surfaces cannot drift.
    //
    // `computer_use.windows_helper` is served raw for the same reason: its
    // `token` is normally `${CUA_HELPER_TOKEN}`, and the interpolated value
    // would be written back as a literal secret on the next save.
    let body: Record<string, unknown> = { ...config } as Record<string, unknown>;
    if (config.mcp) {
      const mcp: Record<string, unknown> = { ...(maskMcpSection(config.mcp) ?? {}) };
      const rawServers = rawMaskedServers(app);
      if (rawServers) mcp.servers = rawServers;
      body = { ...body, mcp };
    }
    const rawDevices = rawComputerUseDevices();
    if (rawDevices) {
      body = {
        ...body,
        computerUse: {
          ...(isMapping(config.computerUse) ? config.computerUse : {}),
          devices: rawDevices,
        },
      };
    }

    overlayRawChannelSections(body);

    return reply.send(body);
  });

  // ── .env-backed settings ────────────────────────────────────────────
  // The Session-1 helper token belongs in `.env`, not `config.yaml`:
  // `config.yaml` keeps only the `${CUA_HELPER_TOKEN}` reference. These two
  // routes are the write/status pair for that indirection; unknown commands and
  // unsupported keys are rejected rather than guessed.

  app.get('/api/config/env', async (_request, reply) => {
    return reply.send({ vars: writableEnvStatus() });
  });

  app.put('/api/config/env', async (request, reply) => {
    const updates = request.body;
    if (!isMapping(updates)) {
      return reply.status(400).send({ error: 'Body must be a JSON object of name -> value' });
    }
    const entries = Object.entries(updates);
    if (entries.length === 0) {
      return reply.status(400).send({ error: 'At least one environment variable is required' });
    }

    const values: Record<string, string> = {};
    for (const [key, value] of entries) {
      if (!isWritableEnvKey(key)) {
        return reply.status(400).send({ error: `Cannot set ${key} from the WebUI` });
      }
      if (typeof value !== 'string' || value.trim() === '') {
        return reply.status(400).send({ error: `${key} must be a non-empty string` });
      }
      values[key] = value.trim();
    }

    try {
      // Atomic, comment-preserving write; also updates process.env so an
      // immediate reload sees the value without waiting for the file watcher.
      upsertEnvFile(cfg.envPath ?? resolve(process.cwd(), '.env'), values);
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      return reply.status(400).send({ error: `Could not write .env: ${message}` });
    }

    // Reload now rather than relying on the watcher: it is not armed when
    // `.env` did not exist at bootstrap (the first save creates it).
    try {
      resetConfig();
      cfg.onConfigSaved?.(loadConfig());
    } catch (err) {
      app.log.warn({ err }, '[config] Reload after .env update failed');
    }

    return reply.send({ ok: true, vars: writableEnvStatus() });
  });

  // Return the list of built-in pi-mono providers so the frontend never
  // needs a hardcoded copy that drifts out of sync.
  app.get('/api/providers', async (_request, reply) => {
    // Only expose pi-mono *builtin* providers here. Custom providers are configured
    // separately (config.customProviders) and must not appear in the "Builtin
    // Providers" list shown in Settings → Models & Routing → Model Providers.
    // (Using getBuiltinProviders — not getProviders() minus custom — so providers
    // that are both builtin and custom-configured, e.g. nvidia, stay listed.)
    const providers = getBuiltinProviders().map((p) => {
      const models = getModels(p as any);
      const defaultBaseUrl = (models[0] as any)?.baseUrl || undefined;
      return { id: p, name: p, baseUrl: defaultBaseUrl };
    });
    return reply.send({ providers });
  });

  // Return only providers that have an API key configured (provider_keys,
  // custom_providers, or the primary piAi provider). Lets the Agent editor's
  // model picker show only usable providers instead of the full builtin list.
  app.get('/api/providers/configured', async (_request, reply) => {
    const config = cfg.getConfig();
    return reply.send({
      providers: configuredProviderIds(config).map((id) => ({ id, name: id })),
      // Global default reasoning level (Model Router tab) — the chat input's
      // reasoning selector uses it to compute a model's effective default.
      defaultReasoningLevel: config?.defaultReasoningLevel,
    });
  });

  // Every configured provider's catalog in one response.
  //
  // The chat input builds its model picker from all configured providers at
  // once, and used to ask `/api/providers/:id/models` once per provider: seven
  // round trips before the picker could render, which behind a tunnel is several
  // seconds of nothing. Same data, one request.
  app.get('/api/providers/models', async (_request, reply) => {
    const config = cfg.getConfig();
    return reply.send({
      providers: configuredProviderIds(config).map((id) => ({
        id,
        models: modelsForProvider(config, id),
      })),
      defaultReasoningLevel: config?.defaultReasoningLevel,
    });
  });

  // Return the catalog of models for a given provider (builtin + custom).
  // Powers the searchable model dropdown in Settings → Models & Routing.
  app.get('/api/providers/:id/models', async (request, reply) => {
    const { id } = request.params as { id: string };
    return reply.send({ provider: id, models: modelsForProvider(cfg.getConfig(), id) });
  });

  // ── Shared helpers for the provider routes ────────────────────────
  // The chat input needs "every configured provider and its catalog" in one
  // response, and a settings picker needs one provider's — same projection, so
  // the two cannot drift.
  const configuredProviderIds = (config: AppConfig): string[] => {
    const ids = new Set<string>();

    const providerKeys = config.providerKeys as
      Record<string, { apiKey?: string; baseUrl?: string }> | undefined;
    if (providerKeys) {
      for (const [name, entry] of Object.entries(providerKeys)) {
        if (entry?.apiKey) ids.add(name);
      }
    }

    const piAi = config.piAi as { provider?: string; apiKey?: string } | undefined;
    if (piAi?.provider && piAi?.apiKey) ids.add(piAi.provider);

    const customProviders = config.customProviders as
      Array<{ provider: string; apiKey?: string }> | undefined;
    if (customProviders) {
      for (const cp of customProviders) {
        if (cp.apiKey) ids.add(cp.provider);
      }
    }

    return [...ids];
  };

  const modelsForProvider = (config: AppConfig, id: string): Array<Record<string, unknown>> => {
    // Models declared under `custom_providers` are read from the live config,
    // not only from the process-global registry: `registerModel` runs at
    // bootstrap, so a provider/model saved from the settings UI would not show
    // up in any model dropdown until the process restarted. Custom entries win
    // on id collisions (same precedence as `getModels` in compat.ts).
    const customProvider = config?.customProviders?.find((p) => p.provider === id);
    const customModels = (customProvider?.models ?? []).map((m) => ({
      id: m.id,
      name: m.name || m.id,
      api: m.api,
      baseUrl: customProvider?.baseUrl || undefined,
      reasoning: !!m.reasoning,
      input: Array.isArray(m.input) ? m.input : [],
      contextWindow: m.contextWindow || undefined,
      maxTokens: m.maxTokens || undefined,
      // Mirrors the thinkingLevelMap bootstrap registers for custom models.
      thinkingLevelMap: { xhigh: 'xhigh', max: 'max' },
    }));
    const customIds = new Set(customModels.map((m) => m.id));

    let catalogModels: Array<Record<string, unknown>> = [];
    try {
      catalogModels = getModels(id as any)
        .filter((m: any) => !customIds.has(m.id))
        .map((m: any) => ({
          id: m.id,
          name: m.name || m.id,
          api: m.api,
          baseUrl: m.baseUrl || undefined,
          reasoning: !!m.reasoning,
          input: Array.isArray(m.input) ? m.input : [],
          contextWindow: m.contextWindow || undefined,
          maxTokens: m.maxTokens || undefined,
          thinkingLevelMap: m.thinkingLevelMap || undefined,
        }));
    } catch {
      // Unknown provider id (no catalog, no custom config) → empty list.
      catalogModels = [];
    }

    return [...customModels, ...catalogModels];
  };

  // Fetch models live from the provider's API (for providers that support /models endpoint)
  app.get('/api/providers/:id/models/live', async (request, reply) => {
    const { id } = request.params as { id: string };
    const config = cfg.getConfig();

    // Get API key and base URL from provider_keys or custom_providers
    let apiKey: string | undefined;
    let baseUrl: string | undefined;
    let api: string | undefined;
    // API type inherited from a custom provider's configured models — used to
    // tag the live-fetched model entries so they resolve to the right API
    // provider at call time (defaults to openai-completions below).
    let customApi: string | undefined;

    // Check providerKeys first
    const providerKeys = config.providerKeys as
      Record<string, { apiKey?: string; baseUrl?: string }> | undefined;
    if (providerKeys?.[id]) {
      apiKey = providerKeys[id].apiKey;
      baseUrl = providerKeys[id].baseUrl;
    }

    // Check customProviders
    if (!apiKey) {
      const customProviders = config.customProviders as
        | Array<{
            provider: string;
            apiKey?: string;
            baseUrl?: string;
            models?: Array<{ api?: string }>;
          }>
        | undefined;
      const custom = customProviders?.find((cp) => cp.provider === id);
      if (custom) {
        apiKey = custom.apiKey;
        baseUrl = custom.baseUrl;
        // Inherit the API type from the provider's configured models so models
        // picked from the live list get registered/used with the correct API
        // (virtually all custom gateways are OpenAI-compatible).
        customApi = custom.models?.find((m) => m.api)?.api;
      }
    }

    if (!apiKey) {
      return reply.status(400).send({ error: 'No API key configured for this provider' });
    }

    // Default base URLs for known providers
    // Fall back to the catalog's base URL (already carries the correct /v1 path)
    // when neither provider_keys nor custom_providers supplied one.
    if (!baseUrl) {
      const catalog = getModels(id as never) as Array<{ baseUrl?: string; api?: string }>;
      const first = catalog?.[0];
      if (first?.baseUrl) {
        baseUrl = first.baseUrl;
        api = first.api as string;
      }
    }

    if (!baseUrl) {
      const knownBaseUrls: Record<string, string> = {
        openai: 'https://api.openai.com/v1',
        anthropic: 'https://api.anthropic.com',
        deepseek: 'https://api.deepseek.com',
        google: 'https://generativelanguage.googleapis.com',
        openrouter: 'https://openrouter.ai/api/v1',
      };
      baseUrl = knownBaseUrls[id];
    }

    if (!baseUrl) {
      return reply.status(400).send({ error: 'Base URL not configured for this provider' });
    }

    // Intelligently ensure OpenAI-compatible URLs end with /v1 (e.g. opencode's
    // built-in provider base URL omits it, so the live fetch would otherwise
    // hit the wrong path).
    baseUrl = ensureV1BaseUrl(baseUrl, api) ?? baseUrl;

    try {
      // Try to fetch from /models endpoint (OpenAI-compatible)
      const url = `${baseUrl.replace(/\/$/, '')}/models`;
      const response = await fetch(url, {
        headers: {
          Authorization: `Bearer ${apiKey}`,
          'Content-Type': 'application/json',
        },
      });

      if (!response.ok) {
        return reply.status(response.status).send({
          error: `Provider API returned ${response.status}: ${response.statusText}`,
        });
      }

      const data = (await response.json()) as any;
      const rawList = Array.isArray(data) ? data : (data?.data ?? []);

      if (!Array.isArray(rawList) || rawList.length === 0) {
        return reply.send({ provider: id, models: [] });
      }

      // Map to our format (OpenAI-compatible {id} entries)
      const models = rawList
        .map((m: any) => ({ id: m?.id ?? m?.name ?? m?.model, name: m?.id ?? m?.name ?? m?.model }))
        .filter((m: { id?: string }) => m.id)
        .map((m) => ({
          id: m.id,
          name: m.name,
          api: customApi ?? 'openai-completions',
          reasoning: false,
          input: ['text'],
        }));

      return reply.send({ provider: id, models, live: true });
    } catch (error) {
      return reply.status(500).send({
        error: `Failed to fetch models: ${error instanceof Error ? error.message : 'Unknown error'}`,
      });
    }
  });

  // Check if first-run setup wizard should be shown
  app.get('/api/config/minimal-check', async (_request, reply) => {
    const config = cfg.getConfig();

    const missing = {
      provider: !config.piAi.provider,
      model: !config.piAi.model,
      apiKey: !config.piAi.apiKey,
      embedding: !config.embedding.model || !config.embedding.apiKey,
    };

    const showWizard = missing.provider || missing.model || missing.apiKey;

    const providers = getProviders().map((p) => ({
      id: p,
      name: p,
      knownModels: getModels(p)
        .slice(0, 5)
        .map((m) => m.id),
    }));

    return reply.send({
      showWizard,
      setupWizardDone: config.setupWizardDone ?? false,
      currentLanguage: config.uiLanguage,
      missing,
      providers,
    });
  });

  // Update config
  app.put('/api/config', async (request, reply) => {
    try {
      const updates = request.body as Record<string, unknown>;
      if (!updates || typeof updates !== 'object') {
        return reply
          .status(400)
          .send({ error: 'Bad Request', message: 'Body must be a JSON object' });
      }

      // Serialised read-modify-write (yaml-mutation.ts): the merge runs on a
      // plain-object view of the parsed document, and only the top-level keys
      // that changed are written back — comments and formatting of the
      // untouched sections survive. The helper also invalidates the cached
      // config so the next GET returns fresh data.
      await mutateConfigYaml((doc) => {
        const existing = readConfigObject(doc);

        // ── Preprocess body ──
        // 1. Expand dot-notation keys into nested objects
        const expanded = expandDotKeys(updates);

        // 2. provider_keys: full replacement (frontend sends the complete set)
        if (expanded.provider_keys !== undefined) {
          existing.provider_keys = {};
        }

        // 3. customProviders: full replacement (frontend sends the complete set)
        if (expanded.customProviders !== undefined) {
          existing.custom_providers = {};
        }

        // 4. Clean up known junk keys created by previous dot-notation writes
        for (const key of Object.keys(existing)) {
          if (key.includes('.')) {
            delete existing[key];
          }
        }

        // 5. Convert JS config shape → YAML shape (inverse of yamlToAppConfigRaw)
        const yamlBody = jsConfigToYaml(expanded, existing);

        // Computer Use devices are a replacement set: `jsConfigToYaml()` drops
        // the key when the editor removed every device, but `deepMerge()`
        // would then keep the old block. The whole-object writers (the device
        // editor) replace the section; a dotted sub-path still merges.
        const replacesCuSection =
          // Nested object form, or the dot-notation keys the settings page uses.
          typeof updates.computerUse === 'object' ||
          Object.prototype.hasOwnProperty.call(updates, 'computerUse.devices') ||
          Object.prototype.hasOwnProperty.call(updates, 'computerUse.defaultDevice');
        if (replacesCuSection && isMapping(yamlBody.computer_use)) {
          existing.computer_use = yamlBody.computer_use;
          delete yamlBody.computer_use;
        }

        // Merge updates into existing YAML
        deepMerge(existing, yamlBody);

        applyConfigObject(doc, existing);
      });

      // Trigger hot-reload of services with the new config (critical for first-run
      // setup wizard where the config.yaml didn't exist at bootstrap time, so the
      // file watcher was never started — without this, providers/models won't work
      // until a manual restart).
      if (cfg.onConfigSaved) {
        try {
          const newConfig = loadConfig();
          cfg.onConfigSaved(newConfig);
        } catch (err) {
          // Don't fail the save if hot-reload fails — config is written
        }
      }

      // Start the config file watcher if it wasn't active (first-run scenario
      // where config.yaml didn't exist at bootstrap). Starts the watcher so
      // subsequent changes via settings UI are picked up without restart.
      try {
        startConfigWatcher(cfg.configPath, (newCfg) => {
          cfg.onConfigSaved?.(newCfg);
        });
      } catch {
        // Watcher already active or file still missing — ignore
      }

      return reply.send({ ok: true });
    } catch (err: unknown) {
      const message = err instanceof Error ? err.message : String(err);
      return reply.status(500).send({ error: 'Internal Server Error', message });
    }
  });

  // Manual reload trigger
  app.post('/api/config/reload', async (_request, reply) => {
    // The config watcher will pick up the change automatically
    return reply.send({ ok: true, message: 'Config reload triggered (via file watcher)' });
  });

  // Test model connection
  app.post('/api/config/test-model-connection', async (request, reply) => {
    const { provider, apiKey, baseUrl } = request.body as {
      provider?: string;
      model?: string;
      apiKey?: string;
      baseUrl?: string;
    };

    // Simple connection test — send a minimal API request
    try {
      const testUrl = baseUrl || `https://api.${provider}.com/v1/models`;
      const response = await fetch(testUrl, {
        headers: { Authorization: `Bearer ${apiKey}` },
        signal: AbortSignal.timeout(10000),
      });
      return reply.send({
        ok: response.ok,
        status: response.status,
        message: response.ok ? 'Connection successful' : `HTTP ${response.status}`,
      });
    } catch (err: unknown) {
      return reply.send({ ok: false, message: (err as Error).message });
    }
  });
}
