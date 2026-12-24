import { describe, expect, it } from 'vitest';
import { voiceSectionSchema } from '../../src/voice/config.js';
import {
  classifySpeculativeFinal,
  evaluateSpeculativePartial,
  evaluateSpeculativePartialTimer,
  hasUsableSpeculativeText,
  normalizeSpeculativeText,
  type SpeculativePartialProgress,
  type SpeculativeTurnConfig,
} from '../../src/voice/speculative-turn.js';

const config: SpeculativeTurnConfig = {
  enabled: true,
  debounceMs: 500,
  minChars: 5,
};

describe('speculative voice config', () => {
  it('exposes conservative latency defaults', () => {
    const voice = voiceSectionSchema.parse({});
    // Speculative turns run real Agent tools before ASR final; default off.
    expect(voice.latency.speculativeTurn).toBe(false);
    expect(voice.latency.speculativeDebounceMs).toBe(500);
    expect(voice.latency.speculativeMinChars).toBe(5);
  });

  it('validates latency knobs', () => {
    expect(() => voiceSectionSchema.parse({ latency: { speculativeDebounceMs: 0 } })).toThrow();
    expect(() => voiceSectionSchema.parse({ latency: { speculativeDebounceMs: -1 } })).toThrow();
    expect(() => voiceSectionSchema.parse({ latency: { speculativeMinChars: 0 } })).toThrow();
    expect(
      voiceSectionSchema.parse({
        latency: { speculativeTurn: true, speculativeDebounceMs: 250, speculativeMinChars: 3 },
      }).latency,
    ).toMatchObject({
      speculativeTurn: true,
      speculativeDebounceMs: 250,
      speculativeMinChars: 3,
    });
  });
});

describe('speculative text normalization', () => {
  it('ignores punctuation, whitespace, case and full-width forms', () => {
    expect(normalizeSpeculativeText(' 帮我查一下，明天的天气！ ')).toBe('帮我查一下明天的天气');
    expect(normalizeSpeculativeText('Check the WEATHER.')).toBe('checktheweather');
    expect(normalizeSpeculativeText('Ｃｈｅｃｋ １')).toBe('check1');
  });

  it('folds common ASR trivial variants (particles and numerals)', () => {
    expect(normalizeSpeculativeText('嗯，帮我查一下明天的天气啊')).toBe('帮我查一下明天的天气');
    expect(normalizeSpeculativeText('帮我查一下明天的天气呢')).toBe('帮我查一下明天的天气');
    expect(normalizeSpeculativeText('第三个')).toBe('第3个');
    expect(normalizeSpeculativeText('第十二个')).toBe('第12个');
    expect(normalizeSpeculativeText('二十')).toBe('20');
  });

  it('reports usable minimum normalized length', () => {
    expect(hasUsableSpeculativeText('你好', 5)).toBe(false);
    expect(hasUsableSpeculativeText('嗯，帮我查一下。', 5)).toBe(true);
  });
});

describe('speculative partial stability', () => {
  it('ignores disabled/short/empty partials', () => {
    expect(
      evaluateSpeculativePartial({
        text: '帮我查一下',
        now: 0,
        config: { ...config, enabled: false },
      }),
    ).toEqual({
      action: 'ignore',
      reason: 'disabled',
    });
    expect(evaluateSpeculativePartial({ text: '   ', now: 0, config })).toEqual({
      action: 'ignore',
      reason: 'empty',
    });
    expect(evaluateSpeculativePartial({ text: '好的', now: 0, config })).toEqual({
      action: 'ignore',
      reason: 'too_short',
    });
  });

  it('requires the same normalized partial repeated over the debounce', () => {
    const first = evaluateSpeculativePartial({ text: '帮我查一下明天天气', now: 1000, config });
    expect(first.action).toBe('watch');
    if (first.action !== 'watch') throw new Error('expected watch');
    expect(first.timerDelayMs).toBeUndefined();
    expect(first.progress).toMatchObject({
      normalized: '帮我查一下明天天气',
      firstSeenAt: 1000,
      repeats: 1,
    });

    const second = evaluateSpeculativePartial({
      text: '帮我查一下，明天天气。',
      now: 1200,
      previous: first.progress,
      config,
    });
    expect(second.action).toBe('watch');
    if (second.action !== 'watch') throw new Error('expected watch');
    expect(second.progress.repeats).toBe(2);
    expect(second.progress.firstSeenAt).toBe(1000);
    expect(second.timerDelayMs).toBe(300);

    const timer = evaluateSpeculativePartialTimer({
      progress: second.progress,
      now: 1499,
      config,
    });
    expect(timer.action).toBe('watch');
    const started = evaluateSpeculativePartialTimer({
      progress: second.progress,
      now: 1500,
      config,
    });
    expect(started.action).toBe('start');
  });

  it('starts immediately when the repeat arrives after the debounce', () => {
    const first = evaluateSpeculativePartial({ text: '帮我查一下明天天气', now: 1000, config });
    if (first.action !== 'watch') throw new Error('expected watch');
    const second = evaluateSpeculativePartial({
      text: '帮我查一下明天天气。',
      now: 1600,
      previous: first.progress,
      config,
    });
    expect(second).toEqual({
      action: 'start',
      progress: expect.objectContaining({ repeats: 2, firstSeenAt: 1000 }),
    });
  });

  it('resets the window when the partial materially changes', () => {
    const first = evaluateSpeculativePartial({ text: '帮我查一下明天天气', now: 1000, config });
    if (first.action !== 'watch') throw new Error('expected watch');
    const changed = evaluateSpeculativePartial({
      text: '帮我查一下后天天气',
      now: 1600,
      previous: first.progress,
      config,
    });
    expect(changed.action).toBe('watch');
    if (changed.action !== 'watch') throw new Error('expected watch');
    expect(changed.progress).toMatchObject({
      normalized: '帮我查一下后天天气',
      firstSeenAt: 1600,
      repeats: 1,
    });
    expect(changed.timerDelayMs).toBeUndefined();
  });
});

describe('speculative final equivalence', () => {
  it('adopts punctuation/whitespace/trivial-variant finals', () => {
    expect(
      classifySpeculativeFinal('帮我查一下明天的天气', '帮我查一下明天的天气。'),
    ).toMatchObject({
      action: 'adopt',
      reason: 'trivial',
    });
    expect(
      classifySpeculativeFinal('帮我查一下明天天气', ' 帮我查一下，明天天气啊！ '),
    ).toMatchObject({
      action: 'adopt',
      reason: 'trivial',
    });
    expect(classifySpeculativeFinal('第三个', '第3个')).toMatchObject({ action: 'adopt' });
    expect(classifySpeculativeFinal('帮我查一下明天的天气', '帮我查一下明天的天气')).toMatchObject({
      action: 'adopt',
      reason: 'exact',
    });
  });

  it('discards materially changed, empty and punctuation-only finals', () => {
    expect(classifySpeculativeFinal('帮我查一下明天的天气', '帮我查一下后天的天气')).toMatchObject({
      action: 'discard',
      reason: 'changed',
    });
    expect(classifySpeculativeFinal('帮我查一下北京天气', '帮我查一下上海天气')).toMatchObject({
      action: 'discard',
      reason: 'changed',
    });
    expect(classifySpeculativeFinal('帮我查一下明天的天气', '好的')).toMatchObject({
      action: 'discard',
      reason: 'changed',
    });
    expect(classifySpeculativeFinal('帮我查一下明天的天气', '   ')).toMatchObject({
      action: 'discard',
      reason: 'empty',
    });
    expect(classifySpeculativeFinal('帮我查一下明天的天气', '。！？')).toMatchObject({
      action: 'discard',
      reason: 'empty',
    });
  });
});
