import type { InboxChannel, InboxSessionSummary } from '../../types/inbox';

/** Base channel types this build knows how to label, in sidebar display order. */
const KNOWN_CHANNELS = ['feishu', 'telegram', 'wechat', 'qq', 'webui', 'cron'] as const;
type KnownChannel = (typeof KNOWN_CHANNELS)[number] | 'unknown';

/** Fixed order for the sidebar groups (`unknown` last) — stable across refreshes. */
const INBOX_CHANNEL_ORDER: KnownChannel[] = [...KNOWN_CHANNELS, 'unknown'];

/** Base channel type of a raw channel key (`telegram:<id>` → `telegram`). */
export function inboxChannelBase(channel: string): string {
  const idx = channel.indexOf(':');
  return idx === -1 ? channel : channel.slice(0, idx);
}

/** Narrow the raw `channel` string from the API to a label-able base channel. */
export function normalizeInboxChannel(channel: string): KnownChannel {
  const base = inboxChannelBase(channel);
  return (KNOWN_CHANNELS as readonly string[]).includes(base) ? (base as KnownChannel) : 'unknown';
}

/** i18n key of the channel's display name. */
export const INBOX_CHANNEL_LABEL_KEY: Record<KnownChannel, string> = {
  feishu: 'inbox.channels.feishu',
  telegram: 'inbox.channels.telegram',
  wechat: 'inbox.channels.wechat',
  qq: 'inbox.channels.qq',
  webui: 'inbox.channels.webui',
  cron: 'inbox.channels.cron',
  unknown: 'inbox.channels.unknown',
};

/**
 * Label for a channel group or badge.
 *
 * "小书 · 飞书" once the channel has a configured bot name, the plain channel
 * name otherwise. `channel` may be an account-scoped raw key; the label always
 * names the base channel type.
 */
export function channelLabel(
  t: (key: string) => string,
  channel: string,
  botName?: string,
): string {
  const base = normalizeInboxChannel(channel);
  const plain = t(INBOX_CHANNEL_LABEL_KEY[base]);
  return botName ? `${botName} · ${plain}` : plain;
}

/** Badge palette for the read-only transcript header. */
export const INBOX_CHANNEL_BADGE_CLASS: Record<KnownChannel, string> = {
  feishu: 'bg-blue-50 text-blue-700 dark:bg-blue-950/50 dark:text-blue-300',
  telegram: 'bg-sky-50 text-sky-700 dark:bg-sky-950/50 dark:text-sky-300',
  wechat: 'bg-green-50 text-green-700 dark:bg-green-950/50 dark:text-green-300',
  qq: 'bg-indigo-50 text-indigo-700 dark:bg-indigo-950/50 dark:text-indigo-300',
  webui: 'bg-neutral-100 text-neutral-700 dark:bg-neutral-800 dark:text-neutral-300',
  cron: 'bg-amber-50 text-amber-700 dark:bg-amber-950/50 dark:text-amber-300',
  unknown: 'bg-neutral-100 text-neutral-600 dark:bg-neutral-800 dark:text-neutral-400',
};

export interface InboxGroup {
  /** Raw channel key — account-scoped keys stay separate groups. */
  channel: InboxChannel;
  items: InboxSessionSummary[];
}

/**
 * Groups inbox rows per raw channel key. A group only exists when it has
 * items, rows inside a group are newest first, and groups keep a fixed channel
 * order (then account key) so the sidebar does not reshuffle when the server
 * re-sorts or a channel goes empty.
 */
export function groupInboxItems(items: InboxSessionSummary[]): InboxGroup[] {
  const byChannel = new Map<string, InboxSessionSummary[]>();
  for (const item of items) {
    const channel = item.channel || 'unknown';
    const bucket = byChannel.get(channel);
    if (bucket) bucket.push(item);
    else byChannel.set(channel, [item]);
  }

  const orderOf = (channel: string): number => {
    const base = normalizeInboxChannel(channel);
    const idx = INBOX_CHANNEL_ORDER.indexOf(base);
    return idx === -1 ? INBOX_CHANNEL_ORDER.length : idx;
  };

  const groups: InboxGroup[] = [];
  const keys = [...byChannel.keys()].sort((a, b) => orderOf(a) - orderOf(b) || a.localeCompare(b));
  for (const channel of keys) {
    const bucket = byChannel.get(channel)!;
    bucket.sort((a, b) => b.updated_at - a.updated_at);
    groups.push({ channel, items: bucket });
  }
  return groups;
}

/** Row label: title, falling back to the last message preview, then the chat id. */
export function inboxItemLabel(item: InboxSessionSummary, emptyLabel?: string): string {
  return (
    item.title ||
    item.preview ||
    (item.message_count === 0 ? emptyLabel : undefined) ||
    item.external_chat_id ||
    item.id
  );
}

/**
 * Message timestamps are epoch ms in SQLite but may still be legacy TEXT;
 * the inbox paging cursor is always epoch ms.
 */
export function toInboxCursor(timestamp: number | string): number {
  if (typeof timestamp === 'number') return timestamp;
  const numeric = Number(timestamp);
  if (Number.isFinite(numeric)) return numeric;
  return new Date(timestamp).getTime();
}
