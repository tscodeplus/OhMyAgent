/**
 * Fast LLM client adapter for the foreground dialogue layer.
 *
 * Wraps `completeSimple` with the runtime's model resolution
 * (`resolveModelRef` / `getDefaultModel`) and provider API-key lookup so the
 * writer and narrator share one provider-neutral call path. Every failure
 * (unresolved model, provider error, timeout) degrades to `null`; callers fall
 * back to their deterministic path.
 */

import { completeSimple } from '@earendil-works/pi-ai';
import type { AppConfig } from '../../app/types.js';
import { resolveModelRef } from '../../agent/model-resolver.js';
import { resolveProviderApiKey } from '../../agent/agent-factory.js';
import { getDefaultModel } from '../../provider/pi-ai-setup.js';
import { adaptVoiceLogger } from '../logging.js';
import type { VoiceLogger } from '../types.js';
import type { DialogueLlm, DialogueLlmRequest } from './types.js';

interface CreateDialogueLlmOptions {
  getAppConfig: () => AppConfig;
  /**
   * Already-resolved model ref (the caller picks the config fallback chain).
   * Empty means the runtime's default model.
   */
  modelRef?: string;
  logger?: VoiceLogger;
}

const DEFAULT_TIMEOUT_MS = 4000;
const DEFAULT_TEMPERATURE = 0.4;
const DEFAULT_MAX_TOKENS = 256;

type CompleteSimpleModel = Parameters<typeof completeSimple>[0];

interface AssistantMessageLike {
  content?: unknown;
  stopReason?: unknown;
  errorMessage?: unknown;
}

interface TextBlockLike {
  type?: unknown;
  text?: unknown;
}

function resolveTimeoutMs(value: unknown): number {
  if (typeof value === 'number' && Number.isFinite(value) && value > 0) {
    return Math.max(1, Math.floor(value));
  }
  return DEFAULT_TIMEOUT_MS;
}

function resolveTemperature(value: unknown): number {
  if (typeof value === 'number' && Number.isFinite(value) && value >= 0) return value;
  return DEFAULT_TEMPERATURE;
}

function resolveMaxTokens(value: unknown): number {
  if (typeof value === 'number' && Number.isFinite(value) && value > 0) {
    return Math.floor(value);
  }
  return DEFAULT_MAX_TOKENS;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function describeModel(model: unknown): string {
  const record = model as Record<string, unknown> | null | undefined;
  const provider = typeof record?.provider === 'string' ? record.provider : '';
  const id = typeof record?.id === 'string' ? record.id : '';
  if (provider && id) return `${provider}/${id}`;
  return id || provider || 'unknown';
}

function extractText(message: AssistantMessageLike): string {
  const blocks = Array.isArray(message.content) ? (message.content as TextBlockLike[]) : [];
  return blocks
    .filter((block) => block !== null && typeof block === 'object' && block.type === 'text')
    .map((block) => (typeof block.text === 'string' ? block.text : ''))
    .join('');
}

export function createDialogueLlm(opts: CreateDialogueLlmOptions): DialogueLlm {
  const logger = adaptVoiceLogger(opts?.logger);
  const getAppConfig = opts.getAppConfig;

  return {
    async complete(req: DialogueLlmRequest): Promise<string | null> {
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        const config = getAppConfig();
        const ref = typeof opts?.modelRef === 'string' ? opts.modelRef.trim() : '';
        const model = ref ? resolveModelRef(ref, config) : getDefaultModel(config);
        if (!model) {
          logger?.warn?.('Dialogue LLM model could not be resolved', { ref });
          return null;
        }
        const modelLabel = describeModel(model);
        const record = model as unknown as Record<string, unknown>;
        const provider = typeof record.provider === 'string' ? record.provider : '';
        const apiKey = resolveProviderApiKey(config, provider);

        const timeoutMs = resolveTimeoutMs(req.timeoutMs);
        const controller = new AbortController();

        type RaceOutcome =
          | { kind: 'ok'; message: unknown }
          | { kind: 'error'; error: unknown }
          | { kind: 'timeout' };

        const callOutcome: Promise<RaceOutcome> = Promise.resolve()
          .then(() =>
            completeSimple(
              model as CompleteSimpleModel,
              {
                systemPrompt: req.system,
                messages: [{ role: 'user' as const, content: req.prompt, timestamp: Date.now() }],
              },
              {
                temperature: resolveTemperature(req.temperature),
                maxTokens: resolveMaxTokens(req.maxTokens),
                signal: controller.signal,
                apiKey,
              },
            ),
          )
          .then(
            (message): RaceOutcome => ({ kind: 'ok', message }),
            (error): RaceOutcome => ({ kind: 'error', error }),
          );

        const timeoutOutcome = new Promise<RaceOutcome>((resolve) => {
          timer = setTimeout(() => {
            controller.abort();
            resolve({ kind: 'timeout' });
          }, timeoutMs);
        });

        const outcome = await Promise.race([callOutcome, timeoutOutcome]);

        if (outcome.kind === 'timeout') {
          logger?.warn?.('Dialogue LLM request timed out', { model: modelLabel, timeoutMs });
          return null;
        }
        if (outcome.kind === 'error') {
          logger?.warn?.('Dialogue LLM request failed', {
            model: modelLabel,
            err: errorMessage(outcome.error),
          });
          return null;
        }

        const message = outcome.message as AssistantMessageLike | null | undefined;
        if (!message || message.stopReason === 'error' || message.stopReason === 'aborted') {
          logger?.debug?.('Dialogue LLM returned no usable message', {
            model: modelLabel,
            stopReason: message?.stopReason,
            error: message?.errorMessage,
          });
          return null;
        }

        const text = extractText(message).trim();
        if (!text) {
          logger?.debug?.('Dialogue LLM returned empty text', { model: modelLabel });
          return null;
        }
        return text;
      } catch (error) {
        logger?.warn?.('Dialogue LLM call failed', { err: errorMessage(error) });
        return null;
      } finally {
        if (timer !== undefined) clearTimeout(timer);
      }
    },
  };
}
