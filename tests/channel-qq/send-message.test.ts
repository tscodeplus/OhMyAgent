import { describe, it, expect, vi } from 'vitest';
import {
  sendChunkedText,
  sendJobUpdateText,
  sendReply,
} from '../../extensions/channel-qq/send-message.js';
import type { QQGateway } from '../../extensions/channel-qq/qq-gateway.js';
import type { QQConfig } from '../../extensions/channel-qq/qq-types.js';

const ZWSP = '\u200B';

function fakeGateway(): { gateway: QQGateway; sendRestApi: ReturnType<typeof vi.fn> } {
  const sendRestApi = vi.fn(async () => ({ id: 'msg-1' }));
  return { gateway: { sendRestApi } as unknown as QQGateway, sendRestApi };
}

function fakeConfig(): QQConfig {
  return { textLimit: 2000 } as unknown as QQConfig;
}

/** Body of the last REST call the channel made. */
function lastBody(sendRestApi: ReturnType<typeof vi.fn>): Record<string, any> {
  const call = sendRestApi.mock.calls.at(-1);
  expect(call).toBeDefined();
  return call![2] as Record<string, any>;
}

describe('QQ sendReply — markdown body', () => {
  // QQ renders the markdown client-side with a CommonMark-style parser, so a
  // bold run wedged between a CJK letter and punctuation (`**“甲”**还是…`)
  // leaks its `**` unless the delimiters are rescued first.
  const quoted = '你的账户是**“一般账户”还是“临时账户”**吗';

  it('rescues CJK-quoted emphasis in the markdown body', async () => {
    const { gateway, sendRestApi } = fakeGateway();
    await sendReply(gateway, { text: quoted }, { openid: 'user-1' }, fakeConfig());

    const body = lastBody(sendRestApi);
    expect(body.markdown.content).toContain(`**${ZWSP}“一般账户”`);
    expect(body.markdown.content).toContain(`“临时账户”${ZWSP}**`);
  });

  it('leaves the plain-text fallback untouched (no invisible characters)', async () => {
    const { gateway, sendRestApi } = fakeGateway();
    await sendReply(gateway, { text: quoted }, { openid: 'user-1' }, fakeConfig());

    const body = lastBody(sendRestApi);
    expect(body.content).not.toContain(ZWSP);
  });

  it('does not rewrite markdown that already parses', async () => {
    const { gateway, sendRestApi } = fakeGateway();
    await sendReply(gateway, { text: '这是**加粗**文字' }, { openid: 'user-1' }, fakeConfig());

    expect(lastBody(sendRestApi).markdown.content).toBe('这是**加粗**文字');
  });

  it('applies to group chats as well', async () => {
    const { gateway, sendRestApi } = fakeGateway();
    await sendReply(gateway, { text: quoted }, { groupOpenid: 'group-1' }, fakeConfig());

    expect(lastBody(sendRestApi).markdown.content).toContain(`**${ZWSP}“一般账户”`);
  });
});

describe('QQ job-update delivery', () => {
  function failingGateway(): { gateway: QQGateway; sendRestApi: ReturnType<typeof vi.fn> } {
    const sendRestApi = vi.fn(async () => {
      throw new Error('QQ API POST /v2/users/user-1/messages failed (403): quota exhausted');
    });
    return { gateway: { sendRestApi } as unknown as QQGateway, sendRestApi };
  }

  it('counts a successful plain-text send', async () => {
    const { gateway } = fakeGateway();
    const result = await sendChunkedText(gateway, 'hello', { openid: 'user-1' }, 2000);
    expect(result).toEqual({ sent: 1, failed: 0 });
  });

  it('counts a failed media send instead of throwing it away', async () => {
    const { gateway } = failingGateway();
    const warn = vi.fn();
    const result = await sendChunkedText(
      gateway,
      '<qqimg>https://example.com/a.png</qqimg>',
      { openid: 'user-1' },
      2000,
      { warn },
    );
    expect(result).toEqual({ sent: 0, failed: 1 });
    expect(warn).toHaveBeenCalled();
  });

  it('rejects a job update when nothing was sent, so the core can queue the result', async () => {
    const { gateway } = failingGateway();
    await expect(
      sendJobUpdateText(gateway, 'plain result', { openid: 'user-1' }, 2000),
    ).rejects.toThrow();
  });

  it('rejects a job update whose media path sent nothing', async () => {
    const { gateway } = failingGateway();
    await expect(
      sendJobUpdateText(
        gateway,
        '<qqimg>https://example.com/a.png</qqimg>',
        { openid: 'user-1' },
        2000,
      ),
    ).rejects.toThrow(/not delivered/);
  });
});
