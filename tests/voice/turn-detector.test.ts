import { describe, expect, it } from 'vitest';
import {
  assessInterruption,
  assessSpokenContent,
  countSpokenChars,
  countSpokenWords,
  evaluateEndpoint,
  isBackchannel,
  isBackgroundNoise,
  isFillerOnly,
  looksIncomplete,
  shouldAcceptInterruption,
} from '../../src/voice/turn-detector.js';
import { voiceSectionSchema } from '../../src/voice/config.js';

const cfg = voiceSectionSchema.parse({}).turnDetection;

describe('semantic endpoint / interruption policy', () => {
  it('recognizes pure backchannels but not content-bearing replies', () => {
    expect(isBackchannel('嗯', 'zh-CN')).toBe(true);
    expect(isBackchannel('好的。', 'zh-CN')).toBe(true);
    expect(isBackchannel('ok', 'en')).toBe(true);
    expect(isBackchannel('嗯，帮我查天气', 'zh-CN')).toBe(false);
    expect(isBackchannel('好的，帮我执行', 'zh-CN')).toBe(false);
    expect(isBackchannel('yes, do that', 'en')).toBe(false);
    expect(isBackchannel('嗯，好的', 'zh-CN')).toBe(true);
    expect(isBackchannel('“好的！”', 'zh-CN')).toBe(true);
    expect(isBackchannel('ok, got it', 'en')).toBe(true);
    expect(isBackchannel('uh-huh', 'en')).toBe(true);
    expect(isBackchannel('um', 'en')).toBe(true);
    expect(isBackchannel('好的，帮我查天气', 'zh-CN')).toBe(false);
    expect(isBackchannel('got it, now check the weather', 'en')).toBe(false);
  });

  it('separates filler-only fragments and background-noise ASR outputs from real content', () => {
    expect(isFillerOnly('嗯那个')).toBe(true);
    expect(isFillerOnly('um, you know')).toBe(true);
    expect(isFillerOnly('等一下')).toBe(false);
    expect(isBackgroundNoise('[音乐]')).toBe(true);
    expect(isBackgroundNoise('谢谢观看')).toBe(true);
    expect(isBackgroundNoise('播放音乐')).toBe(false);
    expect(isBackgroundNoise('please check the weather')).toBe(false);
  });

  it('detects unfinished connectors and trailing punctuation', () => {
    expect(looksIncomplete('我想问一下然后')).toBe(true);
    expect(looksIncomplete('please')).toBe(true);
    expect(looksIncomplete('帮我查一下，')).toBe(true);
    expect(looksIncomplete('帮我查一下天气')).toBe(false);
    // Richer Chinese/English connectors and word boundaries ("idea" is not "a").
    expect(looksIncomplete('帮我查')).toBe(true);
    expect(looksIncomplete('I need to')).toBe(true);
    expect(looksIncomplete('I think')).toBe(true);
    expect(looksIncomplete('idea')).toBe(false);
    expect(looksIncomplete('photo')).toBe(false);
    // Quote/bracket wrappers and unmatched delimiters.
    expect(looksIncomplete('“帮我查一下天气。”')).toBe(false);
    expect(looksIncomplete('(帮我查一下天气)')).toBe(false);
    expect(looksIncomplete('他说“然后')).toBe(true);
    expect(looksIncomplete('他说“')).toBe(true);
    expect(looksIncomplete('(然后)')).toBe(true);
  });

  it('does not wait on bare 我/你 or generic demonstratives, but keeps clear incomplete tails', () => {
    expect(looksIncomplete('我')).toBe(false);
    expect(looksIncomplete('你')).toBe(false);
    expect(looksIncomplete('那个')).toBe(false);
    expect(looksIncomplete('就是')).toBe(false);
    expect(looksIncomplete('这个')).toBe(false);
    expect(looksIncomplete('这个问题问我')).toBe(false);
    expect(looksIncomplete('先这样吧')).toBe(false);

    expect(looksIncomplete('因为')).toBe(true);
    expect(looksIncomplete('但是')).toBe(true);
    expect(looksIncomplete('然后')).toBe(true);
    expect(looksIncomplete('我想要红色的')).toBe(true);
    expect(looksIncomplete('这是对的')).toBe(true);
    expect(looksIncomplete('这是对的。')).toBe(false);
    // Contextual multi-word forms still wait.
    expect(looksIncomplete('我想')).toBe(true);
    expect(looksIncomplete('我就是说')).toBe(true);
    expect(looksIncomplete('那个什么')).toBe(true);
  });

  it('finalizes complete sentences ending in 我/那个/就是 instead of waiting', () => {
    const base = { silenceMs: 300, config: cfg, language: 'zh-CN' };
    expect(evaluateEndpoint({ ...base, text: '这个问题问我' })).toEqual({
      action: 'finalize',
      reason: 'complete',
    });
    expect(evaluateEndpoint({ ...base, text: '我选那个' })).toEqual({
      action: 'finalize',
      reason: 'complete',
    });
    expect(evaluateEndpoint({ ...base, text: '答案就是' })).toEqual({
      action: 'finalize',
      reason: 'complete',
    });
    expect(evaluateEndpoint({ ...base, text: '因为' })).toEqual({
      action: 'wait',
      reason: 'incomplete_connector',
    });
    expect(evaluateEndpoint({ ...base, text: '但是' })).toEqual({
      action: 'wait',
      reason: 'incomplete_connector',
    });
    expect(evaluateEndpoint({ ...base, text: '我想要红色的' })).toEqual({
      action: 'wait',
      reason: 'incomplete_connector',
    });
    expect(evaluateEndpoint({ ...base, text: '这是对的。' })).toEqual({
      action: 'finalize',
      reason: 'terminal',
    });
    expect(
      evaluateEndpoint({
        ...base,
        text: '因为',
        config: { ...cfg, adaptiveInterruption: true },
      }),
    ).toEqual({ action: 'wait', reason: 'incomplete_connector' });
  });

  it('finalizes terminal/control/complete text and delays incomplete partials', () => {
    const base = { silenceMs: 300, config: cfg, language: 'zh-CN' };
    expect(evaluateEndpoint({ ...base, text: '帮我查一下天气。' })).toEqual({
      action: 'finalize',
      reason: 'terminal',
    });
    // ASR punctuation at a mid-sentence pause must not defeat the semantic wait.
    expect(evaluateEndpoint({ ...base, text: '我想问一下然后。' })).toEqual({
      action: 'wait',
      reason: 'incomplete_connector',
    });
    expect(evaluateEndpoint({ ...base, text: '你好吗' })).toEqual({
      action: 'finalize',
      reason: 'terminal',
    });
    expect(evaluateEndpoint({ ...base, text: '停' })).toEqual({
      action: 'finalize',
      reason: 'control',
    });
    expect(evaluateEndpoint({ ...base, text: '然后' }).action).toBe('wait');
    expect(evaluateEndpoint({ ...base, text: '去' })).toEqual({
      action: 'wait',
      reason: 'too_short',
    });
    expect(evaluateEndpoint({ ...base, text: '帮我查一下天气' }).action).toBe('finalize');
    // Once the semantic wait budget is exhausted, stop waiting.
    expect(
      evaluateEndpoint({
        ...base,
        silenceMs: cfg.maxEndpointSilenceMs,
        text: '然后',
      }),
    ).toEqual({ action: 'finalize', reason: 'max_wait' });
    expect(evaluateEndpoint({ ...base, text: '然后', immediate: true }).action).toBe('finalize');
    expect(
      evaluateEndpoint({ ...base, text: '然后', config: { ...cfg, semantic: false } }).action,
    ).toBe('finalize');
  });

  it('handles quoted/bracketed endpoints and revises terminal punctuation on short partials', () => {
    const base = { silenceMs: 300, config: cfg, language: 'zh-CN' };
    expect(evaluateEndpoint({ ...base, text: '“帮我查一下天气。”', isPartial: true })).toEqual({
      action: 'finalize',
      reason: 'terminal',
    });
    expect(evaluateEndpoint({ ...base, text: '(帮我查一下天气。)', isPartial: true }).action).toBe(
      'finalize',
    );
    expect(evaluateEndpoint({ ...base, text: '“我想问一下然后。”', isPartial: true })).toEqual({
      action: 'wait',
      reason: 'incomplete_connector',
    });
    expect(evaluateEndpoint({ ...base, text: '他说“帮我查一下，”', isPartial: true }).action).toBe(
      'wait',
    );
    expect(evaluateEndpoint({ ...base, text: '他说“', isPartial: true })).toEqual({
      action: 'wait',
      reason: 'unfinished',
    });
    // ASR partials often append a period after a short fragment; wait for more
    // content instead of finalizing early. Backchannels still finalize.
    expect(evaluateEndpoint({ ...base, text: '今天。', isPartial: true })).toEqual({
      action: 'wait',
      reason: 'too_short',
    });
    expect(evaluateEndpoint({ ...base, text: '好的。', isPartial: true })).toEqual({
      action: 'finalize',
      reason: 'terminal',
    });
    expect(evaluateEndpoint({ ...base, text: '你好吗？', isPartial: true })).toEqual({
      action: 'finalize',
      reason: 'terminal',
    });
    expect(evaluateEndpoint({ ...base, text: '“你好吗？”', isPartial: true })).toEqual({
      action: 'finalize',
      reason: 'terminal',
    });
  });

  it('accepts substantive barge-ins and rejects short backchannels', () => {
    const base = { config: cfg, language: 'zh-CN' };
    expect(shouldAcceptInterruption({ ...base, text: '等一下', speechDurationMs: 400 })).toBe(true);
    expect(shouldAcceptInterruption({ ...base, text: '嗯', speechDurationMs: 800 })).toBe(false);
    expect(shouldAcceptInterruption({ ...base, text: '等一下', speechDurationMs: 100 })).toBe(
      false,
    );
  });

  it('counts Chinese and English speech units', () => {
    expect(countSpokenChars('你好 世界')).toBe(4);
    expect(countSpokenWords('你好世界', 'zh-CN')).toBe(4);
    expect(countSpokenWords('please check the weather', 'en')).toBe(4);
  });

  it('scores spoken content strength and exposes interruption assessments', () => {
    expect(assessSpokenContent('帮我查一下天气', 'zh-CN').contentStrength).toBe(1);
    expect(assessSpokenContent('等一下', 'zh-CN').contentStrength).toBeGreaterThan(0.6);
    expect(assessSpokenContent('嗯那个', 'zh-CN')).toMatchObject({
      fillerOnly: true,
      contentStrength: 0,
    });
    const rejected = assessInterruption({
      text: '嗯',
      speechDurationMs: 800,
      config: cfg,
      language: 'zh-CN',
    });
    expect(rejected).toMatchObject({ accepted: false, reason: 'backchannel' });
    const accepted = assessInterruption({
      text: '等一下',
      speechDurationMs: 400,
      config: cfg,
      language: 'zh-CN',
    });
    expect(accepted).toMatchObject({
      accepted: true,
      reason: 'accepted',
      adaptive: false,
      contentStrength: 0.7,
    });
  });

  it('keeps default interruption thresholds backward-compatible and opts into adaptive mode', () => {
    // Default: a 300 ms strong command is still below the 350 ms threshold.
    expect(
      shouldAcceptInterruption({
        text: '帮我查一下天气',
        speechDurationMs: 300,
        config: cfg,
        language: 'zh-CN',
      }),
    ).toBe(false);
    expect(
      shouldAcceptInterruption({
        text: '帮我查一下天气',
        speechDurationMs: 300,
        config: cfg,
        language: 'zh-CN',
        recentFalseInterruptions: 3,
      }),
    ).toBe(false);

    const adaptive = { ...cfg, adaptiveInterruption: true };
    // Clear substantive speech can pass slightly earlier in adaptive mode.
    const strong = assessInterruption({
      text: '帮我查一下天气',
      speechDurationMs: 300,
      config: adaptive,
      language: 'zh-CN',
    });
    expect(strong).toMatchObject({
      accepted: true,
      reason: 'accepted',
      adaptive: true,
      requiredDurationMs: 298,
    });

    // Filler-only fragments never interrupt in adaptive mode.
    expect(
      assessInterruption({
        text: '嗯那个',
        speechDurationMs: 1000,
        config: adaptive,
        language: 'zh-CN',
      }),
    ).toMatchObject({ accepted: false, reason: 'low_content' });

    // Background speech raises the bar (and rejects weak content).
    expect(
      assessInterruption({
        text: '等一下',
        speechDurationMs: 1000,
        config: adaptive,
        language: 'zh-CN',
        backgroundSpeech: true,
      }),
    ).toMatchObject({ accepted: false, reason: 'background' });
    expect(
      assessInterruption({
        text: '帮我查一下天气',
        speechDurationMs: 500,
        config: adaptive,
        language: 'zh-CN',
        backgroundSpeech: true,
      }),
    ).toMatchObject({ accepted: false, reason: 'too_short_duration' });

    // Recent false interruptions raise both duration and character floors.
    expect(
      assessInterruption({
        text: '帮我查一下天气',
        speechDurationMs: 600,
        config: adaptive,
        language: 'zh-CN',
        recentFalseInterruptions: 1,
      }),
    ).toMatchObject({ accepted: true, requiredDurationMs: 500, requiredChars: 3 });
    expect(
      assessInterruption({
        text: '帮我查一下天气',
        speechDurationMs: 400,
        config: adaptive,
        language: 'zh-CN',
        recentFalseInterruptions: 2,
      }),
    ).toMatchObject({ accepted: false, reason: 'too_short_duration' });
  });
});
