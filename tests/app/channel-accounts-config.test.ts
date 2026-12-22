import { describe, it, expect } from 'vitest';
import { configSchema } from '../../src/app/config.js';
import { jsConfigToYaml, yamlToAppConfigRaw } from '../../src/app/config-loader.js';

const base = { provider: { primary: 'openai/gpt-4o', api_key: 'k' } };

describe('multi-account channel config mapping', () => {
  it('maps accounts arrays from YAML and round-trips them through WebUI save', () => {
    const yaml = {
      ...base,
      channels: {
        feishu: {
          enabled: true,
          accounts: [
            {
              id: 'a1',
              name: 'Sales',
              enabled: true,
              app_id: 'cli_1',
              app_secret: 's1',
              region: 'lark',
              connection_mode: 'webhook',
            },
          ],
        },
        telegram: {
          enabled: true,
          accounts: [
            {
              id: 'tg1',
              enabled: true,
              bot_token: '123:abc',
              mode: 'webhook',
              webhook_url: 'https://example.com/webhook/telegram/tg1',
              webhook_secret: 'sec',
            },
          ],
        },
        wechat: {
          enabled: true,
          accounts: [{ id: 'wx1', enabled: true, bot_token: 'wx-token' }],
        },
        qq: {
          enabled: true,
          accounts: [{ id: 'q1', enabled: true, app_id: '1', client_secret: 'sec' }],
        },
      },
    };
    const parsed = configSchema.parse(yamlToAppConfigRaw(yaml));
    expect(parsed.feishu.accounts?.[0]).toMatchObject({
      id: 'a1',
      name: 'Sales',
      appId: 'cli_1',
      appSecret: 's1',
      region: 'lark',
      wsEnabled: false,
    });
    expect(parsed.telegram?.accounts?.[0]).toMatchObject({
      id: 'tg1',
      botToken: '123:abc',
      mode: 'webhook',
      webhookUrl: 'https://example.com/webhook/telegram/tg1',
    });
    expect(parsed.wechat?.accounts?.[0].botToken).toBe('wx-token');
    expect(parsed.qq?.accounts?.[0]).toMatchObject({ appId: '1', clientSecret: 'sec' });

    const backYaml = jsConfigToYaml(parsed as any, {});
    const back = configSchema.parse(yamlToAppConfigRaw(backYaml));
    expect(back.feishu.accounts).toEqual(parsed.feishu.accounts);
    expect(back.telegram?.accounts).toEqual(parsed.telegram?.accounts);
    expect(back.wechat?.accounts).toEqual(parsed.wechat?.accounts);
    expect(back.qq?.accounts).toEqual(parsed.qq?.accounts);
  });

  it('leaves legacy single-account YAML without an accounts key', () => {
    const raw = yamlToAppConfigRaw({
      ...base,
      channels: { telegram: { enabled: true, bot_token: '123:abc' } },
    }) as any;
    expect(raw.telegram.accounts).toBeUndefined();
    expect(raw.telegram.botToken).toBe('123:abc');
  });

  it('rejects duplicate account ids and ids containing a colon', () => {
    const duplicate = {
      ...base,
      channels: {
        telegram: {
          enabled: true,
          accounts: [
            { id: 'same', enabled: true, botToken: 't1' },
            { id: 'same', enabled: true, botToken: 't2' },
          ],
        },
      },
    };
    expect(() => configSchema.parse(yamlToAppConfigRaw(duplicate))).toThrow(/Duplicate account id/);

    const colon = {
      ...base,
      channels: {
        telegram: {
          enabled: true,
          accounts: [{ id: 'a:b', enabled: true, botToken: 't1' }],
        },
      },
    };
    expect(() => configSchema.parse(yamlToAppConfigRaw(colon))).toThrow();
  });
});
