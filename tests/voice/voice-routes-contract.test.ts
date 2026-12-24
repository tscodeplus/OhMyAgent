/**
 * `/ws/voice` upgrade rejection + frame-ordering contract.
 *
 * Upgrade rejections must reach a browser as a protocol `error` frame followed
 * by a documented close code (so the WebUI can distinguish busy/unauthorized/
 * rate-limited/disabled from a generic connection_lost), while non-WebSocket
 * callers keep the HTTP status. Frames sent by a client (`call.start`/`ptt.start`
 * then PCM) must be handled in arrival order on one ordered chain.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import Fastify from 'fastify';
import WebSocket from 'ws';
import {
  closeCodeForVoiceError,
  registerVoiceRoutes,
  VOICE_WS_PATH,
} from '../../src/app/webui/voice-routes.js';
import { resetWebUIToken } from '../../src/app/webui-auth.js';
import { VoiceServiceError, type VoiceCallHandle } from '../../src/voice/service.js';
import type { VoiceServiceLogger } from '../../src/voice/service.js';
import type { VoiceSocketLike } from '../../src/voice/types.js';

const TOKEN = 'voice-contract-token';
const silentLogger: VoiceServiceLogger = { warn: vi.fn() } as unknown as VoiceServiceLogger;

interface ClientResult {
  messages: Array<Record<string, unknown>>;
  closeCode: number;
  closeReason: string;
}

interface TestServer {
  app: ReturnType<typeof Fastify>;
  url: (params: string) => string;
}

const servers: TestServer[] = [];
const sockets: WebSocket[] = [];

function voiceConfig(overrides: Record<string, unknown> = {}): any {
  return {
    voice: {
      enabled: true,
      stt: { provider: 'mock', model: 'mock-stt' },
      tts: { provider: 'mock', sampleRate: 24000 },
      ...overrides,
    },
  };
}

async function startServer(
  config: any,
  voiceService: any,
  options: { trustProxy?: boolean } = {},
): Promise<TestServer> {
  const app = Fastify({ logger: false });
  const db = {
    prepare: () => ({
      get: (sessionId: string) => (sessionId === 'sess-1' ? { project_id: 'proj-1' } : undefined),
    }),
  };
  const projectStore = {
    getById: (id: string) => (id === 'proj-1' ? { id, agent_id: 'a' } : undefined),
  };
  registerVoiceRoutes(app, {
    voiceService,
    getConfig: () => config,
    projectStore: projectStore as never,
    db: db as never,
    logger: silentLogger,
    ...(options.trustProxy === undefined ? {} : { trustProxy: options.trustProxy }),
  });
  const address = await app.listen({ port: 0, host: '127.0.0.1' });
  const port = Number(new URL(address).port);
  const server = {
    app,
    url: (params: string) => `ws://127.0.0.1:${port}${VOICE_WS_PATH}${params}`,
  };
  servers.push(server);
  return server;
}

/** Open a WebSocket (optionally with extra headers) and collect frames + close. */
function connect(url: string, headers?: Record<string, string>): Promise<ClientResult> {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url, headers ? { headers } : undefined);
    sockets.push(ws);
    const messages: Array<Record<string, unknown>> = [];
    const timeout = setTimeout(() => {
      ws.terminate();
      reject(new Error(`timed out waiting for close on ${url}`));
    }, 5000);
    ws.on('message', (data, isBinary) => {
      if (isBinary) return;
      try {
        messages.push(JSON.parse(data.toString()) as Record<string, unknown>);
      } catch {
        /* ignore malformed */
      }
    });
    ws.on('unexpected-response', (_req, res) => {
      clearTimeout(timeout);
      reject(new Error(`unexpected HTTP ${res.statusCode} for ${url}`));
    });
    ws.on('error', (err) => {
      clearTimeout(timeout);
      reject(err);
    });
    ws.on('close', (code, reason) => {
      clearTimeout(timeout);
      resolve({ messages, closeCode: code, closeReason: reason.toString() });
    });
  });
}

function expectErrorFrame(result: ClientResult, code: string, closeCode: number): void {
  const errors = result.messages.filter((m) => m.type === 'error');
  expect(errors).toHaveLength(1);
  expect(errors[0]).toMatchObject({ type: 'error', code, recoverable: false });
  expect(result.closeCode).toBe(closeCode);
  expect(result.closeReason).toBe(code);
}

afterEach(async () => {
  for (const ws of sockets.splice(0)) {
    try {
      ws.terminate();
    } catch {
      /* already closed */
    }
  }
  for (const server of servers.splice(0)) {
    await server.app.close();
  }
  resetWebUIToken();
  delete process.env.WEBUI_TOKEN;
  vi.clearAllMocks();
});

describe('/ws/voice upgrade rejection contract', () => {
  it('maps pre-upgrade rejections to error frames and documented close codes', async () => {
    process.env.WEBUI_TOKEN = TOKEN;
    resetWebUIToken();
    const service = {
      hasActiveCallForSession: vi.fn(() => false),
      getActiveCallInfo: vi.fn(
        (
          _callId: string,
        ): { projectId: string; sessionId: string; resumable: boolean } | undefined => undefined,
      ),
      activeCallCount: 0,
    };
    const server = await startServer(voiceConfig(), service);

    // Missing/invalid token -> 4401 unauthorized.
    const unauthorized = await connect(server.url('?projectId=proj-1&sessionId=sess-1'));
    expectErrorFrame(unauthorized, 'unauthorized', 4401);

    // Missing projectId/sessionId query -> 4400 malformed request.
    const missing = await connect(server.url(`?token=${TOKEN}&projectId=proj-1`));
    expectErrorFrame(missing, 'missing_project_or_session', 4400);

    const noSession = await connect(
      server.url(`?token=${TOKEN}&projectId=proj-1&sessionId=missing`),
    );
    expectErrorFrame(noSession, 'session_not_found', 4404);

    const noProject = await connect(
      server.url(`?token=${TOKEN}&projectId=missing&sessionId=sess-1`),
    );
    expectErrorFrame(noProject, 'project_not_found', 4404);

    // Reconnect validation: missing call -> 4404, non-resumable -> 4409.
    const noCall = await connect(
      server.url(`?token=${TOKEN}&projectId=proj-1&sessionId=sess-1&callId=missing`),
    );
    expectErrorFrame(noCall, 'call_not_found', 4404);

    service.getActiveCallInfo.mockReturnValueOnce({
      projectId: 'proj-1',
      sessionId: 'sess-1',
      resumable: false,
    });
    const notResumable = await connect(
      server.url(`?token=${TOKEN}&projectId=proj-1&sessionId=sess-1&callId=call-1`),
    );
    expectErrorFrame(notResumable, 'call_not_resumable', 4409);

    // Existing active call for the session -> 4409 busy.
    service.hasActiveCallForSession.mockReturnValue(true);
    const busy = await connect(server.url(`?token=${TOKEN}&projectId=proj-1&sessionId=sess-1`));
    expectErrorFrame(busy, 'call_already_active', 4409);
  });

  it('sends voice_disabled as 4503 over an accepted socket', async () => {
    process.env.WEBUI_TOKEN = TOKEN;
    resetWebUIToken();
    const server = await startServer(voiceConfig({ enabled: false }), {});
    const result = await connect(server.url(`?token=${TOKEN}&projectId=proj-1&sessionId=sess-1`));
    expectErrorFrame(result, 'voice_disabled', 4503);
  });

  it('rate-limits per forwarded client behind a trusted local proxy (4429)', async () => {
    process.env.WEBUI_TOKEN = TOKEN;
    resetWebUIToken();
    const server = await startServer(
      voiceConfig({
        rateLimit: {
          maxConcurrentCalls: 4,
          maxAttemptsPerIp: 1,
          attemptWindowSec: 60,
          maxCallsPerIp: 4,
          callWindowSec: 600,
        },
      }),
      { hasActiveCallForSession: () => false, activeCallCount: 0 },
    );

    // Same forwarded client second attempt is rate-limited.
    const first = await connect(server.url('?projectId=proj-1&sessionId=sess-1'), {
      'x-forwarded-for': '203.0.113.7',
    });
    expectErrorFrame(first, 'unauthorized', 4401);
    const second = await connect(server.url('?projectId=proj-1&sessionId=sess-1'), {
      'x-forwarded-for': '203.0.113.7',
    });
    expectErrorFrame(second, 'rate_limited', 4429);

    // A different client behind the same proxy gets its own bucket.
    const otherClient = await connect(server.url('?projectId=proj-1&sessionId=sess-1'), {
      'x-forwarded-for': '203.0.113.8',
    });
    expectErrorFrame(otherClient, 'unauthorized', 4401);
  });

  it('maps openCall failures to protocol error frames and close codes', async () => {
    process.env.WEBUI_TOKEN = TOKEN;
    resetWebUIToken();
    const service = {
      hasActiveCallForSession: vi.fn(() => false),
      getActiveCallInfo: vi.fn(() => undefined),
      activeCallCount: 0,
      openCall: vi.fn(() => {
        throw new VoiceServiceError('provider_unavailable', 'Voice STT provider is unavailable');
      }),
      reattachCall: vi.fn(),
    };
    const server = await startServer(voiceConfig(), service);
    const result = await connect(server.url(`?token=${TOKEN}&projectId=proj-1&sessionId=sess-1`));
    expectErrorFrame(result, 'provider_unavailable', 4503);
    expect(result.messages[0]).toMatchObject({
      message: expect.stringContaining('STT provider'),
    });
    expect(closeCodeForVoiceError('session_busy')).toBe(4409);
    expect(closeCodeForVoiceError('call_rate_limited')).toBe(4429);
    expect(closeCodeForVoiceError('call_capacity')).toBe(4503);
    expect(closeCodeForVoiceError('voice_disabled')).toBe(4503);
    expect(closeCodeForVoiceError('call_ownership_mismatch')).toBe(4403);
    expect(closeCodeForVoiceError('unknown_code')).toBe(1011);
  });

  it('preserves HTTP status codes for non-WebSocket callers of the upgrade listener', async () => {
    process.env.WEBUI_TOKEN = TOKEN;
    resetWebUIToken();
    const server = await startServer(voiceConfig({ enabled: false }), {});
    const listeners = server.app.server.listeners('upgrade') as Array<(...args: any[]) => void>;
    const listener = listeners.at(-1)!;
    const socket = { write: vi.fn((_data: string) => true), destroy: vi.fn() };
    const request = {
      url: `${VOICE_WS_PATH}?token=${TOKEN}&projectId=proj-1&sessionId=sess-1`,
      method: 'GET',
      headers: { host: 'localhost' },
      socket: { remoteAddress: '127.0.0.1' },
    };
    listener(request, socket, Buffer.alloc(0));
    expect(socket.write.mock.calls[0][0]).toContain('503 Service Unavailable');
    expect(socket.write.mock.calls[0][0]).toContain('voice_disabled');
    expect(socket.destroy).toHaveBeenCalled();
  });
});

describe('/ws/voice frame ordering', () => {
  it('applies JSON control frames before PCM frames sent immediately after them', async () => {
    process.env.WEBUI_TOKEN = TOKEN;
    resetWebUIToken();
    const events: string[] = [];
    const service = {
      hasActiveCallForSession: vi.fn(() => false),
      activeCallCount: 0,
      openCall: vi.fn((ws: VoiceSocketLike) => {
        const handle: VoiceCallHandle = {
          callId: 'call-order',
          projectId: 'proj-1',
          sessionId: 'sess-1',
          ws,
          session: {} as never,
          handleJson: async (msg) => {
            // Simulate async control handling (e.g. opening STT/VAD state).
            await new Promise((resolve) => setTimeout(resolve, 20));
            events.push(`json:${(msg as { type?: string }).type ?? 'unknown'}`);
          },
          handleBinary: () => {
            events.push('binary');
          },
          dispose: async () => {},
          getState: () => 'listening' as never,
          isCurrentSocket: (socket) => socket === ws,
          handleSocketDrop: () => {},
        };
        return handle;
      }),
    };
    const server = await startServer(voiceConfig(), service);

    const ws = new WebSocket(server.url(`?token=${TOKEN}&projectId=proj-1&sessionId=sess-1`));
    sockets.push(ws);
    await new Promise<void>((resolve, reject) => {
      ws.once('open', () => resolve());
      ws.once('error', (err) => reject(err));
    });
    ws.send(JSON.stringify({ type: 'call.start' }));
    ws.send(Buffer.alloc(320, 0));
    ws.send(Buffer.alloc(320, 0));

    await vi.waitFor(
      () => {
        expect(events).toEqual(['json:call.start', 'binary', 'binary']);
      },
      { timeout: 3000 },
    );
    ws.close();
  });
});

describe('/api/voice/status capability honesty', () => {
  it('advertises only the implemented server isolation mode, never client', async () => {
    const app = Fastify({ logger: false });
    let current: any = {
      voice: {
        enabled: true,
        stt: { provider: 'mock' },
        tts: { provider: 'mock' },
        isolation: { enabled: true, location: 'client', provider: 'alkove' },
      },
    };
    registerVoiceRoutes(app, {
      getConfig: () => current,
      projectStore: { getById: () => undefined } as never,
      db: { prepare: () => ({ get: () => undefined }) } as never,
      logger: silentLogger,
    });
    process.env.WEBUI_TOKEN = TOKEN;
    resetWebUIToken();

    const auth = { authorization: `Bearer ${TOKEN}` };
    const clientMode = await app.inject({
      method: 'GET',
      url: '/api/voice/status',
      headers: auth,
    });
    expect(clientMode.json().capabilities.isolation).toBe('off');

    current.voice.isolation.location = 'server';
    const serverMode = await app.inject({
      method: 'GET',
      url: '/api/voice/status',
      headers: auth,
    });
    expect(serverMode.json().capabilities.isolation).toBe('server');
    // Config `voiceApproval: true` is accepted/read but unsupported spoken
    // approval must not be advertised as a working capability.
    current.voice.output = { voiceApproval: true };
    const approval = await app.inject({
      method: 'GET',
      url: '/api/voice/status',
      headers: auth,
    });
    expect(approval.json().capabilities.voiceApproval).toBe(false);
    await app.close();
  });
});
