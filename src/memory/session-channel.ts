/**
 * Session channel classification.
 *
 * A session row records `chat_id` (the transport-level conversation handle)
 * and, since v9, a `channel` column. Rows written before v9 have no channel,
 * and the IM inbox groups them by channel — so the channel must be derivable
 * from the identifiers those rows do carry.
 */

export type SessionChannel =
  | 'webui'
  | 'feishu'
  | 'telegram'
  | 'wechat'
  | 'qq'
  | 'cron'
  | 'unknown'
  // Account-scoped channel keys: `<type>:<accountId>` (see channel-accounts.ts).
  | `feishu:${string}`
  | `telegram:${string}`
  | `wechat:${string}`
  | `qq:${string}`;

/** Base channel type of a channel key (composite keys keep their account suffix after `:`). */
export function sessionChannelBase(channel: string): SessionChannel {
  const idx = channel.indexOf(':');
  const base = idx === -1 ? channel : channel.slice(0, idx);
  return (INBOX_CHANNELS as string[]).includes(base) ? (base as SessionChannel) : 'unknown';
}

/**
 * Channels in inbox display order: IM transports first (the inbox exists for
 * them), then the WebUI/cron sessions, then anything unrecognised.
 */
export const INBOX_CHANNELS: readonly SessionChannel[] = [
  'feishu',
  'telegram',
  'wechat',
  'qq',
  'webui',
  'cron',
  'unknown',
];

export function isInboxChannel(value: string): value is SessionChannel {
  if ((INBOX_CHANNELS as readonly string[]).includes(value)) return true;
  // Account-scoped keys (`telegram:<id>`) are inbox channels too; the base must
  // be a known channel.
  if (!value.includes(':')) return false;
  const base = sessionChannelBase(value);
  return base !== 'unknown' && (INBOX_CHANNELS as readonly string[]).includes(base);
}

/** Feishu session ids are the raw chat_id (`oc_…`) or `chatId:threadId`. */
const FEISHU_ID_PREFIX = /^(oc_|ou_|on_|om_|cli_)/;

/**
 * Derive the channel for a session.
 *
 * `chatId` is checked first because a WebUI session's id is a bare uuid while
 * its chat_id carries the marker (`webui:<projectId>`). IM transports use the
 * chat handle itself as the session id, so their prefixes are matched on `id`.
 */
export function inferChannel(sessionId: string, chatId?: string | null): SessionChannel {
  if (chatId && chatId.startsWith('webui:')) return 'webui';

  if (sessionId.startsWith('webui:')) return 'webui';

  // Account-scoped slots: `<type>:<accountId>:<handle...>`. A legacy slot has
  // only `<type>:<handle>`, so the presence of a second colon identifies the
  // account segment. QQ's legacy slot is `qq:c2c:<id>` / `qq:group:<id>` —
  // `c2c` and `group` are reserved and never account ids.
  if (sessionId.startsWith('telegram:')) {
    const rest = sessionId.slice('telegram:'.length);
    const idx = rest.indexOf(':');
    return (idx > 0 ? `telegram:${rest.slice(0, idx)}` : 'telegram') as SessionChannel;
  }
  if (sessionId.startsWith('wechat:')) {
    const rest = sessionId.slice('wechat:'.length);
    const idx = rest.indexOf(':');
    return (idx > 0 ? `wechat:${rest.slice(0, idx)}` : 'wechat') as SessionChannel;
  }
  if (sessionId.startsWith('qq:')) {
    const rest = sessionId.slice('qq:'.length);
    if (rest.startsWith('c2c:') || rest.startsWith('group:')) return 'qq';
    const idx = rest.indexOf(':');
    return (idx > 0 ? `qq:${rest.slice(0, idx)}` : 'qq') as SessionChannel;
  }
  if (sessionId.startsWith('cron:')) return 'cron';
  if (sessionId.startsWith('feishu:')) {
    const rest = sessionId.slice('feishu:'.length);
    const idx = rest.indexOf(':');
    return (idx > 0 ? `feishu:${rest.slice(0, idx)}` : 'feishu') as SessionChannel;
  }
  if (FEISHU_ID_PREFIX.test(sessionId)) return 'feishu';

  return 'unknown';
}
