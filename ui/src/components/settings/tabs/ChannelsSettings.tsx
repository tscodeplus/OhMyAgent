import React, { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { ChevronDown, ChevronRight, QrCode, Plus, Trash2 } from 'lucide-react';
import type { SettingsTabHandle } from '../useConfigDirty';
import { useConfigDirty } from '../useConfigDirty';
import Input from '../../ui/Input';
import Select from '../../ui/Select';
import Toggle from '../../ui/Toggle';
import Spinner from '../../ui/Spinner';
import QRCodeModal from '../QRCodeModal';
import type { RequiredFieldRule } from '../requiredFields';

function ChannelCard({
  name,
  defaultOpen = false,
  children,
}: {
  name: string;
  defaultOpen?: boolean;
  children: React.ReactNode;
}) {
  const [open, setOpen] = useState(defaultOpen);
  return (
    <div
      className={`border border-neutral-200 dark:border-neutral-800 rounded-lg ${
        open ? '' : 'overflow-hidden'
      }`}
    >
      <button
        onClick={() => setOpen(!open)}
        className="flex items-center gap-2 w-full px-4 py-2.5 text-sm font-medium text-neutral-700 dark:text-neutral-200 hover:bg-neutral-100 dark:hover:bg-neutral-700/60 transition-colors"
      >
        {open ? <ChevronDown size={14} /> : <ChevronRight size={14} />}
        {name}
      </button>
      {open && (
        <div className="px-4 py-3 space-y-3 border-t border-neutral-200 dark:border-neutral-800 rounded-b-lg">
          {children}
        </div>
      )}
    </div>
  );
}

function ReplyDetailToggles({
  channel,
  config,
  getField,
  setField,
  t,
}: {
  channel: ChannelType;
  config: Record<string, unknown>;
  getField: <T>(path: string, fallback: T) => T;
  setField: (path: string, value: unknown) => void;
  t: (key: string) => string;
}) {
  return (
    <div className="rounded-lg border border-neutral-200 dark:border-neutral-800 px-3 py-2 space-y-2">
      <div className="flex items-center justify-between">
        <div>
          <label className="text-sm">{t('settings.channels.showToolCalls')}</label>
          <p className="text-xs text-neutral-500 dark:text-neutral-400">
            {t('settings.channels.showToolCallsDesc')}
          </p>
        </div>
        <Toggle
          checked={getField(`${channel}.showToolCalls`, config.showToolCalls !== false) as boolean}
          onChange={(v) => setField(`${channel}.showToolCalls`, v)}
        />
      </div>
      <div className="flex items-center justify-between">
        <div>
          <label className="text-sm">{t('settings.channels.showSkillCalls')}</label>
          <p className="text-xs text-neutral-500 dark:text-neutral-400">
            {t('settings.channels.showSkillCallsDesc')}
          </p>
        </div>
        <Toggle
          checked={
            getField(`${channel}.showSkillCalls`, config.showSkillCalls !== false) as boolean
          }
          onChange={(v) => setField(`${channel}.showSkillCalls`, v)}
        />
      </div>
    </div>
  );
}

interface ChannelsSettingsProps {
  tabId?: string;
  registerHandle?: (tabId: string, handle: SettingsTabHandle | null) => void;
  onDirtyChange?: (tabId: string, dirty: boolean) => void;
}

type ChannelType = 'feishu' | 'wechat' | 'qq' | 'telegram';
type Section = Record<string, unknown>;
type Account = Record<string, unknown> & { id: string; name?: string; enabled?: boolean };

/** Config prefixes whose changes require a gateway restart. */
const CHANNEL_RESTART_PREFIXES = ['feishu.', 'telegram.', 'wechat.', 'qq.'];

const str = (v: unknown, fallback = ''): string => (typeof v === 'string' ? v : fallback);
const bool = (v: unknown, fallback: boolean): boolean => (typeof v === 'boolean' ? v : fallback);
const numVal = (v: unknown, fallback: number): number =>
  typeof v === 'number' && Number.isFinite(v) ? v : fallback;
const strArr = (v: unknown): string[] => (Array.isArray(v) ? v.map(String) : []);

/** Account shape used when a legacy flat section has no `accounts` array yet. */
function accountFromLegacy(channel: ChannelType, section: Section): Account {
  switch (channel) {
    case 'feishu':
      return {
        id: 'default',
        name: str(section.botName),
        enabled: true,
        appId: str(section.appId),
        appSecret: str(section.appSecret),
        botName: str(section.botName),
        verificationToken: str(section.verificationToken),
        encryptKey: str(section.encryptKey),
        wsEnabled: bool(section.wsEnabled, true),
        region: str(section.region, 'feishu') || 'feishu',
        allowedUsers: strArr(section.allowedUsers),
      };
    case 'telegram':
      return {
        id: 'default',
        name: str(section.botName),
        enabled: true,
        botToken: str(section.botToken),
        botName: str(section.botName),
        mode: str(section.mode, 'polling') || 'polling',
        webhookUrl: str(section.webhookUrl),
        webhookPort: numVal(section.webhookPort, 8443),
        webhookSecret: str(section.webhookSecret),
        allowedUsers: strArr(section.allowedUsers),
        allowedGroups: strArr(section.allowedGroups),
        proxyUrl: str(section.proxyUrl),
        streamMode: str(section.streamMode, 'edit') || 'edit',
        textLimit: numVal(section.textLimit, 4096),
        streamIntervalMs: numVal(section.streamIntervalMs, 500),
      };
    case 'wechat':
      return {
        id: 'default',
        name: '',
        enabled: true,
        botToken: str(section.botToken),
        apiBase:
          str(section.apiBase, 'https://ilinkai.weixin.qq.com') || 'https://ilinkai.weixin.qq.com',
        cursorDir: str(section.cursorDir),
        textLimit: numVal(section.textLimit, 2048),
        aesKey: str(section.aesKey),
        allowedUsers: strArr(section.allowedUsers),
      };
    case 'qq':
      return {
        id: 'default',
        name: '',
        enabled: true,
        appId: str(section.appId),
        clientSecret: str(section.clientSecret),
        sandbox: bool(section.sandbox, false),
        allowedUsers: strArr(section.allowedUsers),
        allowedGroups: strArr(section.allowedGroups),
        textLimit: numVal(section.textLimit, 1500),
      };
  }
}

/** The accounts the UI edits: explicit `accounts[]` or a synthesized legacy one. */
function readAccounts(channel: ChannelType, section: Section): Account[] {
  if (Array.isArray(section.accounts)) {
    return (section.accounts as Account[]).map((a) => ({ ...a }));
  }
  return [accountFromLegacy(channel, section)];
}

function newAccount(channel: ChannelType, existing: Account[]): Account {
  let n = existing.length + 1;
  while (existing.some((a) => a.id === `account${n}`)) n += 1;
  const base: Account = {
    id: `account${n}`,
    name: '',
    enabled: true,
  };
  switch (channel) {
    case 'feishu':
      return {
        ...base,
        appId: '',
        appSecret: '',
        botName: '',
        verificationToken: '',
        encryptKey: '',
        wsEnabled: true,
        region: 'feishu',
        allowedUsers: [],
      };
    case 'telegram':
      return {
        ...base,
        botToken: '',
        botName: '',
        mode: 'polling',
        webhookUrl: '',
        webhookPort: 8443,
        webhookSecret: '',
        allowedUsers: [],
        allowedGroups: [],
        proxyUrl: '',
        streamMode: 'edit',
        textLimit: 4096,
        streamIntervalMs: 500,
      };
    case 'wechat':
      return {
        ...base,
        botToken: '',
        apiBase: 'https://ilinkai.weixin.qq.com',
        cursorDir: '',
        textLimit: 2048,
        aesKey: '',
        allowedUsers: [],
      };
    case 'qq':
      return {
        ...base,
        appId: '',
        clientSecret: '',
        sandbox: false,
        allowedUsers: [],
        allowedGroups: [],
        textLimit: 1500,
      };
  }
}

/** Required-field rules for one channel, aware of the account array. */
function buildChannelRules(
  get: (path: string, fallback?: unknown) => unknown,
): RequiredFieldRule[] {
  const rules: RequiredFieldRule[] = [];

  const addCredentialRules = (
    channel: ChannelType,
    idx: number | 'legacy',
    account: Account | undefined,
  ) => {
    const channelEnabled = !!get(`${channel}.enabled`, false);
    const enabled = (() => {
      if (idx === 'legacy' || !account) return channelEnabled;
      const prefix = `${channel}.accounts.${idx}`;
      return channelEnabled && get(`${prefix}.enabled`, true) !== false;
    })();
    if (!enabled) return;
    const prefix = idx === 'legacy' ? channel : `${channel}.accounts.${idx}`;
    const path = (field: string) =>
      idx === 'legacy' ? `${channel}.${field}` : `${prefix}.${field}`;
    const when = () => enabled;
    switch (channel) {
      case 'feishu':
        rules.push({ path: path('appId'), label: 'settings.channels.appId', when });
        rules.push({ path: path('appSecret'), label: 'settings.channels.appSecret', when });
        break;
      case 'telegram': {
        rules.push({ path: path('botToken'), label: 'settings.channels.botToken', when });
        const mode =
          idx === 'legacy' ? get(`${channel}.mode`, 'polling') : (account?.mode ?? 'polling');
        if (mode === 'webhook') {
          rules.push({ path: path('webhookUrl'), label: 'settings.channels.webhookUrl', when });
          rules.push({
            path: path('webhookSecret'),
            label: 'settings.channels.webhookSecret',
            when,
          });
        }
        break;
      }
      case 'wechat':
        rules.push({ path: path('botToken'), label: 'settings.channels.botToken', when });
        break;
      case 'qq':
        rules.push({ path: path('appId'), label: 'settings.channels.appId', when });
        rules.push({ path: path('clientSecret'), label: 'settings.channels.clientSecret', when });
        break;
    }
  };

  for (const channel of ['feishu', 'telegram', 'wechat', 'qq'] as const) {
    const rawAccounts = get(`${channel}.accounts`, undefined);
    if (Array.isArray(rawAccounts)) {
      const channelEnabled = !!get(`${channel}.enabled`, false);
      rawAccounts.forEach((account, idx) => {
        rules.push({
          path: `${channel}.accounts.${idx}.id`,
          label: 'settings.channels.accountId',
          when: () => channelEnabled,
        });
        addCredentialRules(channel, idx, account as Account);
      });
      continue;
    }
    // Legacy flat config: preserve the historical paths. The first edit in the
    // UI sends a synthesized accounts array, after which indexed rules apply.
    const section = (get(channel, {}) ?? {}) as Section;
    const legacyAccount = accountFromLegacy(channel, section);
    if (channel === 'telegram') {
      const mode = get('telegram.mode', legacyAccount.mode ?? 'polling');
      const channelEnabled = !!get('telegram.enabled', false);
      const when = () => channelEnabled;
      rules.push({ path: 'telegram.botToken', label: 'settings.channels.botToken', when });
      if (mode === 'webhook') {
        rules.push({ path: 'telegram.webhookUrl', label: 'settings.channels.webhookUrl', when });
        rules.push({
          path: 'telegram.webhookSecret',
          label: 'settings.channels.webhookSecret',
          when,
        });
      }
    } else {
      addCredentialRules(channel, 'legacy', legacyAccount);
    }
  }

  return rules;
}

/** Refuse patterns the zod account schema would reject, before writing YAML. */
function validateAccountPayload(payload: Record<string, unknown>): void {
  for (const channel of ['feishu', 'telegram', 'wechat', 'qq'] as const) {
    const section = payload[channel];
    if (!section || typeof section !== 'object') continue;
    const accounts = (section as Record<string, unknown>).accounts;
    if (!Array.isArray(accounts)) continue;
    const seen = new Set<string>();
    for (const entry of accounts) {
      if (!entry || typeof entry !== 'object') continue;
      const record = entry as Record<string, unknown>;
      const id = typeof record.id === 'string' ? record.id.trim() : '';
      if (!/^[A-Za-z0-9._-]+$/.test(id)) {
        throw new Error(`Invalid account id '${id}' on ${channel}`);
      }
      if (channel === 'qq' && (id === 'c2c' || id === 'group')) {
        throw new Error(`Reserved account id '${id}' on qq`);
      }
      if (seen.has(id)) throw new Error(`Duplicate account id '${id}' on ${channel}`);
      seen.add(id);
    }
  }
}

export default function ChannelsSettings({
  tabId = 'channels',
  registerHandle,
  onDirtyChange,
}: ChannelsSettingsProps) {
  const { t } = useTranslation('common');
  const { config, loading, getField, setField, requiredError } = useConfigDirty(
    tabId,
    registerHandle,
    onDirtyChange,
    CHANNEL_RESTART_PREFIXES,
    buildChannelRules,
    (payload) => {
      validateAccountPayload(payload);
      return payload;
    },
  );

  const [qrModal, setQrModal] = useState<{
    channel: ChannelType;
    index: number;
    accountId: string;
    label: string;
  } | null>(null);
  const [confirmTarget, setConfirmTarget] = useState<{
    channel: ChannelType;
    index: number;
    accountId: string;
    label: string;
  } | null>(null);

  if (loading)
    return (
      <div className="flex justify-center py-8">
        <Spinner />
      </div>
    );

  const sectionFor = (channel: ChannelType): Section =>
    ((config?.[channel] as Section | undefined) ?? {}) as Section;

  const dirtyAccounts = (channel: ChannelType): Account[] | null => {
    const value = getField<Account[] | null>(`${channel}.accounts`, null);
    return Array.isArray(value) ? value : null;
  };

  const accountsFor = (channel: ChannelType): Account[] => {
    const dirty = dirtyAccounts(channel);
    if (dirty) return dirty;
    return readAccounts(channel, sectionFor(channel));
  };

  const usesAccountsArray = (channel: ChannelType): boolean =>
    dirtyAccounts(channel) !== null || Array.isArray(sectionFor(channel).accounts);

  const writeAccounts = (channel: ChannelType, accounts: Account[]) => {
    setField(`${channel}.accounts`, accounts);
  };

  const updateAccount = (channel: ChannelType, index: number, patch: Partial<Account>) => {
    const list = accountsFor(channel);
    writeAccounts(
      channel,
      list.map((account, i) => (i === index ? { ...account, ...patch } : account)),
    );
  };

  const addAccount = (channel: ChannelType) => {
    const list = accountsFor(channel);
    writeAccounts(channel, [...list, newAccount(channel, list)]);
  };

  const removeAccount = (channel: ChannelType, index: number) => {
    const list = accountsFor(channel);
    if (list.length <= 1) return;
    writeAccounts(
      channel,
      list.filter((_, i) => i !== index),
    );
  };

  const errPath = (channel: ChannelType, index: number, field: string): string =>
    usesAccountsArray(channel) ? `${channel}.accounts.${index}.${field}` : `${channel}.${field}`;

  const handleQrComplete = (
    channel: ChannelType,
    index: number,
    accountId: string,
    credentials: Record<string, string>,
  ) => {
    const list = accountsFor(channel);
    let targetIndex = list.findIndex((a) => a.id === accountId);
    if (targetIndex < 0) targetIndex = Math.min(index, Math.max(list.length - 1, 0));
    const patch: Partial<Account> = {};
    switch (channel) {
      case 'feishu':
        if (credentials.appId) patch.appId = credentials.appId;
        if (credentials.appSecret) patch.appSecret = credentials.appSecret;
        if (credentials.region) patch.region = credentials.region;
        break;
      case 'qq':
        if (credentials.appId) patch.appId = credentials.appId;
        if (credentials.clientSecret) patch.clientSecret = credentials.clientSecret;
        break;
      case 'wechat':
        if (credentials.botToken) patch.botToken = credentials.botToken;
        break;
      case 'telegram':
        if (credentials.botToken) patch.botToken = credentials.botToken;
        break;
    }
    if (targetIndex >= 0 && Object.keys(patch).length > 0) {
      updateAccount(channel, targetIndex, patch);
    }
    setQrModal(null);
  };

  const handleScanClick = (channel: ChannelType, index: number, account: Account) => {
    const hasConfig =
      channel === 'feishu'
        ? str(account.appId).length > 0
        : channel === 'qq'
          ? str(account.appId).length > 0
          : str(account.botToken).length > 0;
    const label = account.name
      ? `${t(`settings.channels.${channel}`)} · ${account.name}`
      : t(`settings.channels.${channel}`);
    const target = { channel, index, accountId: account.id, label };
    if (hasConfig) setConfirmTarget(target);
    else setQrModal(target);
  };

  const scanButton = (channel: ChannelType, index: number, account: Account) => (
    <button
      onClick={() => handleScanClick(channel, index, account)}
      className="flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium rounded-md border border-blue-200 dark:border-blue-800 text-blue-700 dark:text-blue-300 hover:bg-blue-50 dark:hover:bg-blue-900/30 transition-colors"
    >
      <QrCode size={13} />
      {t('settings.channels.scanQrToConfigure')}
    </button>
  );

  const accountIdError = (
    channel: ChannelType,
    index: number,
    value: string,
  ): string | undefined => {
    const list = accountsFor(channel);
    const trimmed = value.trim();
    if (!trimmed) return t('settings.channels.accountIdRequired');
    if (!/^[A-Za-z0-9._-]+$/.test(trimmed)) return t('settings.channels.accountIdInvalid');
    if (channel === 'qq' && (trimmed === 'c2c' || trimmed === 'group')) {
      return t('settings.channels.accountIdReserved');
    }
    if (list.some((a, i) => i !== index && a.id === value.trim())) {
      return t('settings.channels.accountIdDuplicate');
    }
    return undefined;
  };

  // On phones the two text fields stack full-width: sharing one row with the
  // enabled/toggle block left each input ~70px wide, too narrow to read or
  // edit a token in. From `sm` up the original three-column row returns.
  const renderAccountHeader = (channel: ChannelType, index: number, account: Account) => (
    <div className="flex flex-col gap-2 sm:flex-row sm:items-end">
      <div className="min-w-0 sm:flex-1">
        <Input
          label={t('settings.channels.accountId')}
          value={str(account.id)}
          error={accountIdError(channel, index, str(account.id))}
          onChange={(e) => updateAccount(channel, index, { id: e.target.value })}
        />
      </div>
      <div className="min-w-0 sm:flex-1">
        <Input
          label={t('settings.channels.accountName')}
          value={str(account.name)}
          placeholder={t('settings.channels.accountNamePlaceholder')}
          onChange={(e) => updateAccount(channel, index, { name: e.target.value })}
        />
      </div>
      <div className="flex items-center justify-between gap-2 sm:justify-start sm:pb-2">
        <span className="text-xs text-neutral-500 dark:text-neutral-400">
          {t('settings.channels.accountEnabled')}
        </span>
        <Toggle
          checked={account.enabled !== false}
          onChange={(v) => updateAccount(channel, index, { enabled: v })}
        />
        {accountsFor(channel).length > 1 && (
          <button
            type="button"
            title={t('settings.channels.removeAccount')}
            onClick={() => removeAccount(channel, index)}
            className="inline-flex h-8 w-8 items-center justify-center rounded-md text-neutral-400 hover:bg-red-50 hover:text-red-600 dark:hover:bg-red-900/20 dark:hover:text-red-400"
          >
            <Trash2 size={14} />
          </button>
        )}
      </div>
    </div>
  );

  const renderAccountFields = (channel: ChannelType, index: number, account: Account) => {
    switch (channel) {
      case 'feishu':
        return (
          <>
            <Select
              label={t('settings.channels.region')}
              value={str(account.region, 'feishu') || 'feishu'}
              onChange={(e) => updateAccount(channel, index, { region: e.target.value })}
              options={[
                { value: 'feishu', label: t('settings.channels.regionFeishu') },
                { value: 'lark', label: t('settings.channels.regionLark') },
              ]}
            />
            <Input
              label="App ID"
              required
              error={requiredError(errPath(channel, index, 'appId'))}
              value={str(account.appId)}
              onChange={(e) => updateAccount(channel, index, { appId: e.target.value })}
            />
            <Input
              label={t('settings.channels.appSecret')}
              type="password"
              required
              error={requiredError(errPath(channel, index, 'appSecret'))}
              value={str(account.appSecret)}
              onChange={(e) => updateAccount(channel, index, { appSecret: e.target.value })}
            />
            <div className="flex items-center justify-between">
              <label className="text-sm">{t('settings.channels.wsEnabled')}</label>
              <Toggle
                checked={account.wsEnabled !== false}
                onChange={(v) => updateAccount(channel, index, { wsEnabled: v })}
              />
            </div>
          </>
        );
      case 'telegram': {
        const mode = str(account.mode, 'polling') || 'polling';
        return (
          <>
            <Input
              label={t('settings.channels.botToken')}
              type="password"
              required
              error={requiredError(errPath(channel, index, 'botToken'))}
              value={str(account.botToken)}
              onChange={(e) => updateAccount(channel, index, { botToken: e.target.value })}
            />
            <Input
              label={t('settings.channels.botName')}
              value={str(account.botName)}
              onChange={(e) => updateAccount(channel, index, { botName: e.target.value })}
              placeholder={t('settings.channels.botNamePlaceholder')}
            />
            <Select
              label={t('settings.channels.mode')}
              value={mode}
              onChange={(e) => updateAccount(channel, index, { mode: e.target.value })}
              options={[
                { value: 'polling', label: 'Polling' },
                { value: 'webhook', label: 'Webhook' },
              ]}
            />
            {mode === 'webhook' && (
              <>
                <Input
                  label={t('settings.channels.webhookUrl')}
                  required
                  error={requiredError(errPath(channel, index, 'webhookUrl'))}
                  value={str(account.webhookUrl)}
                  onChange={(e) => updateAccount(channel, index, { webhookUrl: e.target.value })}
                  placeholder={
                    account.id === 'default'
                      ? 'https://example.com/webhook/telegram'
                      : `https://example.com/webhook/telegram/${account.id}`
                  }
                />
                <Input
                  label={t('settings.channels.webhookSecret')}
                  type="password"
                  required
                  error={requiredError(errPath(channel, index, 'webhookSecret'))}
                  value={str(account.webhookSecret)}
                  onChange={(e) => updateAccount(channel, index, { webhookSecret: e.target.value })}
                  placeholder={t('settings.channels.webhookSecretPlaceholder')}
                />
              </>
            )}
            <Select
              label={t('settings.channels.streamMode')}
              value={str(account.streamMode, 'edit') || 'edit'}
              onChange={(e) => updateAccount(channel, index, { streamMode: e.target.value })}
              options={[
                { value: 'edit', label: t('settings.channels.opt_edit') },
                { value: 'send', label: t('settings.channels.opt_send') },
              ]}
            />
          </>
        );
      }
      case 'wechat':
        return (
          <>
            <Input
              label={t('settings.channels.botToken')}
              type="password"
              required
              error={requiredError(errPath(channel, index, 'botToken'))}
              value={str(account.botToken)}
              onChange={(e) => updateAccount(channel, index, { botToken: e.target.value })}
              placeholder={t('settings.channels.wechatTokenPlaceholder')}
            />
            <Input
              label={t('settings.channels.cursorDir')}
              value={str(account.cursorDir)}
              onChange={(e) => updateAccount(channel, index, { cursorDir: e.target.value })}
              placeholder={
                account.id === 'default' ? './data/wechat' : `./data/wechat/${account.id}`
              }
            />
            <p className="text-xs text-neutral-500 dark:text-neutral-400">
              {t('settings.channels.cursorDirDesc')}
            </p>
          </>
        );
      case 'qq':
        return (
          <>
            <Input
              label="App ID"
              required
              error={requiredError(errPath(channel, index, 'appId'))}
              value={str(account.appId)}
              onChange={(e) => updateAccount(channel, index, { appId: e.target.value })}
            />
            <Input
              label={t('settings.channels.clientSecret')}
              type="password"
              required
              error={requiredError(errPath(channel, index, 'clientSecret'))}
              value={str(account.clientSecret)}
              onChange={(e) => updateAccount(channel, index, { clientSecret: e.target.value })}
            />
          </>
        );
    }
  };

  const renderAccountList = (channel: ChannelType) => {
    const accounts = accountsFor(channel);
    const section = sectionFor(channel);
    return (
      <div className="space-y-3">
        {accounts.length === 0 && (
          <p className="text-xs text-neutral-500 dark:text-neutral-400">
            {t('settings.channels.noAccounts')}
          </p>
        )}
        {accounts.map((account, index) => (
          <div
            key={`${index}`}
            className="rounded-lg border border-neutral-200 dark:border-neutral-800 p-3 space-y-3"
          >
            {renderAccountHeader(channel, index, account)}
            <div className="flex items-center justify-between">
              <span className="text-xs text-neutral-500 dark:text-neutral-400">
                {account.name || account.id}
              </span>
              {scanButton(channel, index, account)}
            </div>
            {renderAccountFields(channel, index, account)}
          </div>
        ))}
        <button
          type="button"
          onClick={() => addAccount(channel)}
          className="flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium rounded-md border border-dashed border-neutral-300 dark:border-neutral-700 text-neutral-600 dark:text-neutral-300 hover:bg-neutral-100 dark:hover:bg-neutral-800 transition-colors"
        >
          <Plus size={13} />
          {t('settings.channels.addAccount')}
        </button>
        <ReplyDetailToggles
          channel={channel}
          config={section}
          getField={getField}
          setField={setField}
          t={t}
        />
      </div>
    );
  };

  const feishu = sectionFor('feishu');
  const telegram = sectionFor('telegram');
  const wechat = sectionFor('wechat');
  const qq = sectionFor('qq');

  const feishuEnabled = getField('feishu.enabled', !!feishu.enabled);
  const telegramEnabled = getField('telegram.enabled', !!telegram.enabled);
  const wechatEnabled = getField('wechat.enabled', !!wechat.enabled);
  const qqEnabled = getField('qq.enabled', !!qq.enabled);

  const feishuRegion = getField('feishu.region', String(feishu.region || 'feishu'));

  return (
    <div className="space-y-3">
      {/* WebUI */}
      <ChannelCard name={t('settings.channels.webuiCard')} defaultOpen>
        <p className="text-xs text-neutral-500 dark:text-neutral-400">
          {t('settings.channels.webuiHint')}
        </p>
        <div className="flex items-center justify-between">
          <div>
            <label className="text-sm">{t('settings.channels.showReasoning')}</label>
            <p className="text-xs text-neutral-500 dark:text-neutral-400">
              {t('settings.channels.showReasoningDesc')}
            </p>
          </div>
          <Toggle
            checked={getField('showReasoning', config?.showReasoning !== false) as boolean}
            onChange={(v) => setField('showReasoning', v)}
          />
        </div>
        <div className="flex items-center justify-between">
          <div>
            <label className="text-sm">{t('settings.channels.expandWorkTrace')}</label>
            <p className="text-xs text-neutral-500 dark:text-neutral-400">
              {t('settings.channels.expandWorkTraceDesc')}
            </p>
          </div>
          <Toggle
            checked={getField('expandWorkTrace', config?.expandWorkTrace !== false) as boolean}
            onChange={(v) => setField('expandWorkTrace', v)}
          />
        </div>
      </ChannelCard>

      {/* Feishu / Lark */}
      <ChannelCard name={t('settings.channels.feishu')}>
        <div className="flex items-center justify-between">
          <label className="text-sm">{t('settings.channels.enabled')}</label>
          <Toggle checked={feishuEnabled} onChange={(v) => setField('feishu.enabled', v)} />
        </div>
        {feishuEnabled ? renderAccountList('feishu') : null}
      </ChannelCard>

      {/* Telegram */}
      <ChannelCard name="Telegram">
        <div className="flex items-center justify-between">
          <label className="text-sm">{t('settings.channels.enabled')}</label>
          <Toggle checked={telegramEnabled} onChange={(v) => setField('telegram.enabled', v)} />
        </div>
        {telegramEnabled ? renderAccountList('telegram') : null}
      </ChannelCard>

      {/* WeChat */}
      <ChannelCard name={t('settings.channels.wechat')}>
        <div className="flex items-center justify-between">
          <label className="text-sm">{t('settings.channels.enabled')}</label>
          <Toggle checked={wechatEnabled} onChange={(v) => setField('wechat.enabled', v)} />
        </div>
        {wechatEnabled ? renderAccountList('wechat') : null}
      </ChannelCard>

      {/* QQ */}
      <ChannelCard name="QQ">
        <div className="flex items-center justify-between">
          <label className="text-sm">{t('settings.channels.enabled')}</label>
          <Toggle checked={qqEnabled} onChange={(v) => setField('qq.enabled', v)} />
        </div>
        {qqEnabled ? renderAccountList('qq') : null}
      </ChannelCard>

      {/* Reconfigure confirmation */}
      {confirmTarget && (
        <div className="fixed inset-0 z-[110] flex items-center justify-center p-4">
          <div className="absolute inset-0 bg-black/40" onClick={() => setConfirmTarget(null)} />
          <div className="relative w-full max-w-sm rounded-xl border border-amber-200 dark:border-amber-800 bg-white dark:bg-neutral-900 shadow-2xl p-5 space-y-4">
            <div className="flex items-start gap-3">
              <span className="text-amber-500 text-xl leading-none mt-0.5">⚠</span>
              <div>
                <h4 className="text-sm font-semibold text-neutral-900 dark:text-neutral-100">
                  {t('settings.channels.qrReconfigureTitle')}
                </h4>
                <p className="text-sm text-neutral-600 dark:text-neutral-400 mt-1">
                  {t('settings.channels.qrReconfigureMessage', {
                    channel: confirmTarget.label,
                  })}
                </p>
              </div>
            </div>
            <div className="flex justify-end gap-2">
              <button
                onClick={() => setConfirmTarget(null)}
                className="px-3 py-1.5 text-xs font-medium rounded-md border border-neutral-300 dark:border-neutral-600 text-neutral-600 dark:text-neutral-300 hover:bg-neutral-100 dark:hover:bg-neutral-800 transition-colors"
              >
                {t('common.cancel')}
              </button>
              <button
                onClick={() => {
                  const target = confirmTarget;
                  setConfirmTarget(null);
                  setQrModal(target);
                }}
                className="px-3 py-1.5 text-xs font-medium rounded-md bg-blue-600 text-white hover:bg-blue-700 transition-colors"
              >
                {t('settings.channels.scanQrToConfigure')}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* QR Code Modal */}
      {qrModal && (
        <QRCodeModal
          channel={qrModal.channel}
          channelLabel={qrModal.label}
          accountId={qrModal.accountId}
          feishuRegion={
            qrModal.channel === 'feishu'
              ? ((): string => {
                  const acc = accountsFor('feishu')[qrModal.index];
                  return str(acc?.region, feishuRegion) || 'feishu';
                })()
              : undefined
          }
          onClose={() => setQrModal(null)}
          onComplete={(credentials) =>
            handleQrComplete(qrModal.channel, qrModal.index, qrModal.accountId, credentials)
          }
        />
      )}
    </div>
  );
}
