import { describe, it, expect, vi } from 'vitest';
import {
  jsConfigToYaml,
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
      // Per-channel reply detail: independent of the WebUI, defaults to shown.
      showToolCalls: true,
      showSkillCalls: true,
    });
  });

  it('maps per-channel show_tool_calls / show_skill_calls', () => {
    // These gate the 🔧/⚡️ lines inside channel replies only; the WebUI's turn
    // summary ignores them.
    const raw = yamlToAppConfigRaw({
      ...minimalYaml,
      channels: {
        ...minimalYaml.channels,
        feishu: {
          ...minimalYaml.channels.feishu,
          show_tool_calls: false,
          showSkillCalls: false,
        },
      },
    });
    expect(raw.feishu.showToolCalls).toBe(false);
    expect(raw.feishu.showSkillCalls).toBe(false);
  });

  it('writes the per-channel reply flags back and reads them again (WebUI save round-trip)', () => {
    // The settings page sends dotted camelCase paths (`feishu.showToolCalls`);
    // the write side must not drop them, or the toggle looks applied and
    // silently reverts on the next read.
    const existing = { channels: { feishu: { app_id: 'cli_test', app_secret: 's' } } };
    const yaml = jsConfigToYaml(
      {
        feishu: { showToolCalls: false, showSkillCalls: false },
        telegram: { showToolCalls: false },
        expandWorkTrace: false,
      },
      existing,
    ) as Record<string, any>;

    expect(yaml.channels.feishu.showToolCalls).toBe(false);
    expect(yaml.channels.telegram.showToolCalls).toBe(false);
    expect(yaml.expand_work_trace).toBe(false);

    const roundTripped = yamlToAppConfigRaw({
      ...minimalYaml,
      channels: {
        ...minimalYaml.channels,
        ...yaml.channels,
        // The loader only builds a channel section when it is usable, so give
        // Telegram credentials before asserting on its flags.
        telegram: { enabled: true, bot_token: '123:abc', ...yaml.channels.telegram },
      },
      ...(yaml.expand_work_trace !== undefined
        ? { expand_work_trace: yaml.expand_work_trace }
        : {}),
    });
    expect((roundTripped.feishu as Record<string, unknown>).showToolCalls).toBe(false);
    expect((roundTripped.telegram as Record<string, unknown>).showToolCalls).toBe(false);
    expect(roundTripped.expandWorkTrace).toBe(false);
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

  it('maps ui_language', () => {
    const raw = yamlToAppConfigRaw({ ...minimalYaml, ui_language: 'zh-CN' });
    expect(raw.uiLanguage).toBe('zh-CN');
  });

  it('ignores the retired global show_tool_calls / show_skill_calls keys', () => {
    // Both moved to the per-channel sections. An old config.yaml must keep
    // booting rather than dying on a key nobody reads any more.
    const raw = yamlToAppConfigRaw({
      ...minimalYaml,
      show_tool_calls: false,
      show_skill_calls: false,
    });
    expect(raw.showToolCalls).toBeUndefined();
    expect(raw.showSkillCalls).toBeUndefined();
    expect(raw.feishu.showToolCalls).toBe(true);
  });

  it('ignores the retired capture_max_chars / max_child_agents / max_duration_sec keys', () => {
    // Knobs nothing ever read: `memory.capture_max_chars` (captured text is
    // bounded elsewhere), `orchestrator.max_child_agents` (a duplicate of
    // `smart_agent_team.max_children`), `orchestrator.allow_grandchildren` (v4
    // children get no spawn tools, so grandchildren do not exist) and
    // `multimodal.stt.max_duration_sec` (nothing probes audio duration). The keys
    // are gone from the schema, so an existing config.yaml — including one already
    // deployed — must keep booting instead of failing validation on a key the
    // operator never wrote by hand.
    const raw = yamlToAppConfigRaw({
      ...minimalYaml,
      memory: { capture_max_chars: 500 },
      orchestrator: { enabled: true, max_child_agents: 8, allow_grandchildren: true },
      multimodal: { stt: { enabled: true, max_duration_sec: 120 } },
    });
    expect(raw.memory['captureMaxChars']).toBeUndefined();
    expect(raw.orchestrator['maxChildAgents']).toBeUndefined();
    expect(raw.orchestrator['allowGrandchildren']).toBeUndefined();
    expect(raw.multimodal['stt']['maxDurationSec']).toBeUndefined();
    // The neighbours in the same sections still map.
    expect(raw.orchestrator['enabled']).toBe(true);
    expect(raw.multimodal['stt']['enabled']).toBe(true);
  });

  it('maps expand_work_trace, defaulting to on', () => {
    // A running turn's strip starts unfolded; it folds when the turn ends either way.
    expect(yamlToAppConfigRaw(minimalYaml).expandWorkTrace).toBe(true);
    expect(yamlToAppConfigRaw({ ...minimalYaml, expand_work_trace: false }).expandWorkTrace).toBe(
      false,
    );
  });

  it('maps show_reasoning, defaulting to on', () => {
    // The reasoning lane is streamed by default; the key exists so an operator
    // can keep the timed "thinking" status without the model's thought text.
    expect(yamlToAppConfigRaw(minimalYaml).showReasoning).toBe(true);
    expect(yamlToAppConfigRaw({ ...minimalYaml, show_reasoning: false }).showReasoning).toBe(false);
  });

  it('converts string booleans in envBool fields', () => {
    const raw = yamlToAppConfigRaw({
      ...minimalYaml,
      expand_work_trace: 'false',
      memory: { auto_recall: 'true' },
    });
    expect(raw.expandWorkTrace).toBe(false);
    expect(raw.memory.autoRecall).toBe(true);
  });

  it('handles empty YAML with only required defaults filled', () => {
    const raw = yamlToAppConfigRaw({
      provider: { primary: 'test/model', api_key: 'k' },
      channels: { feishu: { app_id: 'a', app_secret: 's' } },
    });
    expect(raw.logging.level).toBe('info');
    expect(raw.uiLanguage).toBe('en');
    expect(raw.expandWorkTrace).toBe(true);
    expect(raw.database.path).toBe('~/.ohmyagent/data/app.db');
  });

  it('device adb manageScreen(camelCase) 优先于 manage_screen', () => {
    const raw = yamlToAppConfigRaw({
      ...minimalYaml,
      computer_use: {
        enabled: true,
        devices: {
          phone: {
            platform: 'android',
            provider: 'node',
            url: 'http://x',
            adb: { manage_screen: true, manageScreen: false },
          },
        },
      },
    });
    expect(raw.computerUse?.devices?.phone?.adb?.manageScreen).toBe(false);
  });

  it('maps computer_use.devices flat fields from snake_case yaml', () => {
    const raw = yamlToAppConfigRaw({
      ...minimalYaml,
      computer_use: {
        enabled: true,
        default_device: 'desktop',
        devices: {
          desktop: {
            platform: 'windows',
            provider: 'windows-helper',
            url: 'http://100.64.0.2:8765',
            token: '${CUA_HELPER_TOKEN}',
            allowed_apps: ['notepad'],
          },
          box: {
            platform: 'linux',
            provider: 'ssh',
            host: '10.0.0.5',
            user: 'me',
            key_path: '~/.ssh/id_ed25519',
            port: 2222,
            host_key_checking: 'strict',
            known_hosts_path: '/home/me/known_hosts',
          },
        },
      },
    });

    expect(raw.computerUse?.defaultDevice).toBe('desktop');
    expect(raw.computerUse?.devices?.desktop).toMatchObject({
      platform: 'windows',
      provider: 'windows-helper',
      url: 'http://100.64.0.2:8765',
      token: '${CUA_HELPER_TOKEN}',
      allowedApps: ['notepad'],
    });
    expect(raw.computerUse?.devices?.box).toMatchObject({
      platform: 'linux',
      provider: 'ssh',
      host: '10.0.0.5',
      user: 'me',
      keyPath: '~/.ssh/id_ed25519',
      port: 2222,
      hostKeyChecking: 'strict',
      knownHostsPath: '/home/me/known_hosts',
    });
  });

  it('writes computer_use.devices back as snake_case (WebUI save)', () => {
    const yaml = jsConfigToYaml(
      {
        computerUse: {
          devices: {
            desktop: {
              platform: 'windows',
              provider: 'windows-helper',
              enabled: true,
              url: 'http://100.64.0.2:8765',
              token: '${CUA_HELPER_TOKEN}',
            },
            box: {
              platform: 'linux',
              provider: 'ssh',
              enabled: true,
              host: '10.0.0.5',
              user: 'me',
              port: 2222,
              keyPath: '~/.ssh/id_ed25519',
              hostKeyChecking: 'strict',
              knownHostsPath: '/home/me/known_hosts',
            },
          },
          defaultDevice: 'desktop',
        },
      },
      {},
    ) as Record<string, any>;

    expect(yaml.computer_use.default_device).toBe('desktop');
    expect(yaml.computer_use.devices.desktop).toEqual({
      platform: 'windows',
      provider: 'windows-helper',
      enabled: true,
      url: 'http://100.64.0.2:8765',
      token: '${CUA_HELPER_TOKEN}',
    });
    expect(yaml.computer_use.devices.box).toEqual({
      platform: 'linux',
      provider: 'ssh',
      enabled: true,
      host: '10.0.0.5',
      user: 'me',
      port: 2222,
      key_path: '~/.ssh/id_ed25519',
      host_key_checking: 'strict',
      known_hosts_path: '/home/me/known_hosts',
    });
  });

  it('round-trips the per-device Windows user-activity overrides', () => {
    const raw = yamlToAppConfigRaw({
      ...minimalYaml,
      computer_use: {
        enabled: true,
        devices: {
          desktop: {
            platform: 'windows',
            provider: 'windows-helper',
            url: 'http://100.64.0.2:8765',
            user_active_wait_ms: 500,
            user_active_ms: 0,
          },
        },
      },
    });
    // 0 is meaningful for the threshold (guard disabled), so it must survive.
    expect(raw.computerUse?.devices?.desktop).toMatchObject({
      userActiveWaitMs: 500,
      userActiveMs: 0,
    });

    const camel = yamlToAppConfigRaw({
      ...minimalYaml,
      computer_use: {
        enabled: true,
        devices: {
          desktop: {
            platform: 'windows',
            provider: 'windows-helper',
            url: 'http://x',
            userActiveWaitMs: 750,
            userActiveMs: 4000,
          },
        },
      },
    });
    expect(camel.computerUse?.devices?.desktop).toMatchObject({
      userActiveWaitMs: 750,
      userActiveMs: 4000,
    });

    const yaml = jsConfigToYaml(
      {
        computerUse: {
          devices: {
            desktop: {
              platform: 'windows',
              provider: 'windows-helper',
              enabled: true,
              url: 'http://x',
              userActiveWaitMs: 500,
              userActiveMs: 0,
            },
          },
        },
      },
      {},
    ) as Record<string, any>;
    expect(yaml.computer_use.devices.desktop).toEqual({
      platform: 'windows',
      provider: 'windows-helper',
      enabled: true,
      url: 'http://x',
      user_active_wait_ms: 500,
      user_active_ms: 0,
    });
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
      expand_work_trace: '1',
      show_reasoning: '0',
    });
    expect(raw.expandWorkTrace).toBe(true);
    expect(raw.showReasoning).toBe(false);
  });

  it('rejects unrecognized boolean values like "yes" instead of silently defaulting', () => {
    expect(() => yamlToAppConfigRaw({ ...base, expand_work_trace: 'yes' })).toThrowError(
      /expand_work_trace.*expected a boolean/,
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
