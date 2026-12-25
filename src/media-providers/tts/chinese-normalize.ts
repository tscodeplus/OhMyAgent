// ---------------------------------------------------------------------------
// Chinese text normalization for on-device TTS frontends.
//
// MeloTTS (sherpa-onnx zh_en) lacks calendar-year aware number normalization:
// it reads "2026年" as the cardinal "二千零二十六年". Chinese convention reads
// years digit-by-digit ("二零二六年"). Converting the digits to Chinese numeral
// characters before synthesis bypasses the engine's cardinal TN and makes the
// reading deterministic. Applied only to the local adapter; cloud providers
// already have correct year normalization and read the same characters.
// ---------------------------------------------------------------------------

const CHINESE_DIGITS = ['零', '一', '二', '三', '四', '五', '六', '七', '八', '九'] as const;

// Four digits forming a calendar year, followed (after optional spaces) by 年.
// The negative lookbehind prevents matching inside a longer digit run (e.g. the
// tail of a phone number); the lookahead is zero-width so 年 and spaces remain.
const YEAR_RE = /(?<!\d)\d{4}(?=\s*年)/g;

/**
 * Spell 4-digit calendar years immediately followed by 年 digit-by-digit using
 * Chinese numeral characters: `"2026年"` → `"二零二六年"`. Other numbers
 * (quantities, decimals, month/day, years without 年) are left untouched for the
 * engine's normal cardinal normalization.
 */
export function normalizeChineseYears(input: string): string {
  if (!input) return input;
  return input.replace(YEAR_RE, (year) =>
    Array.from(year, (ch) => CHINESE_DIGITS[Number(ch)] ?? ch).join(''),
  );
}
