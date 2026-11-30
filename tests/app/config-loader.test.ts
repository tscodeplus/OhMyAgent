import { describe, it, expect, vi } from 'vitest';
import {
  loadYamlFile,
  yamlToAppConfigRaw as convertYamlToAppConfigRaw,
} from '../../src/app/config-loader';
import { judgeSectionSchema } from '../../src/app/config';

const yamlToAppConfigRaw = (
  input: Parameters<typeof convertYamlToAppConfigRaw>[0],
): Record<string, any> => convertYamlToAppConfigRaw(input) as Record<string, any>;

describe('yamlToAppConfigRaw', () => {
  const minimalYaml = {
    provider: {
      primary: 'openai/gpt-4o',
      api_key: 'sk-test-key',
    },
    channels: {
      feishu: {
        enabled: true,
        app_id: 'cli_test',
        app_secret: 'test-secret',
      },
    },
  };

  it('maps provider.primary to piAi.provider and piAi.model', () => {
    const raw = yamlToAppConfigRaw(minimalYaml);
    expect(raw.piAi).toEqual({
      provider: 'openai',
      model: 'gpt-4o',
      reasoningModel: '', // defaults to empty (no fallback to primary)
      apiKey: 'sk-test-key',
      baseUrl: undefined,
    });
  });

  it('maps provider.reasoning to piAi.reasoningModel', () => {
    const raw = yamlToAppConfigRaw({
      ...minimalYaml,
      provider: { ...minimalYaml.provider, reasoning: 'openai/gpt-4o-mini' },
    });
    expect(raw.piAi.reasoningModel).toBe('gpt-4o-mini');
  });

  it('maps memory_aux_models, including the load-bearing disable_thinking switch', () => {
    // `disableThinking` was declared by the schema and read by `auxLLMCall`, but
    // this mapping used to drop it — so the key validated and did nothing. A
    // reasoning aux model burns its whole completion on deliberation, so a
    // silently ignored switch left the aux call with no usable answer at all.
    const raw = yamlToAppConfigRaw({
      ...minimalYaml,
      memory_aux_models: {
        primary: 'opencode-go/deepseek-v4.1-flash',
        fallback_models: ['agnes/agnes-3.0-flash'],
        disable_thinking: true,
      },
    });

    expect(raw.memoryAuxModels).toEqual({
      primary: 'opencode-go/deepseek-v4.1-flash',
      fallback_models: ['agnes/agnes-3.0-flash'],
      thinking: 'off',
      temperature: undefined,
      disableThinking: true,
    });
  });

  it('maps the thinking switch and aux temperature', () => {
    const raw = yamlToAppConfigRaw({
      ...minimalYaml,
      memory_aux_models: {
        primary: 'opencode-go/glm-5.3-flash',
        fallback_models: [],
        thinking: 'off',
        temperature: 0.2,
      },
    });

    expect(raw.memoryAuxModels).toMatchObject({ thinking: 'off', temperature: 0.2 });
    // The legacy key is not invented from `thinking`; only an explicit YAML key sets it.
    expect(raw.memoryAuxModels.disableThinking).toBeUndefined();
  });

  it('leaves the aux request shape unset when the keys are absent', () => {
    // Absent must stay absent: defaulting to 'auto' here would let a hot reload of a
    // file that never mentioned thinking rewrite the request shape.
    const raw = yamlToAppConfigRaw({
      ...minimalYaml,
      memory_aux_models: { primary: 'agnes/agnes-3.0-flash', fallback_models: [] },
    });
    expect(raw.memoryAuxModels.thinking).toBeUndefined();
    expect(raw.memoryAuxModels.temperature).toBeUndefined();
    expect(raw.memoryAuxModels.disableThinking).toBeUndefined();
  });

  it('maps channels.feishu to feishu', () => {
    const raw = yamlToAppConfigRaw(minimalYaml);
    expect(raw.feishu).toEqual({
      enabled: true,
      appId: 'cli_test',
      appSecret: 'test-secret',
      botName: '',
      region: 'feishu',
      verificationToken: '',
      encryptKey: '',
      wsEnabled: true,
    });
  });

  it('sets wsEnabled false for webhook', () => {
    const raw = yamlToAppConfigRaw({
      ...minimalYaml,
      channels: {
        feishu: {
          app_id: 'cli_test',
          app_secret: 'test-secret',
          connection_mode: 'webhook',
        },
      },
    });
    expect(raw.feishu.wsEnabled).toBe(false);
  });

  it('maps the archive.auto section and defaults a missing threshold to 30 days', () => {
    expect(yamlToAppConfigRaw(minimalYaml).archive).toBeUndefined();
    expect(
      yamlToAppConfigRaw({ ...minimalYaml, archive: { auto: { enabled: true } } }).archive,
    ).toEqual({ auto: { enabled: true, days: 30 } });
    // A hand-edited snake_case threshold reads the same as the WebUI's `days`.
    expect(
      yamlToAppConfigRaw({
        ...minimalYaml,
        archive: { auto: { enabled: true, auto_archive_days: 7 } },
      }).archive,
    ).toEqual({ auto: { enabled: true, days: 7 } });
  });

  it('maps judge.judges keys in both snake_case (api_key) and camelCase (apiKey)', () => {
    const raw = yamlToAppConfigRaw({
      ...minimalYaml,
      judge: {
        enabled: true,
        judges: {
          relays_snake: {
            type: 'typesafe',
            base_url: 'https://relay.example/v1',
            api_key: 'sk-inline-snake',
          },
          relays_camel: { apiKey: 'sk-inline-camel' },
          relays_env: { api_key_env: 'RELAY_KEY' },
        },
      },
    });
    expect(raw.judge.judges).toEqual({
      relays_snake: {
        type: 'typesafe',
        baseUrl: 'https://relay.example/v1',
        apiKey: 'sk-inline-snake',
      },
      // loader defaults a missing type to 'typesafe'
      relays_camel: { type: 'typesafe', apiKey: 'sk-inline-camel' },
      relays_env: { type: 'typesafe', apiKeyEnv: 'RELAY_KEY' },
    });
  });

  it('maps judge.points gray bands and the retired autopilot flag', () => {
    // Per-point gray bands are measured numbers, so a hand-edited band must
    // survive the loader — and an inverted one must fail loudly instead of
    // silently turning every answer into a gray fallback.
    const raw = yamlToAppConfigRaw({
      ...minimalYaml,
      judge: {
        enabled: true,
        points: { tool_admission: { gray_band: [0.35, 0.65] } },
        autopilot: { enabled: true },
      },
    });
    expect(raw.judge.points).toEqual({ tool_admission: { grayBand: [0.35, 0.65] } });
    expect(raw.judge.autopilot).toEqual({ enabled: true });

    expect(() =>
      yamlToAppConfigRaw({
        ...minimalYaml,
        judge: { enabled: true, points: { broken: { gray_band: [0.9, 0.1] } } },
      }),
    ).toThrow(/jgCfg\?\.points\?\.broken\?\.grayBand/u);
  });

  it("coerces a legacy test_log_fold: 'jev' to 'rules' instead of failing startup", () => {
    // The judged fold pass is gone but old configs still say `jev`; their
    // intent was "fold", and the pure rule layer is that same folding without
    // the judge call, so the loader must not turn this into a startup error.
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const raw = yamlToAppConfigRaw({
        ...minimalYaml,
        judge: { enabled: true, features: { test_log_fold: 'jev' } },
      });
      const judge = raw.judge as Record<string, any>;
      expect(judge.features.testLogFold).toBe('rules');
      // The schema the loaded shape is validated against must accept it.
      expect(judgeSectionSchema.parse(judge).features.testLogFold).toBe('rules');
      // Exactly one warning, naming the key the operator has to fix.
      expect(warn).toHaveBeenCalledTimes(1);
      expect(String(warn.mock.calls[0]?.[0])).toMatch(/judge\.features\.test_log_fold/u);

      // The current values stay silent.
      const rules = yamlToAppConfigRaw({
        ...minimalYaml,
        judge: { enabled: true, features: { test_log_fold: 'rules' } },
      });
      expect((rules.judge as Record<string, any>).features.testLogFold).toBe('rules');
      expect(warn).toHaveBeenCalledTimes(1);
    } finally {
      warn.mockRestore();
    }
  });

  it('maps fallback_models to fallbackModels array', () => {
    const raw = yamlToAppConfigRaw({
      ...minimalYaml,
      fallback_models: ['xiaomi/mimo-v2.5', 'deepseek/deepseek-chat'],
    });
    expect(raw.fallbackModels).toEqual(['xiaomi/mimo-v2.5', 'deepseek/deepseek-chat']);
  });

  it('defaults fallbackModels to empty array', () => {
    const raw = yamlToAppConfigRaw(minimalYaml);
    expect(raw.fallbackModels).toEqual([]);
  });

  it('defaults footer usage display options off', () => {
    const raw = yamlToAppConfigRaw(minimalYaml);
    expect(raw.footer.showUsage).toBe(false);
    expect(raw.footer.showCacheHitRate).toBe(false);
  });

  it('maps footer usage display options', () => {
    const raw = yamlToAppConfigRaw({
      ...minimalYaml,
      footer: {
        show_usage: true,
        show_cache_hit_rate: true,
      },
    });
    expect(raw.footer.showUsage).toBe(true);
    expect(raw.footer.showCacheHitRate).toBe(true);
  });

  it('maps custom_providers', () => {
    const raw = yamlToAppConfigRaw({
      ...minimalYaml,
      custom_providers: {
        'ai-next': {
          api_key: 'sk-xxx',
          base_url: 'https://api.ai-next.top/v1',
          models: [
            {
              id: 'gpt-5.4',
              name: 'GPT-5.4',
              api: 'openai-responses',
              reasoning: true,
              max_tokens: 128000,
              compat: {
                send_session_affinity_headers: true,
                supports_long_cache_retention: true,
              },
              cost: { input: 0, output: 0 },
            },
          ],
        },
      },
    });
    expect(raw.customProviders).toHaveLength(1);
    expect(raw.customProviders[0]).toMatchObject({
      provider: 'ai-next',
      apiKey: 'sk-xxx',
      baseUrl: 'https://api.ai-next.top/v1',
    });
    expect(raw.customProviders[0].models[0].compat).toMatchObject({
      sendSessionAffinityHeaders: true,
      supportsLongCacheRetention: true,
    });
  });

  it('maps telegram channel config', () => {
    const raw = yamlToAppConfigRaw({
      ...minimalYaml,
      channels: {
        ...minimalYaml.channels,
        telegram: {
          enabled: true,
          bot_token: '123:abc',
          proxy_url: 'http://127.0.0.1:7897',
        },
      },
    });
    expect(raw.telegram.botToken).toBe('123:abc');
    expect(raw.telegram.proxyUrl).toBe('http://127.0.0.1:7897');
    expect(raw.telegram.mode).toBe('polling'); // default
  });

  it('maps wechat channel config', () => {
    const raw = yamlToAppConfigRaw({
      ...minimalYaml,
      channels: {
        ...minimalYaml.channels,
        wechat: {
          enabled: true,
          bot_token: 'test-token',
        },
      },
    });
    expect(raw.wechat.enabled).toBe(true);
    expect(raw.wechat.botToken).toBe('test-token');
  });

  it('folds an empty wechat api_base back to the iLink default', () => {
    // The WebUI no longer exposes api_base, but a previously saved empty
    // string (or a hand-edited yaml) must not disable the channel by
    // pointing every wechat API call at an invalid URL.
    for (const api_base of ['', '   ']) {
      const raw = yamlToAppConfigRaw({
        ...minimalYaml,
        channels: {
          ...minimalYaml.channels,
          wechat: { enabled: true, bot_token: 'test-token', api_base },
        },
      });
      expect(raw.wechat.apiBase).toBe('https://ilinkai.weixin.qq.com');
    }
  });

  it('maps qq channel config', () => {
    const raw = yamlToAppConfigRaw({
      ...minimalYaml,
      channels: {
        ...minimalYaml.channels,
        qq: {
          enabled: true,
          app_id: '123',
          client_secret: 'secret',
        },
      },
    });
    expect(raw.qq.enabled).toBe(true);
    expect(raw.qq.appId).toBe('123');
    expect(raw.qq.clientSecret).toBe('secret');
  });

  it('maps tools config with nested shell settings', () => {
    const raw = yamlToAppConfigRaw({
      ...minimalYaml,
      tools: {
        profile: 'full',
        shell: {
          exec_mode: 'trusted',
          allowlist: ['adb', 'date', 'ls'],
          approval_timeout_sec: 300,
        },
      },
    });
    expect(raw.tools.shellExecMode).toBe('trusted');
    expect(raw.tools.shellAllowlist).toEqual(['adb', 'date', 'ls']);
    expect(raw.tools.shellApprovalTimeoutSec).toBe(300);
  });

  it('maps memory config', () => {
    const raw = yamlToAppConfigRaw({
      ...minimalYaml,
      memory: {
        auto_recall: true,
        summarize_interval: 5,
        output_language: 'Simplified Chinese',
      },
    });
    expect(raw.memory.autoRecall).toBe(true);
    expect(raw.memory.summarizeInterval).toBe(5);
    expect(raw.memory.outputLanguage).toBe('Simplified Chinese');
  });

  it('uses memory defaults', () => {
    const raw = yamlToAppConfigRaw(minimalYaml);
    expect(raw.memory.autoRecall).toBe(false);
    expect(raw.memory.summarizeInterval).toBe(20);
    expect(raw.memory.outputLanguage).toBe('Auto');
    expect(raw.memory.persona.distillThreshold).toBe(3);
    expect(raw.memory.persona.minDistillIntervalHours).toBe(0);
  });

  it('maps memory.expansion from YAML snake_case', () => {
    const raw = yamlToAppConfigRaw({
      ...minimalYaml,
      memory: {
        expansion: {
          enabled: true,
          min_query_length: 8,
          min_score_trigger: 0.45,
          max_variants: 6,
        },
      },
    });
    expect(raw.memory.expansion.enabled).toBe(true);
    expect(raw.memory.expansion.minQueryLength).toBe(8);
    expect(raw.memory.expansion.minScoreTrigger).toBe(0.45);
    expect(raw.memory.expansion.maxVariants).toBe(6);
  });

  it('defaults memory.expansion to disabled', () => {
    const raw = yamlToAppConfigRaw(minimalYaml);
    expect(raw.memory.expansion.enabled).toBe(false);
    expect(raw.memory.expansion.minScoreTrigger).toBe(0.3);
  });

  it('maps persona distillation config including zero interval', () => {
    const raw = yamlToAppConfigRaw({
      ...minimalYaml,
      memory: {
        persona: {
          enabled: true,
          distill_threshold: 4,
          min_distill_interval_hours: 0,
        },
      },
    });
    expect(raw.memory.persona.enabled).toBe(true);
    expect(raw.memory.persona.distillThreshold).toBe(4);
    expect(raw.memory.persona.minDistillIntervalHours).toBe(0);
  });

  it('maps vision_bridge config', () => {
    const raw = yamlToAppConfigRaw({
      ...minimalYaml,
      vision_bridge: {
        enabled: true,
        model_ref: 'openai/gpt-4o-mini',
        timeout_ms: 60000,
      },
    });
    expect(raw.visionBridge.enabled).toBe(true);
    expect(raw.visionBridge.modelRef).toBe('openai/gpt-4o-mini');
    expect(raw.visionBridge.timeoutMs).toBe(60000);
  });

  it('sets visionBridge undefined when not configured', () => {
    const raw = yamlToAppConfigRaw(minimalYaml);
    expect(raw.visionBridge).toBeUndefined();
  });

  it('maps agents from YAML map to array', () => {
    const raw = yamlToAppConfigRaw({
      ...minimalYaml,
      agents: {
        default: {
          name: 'Default',
          system_prompt: 'You are helpful.',
        },
        coder: {
          name: 'Coder',
          tools: { profile: 'full' },
          model: { primary: 'deepseek/deepseek-chat' },
        },
      },
    });
    expect(raw.agents).toHaveLength(2);
    const defaultAgent = raw.agents.find((a: any) => a.id === 'default');
    expect(defaultAgent.name).toBe('Default');
    expect(defaultAgent.system_prompt).toBe('You are helpful.');
    const coder = raw.agents.find((a: any) => a.id === 'coder');
    expect(coder.name).toBe('Coder');
    expect(coder.tools.profile).toBe('full');
    expect(coder.model.primary).toBe('deepseek/deepseek-chat');
  });

  it('maps log_level to logging.level', () => {
    const raw = yamlToAppConfigRaw({
      ...minimalYaml,
      log_level: 'debug',
    });
    expect(raw.logging.level).toBe('debug');
  });

  it('maps ui_language and show_tool_calls', () => {
    const raw = yamlToAppConfigRaw({
      ...minimalYaml,
      ui_language: 'zh-CN',
      show_tool_calls: false,
    });
    expect(raw.uiLanguage).toBe('zh-CN');
    expect(raw.showToolCalls).toBe(false);
  });

  it('converts string booleans in envBool fields', () => {
    const raw = yamlToAppConfigRaw({
      ...minimalYaml,
      show_tool_calls: 'false',
      memory: { auto_recall: 'true' },
    });
    expect(raw.showToolCalls).toBe(false);
    expect(raw.memory.autoRecall).toBe(true);
  });

  it('handles empty YAML with only required defaults filled', () => {
    const raw = yamlToAppConfigRaw({
      provider: { primary: 'test/model', api_key: 'k' },
      channels: { feishu: { app_id: 'a', app_secret: 's' } },
    });
    expect(raw.logging.level).toBe('info');
    expect(raw.uiLanguage).toBe('en');
    expect(raw.showToolCalls).toBe(true);
    expect(raw.database.path).toBe('~/.ohmyagent/data/app.db');
  });

  it('maps computer_use.node token/adb from snake_case yaml', () => {
    const raw = yamlToAppConfigRaw({
      ...minimalYaml,
      computer_use: {
        enabled: true,
        node: {
          url: 'http://192.168.1.201:8080',
          token: 'secret-token',
          adb: { path: '/custom/adb', serial: 'emulator-5554', manage_screen: true },
        },
      },
    });
    expect(raw.computerUse?.node).toEqual({
      url: 'http://192.168.1.201:8080',
      token: 'secret-token',
      adb: { path: '/custom/adb', serial: 'emulator-5554', manageScreen: true },
    });
  });

  it('computer_use.node.adb manageScreen(camelCase)优先于 manage_screen', () => {
    const raw = yamlToAppConfigRaw({
      ...minimalYaml,
      computer_use: {
        enabled: true,
        node: { url: 'http://x', adb: { manage_screen: true, manageScreen: false } },
      },
    });
    expect(raw.computerUse?.node?.adb?.manageScreen).toBe(false);
  });

  it('computer_use.node 缺省 adb/token → 不产出 undefined 字段', () => {
    const raw = yamlToAppConfigRaw({
      ...minimalYaml,
      computer_use: { enabled: true, node: { url: 'http://x' } },
    });
    expect(raw.computerUse?.node).toEqual({ url: 'http://x' });
  });
});

describe('loadYamlFile', () => {
  it('returns null for non-existent file', () => {
    const result = loadYamlFile('./nonexistent-file.yaml');
    expect(result).toBeNull();
  });
});

describe('strict config parsing (fail-fast)', () => {
  const base = {
    provider: { primary: 'openai/gpt-4o', api_key: 'sk-test' },
  };

  it('throws an aggregate error listing every invalid key', () => {
    expect(() =>
      yamlToAppConfigRaw({
        ...base,
        log_level: { nested: 'object' },
        tools: { shell: { command_timeout_ms: 'abc' } },
      }),
    ).toThrowError(/log_level[\s\S]*command_timeout_ms/);
  });

  it('error message contains the key label and the offending value', () => {
    expect(() => yamlToAppConfigRaw({ ...base, log_level: ['info'] })).toThrowError(
      /log_level.*expected a string, got array \["info"\]/,
    );
  });

  it('accepts numeric strings (env interpolation yields strings)', () => {
    const raw = yamlToAppConfigRaw({
      ...base,
      tools: { shell: { command_timeout_ms: '30000' } },
    });
    expect((raw.tools as Record<string, unknown>).defaultTimeoutMs).toBe(30000);
  });

  it('accepts numeric strings for booleans ("true"/"1"/"false"/"0")', () => {
    const raw = yamlToAppConfigRaw({
      ...base,
      show_tool_calls: 'false',
      show_skill_calls: '1',
    });
    expect(raw.showToolCalls).toBe(false);
    expect(raw.showSkillCalls).toBe(true);
  });

  it('rejects unrecognized boolean values like "yes" instead of silently defaulting', () => {
    expect(() => yamlToAppConfigRaw({ ...base, show_tool_calls: 'yes' })).toThrowError(
      /show_tool_calls.*expected a boolean/,
    );
  });

  it('rejects non-numeric strings for numbers instead of silently defaulting', () => {
    expect(() =>
      yamlToAppConfigRaw({ ...base, tools: { shell: { command_timeout_ms: '9O1' } } }),
    ).toThrowError(/command_timeout_ms.*expected a number/);
  });

  it('missing keys still fall back to defaults without errors', () => {
    const raw = yamlToAppConfigRaw({ ...base });
    expect((raw.rateLimit as Record<string, unknown>).globalPerMinute).toBeUndefined();
  });
});
