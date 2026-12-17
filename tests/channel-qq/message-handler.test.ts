import { describe, it, expect, vi } from 'vitest';
import type { Logger } from 'pino';
import { setupMessageHandlers } from '../../extensions/channel-qq/message-handler.js';
import type { QQGateway } from '../../extensions/channel-qq/qq-gateway.js';
import type { QQConfig, QQWsPayload } from '../../extensions/channel-qq/qq-types.js';
import type { AgentService } from '../../src/agent/agent-service.js';
import type { ExtensionAPI } from '../../src/extensions/types.js';
import { i18n } from '../../src/i18n/index.js';

/**
 * The smallest wiring `setupMessageHandlers` needs: a gateway that only records
 * its event handler, an agent service that only records execution, and a config
 * with no allowlists. Nothing here touches the network.
 */
function createHarness(): {
  dispatch: (payload: QQWsPayload) => Promise<void>;
  sendRestApi: ReturnType<typeof vi.fn>;
  execute: ReturnType<typeof vi.fn>;
  logger: Logger;
} {
  let handler: ((payload: QQWsPayload) => Promise<void>) | undefined;
  const sendRestApi = vi.fn(async () => ({ id: 'sent-1' }));
  const gateway = {
    onEvent: (h: (payload: QQWsPayload) => Promise<void>) => {
      handler = h;
    },
    setApprovalHandler: vi.fn(),
    sendRestApi,
  } as unknown as QQGateway;

  const execute = vi.fn(async () => ({}));
  const agentService = {
    execute,
    isRunning: vi.fn(() => false),
    resolveFirstPendingQuestion: vi.fn(),
    steer: vi.fn(),
  } as unknown as AgentService;

  const logger = {
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
  } as unknown as Logger;

  const api = {
    getService: vi.fn(() => undefined),
    getConfig: vi.fn(() => ({
      footer: {},
      tools: { fileRead: { allowedRoots: [], deniedPatterns: [] } },
    })),
  } as unknown as ExtensionAPI;

  const config = {
    enabled: true,
    appId: 'app',
    clientSecret: 'secret',
    sandbox: false,
    allowedUsers: [],
    allowedGroups: [],
    streamMode: 'send',
    textLimit: 2000,
  } as QQConfig;

  setupMessageHandlers(gateway, config, agentService, undefined, logger, api);

  return {
    dispatch: (payload) => handler!(payload),
    sendRestApi,
    execute,
    logger,
  };
}

function groupMessage(id = 'm1'): QQWsPayload {
  return {
    op: 0,
    s: 1,
    t: 'GROUP_AT_MESSAGE_CREATE',
    d: {
      id,
      content: '<@!bot> hello group',
      timestamp: '1700000000',
      author: { user_openid: 'user-1' },
      group_openid: 'group-1',
    },
  } as QQWsPayload;
}

function c2cMessage(): QQWsPayload {
  return {
    op: 0,
    s: 1,
    t: 'C2C_MESSAGE_CREATE',
    d: {
      id: 'm2',
      content: 'hello private',
      timestamp: '1700000000',
      author: { user_openid: 'user-1' },
    },
  } as QQWsPayload;
}

describe('QQ group gate', () => {
  it('refuses a group message and never invokes the agent', async () => {
    const harness = createHarness();

    await harness.dispatch(groupMessage('m1'));

    expect(harness.execute).not.toHaveBeenCalled();
    expect(harness.sendRestApi).toHaveBeenCalledTimes(1);
    const [method, path, body] = harness.sendRestApi.mock.calls[0];
    expect(method).toBe('POST');
    expect(path).toBe('/v2/groups/group-1/messages');
    expect(body.markdown.content).toBe(i18n.t('bots:group.refused'));
  });

  it('sends the refusal only once per group inside the throttle window', async () => {
    const harness = createHarness();

    await harness.dispatch(groupMessage('m1'));
    await harness.dispatch(groupMessage('m2'));

    expect(harness.sendRestApi).toHaveBeenCalledTimes(1);
    expect(harness.execute).not.toHaveBeenCalled();
  });

  it('keeps answering C2C messages', async () => {
    const harness = createHarness();

    await harness.dispatch(c2cMessage());

    await vi.waitFor(() => expect(harness.execute).toHaveBeenCalledTimes(1));
    expect(harness.execute.mock.calls[0][0]).toBe('hello private');
  });
});
