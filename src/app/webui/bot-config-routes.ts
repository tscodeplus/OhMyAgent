/**
 * Bot layer config CRUD (Settings → Bot 实验层).
 *
 * `bots-routes.ts` answers "what is the layer doing" (`/api/bots`, bindings,
 * jobs). This module answers "what is the layer" — the `bots.items[]` and
 * `workers[]` entries an operator edits from the settings page. Until it
 * existed the settings tab could only report them, and changing a bot meant
 * hand-editing `config.yaml` on the phone.
 *
 * Writes go through `mutateConfigYaml()` (serialised, atomic, comment-preserving
 * for untouched top-level keys) and then through the same `onConfigSaved`
 * callback `PUT /api/config` uses, so a saved bot is hot-applied by
 * `BotRuntime.reload()`: new/changed/removed bots and workers, their bindings,
 * and the plane's next admission all see it without a restart. The one change a
 * reload cannot apply is turning the layer on/off, which the patch endpoint
 * reports as `restartRequired`.
 *
 * Validation is the config's own zod schema (`botItemSchema`,
 * `workerSectionSchema`), not a second hand-written copy: what the form may save
 * is exactly what `config.yaml` may contain. Cross-references (agent ids, worker
 * ids) are checked against the live config before writing, because a bot that
 * names a missing agent is a boot-time error in the runtime.
 */

import type { FastifyInstance, FastifyReply } from 'fastify';
import type { AppConfig, BotConfig, WorkerConfig } from '../types.js';
import { botItemSchema, botPolicySchema, workerSectionSchema } from '../config.js';
import { botChannelOptions } from '../../channel/channel-accounts.js';
import {
  applyConfigObject,
  mutateConfigYaml,
  readConfigObject,
  readRawConfigFile,
} from './yaml-mutation.js';

export interface BotConfigRouteConfig {
  getConfig: () => AppConfig;
  /** Same hot-reload hook `PUT /api/config` receives. */
  onConfigSaved?: (newConfig: AppConfig) => void;
}

/** One bot as the settings form edits it (camelCase at the edge, snake_case in policy). */
export interface BotConfigView {
  id: string;
  name: string;
  agent: string;
  personaAppend: string;
  channels: Array<{ channel: string; chat: string }>;
  memoryScope: string;
  workers: string[];
  /** Kept in the config's own spelling: the form edits a subset, passes the rest through. */
  policy: BotConfig['policy'];
}

/** One worker as the settings form edits it. */
export interface WorkerConfigView {
  id: string;
  host: string;
  port: number;
  user: string;
  keyPath: string;
  hostKeyChecking: string;
  os: string;
  runner: string;
  shell: string;
  /** `powershell` | `bash` — the interpreter `exec` scripts run under. */
  execShell: string;
  harnesses: string[];
  workspaceRoots: string[];
  stateDir?: string;
  elevatedRoot?: string;
}

export interface BotConfigPayload {
  enabled: boolean;
  configured: boolean;
  bots: BotConfigView[];
  workers: WorkerConfigView[];
  /** New-bot defaults, from the schema itself (the UI never copies them). */
  policyDefaults: BotConfig['policy'];
  /** Channel keys the binding form offers: base types plus configured accounts. */
  channelOptions: string[];
}

function isMapping(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function errText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function badRequest(reply: FastifyReply, message: string) {
  return reply.status(400).send({ error: 'Bad Request', message });
}

function notFound(reply: FastifyReply, message: string) {
  return reply.status(404).send({ error: 'Not Found', message });
}

function conflict(reply: FastifyReply, message: string) {
  return reply.status(409).send({ error: 'Conflict', message });
}

/**
 * Raw YAML values over the loaded ones, recursively.
 *
 * `getConfig()` is the *effective* config: `${ENV}` placeholders are expanded and
 * defaults filled in. Serving that to a form and writing the form back would
 * replace `key_path: ${HOME}/.ssh/...` with its expansion, permanently. The raw
 * file keeps the placeholder, so it wins wherever it has a value; loaded defaults
 * fill the rest.
 */
function overlay<T>(base: T, raw: unknown): T {
  if (raw === undefined) return base;
  if (isMapping(base) && isMapping(raw)) {
    const out: Record<string, unknown> = { ...base };
    for (const [key, value] of Object.entries(raw)) out[key] = overlay(out[key], value);
    return out as T;
  }
  return raw as T;
}

function rawById(list: unknown, id: unknown): unknown {
  if (!Array.isArray(list)) return undefined;
  return list.find((entry) => isMapping(entry) && entry.id === id);
}

function botView(bot: BotConfig): BotConfigView {
  return {
    id: bot.id,
    name: bot.name,
    agent: bot.agent,
    personaAppend: bot.persona_append,
    channels: bot.channels.map((channel) => ({ channel: channel.channel, chat: channel.chat })),
    memoryScope: bot.memory_scope,
    workers: [...bot.workers],
    policy: { ...bot.policy },
  };
}

function workerView(worker: WorkerConfig): WorkerConfigView {
  return {
    id: worker.id,
    host: worker.host,
    port: worker.port,
    user: worker.user,
    keyPath: worker.key_path,
    hostKeyChecking: worker.host_key_checking,
    os: worker.os,
    runner: worker.runner,
    shell: worker.shell,
    execShell: worker.exec_shell,
    harnesses: [...worker.harnesses],
    workspaceRoots: [...worker.workspace_roots],
    stateDir: worker.state_dir,
    elevatedRoot: worker.elevated_root,
  };
}

/** The YAML shape of a validated bot (snake_case, no camelCase leftovers). */
function botToYaml(bot: BotConfig): Record<string, unknown> {
  return {
    id: bot.id,
    name: bot.name,
    agent: bot.agent,
    persona_append: bot.persona_append,
    channels: bot.channels.map((channel) => ({ channel: channel.channel, chat: channel.chat })),
    memory_scope: bot.memory_scope,
    workers: [...bot.workers],
    policy: { ...bot.policy },
  };
}

/** The YAML shape of a validated worker; absent optionals stay absent. */
function workerToYaml(worker: WorkerConfig): Record<string, unknown> {
  const out: Record<string, unknown> = {
    id: worker.id,
    host: worker.host,
    port: worker.port,
    user: worker.user,
    key_path: worker.key_path,
    host_key_checking: worker.host_key_checking,
    os: worker.os,
    runner: worker.runner,
    shell: worker.shell,
    exec_shell: worker.exec_shell,
    harnesses: [...worker.harnesses],
    workspace_roots: [...worker.workspace_roots],
  };
  if (worker.state_dir !== undefined) out.state_dir = worker.state_dir;
  if (worker.elevated_root !== undefined) out.elevated_root = worker.elevated_root;
  return out;
}

/** The `bots:` mapping, created (enabled: false) when the file has none. */
function ensureBotsSection(root: Record<string, unknown>): Record<string, unknown> {
  const existing = root.bots;
  const bots = isMapping(existing) ? existing : {};
  if (!Array.isArray(bots.items)) bots.items = [];
  root.bots = bots;
  return bots;
}

function botItems(root: Record<string, unknown>): Array<Record<string, unknown>> {
  const bots = isMapping(root.bots) ? root.bots : {};
  return Array.isArray(bots.items)
    ? (bots.items.filter((item: unknown) => isMapping(item)) as Array<Record<string, unknown>>)
    : [];
}

function workerItems(root: Record<string, unknown>): Array<Record<string, unknown>> {
  return Array.isArray(root.workers)
    ? (root.workers.filter((item: unknown) => isMapping(item)) as Array<Record<string, unknown>>)
    : [];
}

/** One queued config write, serialised with every other writer in the process. */
async function writeConfig(mutate: (root: Record<string, unknown>) => void): Promise<void> {
  await mutateConfigYaml((doc) => {
    const root = readConfigObject(doc);
    mutate(root);
    applyConfigObject(doc, root);
  });
}

export function registerBotConfigRoutes(app: FastifyInstance, cfg: BotConfigRouteConfig): void {
  /**
   * Reload after a successful write.
   *
   * Returns the restart flag instead of failing the request when the reload
   * throws: the file is already saved, so a 500 would tell the operator the
   * opposite of the truth. The failure is logged and the next start reads it.
   */
  const afterWrite = (reply: FastifyReply, extra: Record<string, unknown> = {}) => {
    try {
      const next = cfg.getConfig();
      cfg.onConfigSaved?.(next);
    } catch (err) {
      app.log.warn({ err }, '[bots] config saved but reload failed');
      return reply.send({ ok: true, reloaded: false, ...extra });
    }
    return reply.send({ ok: true, reloaded: true, ...extra });
  };

  // ── Read the editable sections ──
  app.get('/api/bots/config', async (_request, reply) => {
    const config = cfg.getConfig();
    let raw: Record<string, unknown> = {};
    try {
      raw = readRawConfigFile();
    } catch {
      // A broken file is the boot path's error to report; the form still gets
      // the loaded values rather than a 500 here.
    }
    const rawBots = isMapping(raw.bots) ? raw.bots.items : undefined;
    const payload: BotConfigPayload = {
      enabled: config.bots?.enabled ?? false,
      configured: config.bots !== undefined,
      bots: (config.bots?.items ?? []).map((bot) =>
        botView(overlay(bot, rawById(rawBots, bot.id))),
      ),
      workers: (config.workers ?? []).map((worker) =>
        workerView(overlay(worker, rawById(raw.workers, worker.id))),
      ),
      policyDefaults: botPolicySchema.parse({}),
      channelOptions: botChannelOptions(config),
    };
    return reply.send(payload);
  });

  // ── Layer switch (turning it on/off needs a restart) ──
  app.patch('/api/bots/config/enabled', async (request, reply) => {
    const body = (request.body ?? {}) as { enabled?: unknown };
    if (typeof body.enabled !== 'boolean') return badRequest(reply, 'enabled must be a boolean');
    const before = cfg.getConfig().bots?.enabled === true;
    try {
      await writeConfig((root) => {
        ensureBotsSection(root).enabled = body.enabled;
      });
    } catch (err) {
      app.log.warn({ err }, '[bots] enabled write failed');
      return reply.status(500).send({ error: 'Internal Server Error', message: errText(err) });
    }
    const restartRequired = before !== body.enabled;
    if (!restartRequired) return reply.send({ ok: true, enabled: body.enabled });
    // The runtime is only built at bootstrap, so a reload cannot flip the layer.
    try {
      cfg.onConfigSaved?.(cfg.getConfig());
    } catch (err) {
      app.log.warn({ err }, '[bots] enabled saved but reload failed');
    }
    return reply.send({ ok: true, enabled: body.enabled, restartRequired: true });
  });

  // ── Bots ──
  app.post('/api/bots/config/bots', async (request, reply) => {
    const body = (request.body ?? {}) as Record<string, unknown>;
    const candidate = {
      id: typeof body.id === 'string' ? body.id.trim() : '',
      name: typeof body.name === 'string' ? body.name.trim() : '',
      agent: typeof body.agent === 'string' ? body.agent.trim() : '',
      persona_append: typeof body.personaAppend === 'string' ? body.personaAppend : '',
      channels: Array.isArray(body.channels) ? body.channels : [],
      memory_scope: typeof body.memoryScope === 'string' ? body.memoryScope.trim() : '',
      workers: Array.isArray(body.workers) ? body.workers : [],
      policy: isMapping(body.policy) ? body.policy : {},
    };
    const parsed = botItemSchema.safeParse(candidate);
    if (!parsed.success) {
      const issue = parsed.error.issues[0];
      return badRequest(reply, `${issue?.path.join('.') || 'bot'}: ${issue?.message}`);
    }
    const bot = parsed.data;
    const config = cfg.getConfig();
    if ((config.bots?.items ?? []).some((item) => item.id === bot.id)) {
      return conflict(reply, `bot '${bot.id}' already exists`);
    }
    const agentIds = new Set((config.agents ?? []).map((agent) => agent.id));
    if (!agentIds.has(bot.agent)) return badRequest(reply, `unknown agent '${bot.agent}'`);
    const workerIds = new Set((config.workers ?? []).map((worker) => worker.id));
    const missing = bot.workers.filter((id) => !workerIds.has(id));
    if (missing.length > 0) {
      return badRequest(reply, `unknown worker(s): ${missing.join(', ')}`);
    }

    try {
      await writeConfig((root) => {
        const bots = ensureBotsSection(root);
        (bots.items as unknown[]).push(botToYaml(bot));
      });
    } catch (err) {
      app.log.warn({ err, bot: bot.id }, '[bots] create write failed');
      return reply.status(500).send({ error: 'Internal Server Error', message: errText(err) });
    }
    return afterWrite(reply, { bot: botView(bot) });
  });

  app.put('/api/bots/config/bots/:botId', async (request, reply) => {
    const { botId } = request.params as { botId: string };
    const body = (request.body ?? {}) as Record<string, unknown>;
    // The id is the row's identity (bindings and jobs reference it): the path
    // owns it, the body cannot rename it.
    const candidate = {
      id: botId,
      name: typeof body.name === 'string' ? body.name.trim() : '',
      agent: typeof body.agent === 'string' ? body.agent.trim() : '',
      persona_append: typeof body.personaAppend === 'string' ? body.personaAppend : '',
      channels: Array.isArray(body.channels) ? body.channels : [],
      memory_scope: typeof body.memoryScope === 'string' ? body.memoryScope.trim() : '',
      workers: Array.isArray(body.workers) ? body.workers : [],
      policy: isMapping(body.policy) ? body.policy : {},
    };
    const parsed = botItemSchema.safeParse(candidate);
    if (!parsed.success) {
      const issue = parsed.error.issues[0];
      return badRequest(reply, `${issue?.path.join('.') || 'bot'}: ${issue?.message}`);
    }
    const bot = parsed.data;
    const config = cfg.getConfig();
    if (!(config.bots?.items ?? []).some((item) => item.id === botId)) {
      return notFound(reply, `no bot '${botId}'`);
    }
    const agentIds = new Set((config.agents ?? []).map((agent) => agent.id));
    if (!agentIds.has(bot.agent)) return badRequest(reply, `unknown agent '${bot.agent}'`);
    const workerIds = new Set((config.workers ?? []).map((worker) => worker.id));
    const missing = bot.workers.filter((id) => !workerIds.has(id));
    if (missing.length > 0) {
      return badRequest(reply, `unknown worker(s): ${missing.join(', ')}`);
    }

    try {
      await writeConfig((root) => {
        const items = botItems(root);
        const index = items.findIndex((item) => item.id === botId);
        if (index < 0) throw new Error(`no bot '${botId}'`);
        items[index] = botToYaml(bot);
        ensureBotsSection(root).items = items;
      });
    } catch (err) {
      app.log.warn({ err, bot: botId }, '[bots] update write failed');
      return reply.status(500).send({ error: 'Internal Server Error', message: errText(err) });
    }
    return afterWrite(reply, { bot: botView(bot) });
  });

  app.delete('/api/bots/config/bots/:botId', async (request, reply) => {
    const { botId } = request.params as { botId: string };
    if (!(cfg.getConfig().bots?.items ?? []).some((item) => item.id === botId)) {
      return notFound(reply, `no bot '${botId}'`);
    }
    try {
      await writeConfig((root) => {
        const bots = ensureBotsSection(root);
        bots.items = botItems(root).filter((item) => item.id !== botId);
      });
    } catch (err) {
      app.log.warn({ err, bot: botId }, '[bots] delete write failed');
      return reply.status(500).send({ error: 'Internal Server Error', message: errText(err) });
    }
    return afterWrite(reply);
  });

  // ── Workers ──
  app.post('/api/bots/config/workers', async (request, reply) => {
    const body = (request.body ?? {}) as Record<string, unknown>;
    const raw = {
      id: body.id,
      host: body.host,
      port: body.port,
      user: body.user,
      key_path: body.keyPath,
      host_key_checking: body.hostKeyChecking,
      os: body.os,
      runner: body.runner,
      shell: body.shell,
      exec_shell: body.execShell,
      harnesses: body.harnesses,
      workspace_roots: body.workspaceRoots,
      state_dir: body.stateDir,
      elevated_root: body.elevatedRoot,
    };
    const parsed = workerSectionSchema.safeParse(
      Object.fromEntries(Object.entries(raw).filter(([, value]) => value !== undefined)),
    );
    if (!parsed.success) {
      const issue = parsed.error.issues[0];
      return badRequest(reply, `${issue?.path.join('.') || 'worker'}: ${issue?.message}`);
    }
    const worker = parsed.data;
    if ((cfg.getConfig().workers ?? []).some((item) => item.id === worker.id)) {
      return conflict(reply, `worker '${worker.id}' already exists`);
    }
    try {
      await writeConfig((root) => {
        const workers = workerItems(root);
        workers.push(workerToYaml(worker));
        root.workers = workers;
      });
    } catch (err) {
      app.log.warn({ err, worker: worker.id }, '[bots] worker create write failed');
      return reply.status(500).send({ error: 'Internal Server Error', message: errText(err) });
    }
    return afterWrite(reply, { worker: workerView(worker) });
  });

  app.put('/api/bots/config/workers/:workerId', async (request, reply) => {
    const { workerId } = request.params as { workerId: string };
    const body = (request.body ?? {}) as Record<string, unknown>;
    const raw = {
      id: workerId,
      host: body.host,
      port: body.port,
      user: body.user,
      key_path: body.keyPath,
      host_key_checking: body.hostKeyChecking,
      os: body.os,
      runner: body.runner,
      shell: body.shell,
      exec_shell: body.execShell,
      harnesses: body.harnesses,
      workspace_roots: body.workspaceRoots,
      state_dir: body.stateDir,
      elevated_root: body.elevatedRoot,
    };
    const parsed = workerSectionSchema.safeParse(
      Object.fromEntries(Object.entries(raw).filter(([, value]) => value !== undefined)),
    );
    if (!parsed.success) {
      const issue = parsed.error.issues[0];
      return badRequest(reply, `${issue?.path.join('.') || 'worker'}: ${issue?.message}`);
    }
    const worker = parsed.data;
    if (!(cfg.getConfig().workers ?? []).some((item) => item.id === workerId)) {
      return notFound(reply, `no worker '${workerId}'`);
    }
    try {
      await writeConfig((root) => {
        const workers = workerItems(root);
        const index = workers.findIndex((item) => item.id === workerId);
        if (index < 0) throw new Error(`no worker '${workerId}'`);
        workers[index] = workerToYaml(worker);
        root.workers = workers;
      });
    } catch (err) {
      app.log.warn({ err, worker: workerId }, '[bots] worker update write failed');
      return reply.status(500).send({ error: 'Internal Server Error', message: errText(err) });
    }
    return afterWrite(reply, { worker: workerView(worker) });
  });

  app.delete('/api/bots/config/workers/:workerId', async (request, reply) => {
    const { workerId } = request.params as { workerId: string };
    const config = cfg.getConfig();
    if (!(config.workers ?? []).some((item) => item.id === workerId)) {
      return notFound(reply, `no worker '${workerId}'`);
    }
    const users = (config.bots?.items ?? []).filter((bot) => bot.workers.includes(workerId));
    if (users.length > 0) {
      // Removing it would leave every one of these bots un-dispatchable on the
      // next reload; make the operator unbind it first.
      return badRequest(
        reply,
        `worker '${workerId}' is still used by bot(s): ${users.map((bot) => bot.id).join(', ')}`,
      );
    }
    try {
      await writeConfig((root) => {
        root.workers = workerItems(root).filter((item) => item.id !== workerId);
      });
    } catch (err) {
      app.log.warn({ err, worker: workerId }, '[bots] worker delete write failed');
      return reply.status(500).send({ error: 'Internal Server Error', message: errText(err) });
    }
    return afterWrite(reply);
  });
}
