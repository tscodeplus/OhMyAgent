/**
 * The three `bots:` states of §17.1, walked end to end:
 * `config.yaml` → `AppConfig` → bot runtime → agent assembly.
 *
 * The plan states the rule as a table and asks for one test per row, "especially
 * that a message still completes its whole flow when the section is missing".
 * The existing suites cover each *seam* in isolation (`tests/app/bots-config`
 * parses, `bot-runtime` refuses to build, `agent-bot-path` proves the miss is
 * byte-identical). This file is the join: it parses a real file, feeds the result
 * to the real `createBotRuntime`, and then builds an agent from the runtime the
 * way `bootstrap()` would — so a state that is inert at one seam but leaks at
 * another fails here.
 *
 * Paths:
 *  - **absent** — no `bots:` key at all: no runtime, no DB statement, plain agent.
 *  - **enabled: false** — section present (the WebUI onboarding entry), same inert
 *    result.
 *  - **enabled: true, router miss** — the layer is live, this chat is not bound,
 *    so the turn is the plain one again. The bound chat is built in the same test
 *    to prove the miss is a miss and not a dead router.
 */

import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type Database from 'better-sqlite3';
import pino from 'pino';
import { createAgentFactory } from '../../src/agent/agent-factory';
import type { ResolvedAgentConfig } from '../../src/agent/config-types';
import type { AppConfig, AppServices } from '../../src/app/types';
import { loadConfig, resetConfig } from '../../src/app/config.js';
import { openDatabase } from '../../src/memory/db.js';
import { createBotRuntime, type BotRuntime } from '../../src/app/composers/bot-runtime.js';
import * as ctxTransform from '../../src/agent/context-transform.js';

// Same seam `tests/bots/agent-bot-path.test.ts` uses: everything real except the
// transform, wrapped so the options the factory hands it can be read back.
vi.mock('../../src/agent/context-transform.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/agent/context-transform.js')>();
  const captured: any[] = [];
  return {
    ...actual,
    __capturedTransformOptions: captured,
    createTransformContext: (opts: any) => {
      captured.push(opts);
      return actual.createTransformContext(opts);
    },
  };
});

vi.mock('../../src/provider/pi-ai-setup.js', () => ({
  getDefaultModel: vi.fn(() => ({
    id: 'test-model',
    name: 'Test Model',
    api: 'openai',
    provider: 'test-provider',
    baseUrl: '',
    reasoning: false,
    input: [],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    contextWindow: 8192,
    maxTokens: 2048,
  })),
}));

const silentLogger = pino({ level: 'silent' });

/** The bound chat of the `enabled: true` state; every other id is a miss. */
const BOUND_CHAT = 'oc_bot';
const UNBOUND_CHAT = 'oc_other';

const BASE = `provider:
  primary: openai/gpt-4o
  api_key: sk-test
`;

/** The same file with the switch on or off — nothing else differs. */
function workersAndBot(enabled: boolean): string {
  return `${BASE}workers:
  - id: win-main
    host: "192.168.1.203"
    port: 8022
    user: "ThinkPad"
    key_path: "~/.ssh/id_worker"
    runner: "E:/Tools/oma-runner/runner.js"

bots:
  enabled: ${enabled}
  items:
    - id: dev
      name: 小D
      agent: coder
      persona_append: "dispatch heavy work with worker_run"
      channels:
        - { channel: feishu, chat: "${BOUND_CHAT}" }
      memory_scope: "bot:dev"
      workers: [win-main]
`;
}

const WORKERS_AND_BOT = workersAndBot(true);
const BOTS_DISABLED = workersAndBot(false);

const cleanups: Array<() => Promise<void> | void> = [];
const dirs: string[] = [];

beforeEach(() => {
  resetConfig();
});

afterEach(async () => {
  while (cleanups.length > 0) await cleanups.pop()!();
  while (dirs.length > 0) rmSync(dirs.pop()!, { recursive: true, force: true });
  resetConfig();
  vi.restoreAllMocks();
});

function loadFromYaml(yaml: string): AppConfig {
  const dir = mkdtempSync(join(tmpdir(), 'oma-inert-mode-'));
  dirs.push(dir);
  const configPath = join(dir, 'config.yaml');
  writeFileSync(configPath, yaml);
  resetConfig();
  return loadConfig({ CONFIG_FILE: configPath });
}

/** A config file was parsed, so any statement executed is a real DB read. */
function untouchableDb(): { db: Database.Database; statements: () => number } {
  let prepared = 0;
  const db = {
    prepare: () => {
      prepared += 1;
      throw new Error('the bot layer must not prepare a statement while disabled');
    },
  } as unknown as Database.Database;
  return { db, statements: () => prepared };
}

function resolvedAgent(overrides: Partial<ResolvedAgentConfig> = {}): ResolvedAgentConfig {
  return {
    id: 'default',
    name: 'Default',
    description: '',
    system_prompt: 'DEFAULT AGENT PROMPT',
    model: { primary: 'deepseek-chat', fallback: [], transport: 'sse', max_retry: 0 },
    tools: { profile: 'standard', add: [], deny: [] },
    spawn: { enabled: false, max_parallel: 1, allowed_personas: [] },
    extensions: { disable: [] },
    channels: [],
    _source: {
      systemPromptFrom: 'agent',
      modelPrimaryFrom: 'agent',
      toolsProfileFrom: 'agent',
      fallbackFrom: 'agent',
    },
    ...overrides,
  };
}

/** One default agent plus the `coder` entry the bot's `agent:` names. */
function agentManager(): any {
  const agents = new Map<string, ResolvedAgentConfig>([
    ['coder', resolvedAgent({ id: 'coder', system_prompt: 'CODER PROMPT' })],
  ]);
  return {
    get: (id: string) => agents.get(id),
    getDefault: () => resolvedAgent(),
    resolveTools: () => [makeTool('file_read')],
  };
}

function makeTool(name: string) {
  return {
    name,
    label: name,
    description: `Tool ${name}`,
    parameters: {},
    execute: async () => ({ content: [{ type: 'text', text: 'ok' }], details: null }),
  };
}

function toolRegistry(tools: any[] = []): any {
  return {
    register: vi.fn(),
    get: vi.fn(),
    list: vi.fn(() => tools),
    listAsAgentTools: vi.fn(() => tools),
    has: vi.fn(),
    unregister: vi.fn(),
    names: vi.fn(() => tools.map((tool) => tool.name)),
  };
}

function lastTransformOptions(): any {
  return (ctxTransform as any).__capturedTransformOptions.at(-1);
}

function openMemoryDb(): Database.Database {
  const db = openDatabase(':memory:');
  cleanups.push(() => {
    db.close();
  });
  return db;
}

/**
 * Build one agent the way `bootstrap()` does and describe the turn it produced.
 *
 * `services` is the whole difference between the two factories below: `{}` is
 * what bootstrap hands over while the layer is off (no `bots` field at all),
 * `{ bots }` is the mounted runtime. Anything else about them is identical.
 */
function runTurn(
  config: AppConfig,
  services: AppServices | undefined,
  chatId: string,
): { prompt: string; tools: string[]; transform: any } {
  const manager = agentManager();
  const servicesFactory = services === undefined ? undefined : { getServices: () => services };
  const factory = createAgentFactory(
    { config, toolRegistry: toolRegistry([makeTool('shell')]), agentManager: manager },
    servicesFactory,
  );

  const agent = factory.create({ channel: 'feishu', chatId });
  return {
    prompt: agent.state.systemPrompt,
    tools: agent.state.tools.map((tool: any) => tool.name),
    transform: lastTransformOptions(),
  };
}

function assertPlainTurn(
  turn: { prompt: string; tools: string[]; transform: any },
  baseline: { prompt: string; tools: string[]; transform: any },
): void {
  expect(turn.prompt).toBe(baseline.prompt);
  expect(turn.prompt).not.toBe('');
  expect(turn.tools).toEqual(baseline.tools);
  expect(Object.keys(turn.transform).sort()).toEqual(Object.keys(baseline.transform).sort());
  // Absent, not `undefined`: nothing downstream can start reading a scope that
  // was never configured.
  expect('memoryScope' in turn.transform).toBe(false);
  // The whole worker tool family — health included — exists only in a bot chat:
  // `worker_health` is the one that opens an ssh channel from a plain turn's
  // tool list if this ever regresses.
  expect(turn.tools).not.toContain('worker_health');
}

describe('§17.1 path 1 — the bots: section is absent', () => {
  it('parses to no section at all', () => {
    const config = loadFromYaml(BASE);

    expect(config.bots).toBeUndefined();
    expect(config.workers).toBeUndefined();
  });

  it('builds no runtime and prepares no statement', () => {
    const config = loadFromYaml(BASE);
    const { db, statements } = untouchableDb();

    const runtime = createBotRuntime({
      config,
      db,
      logger: silentLogger,
      resolveAgent: () => ({ id: 'coder' }),
      policyCenter: undefined,
      getServices: () => undefined,
    });

    expect(runtime).toBeUndefined();
    expect(statements()).toBe(0);
  });

  it('still answers the message as the plain single agent', () => {
    const config = loadFromYaml(BASE);
    const baseline = runTurn(config, undefined, UNBOUND_CHAT);
    // Bootstrap constructs `services` with no `bots` field in this state, so the
    // factory's lookup is an `undefined` check rather than a router call.
    const turn = runTurn(config, {} as AppServices, UNBOUND_CHAT);

    expect(turn.tools).toEqual(['file_read']);
    assertPlainTurn(turn, baseline);
  });
});

describe('§17.1 path 2 — bots.enabled is false', () => {
  it('keeps the section (the WebUI onboarding entry) but stays off', () => {
    const config = loadFromYaml(BOTS_DISABLED);

    expect(config.bots).toMatchObject({ enabled: false });
    expect(config.bots!.items).toHaveLength(1);
    expect(config.workers).toHaveLength(1);
  });

  it('builds no runtime and prepares no statement', () => {
    const config = loadFromYaml(BOTS_DISABLED);
    const { db, statements } = untouchableDb();

    const runtime = createBotRuntime({
      config,
      db,
      logger: silentLogger,
      resolveAgent: () => ({ id: 'coder' }),
      policyCenter: undefined,
      getServices: () => undefined,
    });

    expect(runtime).toBeUndefined();
    expect(statements()).toBe(0);
  });

  it('still answers the message as the plain single agent, even in the bound chat', () => {
    const config = loadFromYaml(BOTS_DISABLED);
    const baseline = runTurn(config, undefined, BOUND_CHAT);
    const turn = runTurn(config, {} as AppServices, BOUND_CHAT);

    // The chat is bound in the file, but a disabled layer never syncs or routes:
    // it must answer as the default agent, not as 小D.
    expect(turn.prompt).toBe(baseline.prompt);
    expect(turn.prompt).not.toContain('dispatch heavy work with worker_run');
    assertPlainTurn(turn, baseline);
  });
});

describe('§17.1 path 3 — bots.enabled is true, the router misses', () => {
  function enabledSetup(): { config: AppConfig; runtime: BotRuntime } {
    const config = loadFromYaml(WORKERS_AND_BOT);
    const db = openMemoryDb();
    const runtime = createBotRuntime({
      config,
      db,
      logger: silentLogger,
      resolveAgent: (agentId) => (agentId === 'coder' ? { id: 'coder' } : undefined),
      policyCenter: undefined,
      getServices: () => undefined,
    });
    expect(runtime).toBeDefined();
    cleanups.push(() => runtime!.shutdown());
    return { config, runtime: runtime! };
  }

  it('routes the bound chat to the bot', () => {
    const { runtime } = enabledSetup();

    expect(runtime.router.resolve('feishu', BOUND_CHAT)?.id).toBe('dev');
    expect(runtime.router.resolve('feishu', UNBOUND_CHAT)).toBeUndefined();
  });

  it('answers an unbound chat exactly like a deployment with no bot layer', () => {
    const { config, runtime } = enabledSetup();
    const baseline = runTurn(config, undefined, UNBOUND_CHAT);
    const turn = runTurn(config, { bots: runtime } as unknown as AppServices, UNBOUND_CHAT);

    assertPlainTurn(turn, baseline);
    expect(turn.tools).not.toContain('worker_run');
  });

  it('answers the bound chat as the bot, so the miss above is a real miss', () => {
    const { config, runtime } = enabledSetup();
    const services = { bots: runtime } as unknown as AppServices;

    const turn = runTurn(config, services, BOUND_CHAT);

    expect(turn.prompt.startsWith('CODER PROMPT')).toBe(true);
    expect(turn.prompt.endsWith('dispatch heavy work with worker_run')).toBe(true);
    expect(turn.transform.memoryScope).toEqual({ scope: 'bot', scopeKey: 'dev' });
    // The worker tools arrive with the bot, and only there.
    expect(turn.tools).toContain('worker_health');
    expect(turn.tools).toContain('worker_run');
  });

  it('does not reach the worker plane for a chat the router does not know', () => {
    const { config, runtime } = enabledSetup();
    const dispatch = vi.spyOn(runtime.plane, 'run');

    runTurn(config, { bots: runtime } as unknown as AppServices, UNBOUND_CHAT);

    expect(dispatch).not.toHaveBeenCalled();
  });
});
