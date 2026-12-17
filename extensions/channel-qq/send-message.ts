// ---------------------------------------------------------------------------
// Send messages to QQ via the Bot API v2 REST interface.
//
// QQ Bot API supports native markdown rendering for bot messages (msg_type: 2).
// No HTML conversion is needed — the content is sent as-is with a plain text
// fallback in the `content` field.
//
// REST endpoints:
//   POST /v2/users/{openid}/messages  — private messages
//   POST /v2/groups/{group_openid}/messages  — group messages
// ---------------------------------------------------------------------------

import type { MediaResource, ReplyContent, CardData } from '../../src/channel/types.js';
import type { QQGateway } from './qq-gateway.js';
import type { QQConfig, QQKeyboard } from './qq-types.js';
import { INLINE_MEDIA_REGEX } from './qq-types.js';
import { buildApprovalKeyboard } from './qq-keyboard.js';
import { fixCjkEmphasis } from '../../src/shared/markdown-cjk.js';
import { i18n } from '../../src/i18n/index.js';

// ---------------------------------------------------------------------------
// Public API
// ---------------------------------------------------------------------------

/**
 * Where a QQ message goes, and how it is addressed.
 *
 * `replyToMessageId` is the whole passive/proactive distinction of QQ's Bot API
 * (MyDocs/BOT_FEATURE_PLAN.md §8): with it the send answers inside the 5-minute
 * window the triggering message opened and costs no quota; without it the message
 * is proactive and spends the bot's daily allowance. `msg_seq` must accompany it,
 * or QQ treats a repeated send as a duplicate.
 */
export interface QQTarget {
  openid?: string;
  groupOpenid?: string;
  /** The message this send answers — the passive reply id. */
  replyToMessageId?: string;
}

/**
 * Send a reply to a QQ chat via the REST API.
 *
 * Handles text (split at textLimit, sent as markdown), card-to-text
 * conversion, and media attachments.
 */
export async function sendReply(
  gateway: QQGateway,
  reply: ReplyContent,
  target: QQTarget,
  config: QQConfig,
): Promise<void> {
  // Text content — send as markdown
  if (reply.text) {
    await sendChunkedText(gateway, reply.text, target, config.textLimit);
  }

  // Cards — convert each card to a text representation
  if (reply.cards) {
    for (const card of reply.cards) {
      const cardText = renderCardAsText(card);
      if (cardText) {
        await sendChunkedText(gateway, cardText, target, config.textLimit);
      }
    }
  }

  // Media — send each resource (images, files)
  if (reply.media && reply.media.length > 0) {
    await sendMedia(gateway, reply.media, target);
  }
}

/**
 * Split text around inline media tags (<qqimg>, <qqvoice>, <qqvideo>, <qqfile>),
 * returning an ordered array of text and media items.
 *
 * Example:
 *   "Hello <qqimg>https://example.com/img.png</qqimg> world"
 *   → [{ type: 'text', content: 'Hello ' },
 *      { type: 'image', content: 'https://example.com/img.png' },
 *      { type: 'text', content: ' world' }]
 */
export function parseInlineMediaTags(text: string): Array<{
  type: 'text' | 'image' | 'voice' | 'video' | 'file';
  content: string;
}> {
  const items: Array<{ type: 'text' | 'image' | 'voice' | 'video' | 'file'; content: string }> = [];
  let lastIndex = 0;
  let match: RegExpExecArray | null;

  // Reset regex state
  INLINE_MEDIA_REGEX.lastIndex = 0;

  while ((match = INLINE_MEDIA_REGEX.exec(text)) !== null) {
    // Push any text appearing before this tag
    if (match.index > lastIndex) {
      const before = text.slice(lastIndex, match.index);
      if (before) {
        items.push({ type: 'text', content: before });
      }
    }

    const tag = match[1];
    const url = match[2];
    const mediaType =
      tag === 'qqimg'
        ? 'image'
        : tag === 'qqvoice'
          ? 'voice'
          : tag === 'qqvideo'
            ? 'video'
            : 'file';

    items.push({ type: mediaType, content: url });
    lastIndex = match.index + match[0].length;
  }

  // Remaining text after the last tag
  if (lastIndex < text.length) {
    const remaining = text.slice(lastIndex);
    if (remaining) {
      items.push({ type: 'text', content: remaining });
    }
  }

  return items;
}

/**
 * What one chunked send managed to do.
 *
 * QQ accepts or rejects each message on its own, so a send is not a yes/no
 * answer: a long text can deliver its first chunk and lose the rest to the
 * daily quota. Callers that must know whether anything reached the chat (job
 * results) read these counts instead of guessing from the absence of an error.
 */
export interface SendChunkedTextResult {
  /** Messages the QQ API accepted. */
  sent: number;
  /** Messages it rejected; each one was already reported through `warn`. */
  failed: number;
}

/**
 * Split long text into chunks at `textLimit` and send each chunk
 * as a separate QQ Bot API message with markdown formatting.
 *
 * Inline media tags (<qqimg>, <qqvoice>, <qqvideo>, <qqfile>) are
 * parsed and sent as media messages. When no media tags are present
 * the text is sent as markdown (existing behaviour).
 *
 * Individual chunk/media failures are reported through `warn` and counted in
 * the result. Plain text keeps the old contract of throwing when *every* chunk
 * failed; the media path never throws, it only reports.
 */
export async function sendChunkedText(
  gateway: QQGateway,
  text: string,
  target: QQTarget,
  textLimit: number,
  logger?: { warn: (msg: string, err?: unknown) => void },
): Promise<SendChunkedTextResult> {
  if (!text) return { sent: 0, failed: 0 };

  // Parse inline media tags
  const items = parseInlineMediaTags(text);

  // Fast path: no media tags — send as markdown text (existing behaviour)
  if (items.length === 1 && items[0].type === 'text') {
    const chunks = splitText(text, textLimit);
    let sent = 0;
    let failed = 0;
    for (const chunk of chunks) {
      if (!chunk.trim()) continue;
      try {
        await sendSingleMessage(gateway, chunk, target);
        sent++;
      } catch (err) {
        failed++;
        logger?.warn('QQ sendChunkedText: failed to send chunk', err);
      }
    }
    if (failed > 0 && sent === 0) {
      throw new Error(`QQ sendChunkedText: all ${failed} chunks failed`);
    }
    return { sent, failed };
  }

  // Process items in sequence (text + media interleaved)
  let sent = 0;
  let failed = 0;
  for (const item of items) {
    try {
      if (item.type === 'text') {
        const chunks = splitText(item.content, textLimit);
        for (const chunk of chunks) {
          if (!chunk.trim()) continue;
          await sendSingleMessage(gateway, chunk, target);
          sent++;
        }
      } else {
        await sendSingleMediaMessage(gateway, item.type, item.content, target);
        sent++;
      }
    } catch (err) {
      failed++;
      logger?.warn(`QQ sendChunkedText: failed to send ${item.type} item`, err);
    }
  }
  return { sent, failed };
}

/**
 * Send one job update, treating "nothing got through" as a failure.
 *
 * The bot core queues a final result when its send reports failure, so a
 * proactive message rejected for quota or permission must reject here instead
 * of looking delivered. `sendChunkedText` reports per-message outcomes rather
 * than throwing on partial failure, which is exactly the distinction this
 * wrapper turns into the one answer the core needs.
 */
export async function sendJobUpdateText(
  gateway: QQGateway,
  text: string,
  target: QQTarget,
  textLimit: number,
  logger?: { warn: (msg: string, err?: unknown) => void },
): Promise<void> {
  const { sent, failed } = await sendChunkedText(gateway, text, target, textLimit, logger);
  if (failed > 0 && sent === 0) {
    throw new Error(`QQ job update was not delivered: all ${failed} message(s) failed`);
  }
}

/**
 * Send media resources (image, file) to a QQ chat.
 * Uses the markdown image syntax for image attachments.
 *
 * Note: QQ Bot API requires pre-uploading files via the file upload API
 * before sending as media messages. For simplicity, inline images are
 * sent as markdown image links.
 */
export async function sendMedia(
  gateway: QQGateway,
  media: MediaResource[],
  target: QQTarget,
): Promise<void> {
  for (const resource of media) {
    try {
      if (resource.type === 'image') {
        // Send image as a markdown image in a text message
        const markdownImage = `![${resource.name ?? 'image'}](${resource.url})`;
        await sendSingleMessage(gateway, markdownImage, target);
      } else {
        // For files, send a text message with the URL
        const fileText = resource.name ? `[${resource.name}](${resource.url})` : resource.url;
        await sendSingleMessage(gateway, fileText, target);
      }
    } catch {
      // Skip failed media item
    }
  }
}

// ---------------------------------------------------------------------------
// Keyboard Messages
// ---------------------------------------------------------------------------

/**
 * Send a Markdown message with interactive keyboard buttons.
 */
export async function sendKeyboardMessage(
  gateway: QQGateway,
  params: {
    markdown: string;
    keyboard: QQKeyboard;
    target: { openid?: string; groupOpenid?: string };
    replyToMessageId?: string;
    logger?: { error: (...args: any[]) => void };
  },
): Promise<string> {
  const { markdown, keyboard, target, replyToMessageId } = params;
  // Always include msg_seq to prevent QQ's duplicate-message rejection
  const body: Record<string, unknown> = {
    content: stripMarkdown(markdown),
    msg_type: 2,
    msg_seq: nextMsgSeq(),
    markdown: { content: fixCjkEmphasis(markdown) },
    keyboard,
  };
  if (replyToMessageId) {
    body.msg_id = replyToMessageId;
  }
  try {
    if (target.groupOpenid) {
      const resp = await gateway.sendRestApi(
        'POST',
        `/v2/groups/${target.groupOpenid}/messages`,
        body,
      );
      return resp?.id ?? '';
    }
    if (target.openid) {
      const resp = await gateway.sendRestApi('POST', `/v2/users/${target.openid}/messages`, body);
      return resp?.id ?? '';
    }
    throw new Error('QQ send target must specify either openid or groupOpenid');
  } catch (err) {
    params.logger?.error('[QQ sendKeyboardMessage failed]', (err as Error)?.message ?? String(err));
    throw err;
  }
}

/**
 * Create a channelApprovalSender for QQ, capturing the trigger message ID
 * so approval messages stay within the passive reply window.
 */
export function createQQApprovalSender(params: {
  gateway: QQGateway;
  target: { openid?: string; groupOpenid?: string };
  triggerMessageId: string;
  logger?: { error: (...args: any[]) => void };
}) {
  const { gateway, target, triggerMessageId } = params;

  return {
    async sendApprovalMessage(
      _chatId: string,
      requestId: string,
      command: string,
      risk: 'low' | 'medium' | 'high',
      reason?: string,
    ): Promise<string> {
      const markdown = buildApprovalMarkdown(command, risk, reason);
      const keyboard = buildApprovalKeyboard(requestId, {
        approveOnce: i18n.t('qq-approval:button.approveOnce'),
        approveSession: i18n.t('qq-approval:button.approveSession'),
        alwaysAllow: i18n.t('qq-approval:button.alwaysAllow'),
        denyOnce: i18n.t('qq-approval:button.denyOnce'),
      });
      try {
        return await sendKeyboardMessage(gateway, {
          markdown,
          keyboard,
          target,
          replyToMessageId: triggerMessageId,
        });
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        params.logger?.error('[QQ sendApprovalMessage failed]', msg);
        throw err;
      }
    },

    /**
     * Update the approval message after a decision.
     *
     * QQ does not support editing sent messages, so we send a short
     * follow-up message with the result. The original keyboard message
     * stays visible but its buttons become no-ops (re-clicking a resolved
     * approval is silently ignored).
     */
    async updateApprovalResult(
      _chatId: string,
      _messageId: string,
      decision: string,
      command: string,
    ): Promise<void> {
      const isApproved = decision.startsWith('approve');
      const key = isApproved ? 'result.approved' : 'result.rejected';
      const truncated = command.length > 100 ? command.slice(0, 100) + '...' : command;
      const resultText = i18n.t(`qq-approval:${key}`, { command: truncated });
      const emoji = isApproved ? '✅' : '❌';
      try {
        await sendSingleMessage(gateway, `${emoji} ${resultText}`, target);
      } catch (err) {
        params.logger?.error(
          '[QQ updateApprovalResult failed]',
          (err as Error)?.message ?? String(err),
        );
      }
    },
  };
}

function getApprovalTitleKey(command: string): string {
  return command.startsWith('computer_use ')
    ? 'qq-approval:card.computerUseApproval'
    : 'qq-approval:card.shellCommandApproval';
}

function buildApprovalMarkdown(
  command: string,
  risk: 'low' | 'medium' | 'high',
  reason?: string,
): string {
  const riskLabel = i18n.t(`qq-approval:risk${risk.charAt(0).toUpperCase()}${risk.slice(1)}`);
  const title = i18n.t(getApprovalTitleKey(command));
  const truncated = command.length > 100 ? command.slice(0, 100) + '...' : command;
  let md = `**${title}**\n\n\`${truncated}\`\n\n${i18n.t('qq-approval:field.risk')}: **${riskLabel}**`;
  if (reason) md += `\n${i18n.t('qq-approval:field.reason')}: ${reason}`;
  return md;
}

// ---------------------------------------------------------------------------
// Internal helpers
// ---------------------------------------------------------------------------

/**
 * Send a single message via the QQ Bot API REST endpoint.
 *
 * Uses markdown format (msg_type: 2) with a plain text fallback
 * in the `content` field for clients that do not support markdown.
 */
async function sendSingleMessage(
  gateway: QQGateway,
  text: string,
  target: QQTarget,
): Promise<void> {
  if (target.groupOpenid) {
    const body: Record<string, unknown> = {
      content: stripMarkdown(text),
      msg_type: 2,
      // QQ renders the markdown client-side, so CJK-quoted emphasis
      // (`**“甲”**还是…`) needs the same rescue the WebUI does.
      markdown: { content: fixCjkEmphasis(text) },
      msg_seq: nextMsgSeq(),
      ...passiveFields(target),
    };
    await gateway.sendRestApi('POST', `/v2/groups/${target.groupOpenid}/messages`, body);
  } else if (target.openid) {
    const body: Record<string, unknown> = {
      content: stripMarkdown(text),
      msg_type: 2,
      markdown: { content: fixCjkEmphasis(text) },
      ...passiveFields(target),
    };
    await gateway.sendRestApi('POST', `/v2/users/${target.openid}/messages`, body);
  } else {
    throw new Error('QQ send target must specify either openid or groupOpenid');
  }
}

/**
 * The passive-reply fields for a send: `msg_id` plus the `msg_seq` QQ requires
 * alongside it. Empty for a proactive message, which is addressed by chat id
 * alone.
 */
function passiveFields(target: QQTarget): Record<string, unknown> {
  if (!target.replyToMessageId) return {};
  return { msg_id: target.replyToMessageId, msg_seq: nextMsgSeq() };
}

/**
 * Send a single media item (image / voice / video / file) as a markdown
 * representation via the QQ Bot API.
 *
 * The QQ Bot API v2 requires pre-uploaded file_info for native media
 * messages (msg_type: 7). For simplicity, inline media URLs are sent as
 * markdown links / images so they render inline in supported clients.
 */
async function sendSingleMediaMessage(
  gateway: QQGateway,
  mediaType: 'image' | 'voice' | 'video' | 'file',
  url: string,
  target: QQTarget,
): Promise<void> {
  let text: string;
  switch (mediaType) {
    case 'image':
      text = `![image](${url})`;
      break;
    case 'voice':
      text = `[Voice](${url})`;
      break;
    case 'video':
      text = `[Video](${url})`;
      break;
    case 'file':
      text = `[File](${url})`;
      break;
  }
  await sendSingleMessage(gateway, text, target);
}

// ---------------------------------------------------------------------------
// Text Splitting
// ---------------------------------------------------------------------------

/**
 * Split text into chunks no longer than `limit` characters.
 *
 * Prefers splitting at paragraph breaks, line breaks, or spaces near
 * the limit boundary to produce more natural chunk boundaries.
 */
export function splitText(text: string, limit: number): string[] {
  if (text.length <= limit) {
    return [text];
  }

  const chunks: string[] = [];
  let remaining = text;

  while (remaining.length > limit) {
    let splitAt = limit;

    // Prefer splitting at natural boundaries near the limit (last 20%)
    const searchStart = Math.floor(limit * 0.8);
    const paraBreak = remaining.lastIndexOf('\n\n', limit);
    const lineBreak = remaining.lastIndexOf('\n', limit);
    const space = remaining.lastIndexOf(' ', limit);

    if (paraBreak > searchStart) {
      splitAt = paraBreak;
    } else if (lineBreak > searchStart) {
      splitAt = lineBreak;
    } else if (space > searchStart) {
      splitAt = space;
    }

    chunks.push(remaining.slice(0, splitAt));
    remaining = remaining.slice(splitAt).trimStart();
  }

  // Final chunk (fits within limit)
  if (remaining.length > 0) {
    chunks.push(remaining);
  }

  return chunks.length > 0 ? chunks : [text];
}

// ---------------------------------------------------------------------------
// Markdown → Plain Text (for fallback content field)
// ---------------------------------------------------------------------------

/**
 * Strip common Markdown formatting so the text can serve as a plain-text
 * fallback when the client does not support markdown rendering.
 */
export function stripMarkdown(text: string): string {
  return (
    text
      // Remove bold markers **text**
      .replace(/\*\*(.+?)\*\*/g, '$1')
      // Remove italic markers *text* (non-greedy, avoiding double-asterisk overlap)
      .replace(/(?<!\*)\*(?!\*)(.+?)(?<!\*)\*(?!\*)/g, '$1')
      // Remove inline code backticks
      .replace(/`([^`]+)`/g, '$1')
      // Remove fenced code block markers (keep the content)
      .replace(/```(\w*)\n?/g, '')
      .replace(/```/g, '')
      // Convert links [text](url) -> text (url)
      .replace(/\[([^\]]+)\]\(([^)]+)\)/g, '$1 ($2)')
      // Remove heading markers
      .replace(/^#{1,6}\s+/gm, '')
      // Remove horizontal rules
      .replace(/^---+$/gm, '')
      // Remove strikethrough
      .replace(/~~(.+?)~~/g, '$1')
      // Reduce multiple blank lines to at most two
      .replace(/\n{3,}/g, '\n\n')
      .trim()
  );
}

// ---------------------------------------------------------------------------
// Message Sequence Counter (for group messages)
// ---------------------------------------------------------------------------

let msgSeq = 0;

/** Get the next monotonically increasing message sequence number. */
function nextMsgSeq(): number {
  return ++msgSeq;
}

// ---------------------------------------------------------------------------
// Card-to-Text Conversion
// ---------------------------------------------------------------------------

/**
 * Convert a Feishu CardData structure to a plain text representation
 * suitable for sending over QQ.
 */
function renderCardAsText(card: CardData): string {
  const parts: string[] = [];

  if (card.header) {
    const title = extractCardContent(card.header);
    if (title) parts.push(title);
  }

  if (card.body) {
    const bodyText = extractCardContent(card.body);
    if (bodyText) parts.push(bodyText);
  }

  if (card.elements) {
    for (const el of card.elements) {
      const text = extractCardContent(el);
      if (text) parts.push(text);
    }
  }

  return parts.join('\n') || '';
}

/**
 * Walk a CardKit 2.0 object tree and return the first text content found.
 */
function extractCardContent(obj: unknown): string | undefined {
  if (!obj || typeof obj !== 'object') return undefined;
  const o = obj as Record<string, unknown>;

  if (typeof o.content === 'string' && o.content.length > 0) {
    return o.content;
  }
  if (typeof o.text === 'string' && o.text.length > 0) {
    return o.text;
  }

  for (const key of ['title', 'text', 'fields', 'elements', 'columns', 'column']) {
    const val = o[key];
    if (Array.isArray(val)) {
      for (const item of val) {
        const result = extractCardContent(item);
        if (result) return result;
      }
    } else if (val && typeof val === 'object') {
      const result = extractCardContent(val);
      if (result) return result;
    }
  }

  return undefined;
}
