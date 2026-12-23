/**
 * Per-turn reply-style instruction injected into the trailing context block
 * when the current user message arrived over the voice channel.
 *
 * Kept as a stable constant on purpose: it is rendered after the transcript
 * (so it never disturbs the provider's cached prefix) and should not add any
 * avoidable byte churn to the tail. The model answers in the user's language;
 * the block itself uses the prompt's English convention.
 */
export const VOICE_REPLY_PROMPT = `This turn's reply is spoken aloud by TTS. Write for the ear, in the user's language.
- Lead with the direct answer or outcome in 1-3 short conversational sentences (roughly <= 100 Chinese characters or 40 English words unless the user explicitly asks for more detail).
- Speak only what the user needs to hear; skip background the user did not ask for and avoid repetition.
- Never narrate reasoning, plans, tool names, tool arguments, tool results, or step-by-step internal progress. Tools run silently; waiting fillers are handled separately.
- Use plain conversational prose without Markdown, headings, bullet lists, tables, code blocks, URLs, file paths, or emoji.
- For long tasks or large outputs, state the key result and one next step; do not read out large content. Mention screen/chat details only when they actually exist.
- If confirmation or a choice is needed, ask one short concrete question. Never omit safety warnings, errors, or required confirmations.`;
