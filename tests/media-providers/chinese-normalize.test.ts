import { describe, expect, it } from 'vitest';
import {
  normalizeChineseYears,
  normalizePolyphoneReadings,
  normalizeChineseSpeech,
} from '../../src/media-providers/tts/chinese-normalize.js';

describe('normalizeChineseYears', () => {
  it('spells a 4-digit year before 年 digit-by-digit', () => {
    expect(normalizeChineseYears('2026年')).toBe('二零二六年');
    expect(normalizeChineseYears('今年是2026年，明年是2027年。')).toBe(
      '今年是二零二六年，明年是二零二七年。',
    );
  });

  it('preserves optional spaces between the digits and 年', () => {
    expect(normalizeChineseYears('2026 年')).toBe('二零二六 年');
  });

  it('handles 年代 and multiple years in one string', () => {
    expect(normalizeChineseYears('1990年代')).toBe('一九九零年代');
    expect(normalizeChineseYears('从2024年到2026年')).toBe('从二零二四年到二零二六年');
  });

  it('leaves non-year numbers and longer digit runs untouched', () => {
    expect(normalizeChineseYears('3.14')).toBe('3.14');
    expect(normalizeChineseYears('12月25日')).toBe('12月25日');
    expect(normalizeChineseYears('12345年')).toBe('12345年');
    expect(normalizeChineseYears('in 2026')).toBe('in 2026');
    expect(normalizeChineseYears('')).toBe('');
  });
});

describe('normalizePolyphoneReadings', () => {
  it('forces the verb 查 to chá in reduplicated and common forms', () => {
    expect(normalizePolyphoneReadings('我查查')).toBe('我茶茶');
    expect(normalizePolyphoneReadings('你查查资料')).toBe('你茶茶资料');
    expect(normalizePolyphoneReadings('查一下')).toBe('茶一下');
    expect(normalizePolyphoneReadings('检查')).toBe('检茶');
    expect(normalizePolyphoneReadings('查询')).toBe('茶询');
  });

  it('forces adjectival 长 to cháng after degree words', () => {
    expect(normalizePolyphoneReadings('这个回答比较长')).toBe('这个回答比较常');
    expect(normalizePolyphoneReadings('很长')).toBe('很常');
    expect(normalizePolyphoneReadings('长度')).toBe('常度');
  });

  it('does not touch zhǎng words (成长/班长/增长/长大/校长/家长/首长)', () => {
    for (const word of ['成长', '班长', '增长', '长大', '校长', '家长', '首长']) {
      expect(normalizePolyphoneReadings(word)).toBe(word);
    }
  });

  it('leaves empty input untouched', () => {
    expect(normalizePolyphoneReadings('')).toBe('');
  });
});

describe('normalizeChineseSpeech', () => {
  it('applies year spelling then polyphone corrections', () => {
    expect(normalizeChineseSpeech('2026年的回答比较长，我查查')).toBe(
      '二零二六年的回答比较常，我茶茶',
    );
  });
});
