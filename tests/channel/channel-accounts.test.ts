import { describe, it, expect } from 'vitest';
import {
  accountChannelKey,
  allowedUsersForChannel,
  baseChannel,
  configuredAccountName,
  resolveFeishuAccounts,
  resolveQQAccounts,
  resolveTelegramAccounts,
  resolveWechatAccounts,
  splitSessionSlot,
} from '../../src/channel/channel-accounts.js';
import { inferChannel, isInboxChannel } from '../../src/memory/session-channel.js';

describe('channel account keys', () => {
  it('keeps the legacy/default account on the bare channel key', () => {
    expect(accountChannelKey('telegram', 'default')).toBe('telegram');
    expect(accountChannelKey('telegram', undefined)).toBe('telegram');
    expect(accountChannelKey('telegram', 'sales')).toBe('telegram:sales');
    expect(baseChannel('telegram:sales')).toBe('telegram');
    expect(baseChannel('telegram')).toBe('telegram');
  });

  it('resolves legacy single-account sections as one default account', () => {
    const accounts = resolveTelegramAccounts({
      enabled: true,
      botToken: '123:abc',
      botName: 'Legacy',
    } as any);
    expect(accounts).toHaveLength(1);
    expect(accounts[0]).toMatchObject({
      id: 'default',
      key: 'telegram',
      name: 'Legacy',
      enabled: true,
      config: { botToken: '123:abc', mode: 'polling', textLimit: 4096 },
    });
  });

  it('resolves explicit account arrays with account-scoped keys and independent settings', () => {
    const accounts = resolveTelegramAccounts({
      enabled: true,
      accounts: [
        { id: 'default', name: 'Primary', enabled: true, botToken: 't1', mode: 'polling' },
        { id: 'sales', name: 'Sales', enabled: true, botToken: 't2', mode: 'webhook' },
        { id: 'off', name: 'Off', enabled: false, botToken: 't3' },
      ],
    } as any);
    expect(accounts.map((a) => a.key)).toEqual(['telegram', 'telegram:sales', 'telegram:off']);
    expect(accounts[1].config.botToken).toBe('t2');
    expect(accounts[1].config.mode).toBe('webhook');
    expect(accounts[2].enabled).toBe(false);
  });

  it('gives each WeChat account its own default cursor directory', () => {
    const accounts = resolveWechatAccounts({
      enabled: true,
      accounts: [
        { id: 'default', enabled: true, botToken: 'a' },
        { id: 'ops', enabled: true, botToken: 'b' },
      ],
    } as any);
    expect(accounts[0].config.cursorDir).toBe('./data/wechat');
    expect(accounts[1].config.cursorDir).toBe('./data/wechat/ops');
  });

  it('resolves feishu/qq accounts and finds per-account allowed users', () => {
    const config = {
      feishu: {
        enabled: true,
        accounts: [
          {
            id: 'a1',
            name: 'Feishu A',
            enabled: true,
            appId: 'cli_1',
            appSecret: 's1',
            region: 'feishu',
            wsEnabled: true,
            allowedUsers: ['ou_1'],
          },
        ],
      },
      qq: {
        enabled: true,
        accounts: [
          {
            id: 'q1',
            enabled: true,
            appId: 'app1',
            clientSecret: 'sec1',
            allowedUsers: ['qq_user'],
          },
        ],
      },
    } as any;
    const feishu = resolveFeishuAccounts(config.feishu);
    expect(feishu[0]).toMatchObject({ key: 'feishu:a1', name: 'Feishu A', enabled: true });
    expect(feishu[0].config.wsEnabled).toBe(true);
    expect(resolveQQAccounts(config.qq)[0].key).toBe('qq:q1');
    expect(allowedUsersForChannel(config, 'feishu:a1')).toEqual(['ou_1']);
    expect(allowedUsersForChannel(config, 'qq:q1')).toEqual(['qq_user']);
    expect(configuredAccountName(config, 'feishu:a1')).toBe('Feishu A');
    expect(configuredAccountName(config, 'qq:q1')).toBeUndefined();
  });
});

describe('account-scoped session slots', () => {
  it('infers the composite channel from account-scoped slots', () => {
    expect(inferChannel('telegram:sales:12345')).toBe('telegram:sales');
    expect(inferChannel('wechat:ops:wxid_abc')).toBe('wechat:ops');
    expect(inferChannel('qq:q1:c2c:openid_1')).toBe('qq:q1');
    expect(inferChannel('feishu:a1:oc_5f1e2d3c4b5a6978')).toBe('feishu:a1');
    // Legacy shapes stay untouched.
    expect(inferChannel('telegram:12345')).toBe('telegram');
    expect(inferChannel('qq:c2c:openid_1')).toBe('qq');
    expect(inferChannel('oc_5f1e2d3c4b5a6978')).toBe('feishu');
  });

  it('accepts account-scoped keys as inbox channels but rejects unknown bases', () => {
    expect(isInboxChannel('telegram:sales')).toBe(true);
    expect(isInboxChannel('discord:x')).toBe(false);
  });

  it('splits session slots into channel key and chat handle', () => {
    expect(splitSessionSlot('telegram:sales:12345')).toEqual({
      channel: 'telegram:sales',
      chatId: '12345',
    });
    expect(splitSessionSlot('telegram:12345')).toEqual({ channel: 'telegram', chatId: '12345' });
    expect(splitSessionSlot('wechat:ops:wxid_abc')).toEqual({
      channel: 'wechat:ops',
      chatId: 'wxid_abc',
    });
    expect(splitSessionSlot('qq:q1:c2c:openid_1')).toEqual({
      channel: 'qq:q1',
      chatId: 'c2c:openid_1',
    });
    expect(splitSessionSlot('feishu:a1:oc_chat')).toEqual({
      channel: 'feishu:a1',
      chatId: 'oc_chat',
    });
    expect(splitSessionSlot('feishu:oc_chat')).toEqual({ channel: 'feishu', chatId: 'oc_chat' });
    expect(splitSessionSlot('plain')).toBeNull();
  });
});
