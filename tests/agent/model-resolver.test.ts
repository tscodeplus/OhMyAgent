/**
 * Tests for model-resolver.ts
 *
 * Verifies model resolution logic: deepseek detection, context window
 * resolution, model priority chain, config overrides, and NVIDIA patching.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { Api, Model } from '@earendil-works/pi-ai';

// ─── Mocks ───

const mockGetModel = vi.fn();
const mockGetModels = vi.fn();

// The resolver itself only needs getModel stubbed; the capability helpers
// (thinking-level support + clamp) must stay real for reasoning-policy.
vi.mock('@earendil-works/pi-ai', async () => {
  const models = await import('../../src/pi-mono/ai/models.js');
  return {
    getModel: (...args: any[]) => mockGetModel(...args),
    getSupportedThinkingLevels: (model: any) => models.getSupportedThinkingLevels(model),
    clampThinkingLevel: (model: any, level: any) => models.clampThinkingLevel(model, level),
  };
});

vi.mock('../../src/provider/pi-ai-setup.js', () => ({
  getDefaultModel: vi.fn(),
  ensureModelRegistered: vi.fn(),
}));

// ─── Helpers ───

function makeModel(overrides: Record<string, unknown> = {}): Model<Api> {
  return {
    provider: 'openai',
    id: 'gpt-4',
    name: 'GPT-4',
    api: 'openai-completions',
    baseUrl: 'https://api.openai.com/v1',
    input: ['text'],
    cost: { input: 0, output: 0 },
    reasoning: false,
    contextWindow: 128000,
    maxTokens: 4096,
    ...overrides,
  } as unknown as Model<Api>;
}

// ─── Imports (after mocks) ───

import {
  isDeepSeekLikeModel,
  resolveModelContextLength,
  resolveModel,
  type ResolvedModel,
} from '../../src/agent/model-resolver.js';

describe('isDeepSeekLikeModel', () => {
  it('returns true when provider contains deepseek', () => {
    expect(isDeepSeekLikeModel(makeModel({ provider: 'deepseek' }))).toBe(true);
    expect(isDeepSeekLikeModel(makeModel({ provider: 'DeepSeek-V3' }))).toBe(true);
  });

  it('returns true when id contains deepseek', () => {
    expect(isDeepSeekLikeModel(makeModel({ id: 'deepseek-chat' }))).toBe(true);
    expect(isDeepSeekLikeModel(makeModel({ id: 'DeepSeek-R1' }))).toBe(true);
  });

  it('returns true when baseUrl contains deepseek', () => {
    expect(isDeepSeekLikeModel(makeModel({ baseUrl: 'https://api.deepseek.com/v1' }))).toBe(true);
  });

  it('returns false for non-deepseek models', () => {
    expect(isDeepSeekLikeModel(makeModel())).toBe(false);
    expect(
      isDeepSeekLikeModel(
        makeModel({
          provider: 'nvidia',
          id: 'llama-3.1-70b',
          baseUrl: 'https://api.nvcf.nvidia.com',
        }),
      ),
    ).toBe(false);
  });

  it('returns false for undefined model', () => {
    expect(isDeepSeekLikeModel(undefined)).toBe(false);
  });
});

describe('resolveModelContextLength', () => {
  it('returns contextWindow when present', () => {
    expect(resolveModelContextLength(makeModel({ contextWindow: 128000 }))).toBe(128000);
  });

  it('falls back to context_length when contextWindow is absent', () => {
    expect(
      resolveModelContextLength(makeModel({ contextWindow: undefined, context_length: 64000 })),
    ).toBe(64000);
  });

  it('does not mistake the output cap for the context window', () => {
    // maxTokens limits a single completion. Treating it as the window made an
    // 8k-output model look like an 8k-context model, so compression triggered
    // on nearly every turn. Unknown must stay unknown (0).
    const model = makeModel({
      contextWindow: undefined,
      context_length: undefined,
      maxTokens: 32000,
    });
    expect(resolveModelContextLength(model)).toBe(0);
  });

  it('returns 0 when no context info is present', () => {
    expect(resolveModelContextLength(makeModel({ contextWindow: undefined }))).toBe(0);
  });

  it('returns 0 for undefined model', () => {
    expect(resolveModelContextLength(undefined)).toBe(0);
  });
});

describe('resolveModel', () => {
  const baseConfig: any = {
    piAi: { provider: 'deepseek', model: 'deepseek-chat', reasoningModel: 'deepseek-reasoner' },
    customProviders: [],
    fallbackModels: [],
    providerKeys: {},
  };

  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('returns explicit model when provided', () => {
    const explicit = makeModel({ provider: 'nvidia', id: 'meta/llama-3.1-70b' });
    const result = resolveModel({ explicitModel: explicit, config: baseConfig });

    expect(result.modelProvider).toBe('nvidia');
    expect(result.modelId).toBe('meta/llama-3.1-70b');
  });

  it('applies baseUrl override from customProvider', () => {
    const config = {
      ...baseConfig,
      customProviders: [
        { provider: 'nvidia', baseUrl: 'https://custom.nvidia.com/v1', models: [] },
      ],
    };
    const model = makeModel({ provider: 'nvidia', id: 'meta/llama-3.1-70b' });
    const result = resolveModel({ explicitModel: model, config });

    expect((result.model as any).baseUrl).toBe('https://custom.nvidia.com/v1');
  });

  it('applies baseUrl override from providerKeys', () => {
    const config = {
      ...baseConfig,
      providerKeys: { nvidia: { baseUrl: 'https://keys.nvidia.com/v1', apiKey: 'sk-xxx' } },
    };
    const model = makeModel({ provider: 'nvidia', id: 'meta/llama-3.1-70b' });
    const result = resolveModel({ explicitModel: model, config });

    expect((result.model as any).baseUrl).toBe('https://keys.nvidia.com/v1');
  });

  it('prefers customProvider baseUrl over providerKeys', () => {
    const config = {
      ...baseConfig,
      customProviders: [
        { provider: 'nvidia', baseUrl: 'https://custom.nvidia.com/v1', models: [] },
      ],
      providerKeys: { nvidia: { baseUrl: 'https://keys.nvidia.com/v1', apiKey: 'sk-xxx' } },
    };
    const model = makeModel({ provider: 'nvidia', id: 'meta/llama-3.1-70b' });
    const result = resolveModel({ explicitModel: model, config });

    expect((result.model as any).baseUrl).toBe('https://custom.nvidia.com/v1');
  });

  it('applies piAi.baseUrl when provider matches primary', () => {
    const config = {
      ...baseConfig,
      piAi: { provider: 'openai', model: 'gpt-4', baseUrl: 'https://proxy.openai.com/v1' },
    };
    const model = makeModel({ provider: 'openai', id: 'gpt-4' });
    const result = resolveModel({ explicitModel: model, config });

    expect((result.model as any).baseUrl).toBe('https://proxy.openai.com/v1');
  });

  it('does NOT apply piAi.baseUrl to non-primary providers', () => {
    const config = {
      ...baseConfig,
      piAi: { provider: 'deepseek', model: 'deepseek-chat', baseUrl: 'https://proxy.ds.com/v1' },
    };
    const model = makeModel({ provider: 'nvidia', id: 'meta/llama-3.1-70b' });
    const result = resolveModel({ explicitModel: model, config });

    expect((result.model as any).baseUrl).toBe('https://api.openai.com/v1');
  });

  it('strips NVCF-POLL-SECONDS header', () => {
    const model = makeModel({
      provider: 'nvidia',
      id: 'minimaxai/minimax-m3',
      headers: { 'NVCF-POLL-SECONDS': '30', 'Content-Type': 'application/json' },
    });
    const result = resolveModel({ explicitModel: model, config: baseConfig });

    expect((result.model as any).headers).toEqual({ 'Content-Type': 'application/json' });
  });

  it('does not write overrides through to the model it was given', () => {
    // The registry returns one shared instance per registered model, so a
    // second agent (or the next config reload) used to inherit this agent's
    // gateway baseUrl and a stripped header.
    const shared = makeModel({
      provider: 'nvidia',
      id: 'minimaxai/minimax-m3',
      headers: { 'NVCF-POLL-SECONDS': '30' },
    });
    const config = {
      ...baseConfig,
      customProviders: [
        { provider: 'nvidia', baseUrl: 'https://gateway.example.com/v1', models: [] },
      ],
    };

    const result = resolveModel({ explicitModel: shared, config });

    expect(result.model).not.toBe(shared);
    expect((result.model as any).baseUrl).toBe('https://gateway.example.com/v1');
    expect(shared.baseUrl).toBe('https://api.openai.com/v1');
    expect((shared as any).headers).toEqual({ 'NVCF-POLL-SECONDS': '30' });
  });

  it('does not crash when model has no headers', () => {
    const model = makeModel({ provider: 'nvidia', id: 'meta/llama-3.1-70b' });
    expect(() => resolveModel({ explicitModel: model, config: baseConfig })).not.toThrow();
  });

  it('patches NVIDIA reasoning from customProviders config', () => {
    const config = {
      ...baseConfig,
      customProviders: [
        {
          provider: 'nvidia',
          models: [{ id: 'meta/llama-3.1-70b', reasoning: true, reasoningLevel: 'medium' }],
        },
      ],
    };
    const model = makeModel({ provider: 'nvidia', id: 'meta/llama-3.1-70b', reasoning: false });
    const result = resolveModel({ explicitModel: model, config });

    expect((result.model as any).reasoning).toBe(true);
    expect((result.model as any).compat?.supportsReasoningEffort).toBe(true);
  });

  it('does NOT patch non-NVIDIA models for reasoning', () => {
    const config = {
      ...baseConfig,
      customProviders: [{ provider: 'openai', models: [{ id: 'gpt-4', reasoning: true }] }],
    };
    const model = makeModel({ provider: 'openai', id: 'gpt-4', reasoning: false, compat: {} });
    const result = resolveModel({ explicitModel: model, config });

    expect((result.model as any).reasoning).toBe(false);
    expect((result.model as any).compat).toEqual({});
  });

  it('ignores a legacy per-model reasoning_level in the config', () => {
    // The field was removed: one default (global) plus the per-turn choice is
    // the whole surface. A config written before the removal still parses —
    // the level simply no longer wins over the global default.
    const config = {
      ...baseConfig,
      defaultReasoningLevel: 'low',
      customProviders: [
        { provider: 'nvidia', models: [{ id: 'meta/llama-3.1-70b', reasoningLevel: 'high' }] },
      ],
    } as never;
    const model = makeModel({ provider: 'nvidia', id: 'meta/llama-3.1-70b', reasoning: true });
    const result = resolveModel({ explicitModel: model, config });

    expect(result.thinkingLevel).toBe('low');
  });

  it('lets a per-turn auto choice win over a concrete global default', () => {
    // Per-turn wins outright; `auto` is a policy, so it does not fall back to
    // the global 'high' — it resolves from the message instead.
    const config = { ...baseConfig, defaultReasoningLevel: 'high' };
    const model = makeModel({ reasoning: true });
    const result = resolveModel({
      explicitModel: model,
      config,
      reasoningLevelOverride: 'auto',
      userText: 'hi',
    });

    expect(result.thinkingLevel).not.toBe('high');
    expect(result.thinkingLevel).not.toBe('off');
  });

  it('honours a global off even when a model declares a level', () => {
    const config = { ...baseConfig, defaultReasoningLevel: 'off' };
    const model = makeModel({ reasoning: true });
    const result = resolveModel({ explicitModel: model, config });

    expect(result.thinkingLevel).toBe('off');
  });

  it('falls back to defaultReasoningLevel', () => {
    const config = { ...baseConfig, defaultReasoningLevel: 'low' };
    const model = makeModel({ reasoning: true });
    const result = resolveModel({ explicitModel: model, config });

    expect(result.thinkingLevel).toBe('low');
  });

  it('resolves an auto default policy to a concrete level', () => {
    const config = { ...baseConfig, defaultReasoningLevel: 'auto' };
    const model = makeModel({ reasoning: true });
    const result = resolveModel({
      explicitModel: model,
      config,
      userText: '首先读取配置，然后重构解析器，最后运行测试。',
    });

    expect(result.thinkingLevel).not.toBe('off');
    expect(result.thinkingLevel).not.toBe('auto');
  });

  it('per-turn reasoningLevelOverride wins over config-derived levels', () => {
    const config = {
      ...baseConfig,
      defaultReasoningLevel: 'low',
      customProviders: [
        { provider: 'nvidia', models: [{ id: 'meta/llama-3.1-70b', reasoningLevel: 'medium' }] },
      ],
    };
    // Custom providers get an identity thinkingLevelMap, so xhigh is supported.
    const model = makeModel({
      provider: 'nvidia',
      id: 'meta/llama-3.1-70b',
      reasoning: true,
      thinkingLevelMap: { xhigh: 'xhigh', max: 'max' },
    });
    const result = resolveModel({
      explicitModel: model,
      config,
      reasoningLevelOverride: 'xhigh',
    });

    expect(result.thinkingLevel).toBe('xhigh');
  });

  it('clamps the reasoningLevelOverride to off for non-reasoning models', () => {
    const model = makeModel({ reasoning: false });
    const result = resolveModel({
      explicitModel: model,
      config: baseConfig,
      reasoningLevelOverride: 'high',
    });

    expect(result.thinkingLevel).toBe('off');
  });

  it('clamps config-derived levels to what the model supports', () => {
    // Capability clamping is not override-only: the resolver reports the level
    // the model can actually honor, so a configured "high" on a non-reasoning
    // model is "off" here instead of looking like a working escalation.
    const config = { ...baseConfig, defaultReasoningLevel: 'high' };
    const model = makeModel({ reasoning: false });
    const result = resolveModel({ explicitModel: model, config });

    expect(result.thinkingLevel).toBe('off');
  });

  it('uses deepseek cache profile for deepseek models', () => {
    const model = makeModel({ provider: 'deepseek', id: 'deepseek-chat' });
    const result = resolveModel({ explicitModel: model, config: baseConfig });

    expect(result.cacheProfile).toBe('deepseek');
  });

  it('resolves fallback model chain from config', () => {
    const fallbackModel = makeModel({ provider: 'openai', id: 'gpt-3.5-turbo' });
    mockGetModel.mockReturnValue(fallbackModel);

    const config = { ...baseConfig, fallbackModels: ['openai/gpt-3.5-turbo'] };
    const model = makeModel();
    const result = resolveModel({ explicitModel: model, config });

    expect(result.fallbackModels).toHaveLength(1);
    expect((result.fallbackModels[0] as any).id).toBe('gpt-3.5-turbo');
  });
});
