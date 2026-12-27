import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// Mock the LLM entrypoint and the runtime's resolution helpers so these tests
// exercise the adapter's mapping without any network or provider registry.
const mockCompleteSimple = vi.fn();
vi.mock('@earendil-works/pi-ai', () => ({
  completeSimple: (...args: any[]) => mockCompleteSimple(...args),
}));

const mockResolveModelRef = vi.fn();
vi.mock('../../src/agent/model-resolver.js', () => ({
  resolveModelRef: (...args: any[]) => mockResolveModelRef(...args),
}));

const mockGetDefaultModel = vi.fn();
vi.mock('../../src/provider/pi-ai-setup.js', () => ({
  getDefaultModel: (...args: any[]) => mockGetDefaultModel(...args),
}));

const mockResolveProviderApiKey = vi.fn();
vi.mock('../../src/agent/agent-factory.js', () => ({
  resolveProviderApiKey: (...args: any[]) => mockResolveProviderApiKey(...args),
}));

import { createDialogueLlm } from '../../src/voice/dialogue/llm.js';
import type { AppConfig } from '../../src/app/types.js';

const CONFIG = {
  piAi: { provider: 'primary', model: 'primary-model', apiKey: 'primary-key' },
  providerKeys: {},
  customProviders: [],
} as unknown as AppConfig;

const FAST_MODEL = { provider: 'fast', id: 'fast-model' };
const DEFAULT_MODEL = { provider: 'default', id: 'default-model' };

function makeLogger(): { warn: ReturnType<typeof vi.fn>; debug: ReturnType<typeof vi.fn> } {
  return { warn: vi.fn(), debug: vi.fn() };
}

beforeEach(() => {
  vi.clearAllMocks();
  mockResolveModelRef.mockReturnValue(FAST_MODEL);
  mockGetDefaultModel.mockReturnValue(DEFAULT_MODEL);
  mockResolveProviderApiKey.mockImplementation(
    (_config: AppConfig, provider: string) => `key:${provider}`,
  );
});

afterEach(() => {
  vi.useRealTimers();
});

describe('createDialogueLlm', () => {
  it('resolves a non-empty modelRef and calls completeSimple with system, user message, and options', async () => {
    mockCompleteSimple.mockResolvedValue({
      content: [
        { type: 'text', text: 'Hello ' },
        { type: 'thinking', text: 'hidden' },
        { type: 'text', text: 'world' },
      ],
      stopReason: 'stop',
    });
    const llm = createDialogueLlm({ getAppConfig: () => CONFIG, modelRef: 'fast/fast-model' });

    const result = await llm.complete({
      system: 'system prompt',
      prompt: 'user prompt',
      temperature: 0.2,
      maxTokens: 64,
      timeoutMs: 500,
    });

    expect(result).toBe('Hello world');
    expect(mockResolveModelRef).toHaveBeenCalledWith('fast/fast-model', CONFIG);
    expect(mockGetDefaultModel).not.toHaveBeenCalled();
    expect(mockResolveProviderApiKey).toHaveBeenCalledWith(CONFIG, 'fast');
    expect(mockCompleteSimple).toHaveBeenCalledTimes(1);

    const [model, context, options] = mockCompleteSimple.mock.calls[0]!;
    expect(model).toBe(FAST_MODEL);
    expect(context).toEqual({
      systemPrompt: 'system prompt',
      messages: [{ role: 'user', content: 'user prompt', timestamp: expect.any(Number) }],
    });
    expect(options).toMatchObject({
      temperature: 0.2,
      maxTokens: 64,
      signal: expect.any(AbortSignal),
      apiKey: 'key:fast',
    });
    expect(Object.keys(options).sort()).toEqual(['apiKey', 'maxTokens', 'signal', 'temperature']);
    expect(options.signal.aborted).toBe(false);
  });

  it('uses the default model when modelRef is empty or whitespace', async () => {
    mockCompleteSimple.mockResolvedValue({
      content: [{ type: 'text', text: 'ok' }],
      stopReason: 'stop',
    });
    const llm = createDialogueLlm({ getAppConfig: () => CONFIG, modelRef: '   ' });

    await expect(llm.complete({ system: 's', prompt: 'p' })).resolves.toBe('ok');

    expect(mockResolveModelRef).not.toHaveBeenCalled();
    expect(mockGetDefaultModel).toHaveBeenCalledWith(CONFIG);
    expect(mockResolveProviderApiKey).toHaveBeenCalledWith(CONFIG, 'default');
    const [model, , options] = mockCompleteSimple.mock.calls[0]!;
    expect(model).toBe(DEFAULT_MODEL);
    expect(options.temperature).toBeTypeOf('number');
    expect(options.maxTokens).toBeTypeOf('number');
    expect(options.apiKey).toBe('key:default');
  });

  it('reads config lazily on each call (hot config reload)', async () => {
    const firstConfig = { ...CONFIG, providerKeys: { fast: { apiKey: 'first' } } } as AppConfig;
    const secondConfig = { ...CONFIG, providerKeys: { fast: { apiKey: 'second' } } } as AppConfig;
    const configs = [firstConfig, secondConfig];
    let calls = 0;
    mockCompleteSimple.mockResolvedValue({
      content: [{ type: 'text', text: 'ok' }],
      stopReason: 'stop',
    });
    const llm = createDialogueLlm({
      getAppConfig: () => configs[calls++]!,
      modelRef: 'fast/fast-model',
    });

    await llm.complete({ system: 's', prompt: 'p' });
    await llm.complete({ system: 's', prompt: 'p' });

    expect(mockResolveModelRef).toHaveBeenNthCalledWith(1, 'fast/fast-model', firstConfig);
    expect(mockResolveModelRef).toHaveBeenNthCalledWith(2, 'fast/fast-model', secondConfig);
  });

  it('returns null with a warning when a non-empty modelRef cannot be resolved', async () => {
    mockResolveModelRef.mockReturnValue(undefined);
    const logger = makeLogger();
    const llm = createDialogueLlm({
      getAppConfig: () => CONFIG,
      modelRef: 'bad/missing',
      logger,
    });

    await expect(llm.complete({ system: 's', prompt: 'p' })).resolves.toBeNull();
    expect(mockCompleteSimple).not.toHaveBeenCalled();
    expect(logger.warn).toHaveBeenCalled();
  });

  it('returns null when resolution throws', async () => {
    mockResolveModelRef.mockImplementation(() => {
      throw new Error('resolution blew up');
    });
    const logger = makeLogger();
    const llm = createDialogueLlm({
      getAppConfig: () => CONFIG,
      modelRef: 'fast/fast-model',
      logger,
    });

    await expect(llm.complete({ system: 's', prompt: 'p' })).resolves.toBeNull();
    expect(mockCompleteSimple).not.toHaveBeenCalled();
    expect(logger.warn).toHaveBeenCalled();
  });

  it('returns null when getAppConfig throws', async () => {
    const logger = makeLogger();
    const llm = createDialogueLlm({
      getAppConfig: () => {
        throw new Error('no config');
      },
      logger,
    });

    await expect(llm.complete({ system: 's', prompt: 'p' })).resolves.toBeNull();
    expect(logger.warn).toHaveBeenCalled();
  });

  it('maps provider errors and synchronous throws to null and logs a warning', async () => {
    const logger = makeLogger();
    mockCompleteSimple.mockRejectedValueOnce(new Error('provider down'));
    const llm = createDialogueLlm({
      getAppConfig: () => CONFIG,
      modelRef: 'fast/fast-model',
      logger,
    });

    await expect(llm.complete({ system: 's', prompt: 'p' })).resolves.toBeNull();
    expect(logger.warn).toHaveBeenCalledTimes(1);

    mockCompleteSimple.mockImplementationOnce(() => {
      throw new Error('sync provider throw');
    });
    await expect(llm.complete({ system: 's', prompt: 'p' })).resolves.toBeNull();
    expect(logger.warn).toHaveBeenCalledTimes(2);
  });

  it('maps error/aborted stop reasons and empty content to null', async () => {
    const logger = makeLogger();
    const llm = createDialogueLlm({
      getAppConfig: () => CONFIG,
      modelRef: 'fast/fast-model',
      logger,
    });

    mockCompleteSimple.mockResolvedValueOnce({
      content: [{ type: 'text', text: 'oops' }],
      stopReason: 'error',
      errorMessage: 'bad',
    });
    await expect(llm.complete({ system: 's', prompt: 'p' })).resolves.toBeNull();
    expect(logger.debug).toHaveBeenCalled();

    mockCompleteSimple.mockResolvedValueOnce({
      content: [{ type: 'text', text: 'partial' }],
      stopReason: 'aborted',
    });
    await expect(llm.complete({ system: 's', prompt: 'p' })).resolves.toBeNull();

    mockCompleteSimple.mockResolvedValueOnce({ content: [], stopReason: 'stop' });
    await expect(llm.complete({ system: 's', prompt: 'p' })).resolves.toBeNull();

    mockCompleteSimple.mockResolvedValueOnce({
      content: [{ type: 'text', text: '   ' }],
      stopReason: 'stop',
    });
    await expect(llm.complete({ system: 's', prompt: 'p' })).resolves.toBeNull();
  });

  it('enforces request.timeoutMs via AbortController and resolves null when the provider hangs', async () => {
    vi.useFakeTimers();
    let capturedSignal: AbortSignal | undefined;
    mockCompleteSimple.mockImplementation((_model: unknown, _context: unknown, options: any) => {
      capturedSignal = options.signal;
      return new Promise(() => {});
    });
    const logger = makeLogger();
    const llm = createDialogueLlm({
      getAppConfig: () => CONFIG,
      modelRef: 'fast/fast-model',
      logger,
    });

    let settled = false;
    const pending = llm.complete({ system: 's', prompt: 'p', timeoutMs: 50 }).then((value) => {
      settled = true;
      return value;
    });

    await vi.advanceTimersByTimeAsync(0);
    expect(mockCompleteSimple).toHaveBeenCalledTimes(1);
    expect(capturedSignal?.aborted).toBe(false);

    await vi.advanceTimersByTimeAsync(49);
    expect(settled).toBe(false);

    await vi.advanceTimersByTimeAsync(1);
    await expect(pending).resolves.toBeNull();
    expect(capturedSignal?.aborted).toBe(true);
    expect(logger.warn).toHaveBeenCalled();
  });

  it('defaults the timeout to 4000ms when request.timeoutMs is absent', async () => {
    vi.useFakeTimers();
    let capturedSignal: AbortSignal | undefined;
    mockCompleteSimple.mockImplementation((_model: unknown, _context: unknown, options: any) => {
      capturedSignal = options.signal;
      return new Promise(() => {});
    });
    const llm = createDialogueLlm({ getAppConfig: () => CONFIG, modelRef: 'fast/fast-model' });

    let settled = false;
    const pending = llm.complete({ system: 's', prompt: 'p' }).then((value) => {
      settled = true;
      return value;
    });

    await vi.advanceTimersByTimeAsync(0);
    await vi.advanceTimersByTimeAsync(3999);
    expect(settled).toBe(false);
    expect(capturedSignal?.aborted).toBe(false);

    await vi.advanceTimersByTimeAsync(1);
    await expect(pending).resolves.toBeNull();
    expect(capturedSignal?.aborted).toBe(true);
  });

  it('ignores a late provider failure that resolves after the timeout', async () => {
    vi.useFakeTimers();
    mockCompleteSimple.mockImplementation(
      () =>
        new Promise((_resolve, reject) => {
          setTimeout(() => reject(new Error('late failure')), 100);
        }),
    );
    const llm = createDialogueLlm({ getAppConfig: () => CONFIG, modelRef: 'fast/fast-model' });

    const pending = llm.complete({ system: 's', prompt: 'p', timeoutMs: 20 });
    await vi.advanceTimersByTimeAsync(20);
    await expect(pending).resolves.toBeNull();

    // The provider's late rejection is converted to a handled outcome, so
    // advancing past it must not produce an unhandled rejection.
    await vi.advanceTimersByTimeAsync(200);
    await expect(Promise.resolve('ok')).resolves.toBe('ok');
  });
});
