/**
 * Tests for reasoning-policy.ts
 *
 * The contract: a policy always resolves to a concrete thinking level, `auto`
 * follows the message rather than the UI language, and `auto` never reaches
 * pi-mono's clamp (which would silently turn it into "off").
 */

import { describe, it, expect, beforeEach, vi } from 'vitest';
import type { Api, Model } from '@earendil-works/pi-ai';

const clampCalls: string[] = [];

vi.mock('@earendil-works/pi-ai', async () => {
  const models = await import('../../src/pi-mono/ai/models.js');
  return {
    getSupportedThinkingLevels: (model: any) => models.getSupportedThinkingLevels(model),
    clampThinkingLevel: (model: any, level: any) => {
      clampCalls.push(level);
      return models.clampThinkingLevel(model, level);
    },
  };
});

import { resolveThoughtLevel } from '../../src/agent/reasoning-policy.js';
import { REASONING_LEVELS, THINKING_POLICIES } from '../../src/agent/reasoning-levels.js';

function makeModel(overrides: Record<string, unknown> = {}): Model<Api> {
  return {
    provider: 'openai',
    id: 'gpt-4',
    name: 'GPT-4',
    api: 'openai-completions',
    baseUrl: 'https://api.openai.com/v1',
    input: ['text'],
    cost: { input: 0, output: 0 },
    reasoning: true,
    thinkingLevelMap: { xhigh: 'xhigh', max: 'max' },
    contextWindow: 128000,
    maxTokens: 4096,
    ...overrides,
  } as unknown as Model<Api>;
}

/** A model whose levels stop at medium (high/xhigh/max unsupported). */
function makeMediumCapModel(): Model<Api> {
  return makeModel({ thinkingLevelMap: { high: null, xhigh: null, max: null } });
}

function makeNonReasoningModel(): Model<Api> {
  return makeModel({ reasoning: false, thinkingLevelMap: undefined });
}

describe('resolveThoughtLevel', () => {
  beforeEach(() => {
    clampCalls.length = 0;
  });

  it('never yields off for auto on a reasoning-capable model', () => {
    const model = makeModel();
    const texts = ['', 'hi', '你好', 'fix this', 'plan a migration', '为什么？怎么做？'];

    for (const userText of texts) {
      const result = resolveThoughtLevel({ policy: 'auto', model, userText });
      expect(result.level).not.toBe('off');
      expect(REASONING_LEVELS).toContain(result.level);
    }
    expect(clampCalls).not.toContain('auto');
  });

  it('keeps an explicit level the model supports', () => {
    const result = resolveThoughtLevel({ policy: 'high', model: makeModel() });

    expect(result).toEqual({ level: 'high', source: 'user', reason: 'policy:high' });
  });

  it('clamps an explicit level down to the highest level the model supports', () => {
    const result = resolveThoughtLevel({ policy: 'high', model: makeMediumCapModel() });

    expect(result.level).toBe('medium');
    expect(result.source).toBe('user');
  });

  it('never overrides an explicit off', () => {
    const userText = 'first read the repo, then refactor the parser and run the tests';
    expect(resolveThoughtLevel({ policy: 'off', model: makeModel(), userText }).level).toBe('off');
    expect(
      resolveThoughtLevel({ policy: 'auto', model: makeModel(), userText, forceOff: true }).level,
    ).toBe('off');
  });

  it('resolves auto to a supported level on a non-reasoning model without throwing', () => {
    const model = makeNonReasoningModel();
    expect(resolveThoughtLevel({ policy: 'auto', model, userText: 'plan and debug' }).level).toBe(
      'off',
    );
    expect(resolveThoughtLevel({ policy: 'high', model }).level).toBe('off');
  });

  it('scores a short Chinese greeting differently from a long Chinese planning prompt', () => {
    const model = makeModel();
    const greeting = resolveThoughtLevel({ policy: 'auto', model, userText: '你好' });
    const planning = resolveThoughtLevel({
      policy: 'auto',
      model,
      userText:
        '我要做一个数据库迁移：首先分析现有表结构，然后设计新的 schema，接着评估风险，最后给出分阶段的实施计划。',
    });

    expect(REASONING_LEVELS.indexOf(planning.level)).toBeGreaterThan(
      REASONING_LEVELS.indexOf(greeting.level),
    );
    expect(planning.level).toBe('high');
    expect(planning.source).toBe('rule');
  });

  it('keeps the previous level when there is no signal', () => {
    const result = resolveThoughtLevel({
      policy: 'auto',
      model: makeModel(),
      userText: 'hi',
      previousLevel: 'low',
    });

    expect(result.level).toBe('low');
    expect(result.source).toBe('default');
    expect(result.reason).toContain('keep-previous');
  });

  it('does not downgrade a session on a single weak signal', () => {
    // "fix this bug" hits exactly one signal (tool intent). Before this guard
    // it scored 1 -> 'low', so a follow-up after a long refactor silently
    // dropped the session from high to low - pi-jev's failure mode.
    const result = resolveThoughtLevel({
      policy: 'auto',
      model: makeModel(),
      userText: '帮我修一下这个 bug',
      previousLevel: 'high',
    });

    expect(result.level).toBe('high');
    expect(result.source).toBe('default');
    expect(result.reason).toContain('keep-previous');
  });

  it('ignores a previous level the model no longer supports', () => {
    const result = resolveThoughtLevel({
      policy: 'auto',
      model: makeMediumCapModel(),
      userText: 'hi',
      previousLevel: 'max',
    });

    expect(result.level).toBe('medium');
  });

  it('caps auto escalation at maxLevel', () => {
    const userText =
      'first read the repo, then refactor the parser, then run the tests, and explain the trade-offs';
    const result = resolveThoughtLevel(
      { policy: 'auto', model: makeModel(), userText },
      { maxLevel: 'medium' },
    );

    expect(result.level).toBe('medium');
  });

  it('treats an unrecognised policy as auto instead of falling back to off', () => {
    const result = resolveThoughtLevel({ policy: 'ultra', model: makeModel(), userText: 'hi' });

    expect(result.level).not.toBe('off');
    expect(result.reason).toContain('unknown-policy');
  });

  it('never lets a non-concrete level escape for any policy', () => {
    for (const policy of THINKING_POLICIES) {
      for (const model of [makeModel(), makeMediumCapModel(), makeNonReasoningModel(), undefined]) {
        const result = resolveThoughtLevel({ policy, model, userText: 'hello' });
        expect(REASONING_LEVELS).toContain(result.level);
        expect(result.level).not.toBe('auto');
      }
    }
    const levelSet = new Set<string>(REASONING_LEVELS);
    expect(clampCalls.every((level) => levelSet.has(level))).toBe(true);
  });
});
