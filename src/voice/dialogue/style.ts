/**
 * Speaking-style presets for the foreground dialogue layer.
 *
 * `voice.dialogue.style` is a fixed enum shared by the spoken digest writer,
 * semantic narrator and status answers. Each prompt maps the preset to one
 * stable system-prompt line, so prompt-prefix caches stay warm while the
 * configured style is unchanged.
 */

import { DIALOGUE_STYLES, type DialogueStyle } from '../config.js';

const STYLE_GUIDANCE: Record<DialogueStyle, string> = {
  conversational:
    'Speak like a natural everyday conversation: relaxed, friendly, mildly colloquial.',
  concise: 'Keep it very brief and direct: short sentences, minimal detail, no filler words.',
  warm: 'Use a warm, gentle and reassuring tone: softer wording, still concise.',
  formal: 'Use a polished, formal and professional register: no slang, casual particles or jokes.',
};

export function isDialogueStyle(value: unknown): value is DialogueStyle {
  return typeof value === 'string' && (DIALOGUE_STYLES as readonly string[]).includes(value);
}

export function resolveDialogueStyle(value: unknown): DialogueStyle {
  return isDialogueStyle(value) ? value : 'conversational';
}

/** Stable system-prompt line for a style preset (defaults to conversational). */
export function dialogueStyleGuidance(value: unknown): string {
  const style = resolveDialogueStyle(value);
  return (
    `Speaking style "${style}": ${STYLE_GUIDANCE[style]} ` +
    'Follow this tone unless a rule above requires otherwise.'
  );
}
