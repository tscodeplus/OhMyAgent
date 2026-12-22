import type { Message } from './session';

/**
 * Channels the inbox groups sessions by. The value is the raw server channel
 * key: a legacy channel type (`telegram`) or an account-scoped key
 * (`telegram:<accountId>`). `normalizeInboxChannel()` maps it to a known base
 * type for icons/labels, while grouping keeps the full key so each bot account
 * gets its own sidebar group.
 */
export type InboxChannel = string;

/** One row of `GET /api/inbox`. */
export interface InboxSessionSummary {
  id: string;
  /** Raw server value (`telegram:<id>` for a named account). */
  channel: string;
  external_chat_id: string | null;
  title: string | null;
  /** Epoch ms; the list is ordered by this, newest first. */
  updated_at: number;
  message_count: number;
  preview: string | null;
}

/** Per-channel item counts returned alongside the page of inbox rows. */
export interface InboxChannelCount {
  channel: string;
  count: number;
  /**
   * The channel bot's own display name ("小书" for Feishu), when that channel has
   * one configured. Groups read "小书 · 飞书" so multiple bots in one inbox stay
   * distinguishable.
   */
  bot_name?: string;
}

export interface InboxPage {
  items: InboxSessionSummary[];
  hasMore: boolean;
  channels: InboxChannelCount[];
}

/**
 * `GET /api/inbox/:id/messages` — session header plus one page of the
 * transcript. `messages` uses the same shape as the project-session detail
 * endpoint, so the chat renderer can consume it unchanged.
 */
export interface InboxSessionDetail {
  id: string;
  channel: string;
  /** Bot display name for this channel, when configured. */
  bot_name?: string;
  external_chat_id: string | null;
  title: string | null;
  created_at: number;
  updated_at: number;
  messages: Message[];
  hasMore: boolean;
}

/** Query for `GET /api/inbox`. `before` is an epoch-ms cursor (exclusive). */
export interface InboxQuery {
  /** Base channel type; matches every account of that channel. */
  channel?: InboxChannel;
  /** 1..200 */
  limit?: number;
  before?: number;
  /** Id of the `before` row — completes the cursor into `(updated_at, id)`. */
  beforeId?: string;
}

/** Query for `GET /api/inbox/:id/messages`. `before` is an epoch-ms cursor. */
export interface InboxMessagesQuery {
  limit?: number;
  before?: number;
  /** Id of the `before` message — completes the cursor into `(created_at, id)`. */
  beforeId?: string;
}
