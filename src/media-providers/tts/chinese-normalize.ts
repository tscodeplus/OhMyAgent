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

// ---------------------------------------------------------------------------
// Polyphone / misreading workarounds for the on-device MeloTTS frontend.
//
// sherpa-onnx MeloTTS zh_en gets a few high-frequency polyphones wrong:
//   - the verb 查 ("查查", "检查", "查询") is chá but the frontend defaults to
//     the rare surname reading zhā;
//   - adjectival 长 after a degree word ("比较长", "很长") is cháng but is read
//     zhǎng (the 成长 / 班长 reading).
// The sidecar accepts raw text only (no pinyin/SSML), so force the intended
// reading by substituting an unambiguous homophone character in the TTS
// request body. This is TTS-input-only: captions/screen text come from the
// policy events and never see these substitutions. Every replacement keeps
// the spoken syllable identical.
// ---------------------------------------------------------------------------

// Degree words that can directly precede an adjectival 长 (cháng). Multi-char
// alternatives are listed before their single-char suffix so the longest match
// wins. Deliberately excludes the characters that precede the zhǎng words
// (成/增/班/校/家/首/生/所/厂/院/部...), so 成长/增长/班长/校长/家长/长大 stay untouched.
const CHANG_DEGREE_WORDS =
  '越来越|比较|非常|特别|相当|有些|有点|这么|那么|很|太|最|较|好|真|挺|略|稍|过|还|更|越|多';

// Ordered phrase rules. Reduplicated / multi-char / particle forms first so a
// shorter rule cannot partially consume a longer one. For 查 compounds where
// the neighboring character is itself polyphonic and word-recognition loss
// could introduce a new error (e.g. 调查's 调 diào/tiáo), we intentionally do
// NOT substitute; the safe, high-frequency verb forms are covered.
const POLYPHONE_RULES: ReadonlyArray<readonly [RegExp, string]> = [
  // 查 chá (verb) -> 茶 (unambiguous chá).
  [/查一查/g, '茶一茶'],
  [/查查/g, '茶茶'],
  [/查一下/g, '茶一下'],
  [/查不到/g, '茶不到'],
  [/查下/g, '茶下'],
  [/查了/g, '茶了'],
  [/查过/g, '茶过'],
  [/查到/g, '茶到'],
  [/查询/g, '茶询'],
  [/查找/g, '茶找'],
  [/查阅/g, '茶阅'],
  [/查证/g, '茶证'],
  [/检查/g, '检茶'],
  [/排查/g, '排茶'],
  [/搜查/g, '搜茶'],
  // 长 cháng after a degree word -> 常 (unambiguous cháng). $1 = degree word.
  [new RegExp(`(${CHANG_DEGREE_WORDS})长`, 'g'), '$1常'],
  [/长度/g, '常度'],
  [/长短/g, '常短'],
];

/**
 * Correct known MeloTTS polyphone misreadings in TTS-bound text. Returns the
 * input unchanged when it is empty. Applied only by the local TTS adapter.
 */
export function normalizePolyphoneReadings(input: string): string {
  if (!input) return input;
  let out = input;
  for (const [pattern, replacement] of POLYPHONE_RULES) {
    out = out.replace(pattern, replacement);
  }
  return out;
}

/**
 * Full local-frontend speech normalization: calendar years spelled digit by
 * digit, then known polyphone corrections. Used on the local TTS request body.
 */
export function normalizeChineseSpeech(input: string): string {
  if (!input) return input;
  return normalizePolyphoneReadings(normalizeChineseYears(input));
}
