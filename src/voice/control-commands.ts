/**
 * Whole-utterance voice commands for call controls.
 *
 * These are intentionally strict: only a complete transcript made of the
 * command (optionally with polite filler words) matches, so normal speech
 * such as "取消订单" or "停车场在哪" never toggles mute or hangs up the call.
 * Punctuation and whitespace are ignored (ASR output often adds them).
 */
export type VoiceControlIntent = 'mute' | 'unmute' | 'exit';

function normalizeCommandText(text: string): string {
  return text
    .normalize('NFKC')
    .toLowerCase()
    .replace(/[\s\p{P}\p{S}]+/gu, '');
}

const MUTE_PATTERNS: readonly RegExp[] = [
  /^(?:请|麻烦|帮我|给我|把|将|我要|我想)*(?:你的)?(?:麦克风|话筒|声音|语音)?(?:设为|设置成|设置|调成)?静音(?:一下|吧|了|啊|呀|谢谢|好吗)*$/,
  /^(?:请|麻烦|帮我|给我|把|将)*(?:关闭|关掉|关上|关一下|暂停)(?:你的)?(?:麦克风|话筒|麦克风声音|声音)(?:一下|吧|了|啊|呀|谢谢|好吗)*$/,
  /^(?:请|麻烦|帮我|给我|把|将)*(?:你的)?(?:麦克风|话筒)(?:关闭|关掉|关上|静音)(?:一下|吧|了|啊|呀|谢谢|好吗)*$/,
  /^(?:请|麻烦)?(?:mute)(?:yourself|yourmic|yourmicrophone|mic|microphone|voice)?(?:please)?$/,
  /^(?:please)?(?:turnoff|disable)(?:your|the)?(?:mic|microphone)(?:please)?$/,
];

const UNMUTE_PATTERNS: readonly RegExp[] = [
  /^(?:请|麻烦|帮我|给我|把|将)?(?:取消|解除|关闭)静音(?:模式)?(?:一下|吧|了|啊|呀|谢谢|好吗)*$/,
  /^(?:请|麻烦|帮我|给我|把|将)?(?:麦克风|话筒)(?:取消静音|解除静音|打开关闭静音|恢复)(?:一下|吧|了|啊|呀|谢谢|好吗)*$/,
  /^(?:请|麻烦|帮我|给我|把|将)*(?:打开|开启|恢复|启用)(?:你的)?(?:麦克风|话筒|声音|语音)(?:一下|吧|了|啊|呀|谢谢|好吗)*$/,
  /^(?:请|麻烦)?(?:unmute)(?:yourself|yourmic|yourmicrophone|mic|microphone|voice)?(?:please)?$/,
  /^(?:please)?(?:turnon|enable)(?:your|the)?(?:mic|microphone)(?:please)?$/,
];

// Polite/leading particles that ASR commonly prefixes to a spoken command
// ("好，退下吧", "那你先退下吧", "你可以退下了").
const EXIT_LEAD =
  '(?:好的?|好嘞|好吧|好了|行吧?|嗯|那|那就|请|麻烦|帮我|给我|你|先|快|赶紧|可以|能不能)*';
// Exit verbs; `退(下|一下|下去)` tolerates the common ASR homophone/paraphrase
// "退一下吧" for "退下吧".
const EXIT_VERB =
  '(?:退出(?:语音)?通话|退出语音|退出对话|退出聊天|退出|结束(?:语音)?通话|结束语音|结束对话|结束语音通话|挂断(?:电话|通话)?|关闭(?:语音)?通话|关闭语音|关掉(?:语音)?通话|关掉语音|退(?:下|一下|下去))';
const EXIT_TAIL = '(?:一下|吧|了|啊|呀|谢谢|好吗|啦|哦|嘛)*';

const EXIT_PATTERNS: readonly RegExp[] = [
  new RegExp(`^${EXIT_LEAD}${EXIT_VERB}${EXIT_TAIL}$`),
  /^(?:please)?(?:hangup|hangupnow|hangupcall|endcall|endthecall|endvoicecall|exit|exitcall|exitvoicecall|leavecall|leavevoicecall|quit|quitcall|quitvoicecall|disconnect)(?:please)?$/,
  /^(?:please)?(?:hangup|end|exit|leave|quit|disconnect)(?:the)?(?:voice|phone)?call(?:please)?$/,
];

/** Classify a complete ASR transcript as a call-control command, if any. */
export function classifyVoiceControlIntent(text: string): VoiceControlIntent | null {
  if (typeof text !== 'string' || !text.trim()) return null;
  const normalized = normalizeCommandText(text);
  if (!normalized) return null;
  if (UNMUTE_PATTERNS.some((pattern) => pattern.test(normalized))) return 'unmute';
  if (MUTE_PATTERNS.some((pattern) => pattern.test(normalized))) return 'mute';
  if (EXIT_PATTERNS.some((pattern) => pattern.test(normalized))) return 'exit';
  return null;
}
