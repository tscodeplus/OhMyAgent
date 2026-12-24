import { describe, expect, it } from 'vitest';
import {
  countSpokenChars,
  countSpokenWords,
  evaluateEndpoint,
  isBackchannel,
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
  });

  it('detects unfinished connectors and trailing punctuation', () => {
    expect(looksIncomplete('我想问一下然后')).toBe(true);
    expect(looksIncomplete('please')).toBe(true);
    expect(looksIncomplete('帮我查一下，')).toBe(true);
    expect(looksIncomplete('帮我查一下天气')).toBe(false);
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
});
