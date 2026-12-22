/**
 * Multi-account channel configuration helpers.
 *
 * Every channel type (`feishu`, `telegram`, `wechat`, `qq`) may define:
 *   - legacy single-account fields directly under `channels.<type>` (kept for
 *     backwards compatibility and treated as the implicit `default` account), or
 *   - an `accounts: [...]` array where each entry is one bot account.
 *
 * The account's **channel key** is what every cross-cutting registry keys on
 * (sessions.channel, bot identity, cron delivery, user-question senders,
 * worker jobs). The implicit/default account keeps the bare channel type
 * (`telegram`) so existing sessions and configs stay valid; every other account
 * gets `<type>:<accountId>`.
 */

import type { AppConfig } from '../app/types.js';
import type { TelegramAccountConfig, WechatAccountConfig, QQAccountConfig } from '../app/types.js';

export type ChannelBase = 'feishu' | 'telegram' | 'wechat' | 'qq';
export const CHANNEL_BASES: readonly ChannelBase[] = ['feishu', 'telegram', 'wechat', 'qq'];

/** Base channel type of a (possibly account-scoped) channel key. */
export function baseChannel(channel: string | undefined | null): string {
  if (!channel) return '';
  const idx = channel.indexOf(':');
  return idx === -1 ? channel : channel.slice(0, idx);
}

/** True when `key` is the account-scoped form `<base>:<id>`. */
export function isAccountScopedChannel(channel: string | undefined | null): boolean {
  return !!channel && channel.includes(':');
}

/** The implicit account id used for a legacy single-account config section. */
export const DEFAULT_ACCOUNT_ID = 'default';

/**
 * Channel key for one account. The default account maps to the bare channel
 * type so legacy sessions/config keep their grouping; all others use
 * `<base>:<id>`.
 */
export function accountChannelKey(base: ChannelBase, id: string | undefined): string {
  const accountId = id || DEFAULT_ACCOUNT_ID;
  return accountId === DEFAULT_ACCOUNT_ID ? base : `${base}:${accountId}`;
}

/** Account id parsed from a channel key — the default account returns `default`. */
export function accountIdFromChannelKey(channel: string | undefined | null): string {
  if (!channel) return DEFAULT_ACCOUNT_ID;
  const idx = channel.indexOf(':');
  return idx === -1 ? DEFAULT_ACCOUNT_ID : channel.slice(idx + 1);
}

export interface ResolvedChannelAccount<C> {
  id: string;
  /** Cross-cutting registry key (`telegram` or `telegram:<id>`). */
  key: string;
  /** Human label ("bot name" falls back to id). */
  name: string;
  /** Effective enabled flag (channel master switch AND account switch). */
  enabled: boolean;
  config: C;
}

export interface FeishuAccountRuntimeConfig {
  appId: string;
  appSecret: string;
  botName: string;
  region: 'feishu' | 'lark';
  verificationToken: string;
  encryptKey: string;
  wsEnabled: boolean;
  allowedUsers: string[];
}

// Structural copies of the channel extensions' resolved config shapes. Kept
// here (instead of importing extensions) because src/ must not depend on a
// concrete channel extension; the extension types are structurally compatible.
export interface ResolvedTelegramConfig {
  botToken: string;
  botName: string;
  mode: 'polling' | 'webhook';
  webhookUrl?: string;
  webhookPort: number;
  webhookSecret?: string;
  allowedUsers: string[];
  allowedGroups: string[];
  proxyUrl?: string;
  streamMode: 'edit' | 'send';
  textLimit: number;
  streamIntervalMs: number;
  showToolCalls?: boolean;
  showSkillCalls?: boolean;
}

export interface ResolvedWechatConfig {
  enabled: boolean;
  botToken?: string;
  apiBase: string;
  cursorDir: string;
  textLimit: number;
  aesKey?: string;
  allowedUsers: string[];
  showToolCalls?: boolean;
  showSkillCalls?: boolean;
}

export interface ResolvedQQConfig {
  enabled: boolean;
  appId: string;
  clientSecret: string;
  sandbox: boolean;
  allowedUsers: string[];
  allowedGroups: string[];
  streamMode: 'send';
  textLimit: number;
  showToolCalls?: boolean;
  showSkillCalls?: boolean;
}

export type ResolvedFeishuAccount = ResolvedChannelAccount<FeishuAccountRuntimeConfig>;
export type ResolvedTelegramAccount = ResolvedChannelAccount<ResolvedTelegramConfig>;
export type ResolvedWechatAccount = ResolvedChannelAccount<ResolvedWechatConfig>;
export type ResolvedQQAccount = ResolvedChannelAccount<ResolvedQQConfig>;

export function isAccountUsable(base: ChannelBase, config: unknown): boolean {
  const c = config as Record<string, unknown>;
  switch (base) {
    case 'feishu':
      return !!c.appId && !!c.appSecret;
    case 'telegram':
      return !!c.botToken;
    case 'wechat':
      // WeChat can be activated later through QR login, so an account without a
      // token is still manageable; the extension decides whether to poll.
      return true;
    case 'qq':
      return !!c.appId && !!c.clientSecret;
  }
}

export function resolveFeishuAccounts(
  section: AppConfig['feishu'] | undefined,
): ResolvedFeishuAccount[] {
  if (!section) return [];
  const masterEnabled = section.enabled !== false;
  const rawAccounts = section.accounts;
  if (Array.isArray(rawAccounts)) {
    return rawAccounts
      .filter((a) => a && typeof a === 'object' && a.id)
      .map((a) => {
        const id = a.id;
        const key = accountChannelKey('feishu', id);
        const config: FeishuAccountRuntimeConfig = {
          appId: a.appId ?? '',
          appSecret: a.appSecret ?? '',
          botName: a.botName ?? a.name ?? '',
          region: a.region === 'lark' ? 'lark' : 'feishu',
          verificationToken: a.verificationToken ?? '',
          encryptKey: a.encryptKey ?? '',
          wsEnabled: a.wsEnabled !== false,
          allowedUsers: a.allowedUsers ?? [],
        };
        return {
          id,
          key,
          name: a.name || a.botName || id,
          enabled: masterEnabled && a.enabled !== false,
          config,
        };
      });
  }

  // Legacy single-account section.
  const config: FeishuAccountRuntimeConfig = {
    appId: section.appId ?? '',
    appSecret: section.appSecret ?? '',
    botName: section.botName ?? '',
    region: section.region === 'lark' ? 'lark' : 'feishu',
    verificationToken: section.verificationToken ?? '',
    encryptKey: section.encryptKey ?? '',
    wsEnabled: section.wsEnabled !== false,
    allowedUsers: section.allowedUsers ?? [],
  };
  return [
    {
      id: DEFAULT_ACCOUNT_ID,
      key: 'feishu',
      name: section.botName || DEFAULT_ACCOUNT_ID,
      enabled: masterEnabled,
      config,
    },
  ];
}

function resolveTelegramAccountConfig(
  raw: Partial<TelegramAccountConfig & ResolvedTelegramConfig>,
  fallback: Partial<ResolvedTelegramConfig> | undefined,
): ResolvedTelegramConfig {
  return {
    botToken: raw.botToken ?? fallback?.botToken ?? '',
    botName: raw.botName ?? fallback?.botName ?? '',
    mode: raw.mode ?? fallback?.mode ?? 'polling',
    webhookUrl: raw.webhookUrl ?? fallback?.webhookUrl,
    webhookPort: raw.webhookPort ?? fallback?.webhookPort ?? 8443,
    webhookSecret: raw.webhookSecret ?? fallback?.webhookSecret,
    allowedUsers: raw.allowedUsers ?? fallback?.allowedUsers ?? [],
    allowedGroups: raw.allowedGroups ?? fallback?.allowedGroups ?? [],
    proxyUrl: raw.proxyUrl ?? fallback?.proxyUrl,
    streamMode: raw.streamMode ?? fallback?.streamMode ?? 'edit',
    textLimit: raw.textLimit ?? fallback?.textLimit ?? 4096,
    streamIntervalMs: raw.streamIntervalMs ?? fallback?.streamIntervalMs ?? 500,
    showToolCalls: raw.showToolCalls ?? fallback?.showToolCalls ?? true,
    showSkillCalls: raw.showSkillCalls ?? fallback?.showSkillCalls ?? true,
  };
}

export function resolveTelegramAccounts(
  section: AppConfig['telegram'] | undefined,
): ResolvedTelegramAccount[] {
  if (!section) return [];
  const masterEnabled = section.enabled !== false;
  const rawAccounts = section.accounts;
  if (Array.isArray(rawAccounts)) {
    return rawAccounts
      .filter((a) => a && typeof a === 'object' && a.id)
      .map((a) => {
        const id = a.id;
        const key = accountChannelKey('telegram', id);
        const config = resolveTelegramAccountConfig(
          {
            ...(a as Partial<TelegramAccountConfig>),
            showToolCalls: section.showToolCalls,
            showSkillCalls: section.showSkillCalls,
          },
          undefined,
        );
        return {
          id,
          key,
          name: a.name || a.botName || id,
          enabled: masterEnabled && a.enabled !== false,
          config,
        };
      });
  }
  const config = resolveTelegramAccountConfig(
    {
      ...(section as unknown as Partial<TelegramAccountConfig>),
      showToolCalls: section.showToolCalls,
      showSkillCalls: section.showSkillCalls,
    },
    undefined,
  );
  return [
    {
      id: DEFAULT_ACCOUNT_ID,
      key: 'telegram',
      name: section.botName || DEFAULT_ACCOUNT_ID,
      enabled: masterEnabled,
      config,
    },
  ];
}

function defaultWechatCursorDir(id: string): string {
  return id === DEFAULT_ACCOUNT_ID ? './data/wechat' : `./data/wechat/${id}`;
}

function resolveWechatAccountConfig(
  raw: Partial<WechatAccountConfig & ResolvedWechatConfig>,
  id: string,
  fallback: Partial<ResolvedWechatConfig> | undefined,
  masterSection: AppConfig['wechat'],
): ResolvedWechatConfig {
  return {
    enabled: raw.enabled ?? true,
    botToken: raw.botToken || fallback?.botToken || undefined,
    apiBase:
      (raw.apiBase ?? fallback?.apiBase ?? 'https://ilinkai.weixin.qq.com').trim() ||
      'https://ilinkai.weixin.qq.com',
    cursorDir: raw.cursorDir || fallback?.cursorDir || defaultWechatCursorDir(id),
    textLimit: raw.textLimit ?? fallback?.textLimit ?? 2048,
    aesKey: raw.aesKey || fallback?.aesKey || undefined,
    allowedUsers: raw.allowedUsers ?? fallback?.allowedUsers ?? [],
    showToolCalls: masterSection?.showToolCalls ?? fallback?.showToolCalls ?? true,
    showSkillCalls: masterSection?.showSkillCalls ?? fallback?.showSkillCalls ?? true,
  };
}

export function resolveWechatAccounts(
  section: AppConfig['wechat'] | undefined,
): ResolvedWechatAccount[] {
  // WeChat historically defaulted `enabled` to true even with an empty section,
  // so the extension always mounted its adapter + QR routes.
  if (!section) {
    const config = resolveWechatAccountConfig({}, DEFAULT_ACCOUNT_ID, undefined, section);
    return [
      {
        id: DEFAULT_ACCOUNT_ID,
        key: 'wechat',
        name: DEFAULT_ACCOUNT_ID,
        enabled: config.enabled !== false,
        config,
      },
    ];
  }
  const masterEnabled = section.enabled !== false;
  const rawAccounts = section.accounts;
  if (Array.isArray(rawAccounts)) {
    return rawAccounts
      .filter((a) => a && typeof a === 'object' && a.id)
      .map((a) => {
        const id = a.id;
        const key = accountChannelKey('wechat', id);
        const config = resolveWechatAccountConfig(a, id, undefined, section);
        return {
          id,
          key,
          name: a.name || id,
          enabled: masterEnabled && a.enabled !== false,
          config,
        };
      });
  }
  const config = resolveWechatAccountConfig(
    { ...(section as unknown as Partial<WechatAccountConfig>) },
    DEFAULT_ACCOUNT_ID,
    undefined,
    section,
  );
  return [
    {
      id: DEFAULT_ACCOUNT_ID,
      key: 'wechat',
      name: DEFAULT_ACCOUNT_ID,
      enabled: masterEnabled,
      config,
    },
  ];
}

function resolveQQAccountConfig(
  raw: Partial<QQAccountConfig & ResolvedQQConfig>,
  fallback: Partial<ResolvedQQConfig> | undefined,
  section: AppConfig['qq'] | undefined,
): ResolvedQQConfig {
  return {
    enabled: raw.enabled ?? fallback?.enabled ?? false,
    appId: raw.appId ?? fallback?.appId ?? '',
    clientSecret: raw.clientSecret ?? fallback?.clientSecret ?? '',
    sandbox: raw.sandbox ?? fallback?.sandbox ?? false,
    allowedUsers: raw.allowedUsers ?? fallback?.allowedUsers ?? [],
    allowedGroups: raw.allowedGroups ?? fallback?.allowedGroups ?? [],
    streamMode: 'send',
    textLimit: raw.textLimit ?? fallback?.textLimit ?? 2000,
    showToolCalls: section?.showToolCalls ?? fallback?.showToolCalls ?? true,
    showSkillCalls: section?.showSkillCalls ?? fallback?.showSkillCalls ?? true,
  };
}

export function resolveQQAccounts(section: AppConfig['qq'] | undefined): ResolvedQQAccount[] {
  if (!section) return [];
  const masterEnabled = section.enabled !== false;
  const rawAccounts = section.accounts;
  if (Array.isArray(rawAccounts)) {
    return rawAccounts
      .filter((a) => a && typeof a === 'object' && a.id)
      .map((a) => {
        const id = a.id;
        const key = accountChannelKey('qq', id);
        const config = resolveQQAccountConfig(a, undefined, section);
        return {
          id,
          key,
          name: a.name || id,
          enabled: masterEnabled && a.enabled !== false,
          config,
        };
      });
  }
  const config = resolveQQAccountConfig(
    section as unknown as Partial<QQAccountConfig>,
    undefined,
    section,
  );
  return [
    {
      id: DEFAULT_ACCOUNT_ID,
      key: 'qq',
      name: DEFAULT_ACCOUNT_ID,
      enabled: masterEnabled,
      config,
    },
  ];
}

/** Find the account-level `allowedUsers` for an account-scoped channel key. */
export function allowedUsersForChannel(config: AppConfig, channel: string): string[] {
  const base = baseChannel(channel) as ChannelBase;
  switch (base) {
    case 'feishu': {
      const acc = config.feishu?.accounts?.find(
        (a) => accountChannelKey('feishu', a.id) === channel,
      );
      return acc?.allowedUsers ?? config.feishu?.allowedUsers ?? [];
    }
    case 'telegram': {
      const acc = config.telegram?.accounts?.find(
        (a) => accountChannelKey('telegram', a.id) === channel,
      );
      return acc?.allowedUsers ?? config.telegram?.allowedUsers ?? [];
    }
    case 'wechat': {
      const acc = config.wechat?.accounts?.find(
        (a) => accountChannelKey('wechat', a.id) === channel,
      );
      return acc?.allowedUsers ?? config.wechat?.allowedUsers ?? [];
    }
    case 'qq': {
      const acc = config.qq?.accounts?.find((a) => accountChannelKey('qq', a.id) === channel);
      return acc?.allowedUsers ?? config.qq?.allowedUsers ?? [];
    }
    default:
      return [];
  }
}

/**
 * Split a session-slot id into its channel key and transport chat handle,
 * account-aware for `<type>:<accountId>:...` slots.
 *
 * Returns null for ids without a `channel:chatId` shape so callers can fall
 * back to the execution context's channel.
 */
export function splitSessionSlot(sessionId: string): { channel: string; chatId: string } | null {
  if (!sessionId) return null;
  if (sessionId.startsWith('feishu:')) {
    const rest = sessionId.slice('feishu:'.length);
    const sep = rest.indexOf(':');
    if (sep > 0) return { channel: `feishu:${rest.slice(0, sep)}`, chatId: rest.slice(sep + 1) };
    return rest ? { channel: 'feishu', chatId: rest } : null;
  }
  for (const base of ['telegram', 'wechat'] as const) {
    if (sessionId.startsWith(`${base}:`)) {
      const rest = sessionId.slice(base.length + 1);
      const sep = rest.indexOf(':');
      if (sep > 0) return { channel: `${base}:${rest.slice(0, sep)}`, chatId: rest.slice(sep + 1) };
      return rest ? { channel: base, chatId: rest } : null;
    }
  }
  if (sessionId.startsWith('qq:')) {
    const rest = sessionId.slice('qq:'.length);
    if (rest.startsWith('c2c:') || rest.startsWith('group:')) {
      return { channel: 'qq', chatId: rest };
    }
    const sep = rest.indexOf(':');
    if (sep > 0) return { channel: `qq:${rest.slice(0, sep)}`, chatId: rest.slice(sep + 1) };
    return rest ? { channel: 'qq', chatId: rest } : null;
  }
  if (sessionId.startsWith('webui:')) {
    const rest = sessionId.slice('webui:'.length);
    return rest ? { channel: 'webui', chatId: rest } : null;
  }
  const colonIdx = sessionId.indexOf(':');
  if (colonIdx > 0 && colonIdx < sessionId.length - 1) {
    return {
      channel: sessionId.slice(0, colonIdx),
      chatId: sessionId.slice(colonIdx + 1),
    };
  }
  return null;
}

/**
 * Operator-supplied display label for an account-scoped channel key.
 *
 * Only explicit `accounts[].name` counts: a legacy flat section still falls
 * back to the platform-discovered bot name (the historical behaviour).
 */
export function configuredAccountName(config: AppConfig, channel: string): string | undefined {
  const base = baseChannel(channel) as ChannelBase;
  if (!CHANNEL_BASES.includes(base)) return undefined;
  const section = (
    config as unknown as Record<string, { accounts?: Array<Record<string, unknown>> }>
  )[base];
  const accounts = section?.accounts;
  if (!Array.isArray(accounts)) return undefined;
  const account = accounts.find((a) => accountChannelKey(base, String(a?.id ?? '')) === channel);
  const name = typeof account?.name === 'string' ? account.name.trim() : '';
  return name || undefined;
}

/** Whether `key` is a valid channel identifier for a bot binding. */
export function isValidBotChannelKey(key: string): boolean {
  const match = /^(feishu|telegram|wechat|qq|webui)(?::([A-Za-z0-9._-]+))?$/.exec(key);
  if (!match) return false;
  const [, base, accountId] = match;
  // WebUI has no bot accounts; only the bare channel key is meaningful there.
  if (base === 'webui' && accountId) return false;
  // Reserved for QQ session slot segments (`qq:c2c:<id>` / `qq:group:<id>`).
  if (base === 'qq' && (accountId === 'c2c' || accountId === 'group')) return false;
  return true;
}

/**
 * Channel keys the settings form offers for a bot binding: the base channel
 * types plus every configured account key (`<type>:<id>`).
 */
export function botChannelOptions(config: AppConfig): string[] {
  const bases = ['feishu', 'telegram', 'wechat', 'qq', 'webui'];
  const keys = new Set<string>(bases);
  for (const account of resolveFeishuAccounts(config.feishu)) keys.add(account.key);
  for (const account of resolveTelegramAccounts(config.telegram)) keys.add(account.key);
  for (const account of resolveWechatAccounts(config.wechat)) keys.add(account.key);
  for (const account of resolveQQAccounts(config.qq)) keys.add(account.key);
  return [
    ...bases.filter((base) => keys.has(base)),
    ...[...keys].filter((key) => !bases.includes(key)).sort(),
  ];
}
