import { afterEach, describe, expect, it } from 'vitest';
import {
  createWindowsHelperServer,
  type WindowsHelperServer,
} from '../../src/computer-use/windows-helper/server.js';
import { RemoteUiaClient } from '../../src/computer-use/win-uia/remote-uia-client.js';
import { WindowsHelperProvider } from '../../src/computer-use/providers/windows-helper.js';
import type {
  UiaRequestOptions,
  UiaRequester,
  UiaResult,
} from '../../src/computer-use/win-uia/uia-client.js';

const TOKEN = 'test-token';
const servers: WindowsHelperServer[] = [];

class FakeUia implements UiaRequester {
  readonly calls: Array<{
    cmd: string;
    payload: Record<string, unknown>;
    opts?: UiaRequestOptions;
  }> = [];
  response: UiaResult = { ok: true, result: { pong: true } };

  async request(
    cmd: string,
    payload: Record<string, unknown> = {},
    opts?: UiaRequestOptions,
  ): Promise<UiaResult> {
    this.calls.push({ cmd, payload, opts });
    return this.response;
  }
}

async function start(fake: FakeUia): Promise<{ helper: WindowsHelperServer; url: string }> {
  const helper = createWindowsHelperServer({
    client: fake,
    token: TOKEN,
    host: '127.0.0.1',
    port: 0,
  });
  servers.push(helper);
  const address = await helper.start();
  return { helper, url: `http://127.0.0.1:${address.port}` };
}

afterEach(async () => {
  while (servers.length > 0) await servers.pop()!.stop();
});

function authedFetch(url: string, init: RequestInit = {}): Promise<Response> {
  return fetch(url, {
    ...init,
    headers: { authorization: `Bearer ${TOKEN}`, ...(init.headers ?? {}) },
  });
}

describe('Windows CUA helper server', () => {
  it('serves health only with the bearer token', async () => {
    const fake = new FakeUia();
    const { url } = await start(fake);

    expect((await fetch(`${url}/health`)).status).toBe(401);
    const response = await authedFetch(`${url}/health`);
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({
      ok: true,
      service: 'ohmyagent-cua-helper',
      interactive: expect.any(Boolean),
    });
  });

  it('forwards an allowlisted command and strips protocol fields from the payload', async () => {
    const fake = new FakeUia();
    fake.response = { ok: true, result: { apps: ['APP|notepad|1|42|Untitled'] } };
    const { url } = await start(fake);

    const response = await authedFetch(`${url}/v1/request`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ cmd: 'list-apps', payload: { id: 99, cmd: 'evil', ignored: true } }),
    });

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      ok: true,
      result: { apps: ['APP|notepad|1|42|Untitled'] },
    });
    expect(fake.calls).toHaveLength(1);
    expect(fake.calls[0].cmd).toBe('list-apps');
    expect(fake.calls[0].payload).toEqual({ ignored: true });
  });

  it('rejects commands outside the UIA allowlist', async () => {
    const fake = new FakeUia();
    const { url } = await start(fake);

    const response = await authedFetch(`${url}/v1/request`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ cmd: 'quit' }),
    });

    expect(response.status).toBe(400);
    expect(fake.calls).toHaveLength(0);
  });

  it('allows the restore-foreground hand-back command', async () => {
    const fake = new FakeUia();
    fake.response = { ok: true, result: { restored: true } };
    const { url } = await start(fake);

    const response = await authedFetch(`${url}/v1/request`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ cmd: 'restore-foreground', payload: { hwnd: 42 } }),
    });

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ ok: true, result: { restored: true } });
    expect(fake.calls[0]).toMatchObject({
      cmd: 'restore-foreground',
      payload: { hwnd: 42 },
    });
  });

  it('passes UIA errors through as a successful HTTP response', async () => {
    const fake = new FakeUia();
    fake.response = { ok: false, error: { code: 'ELEMENT_STALE_TREE', message: 'stale' } };
    const { url } = await start(fake);

    const response = await authedFetch(`${url}/v1/request`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ cmd: 'click-element', payload: { elementId: 'win-1:1:1' } }),
    });

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      ok: false,
      error: { code: 'ELEMENT_STALE_TREE', message: 'stale' },
    });
  });
});

describe('RemoteUiaClient', () => {
  it('sends the bearer token and maps a result', async () => {
    const fake = new FakeUia();
    const { url } = await start(fake);
    const client = new RemoteUiaClient({ baseUrl: url, token: TOKEN });

    await expect(client.request('ping')).resolves.toEqual({ ok: true, result: { pong: true } });
    expect(fake.calls[0].cmd).toBe('ping');
  });

  it('passes action witness/effect metadata through the helper unchanged', async () => {
    const fake = new FakeUia();
    fake.response = {
      ok: true,
      result: {
        clicked: true,
        mechanism: 'physical:keyboard',
        focusStolen: true,
        foregroundRestored: false,
      },
    };
    const { url } = await start(fake);
    const client = new RemoteUiaClient({ baseUrl: url, token: TOKEN });

    await expect(client.request('press-key', { hwnd: 1, key: 'Enter' })).resolves.toEqual({
      ok: true,
      result: {
        clicked: true,
        mechanism: 'physical:keyboard',
        focusStolen: true,
        foregroundRestored: false,
      },
    });
    expect(fake.calls[0].cmd).toBe('press-key');
  });

  it('reports an auth failure instead of throwing', async () => {
    const fake = new FakeUia();
    const { url } = await start(fake);
    const client = new RemoteUiaClient({ baseUrl: url, token: 'wrong' });

    await expect(client.request('ping')).resolves.toMatchObject({
      ok: false,
      error: { code: 'AUTH_FAILED' },
    });
  });

  it('reports a transport failure when the helper is gone', async () => {
    const client = new RemoteUiaClient({
      baseUrl: 'http://127.0.0.1:1',
      token: TOKEN,
      timeoutMs: 1000,
    });

    await expect(client.request('ping')).resolves.toMatchObject({
      ok: false,
      error: { code: 'TRANSPORT' },
    });
  });
});

describe('WindowsHelperProvider', () => {
  it('uses the remote UIA transport for status and app listing', async () => {
    const fake = new FakeUia();
    fake.response = { ok: true, result: { apps: ['APP|notepad|7|42|Untitled'] } };
    const { url } = await start(fake);
    const provider = new WindowsHelperProvider({ url, token: TOKEN });

    expect(provider.providerId).toBe('windows:helper');
    expect(await provider.getStatus({ sessionPath: '', agentId: '' })).toMatchObject({
      providerId: 'windows:helper',
      available: true,
    });
    const apps = await provider.listApps({ sessionPath: '', agentId: '' });
    expect(apps).toEqual([
      {
        appId: 'notepad',
        name: 'notepad',
        pid: 7,
        running: true,
        windows: [{ windowId: '42', title: 'Untitled', isOnScreen: true }],
      },
    ]);
  });
});
