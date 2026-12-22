/**
 * The `bots:` / `workers:` sections (MyDocs/BOT_FEATURE_PLAN.md §5.1, §17.1).
 *
 * The load-bearing assertion is the inert one: a `config.yaml` with neither
 * section has to produce exactly the AppConfig the single-agent path had before
 * the layer existed (`bots` / `workers` undefined, not "enabled with no items").
 * The rest covers the cross-entry rules — they fail startup naming the
 * conflicting value, because the alternative is a config that loads and then
 * routes a chat to the wrong bot at runtime.
 */

import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { configSchema, loadConfig, resetConfig } from '../../src/app/config.js';
import type { AppConfig } from '../../src/app/types.js';
import { jsConfigToYaml, yamlToAppConfigRaw } from '../../src/app/config-loader.js';

const MINIMAL = `provider:
  primary: openai/gpt-4o
  api_key: sk-test
`;

const BOTS_EXAMPLE = `${MINIMAL}workers:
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
      persona_append: |
        你运行在手机上，只负责协调。
      channels:
        - { channel: feishu, chat: "oc_xxx" }
        - { channel: webui, chat: "*" }
      memory_scope: "bot:dev"
      workers: [win-main]
`;

const dirs: string[] = [];

afterEach(() => {
  while (dirs.length > 0) rmSync(dirs.pop()!, { recursive: true, force: true });
  resetConfig();
});

beforeEach(() => {
  resetConfig();
});

function loadFromYaml(yaml: string): AppConfig {
  const dir = mkdtempSync(join(tmpdir(), 'oma-bots-config-'));
  dirs.push(dir);
  const configPath = join(dir, 'config.yaml');
  writeFileSync(configPath, yaml);
  resetConfig();
  return loadConfig({ CONFIG_FILE: configPath });
}

describe('bots: section', () => {
  it('leaves both sections undefined when config.yaml has neither', () => {
    const config = loadFromYaml(MINIMAL);

    expect(config.bots).toBeUndefined();
    expect(config.workers).toBeUndefined();
  });

  it('treats `bots: {}` as a disabled no-op', () => {
    const config = loadFromYaml(`${MINIMAL}bots: {}\n`);

    expect(config.bots).toEqual({ enabled: false, items: [] });
  });

  it('ignores the retired approval fields instead of refusing to boot', () => {
    // A deployed config.yaml keeps them after the fields were removed; a strict
    // schema would turn a healthy install into a crash-loop on upgrade.
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const config = loadFromYaml(`${BOTS_EXAMPLE}      policy:
        require_approval: [worker_exec]
        undo_window_ms: 5000
        confirm_irreversible: [git_push_force]
        allow_chat_commands: [run]
`);
      const policy = config.bots!.items[0].policy as unknown as Record<string, unknown>;
      for (const key of [
        'require_approval',
        'undo_window_ms',
        'confirm_irreversible',
        'allow_chat_commands',
      ]) {
        expect(policy).not.toHaveProperty(key);
      }
      // The rest of the policy (defaults included) is untouched.
      expect(policy.max_concurrency).toBe(2);
      expect(warn).toHaveBeenCalled();
    } finally {
      warn.mockRestore();
    }
  });

  it('parses the §5.1 example and applies the policy defaults', () => {
    const config = loadFromYaml(BOTS_EXAMPLE);
    const bot = config.bots!.items[0];

    expect(config.bots!.enabled).toBe(true);
    expect(bot.id).toBe('dev');
    expect(bot.agent).toBe('coder');
    expect(bot.persona_append.trim()).toBe('你运行在手机上，只负责协调。');
    expect(bot.channels).toEqual([
      { channel: 'feishu', chat: 'oc_xxx' },
      { channel: 'webui', chat: '*' },
    ]);
    expect(bot.memory_scope).toBe('bot:dev');
    expect(bot.workers).toEqual(['win-main']);
    // No tool is denied until an operator says so: the schema default keeps the
    // single-agent surface of every bot unchanged.
    expect(bot.policy.deny_tools).toEqual([]);
    expect(bot.policy.max_concurrency).toBe(2);
    expect(bot.policy.max_jobs_per_hour).toBe(10);
    expect(bot.policy.max_wall_clock_ms).toBe(1_800_000);
    expect(bot.policy.max_output_bytes).toBe(8_388_608);
    // Elevation is opt-in per bot: a config that never mentions it cannot cause a
    // command to run as the worker's administrator.
    expect(bot.policy.allow_elevated).toBe(false);
  });

  it('defaults a worker port to 8022 and host key checking to accept-new', () => {
    const config = loadFromYaml(`${MINIMAL}workers:
  - id: win-main
    host: 192.168.1.203
    user: ThinkPad
    key_path: "~/.ssh/id_worker"
    runner: "E:/Tools/oma-runner/runner.js"
`);
    const worker = config.workers![0];

    expect(worker.port).toBe(8022);
    expect(worker.host_key_checking).toBe('accept-new');
    expect(worker.os).toBe('windows');
    expect(worker.shell).toBe('node');
    // PowerShell is the historical contract; the WebUI seeds it from `os` and
    // the operator can still pick bash.
    expect(worker.exec_shell).toBe('powershell');
    expect(worker.harnesses).toEqual([]);
    expect(worker.workspace_roots).toEqual([]);
  });

  it('accepts numeric strings so ${ENV} interpolation keeps working', () => {
    const config = loadFromYaml(`${MINIMAL}bots:
  enabled: true
  items:
    - id: dev
      name: 小D
      agent: coder
      memory_scope: "bot:dev"
      workers: []
      policy:
        max_concurrency: "3"
        max_jobs_per_hour: "7"
`);
    expect(config.bots!.items[0].policy.max_concurrency).toBe(3);
    expect(config.bots!.items[0].policy.max_jobs_per_hour).toBe(7);
  });

  it('fails startup on a duplicate bot id, naming the value', () => {
    const yaml = `${MINIMAL}bots:
  enabled: true
  items:
    - { id: dev, name: A, agent: coder, memory_scope: "bot:dev" }
    - { id: dev, name: B, agent: coder, memory_scope: "bot:dev" }
`;
    expect(() => loadFromYaml(yaml)).toThrow(/duplicate bot id 'dev'/);
  });

  it('fails startup on a duplicate worker id, naming the value', () => {
    const yaml = `${MINIMAL}workers:
  - { id: win-main, host: a, user: u, key_path: k, runner: r }
  - { id: win-main, host: b, user: u, key_path: k, runner: r }
`;
    expect(() => loadFromYaml(yaml)).toThrow(/duplicate worker id 'win-main'/);
  });

  it('fails startup when a bot names a worker that does not exist', () => {
    const yaml = `${MINIMAL}bots:
  enabled: true
  items:
    - { id: dev, name: A, agent: coder, memory_scope: "bot:dev", workers: [win-ghost] }
`;
    expect(() => loadFromYaml(yaml)).toThrow(/references unknown worker 'win-ghost'/);
  });

  it('fails startup when two bots claim the same chat', () => {
    const yaml = `${MINIMAL}bots:
  enabled: true
  items:
    - id: dev
      name: A
      agent: coder
      memory_scope: "bot:dev"
      channels: [{ channel: feishu, chat: "oc_1" }]
    - id: ops
      name: B
      agent: coder
      memory_scope: "bot:ops"
      channels: [{ channel: feishu, chat: "oc_1" }]
`;
    expect(() => loadFromYaml(yaml)).toThrow(/already bound to bot 'dev'/);
  });

  it('accepts account-scoped channel keys and distinguishes accounts in uniqueness checks', () => {
    const yaml = `${MINIMAL}bots:
  enabled: true
  items:
    - id: dev
      name: A
      agent: coder
      memory_scope: "bot:dev"
      channels:
        - { channel: "telegram:sales", chat: "123" }
        - { channel: "telegram", chat: "123" }
    - id: ops
      name: B
      agent: coder
      memory_scope: "bot:ops"
      channels:
        - { channel: "telegram:support", chat: "123" }
`;
    const config = loadFromYaml(yaml);
    expect(config.bots?.items[0].channels).toEqual([
      { channel: 'telegram:sales', chat: '123' },
      { channel: 'telegram', chat: '123' },
    ]);
    expect(config.bots?.items[1].channels).toEqual([{ channel: 'telegram:support', chat: '123' }]);
  });

  it('rejects an account-scoped channel key with an empty or malformed account id', () => {
    for (const channel of ['telegram:', 'telegram:sales:extra', 'slack:sales', 'telegram:a b']) {
      const yaml = `${MINIMAL}bots:
  enabled: true
  items:
    - id: dev
      name: A
      agent: coder
      memory_scope: "bot:dev"
      channels: [{ channel: "${channel}", chat: "123" }]
`;
      expect(() => loadFromYaml(yaml), channel).toThrow(/bots\.items\.0\.channels\.0\.channel/);
    }
  });

  it('rejects a channel that is not one of the bot channels', () => {
    const yaml = `${MINIMAL}bots:
  enabled: true
  items:
    - id: dev
      name: A
      agent: coder
      memory_scope: "bot:dev"
      channels: [{ channel: slack, chat: "x" }]
`;
    expect(() => loadFromYaml(yaml)).toThrow(/bots\.items\.0\.channels\.0\.channel/);
  });

  it('rejects the `*` wildcard on any channel but webui', () => {
    const yaml = `${MINIMAL}bots:
  enabled: true
  items:
    - id: dev
      name: A
      agent: coder
      memory_scope: "bot:dev"
      channels: [{ channel: feishu, chat: "*" }]
`;
    // A wildcard on feishu/qq would route EVERY chat in that workspace to one
    // bot — the config layer is the only place this can be refused.
    expect(() => loadFromYaml(yaml)).toThrow(/only allowed for the webui channel/);
  });

  it('accepts the `*` wildcard on webui', () => {
    const yaml = `${MINIMAL}bots:
  enabled: true
  items:
    - id: dev
      name: A
      agent: coder
      memory_scope: "bot:dev"
      channels: [{ channel: webui, chat: "*" }]
`;
    expect(loadFromYaml(yaml).bots?.items[0].channels[0].chat).toBe('*');
  });

  it('rejects an unknown key in the bots root instead of silently disabling the layer', () => {
    const yaml = `${MINIMAL}bots:
  enabld: true
  items: []
`;
    // Strict root: a typo must join the aggregate error, not validate clean and
    // leave the operator wondering why nothing happens.
    expect(() => loadFromYaml(yaml)).toThrow(/bots/);
  });

  it('rejects an unknown key inside the bot policy (deny_tools stays strict)', () => {
    const yaml = `${MINIMAL}bots:
  enabled: true
  items:
    - id: dev
      name: A
      agent: coder
      memory_scope: "bot:dev"
      policy:
        deny_toolz: [shell]
`;
    // `deny_tools` is the enforcement switch that makes the plane the only
    // path; a typo must fail startup rather than validate clean and deny
    // nothing.
    expect(() => loadFromYaml(yaml)).toThrow(/policy/);
  });

  it('round-trips the section through a WebUI save unchanged', () => {
    const config = loadFromYaml(BOTS_EXAMPLE);
    const saved = jsConfigToYaml(config as unknown as Record<string, unknown>, {});
    const back = configSchema.parse(yamlToAppConfigRaw(saved));

    expect(back.bots).toEqual(config.bots);
    expect(back.workers).toEqual(config.workers);
  });
});

describe('workers: section', () => {
  it('is passed through the YAML mapping verbatim (no camelCase twin)', () => {
    const raw = yamlToAppConfigRaw({
      workers: [{ id: 'w', host: 'h', user: 'u', key_path: 'k', runner: 'r' }],
    });
    expect(raw.workers).toEqual([{ id: 'w', host: 'h', user: 'u', key_path: 'k', runner: 'r' }]);
  });

  it('is absent from the raw config when the section is absent', () => {
    const raw = yamlToAppConfigRaw({});
    expect('workers' in raw).toBe(true);
    expect(raw.workers).toBeUndefined();
    expect('bots' in raw).toBe(true);
    expect(raw.bots).toBeUndefined();
  });

  it('accepts the exec harness and the state/elevation paths', () => {
    const config = loadFromYaml(`${MINIMAL}workers:
  - id: win-main
    host: 192.168.1.203
    user: ThinkPad
    key_path: "~/.ssh/id_worker"
    runner: "E:/Tools/oma-runner/runner.js"
    harnesses: [codex, exec]
    exec_shell: bash
    state_dir: "E:/Tools/oma-runner/state"
    elevated_root: "E:/Tools/oma-runner/elevated"
    workspace_roots: ["E:/Code"]
bots:
  enabled: true
  items:
    - id: ops
      name: 运维
      agent: ops
      memory_scope: "bot:ops"
      workers: [win-main]
      policy:
        allow_elevated: true
`);
    const worker = config.workers![0];
    expect(worker.harnesses).toEqual(['codex', 'exec']);
    expect(worker.exec_shell).toBe('bash');
    expect(worker.state_dir).toBe('E:/Tools/oma-runner/state');
    expect(worker.elevated_root).toBe('E:/Tools/oma-runner/elevated');
    expect(config.bots!.items[0]!.policy.allow_elevated).toBe(true);
  });

  it('leaves state_dir and elevated_root undefined when unset', () => {
    const config = loadFromYaml(`${MINIMAL}workers:
  - id: win-main
    host: 192.168.1.203
    user: ThinkPad
    key_path: "~/.ssh/id_worker"
    runner: "E:/Tools/oma-runner/runner.js"
`);
    expect(config.workers![0].state_dir).toBeUndefined();
    expect(config.workers![0].elevated_root).toBeUndefined();
  });
});
