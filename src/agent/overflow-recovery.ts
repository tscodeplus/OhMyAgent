/**
 * Context Overflow Recovery
 *
 * Extracted from agent-service.ts. Detects context overflow errors on
 * assistant messages, compresses the conversation history, and retries
 * the turn with compacted context.
 */

import type { Agent } from '../pi-mono/agent/agent.js';
import { isContextOverflow } from '@earendil-works/pi-ai';
import { compressContext } from './compress.js';
import type { Logger } from 'pino';

export interface OverflowRecoveryOptions {
  agent: Agent;
  sessionId: string;
  compressCfg: {
    contextWindow: number;
    mainModelRef: string;
    globalFallbackRefs: string[];
    compressModelRef?: string;
    compressFallbackRefs?: string[];
    apiKeys: Record<string, string>;
    baseUrls: Record<string, string>;
    baseUrl?: string;
  };
  logger: Logger;
  /**
   * Run before `state.messages` is replaced by the compacted transcript.
   *
   * Everything generated before the overflow is about to be dropped from the
   * live state, so whatever has not reached the database yet has to land first
   * — after the replacement the persist counter describes a DIFFERENT transcript
   * and can no longer walk it.
   */
  onBeforeCompact?: () => Promise<void>;
  /**
   * Called right after the compacted transcript replaced `state.messages`, with
   * the number of persistable (user/assistant) messages it holds.
   *
   * Every one of them is already in the database (this turn's rows were just
   * written by `onBeforeCompact`, older ones by earlier turns), so the
   * turn-end persist must continue from that index. Without it the counter
   * pointed past the shrunken end and the persist re-wrote the whole surviving
   * transcript — every earlier tool call shown a second time.
   */
  onStateRebuilt?: (persistableCount: number) => void;
  /** Called after successful retry to re-persist messages. */
  onRetryPersist: () => Promise<void>;
}

/** Count of rows `persistMessages` would write for this transcript. */
function countPersistable(messages: readonly { role?: string }[]): number {
  return messages.filter((m) => m.role === 'user' || m.role === 'assistant').length;
}

/**
 * Check for context overflow and recover via compression + retry.
 * Returns true if a recovery retry was attempted.
 */
export async function recoverFromOverflow(opts: OverflowRecoveryOptions): Promise<boolean> {
  const { agent, sessionId, compressCfg, logger, onRetryPersist, onBeforeCompact, onStateRebuilt } =
    opts;

  const messages = agent.state.messages;
  const lastMsg = messages[messages.length - 1];
  if (!lastMsg || lastMsg.role !== 'assistant') return false;

  const assistantMsg = lastMsg as import('@earendil-works/pi-ai').AssistantMessage;
  if (!isContextOverflow(assistantMsg, compressCfg.contextWindow)) return false;

  logger.info({ sessionId }, 'Context overflow detected, compacting and retrying');

  // Remove the overflow error message from state first: it is being discarded,
  // so it must not reach the database either.
  agent.state.messages = messages.slice(0, -1);

  // Keep the database in step with the transcript BEFORE it is rewritten — a
  // compaction that throws later still leaves a shortened state behind.
  try {
    await onBeforeCompact?.();
  } catch (err) {
    logger.info({ sessionId, err }, 'Pre-compaction persist failed — continuing');
  }

  // Compress context
  try {
    const result = await compressContext({
      messages: agent.state.messages,
      contextWindow: compressCfg.contextWindow,
      settings: { reserveTokens: 16384, keepRecentTokens: 20000 },
      sessionKey: sessionId,
      mainModelRef: compressCfg.mainModelRef,
      globalFallbackRefs: compressCfg.globalFallbackRefs,
      compressModelRef: compressCfg.compressModelRef,
      compressFallbackRefs: compressCfg.compressFallbackRefs,
      apiKeys: compressCfg.apiKeys,
      baseUrls: compressCfg.baseUrls,
      baseUrl: compressCfg.baseUrl,
      logger,
    });

    if (!result.summaryMessage || result.compressedIndex <= 0) {
      // Nothing was dropped, so a retry would resend the exact request the
      // provider already rejected.
      logger.info(
        { sessionId, compressedIndex: result.compressedIndex },
        'Compaction produced no cut point, skipping the doomed retry',
      );
      return false;
    }

    const recentMessages = agent.state.messages.slice(result.compressedIndex);
    agent.state.messages = [result.summaryMessage, ...recentMessages];
    // The summary is a prompt artifact, not a chat row: counting it as already
    // persisted keeps it out of the transcript while letting the retry's own
    // messages continue from the end of the kept tail.
    onStateRebuilt?.(countPersistable(agent.state.messages));
    logger.info(
      {
        sessionId,
        compressedCount: result.compressedIndex,
        keptCount: recentMessages.length,
      },
      'Context compacted after overflow, retrying',
    );
  } catch (err) {
    logger.info({ sessionId, err }, 'Overflow compaction failed, continuing without retry');
    return false;
  }

  // Retry the turn with compacted context
  try {
    await agent.continue();
    await onRetryPersist();
    return true;
  } catch (err) {
    logger.info({ sessionId, err }, 'Overflow retry failed');
    return false;
  }
}
