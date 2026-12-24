import { describe, expect, it, vi } from 'vitest';
import type {
  StreamingSTTCallbacks,
  StreamingSTTOptions,
  StreamingSTTProvider,
  StreamingSTTSession,
} from '../../src/media-providers/stt/streaming.js';
import { createResilientSTTProvider } from '../../src/voice/provider-fallback.js';

const sttOpts: StreamingSTTOptions = {
  model: 'm',
  sampleRate: 16000,
  channels: 1,
};

function sleepMs(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function makeSession(): StreamingSTTSession {
  return {
    pushPcm: () => undefined,
    endUtterance: () => undefined,
    cancelUtterance: () => undefined,
    close: async () => undefined,
  };
}

describe('resilient STT reconnect cap', () => {
  it('keeps continuous audio frames from rearming unlimited reconnect attempts', async () => {
    const wrappedCallbacks: StreamingSTTCallbacks[] = [];
    let first = true;
    const primary: StreamingSTTProvider = {
      id: 'p',
      open: vi.fn(async (_opts: StreamingSTTOptions, cb: StreamingSTTCallbacks) => {
        if (first) {
          first = false;
          wrappedCallbacks.push(cb);
          return makeSession();
        }
        throw new Error('provider still down');
      }),
    };
    const provider = createResilientSTTProvider(primary, { retryDelayMs: 0 });
    const session = await provider.open(sttOpts, { onFinal: vi.fn() });

    wrappedCallbacks[0]!.onError?.(new Error('socket lost'));
    // Continuous server-VAD frames keep arriving while the reconnect attempts
    // fail. The runtime attempt plus MAX_AUTO_RECONNECT_FAILURES lazy attempts
    // are the hard ceiling (initial open + 1 runtime attempt + 3 lazy retries).
    const pump = (async () => {
      for (let i = 0; i < 60; i++) {
        session.pushPcm(Buffer.from([i]));
        await sleepMs(5);
      }
    })();

    await vi.waitFor(() => expect(primary.open).toHaveBeenCalledTimes(5), { timeout: 2_000 });
    await pump;
    await sleepMs(120);
    session.endUtterance();
    await sleepMs(50);

    expect(primary.open).toHaveBeenCalledTimes(5);
    await session.close();
  });

  it('bounds repeated reconnect replay failures instead of resetting the budget each time', async () => {
    const sessions: StreamingSTTSession[] = [];
    const primary: StreamingSTTProvider = {
      id: 'p',
      open: vi.fn(async () => {
        const session: StreamingSTTSession = {
          pushPcm: () => undefined,
          endUtterance: () => {
            throw new Error('replay rejected');
          },
          cancelUtterance: () => undefined,
          close: async () => undefined,
        };
        sessions.push(session);
        return session;
      }),
    };
    const provider = createResilientSTTProvider(primary, { retryDelayMs: 0 });
    const onError = vi.fn();
    const session = await provider.open(sttOpts, { onFinal: vi.fn(), onError });

    // Initial endUtterance throws -> runtime reconnect; every reopened session
    // also throws immediately on replay, which must consume the failure cap.
    session.endUtterance();
    await vi.waitFor(() => expect(primary.open).toHaveBeenCalledTimes(6), { timeout: 2_000 });
    await sleepMs(220);
    session.endUtterance();
    await sleepMs(80);

    expect(primary.open).toHaveBeenCalledTimes(6);
    expect(sessions).toHaveLength(6);
    expect(onError).toHaveBeenCalledTimes(1);
    await session.close();
  });
});
