/**
 * Group gate: this deployment answers private chats only (§18).
 *
 * Group support is deliberately absent, but silence in a group where the bot
 * was mentioned reads as a broken bot. So a group message gets exactly one
 * polite refusal per group per hour, and nothing else is answered there.
 *
 * The throttle is in memory: a restart forgets it, which at worst costs one
 * extra refusal per group after a restart. Persisting it would mean a table for
 * a courtesy line, and the design explicitly parks group support for later.
 *
 * `chatType` is the channel's own vocabulary (`p2p`, `private`, `c2c`, `group`,
 * `supergroup`…), so the helper normalises it instead of asking every channel to
 * translate first.
 */

import { i18n } from '../i18n/index.js';

/** One refusal per group per hour. */
export const GROUP_REFUSAL_THROTTLE_MS = 60 * 60_000;

/** Chat-type values that mean a one-to-one conversation. */
const PRIVATE_CHAT_TYPES = new Set(['p2p', 'private', 'c2c', 'direct', 'single', 'user']);

/**
 * Is this a private chat?
 *
 * An unknown/absent type counts as private: the alternative would silently stop
 * answering a channel that simply does not report one, which is worse than
 * answering a group once without the refusal.
 */
export function isPrivateChatType(chatType?: string | null): boolean {
  if (!chatType) return true;
  return PRIVATE_CHAT_TYPES.has(chatType.toLowerCase());
}

export interface GroupGateOptions {
  throttleMs?: number;
  /** Test seam; defaults to `Date.now()`. */
  now?: () => number;
  /** Locale lookup seam; defaults to the shared i18n instance. */
  refusalText?: () => string;
}

export class GroupGate {
  private readonly throttleMs: number;
  private readonly now: () => number;
  private readonly refusalText: () => string;
  /** `${channel}:${chatId}` → epoch ms of the last refusal sent. */
  private readonly lastRefusal = new Map<string, number>();

  constructor(options: GroupGateOptions = {}) {
    this.throttleMs = options.throttleMs ?? GROUP_REFUSAL_THROTTLE_MS;
    this.now = options.now ?? Date.now;
    this.refusalText = options.refusalText ?? (() => i18n.t('bots:group.refused'));
  }

  /**
   * The refusal to send for this group message, or `undefined` when the message
   * is private or this group was already refused within the throttle window.
   *
   * One call both decides and records: a caller that sends the returned text
   * cannot accidentally bypass the throttle by asking twice.
   */
  takeRefusal(input: {
    channel: string;
    chatId: string;
    chatType?: string | null;
  }): string | undefined {
    if (isPrivateChatType(input.chatType)) return undefined;
    const key = `${input.channel}:${input.chatId}`;
    const now = this.now();
    const last = this.lastRefusal.get(key);
    if (last !== undefined && now - last < this.throttleMs) return undefined;
    this.lastRefusal.set(key, now);
    return this.refusalText();
  }

  /** Test/ops seam: forget every throttle entry. */
  reset(): void {
    this.lastRefusal.clear();
  }
}
