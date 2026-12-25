import { describe, expect, it } from 'vitest';
import { normalizeChineseYears } from '../../src/media-providers/tts/chinese-normalize.js';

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
