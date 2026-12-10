import { afterEach, describe, expect, it } from 'vitest';
import {
  createAssistantMessageEventStream,
  registerApiProvider,
  resetApiProviders,
  streamSimple,
  unregisterApiProviders,
  type Model,
  type SimpleStreamOptions,
} from '@earendil-works/pi-ai';

/**
 * `google-interactions` (Google AI Ultra) authenticates with an
 * `Authorization` header, not an `apiKey`. The legacy compat path never runs
 * provider-owned auth, so it bridges `apiKey` into the header. These tests pin
 * that bridge without touching the network.
 */

const MODEL = {
  id: 'gemini-4-hydrogen',
  name: 'Gemini 4 Hydrogen',
  api: 'google-interactions',
  provider: 'google-ai-ultra',
  baseUrl: 'https://example.invalid',
  input: ['text'],
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
  contextWindow: 1_000,
  maxTokens: 100,
} as unknown as Model<'google-interactions'>;

let seen: SimpleStreamOptions | undefined;

function stubInteractionsApi(api: string): void {
  const stream = (_model: unknown, _context: unknown, options: unknown) => {
    seen = options as SimpleStreamOptions;
    return createAssistantMessageEventStream();
  };
  registerApiProvider(
    { api: api as never, stream: stream as never, streamSimple: stream as never },
    'test-auth',
  );
}

afterEach(() => {
  seen = undefined;
  unregisterApiProviders('test-auth');
  resetApiProviders();
});

describe('compat Authorization bridge', () => {
  it('turns apiKey into a Bearer header for google-interactions', () => {
    stubInteractionsApi('google-interactions');
    streamSimple(MODEL, { messages: [] } as never, { apiKey: 'oauth-token' });
    expect(seen?.headers?.Authorization).toBe('Bearer oauth-token');
  });

  it('keeps an explicit Authorization header (any casing)', () => {
    stubInteractionsApi('google-interactions');
    streamSimple(MODEL, { messages: [] } as never, {
      apiKey: 'oauth-token',
      headers: { authorization: 'Bearer explicit' },
    });
    expect(seen?.headers?.authorization).toBe('Bearer explicit');
    expect(seen?.headers?.Authorization).toBeUndefined();
  });

  it('does not invent a header without an apiKey', () => {
    stubInteractionsApi('google-interactions');
    streamSimple(MODEL, { messages: [] } as never, {});
    expect(seen?.headers?.Authorization).toBeUndefined();
  });

  it('leaves other APIs untouched', () => {
    stubInteractionsApi('openai-completions');
    streamSimple(
      { ...MODEL, api: 'openai-completions' } as unknown as Model<'openai-completions'>,
      { messages: [] } as never,
      { apiKey: 'sk-test' },
    );
    expect(seen?.headers).toBeUndefined();
  });
});
