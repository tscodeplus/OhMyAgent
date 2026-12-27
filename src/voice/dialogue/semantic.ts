/**
 * Tap-event → semantic-event tracker for the foreground dialogue layer.
 *
 * The execution brain emits a raw WebUI SSE stream (`text_delta`,
 * `tool_call_start`, `tool_progress`, ...). The dialogue layer should not
 * consume that high-frequency stream directly: this tracker folds it into a
 * small, ordered semantic event stream (task lifecycle, phase changes, tool
 * lifecycle, throttled progress, and one terminal digest/failure). Emit
 * failures are swallowed so a foreground listener can never break the turn.
 */

import { buildTaskDigest } from './facts.js';
import type { SemanticEvent, TaskDigest, ToolTrace } from './types.js';
import type { VoiceTurnTapEvent } from '../types.js';

export const TOOL_PROGRESS_THROTTLE_MS = 500;
export const SUMMARY_MAX_CHARS = 240;

export interface SemanticTracker {
  observe(evt: VoiceTurnTapEvent): void;
  finish(status?: 'success' | 'error' | 'aborted'): void;
}

export interface SemanticTrackerInput {
  turnId: string;
  userText: string;
  emit: (evt: SemanticEvent) => void;
}

interface ToolTraceState {
  trace: ToolTrace;
  startedAt?: number;
  finished: boolean;
}

function strField(evt: Record<string, unknown>, ...keys: string[]): string | undefined {
  for (const key of keys) {
    const value = evt[key];
    if (typeof value === 'string') return value;
  }
  return undefined;
}

function summarizeValue(value: unknown): string {
  if (value === undefined || value === null) return '';
  let text: string;
  if (typeof value === 'string') {
    text = value;
  } else {
    try {
      const json = JSON.stringify(value);
      text = typeof json === 'string' ? json : String(value);
    } catch {
      text = String(value);
    }
  }
  const oneLine = text.replace(/\s+/g, ' ').trim();
  if (oneLine.length <= SUMMARY_MAX_CHARS) return oneLine;
  return `${oneLine.slice(0, SUMMARY_MAX_CHARS - 1)}…`;
}

function numberField(evt: Record<string, unknown>, key: string): number | undefined {
  const value = evt[key];
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : undefined;
}

function booleanField(evt: Record<string, unknown>, ...keys: string[]): boolean {
  for (const key of keys) {
    const value = evt[key];
    if (typeof value === 'boolean') return value;
    if (value === 1 || value === 'true') return true;
  }
  return false;
}

export function createSemanticTracker(input: SemanticTrackerInput): SemanticTracker {
  const { turnId, userText, emit } = input;

  let started = false;
  let terminal = false;
  let screenText = '';

  const traces: ToolTraceState[] = [];
  const byCallId = new Map<string, ToolTraceState>();
  const lastProgressAt = new Map<string, number>();

  const safeEmit = (evt: SemanticEvent): void => {
    try {
      emit(evt);
    } catch {
      /* a foreground listener must never break the turn */
    }
  };

  const ensureStarted = (): void => {
    if (started) return;
    started = true;
    safeEmit({ type: 'task.started', turnId, userText });
  };

  const emitDigest = (status: TaskDigest['status']): void => {
    if (terminal) return;
    terminal = true;
    const digest = buildTaskDigest({
      turnId,
      status,
      finalText: screenText,
      toolTraces: traces.map((state) => ({ ...state.trace })),
      hasDetails: true,
    });
    safeEmit({ type: 'task.digest', digest, screenText });
  };

  const emitFailure = (error: string): void => {
    if (terminal) return;
    terminal = true;
    safeEmit({ type: 'task.failed', turnId, error });
  };

  const emitAborted = (): void => {
    if (terminal) return;
    terminal = true;
    safeEmit({ type: 'task.aborted', turnId });
  };

  const progressKey = (toolCallId: string | undefined, toolName: string): string =>
    toolCallId && toolCallId.length > 0 ? `id:${toolCallId}` : `name:${toolName}`;

  const toolNameForCall = (toolCallId: string | undefined): string | undefined => {
    if (!toolCallId) return undefined;
    const state = byCallId.get(toolCallId);
    return state?.trace.toolName;
  };

  const observe = (evt: VoiceTurnTapEvent): void => {
    if (terminal || !evt || typeof evt.type !== 'string') return;
    ensureStarted();

    switch (evt.type) {
      case 'phase': {
        const phase = strField(evt, 'phase');
        if (!phase) return;
        const toolName = strField(evt, 'toolName', 'tool_name');
        safeEmit({
          type: 'phase.changed',
          turnId,
          phase,
          ...(toolName ? { toolName } : {}),
        });
        return;
      }
      case 'tool_call_start': {
        const toolName = strField(evt, 'toolName', 'tool_name', 'name') ?? '';
        const toolCallId = strField(evt, 'toolCallId', 'tool_call_id');
        const argsSummary = summarizeValue(evt.data);
        const startedAt = numberField(evt, 'startedAt');
        const state: ToolTraceState = {
          trace: {
            toolName,
            ...(toolCallId ? { toolCallId } : {}),
            ...(argsSummary ? { argsSummary } : {}),
            isError: false,
          },
          startedAt: startedAt ?? Date.now(),
          finished: false,
        };
        traces.push(state);
        if (toolCallId) byCallId.set(toolCallId, state);
        if (toolCallId) lastProgressAt.delete(progressKey(toolCallId, toolName));
        safeEmit({
          type: 'tool.started',
          turnId,
          toolName,
          ...(toolCallId ? { toolCallId } : {}),
          ...(argsSummary ? { argsSummary } : {}),
        });
        return;
      }
      case 'tool_call_end': {
        const eventToolName = strField(evt, 'toolName', 'tool_name', 'name') ?? '';
        const toolCallId = strField(evt, 'toolCallId', 'tool_call_id');
        const resultSummary = summarizeValue(evt.data);
        const isError = booleanField(evt, 'isError', 'is_error');
        let state = toolCallId ? byCallId.get(toolCallId) : undefined;
        if (!state) {
          // Some taps omit toolCallId: match the most recent unfinished call
          // with the same name, otherwise record a start-less trace.
          for (let i = traces.length - 1; i >= 0; i -= 1) {
            const candidate = traces[i]!;
            if (
              !candidate.finished &&
              (candidate.trace.toolName === eventToolName || !eventToolName)
            ) {
              state = candidate;
              break;
            }
          }
        }
        if (!state) {
          state = {
            trace: {
              toolName: eventToolName,
              ...(toolCallId ? { toolCallId } : {}),
              isError: false,
            },
            finished: false,
          };
          traces.push(state);
          if (toolCallId) byCallId.set(toolCallId, state);
        }
        const toolName = state.trace.toolName || eventToolName;
        const resolvedCallId = toolCallId ?? state.trace.toolCallId;
        const durationMs =
          numberField(evt, 'durationMs') ??
          (state.startedAt !== undefined ? Math.max(0, Date.now() - state.startedAt) : undefined);
        state.finished = true;
        state.trace.toolName = toolName;
        state.trace.isError = isError;
        if (resultSummary) state.trace.resultSummary = resultSummary;
        if (resolvedCallId) state.trace.toolCallId = resolvedCallId;
        if (durationMs !== undefined) state.trace.durationMs = durationMs;
        lastProgressAt.delete(progressKey(resolvedCallId, toolName));
        lastProgressAt.delete(progressKey(undefined, toolName));
        safeEmit({
          type: 'tool.finished',
          turnId,
          toolName,
          ...(resolvedCallId ? { toolCallId: resolvedCallId } : {}),
          isError,
          ...(durationMs !== undefined ? { durationMs } : {}),
          ...(resultSummary ? { resultSummary } : {}),
        });
        return;
      }
      case 'tool_progress': {
        const toolCallId = strField(evt, 'toolCallId', 'tool_call_id');
        const rawName = strField(evt, 'toolName', 'tool_name', 'name');
        const toolName = rawName || toolNameForCall(toolCallId) || 'tool';
        const summary = summarizeValue(evt.data ?? evt.text);
        if (!summary) return;
        const key = progressKey(toolCallId, toolName);
        const now = Date.now();
        const last = lastProgressAt.get(key);
        if (last !== undefined && now - last < TOOL_PROGRESS_THROTTLE_MS) return;
        lastProgressAt.set(key, now);
        safeEmit({
          type: 'tool.progress',
          turnId,
          toolName,
          ...(toolCallId ? { toolCallId } : {}),
          summary,
        });
        return;
      }
      case 'text_delta': {
        const delta = strField(evt, 'data', 'text', 'delta') ?? '';
        screenText += delta;
        return;
      }
      case 'done': {
        emitDigest('success');
        return;
      }
      case 'aborted': {
        emitAborted();
        return;
      }
      case 'error': {
        const error = strField(evt, 'error', 'message', 'data') ?? '';
        const trimmed = error.trim();
        if (/^aborted$/i.test(trimmed)) {
          emitAborted();
        } else {
          emitFailure(trimmed || 'Unknown error');
        }
        return;
      }
      default:
        return;
    }
  };

  const finish = (status: 'success' | 'error' | 'aborted' = 'success'): void => {
    if (terminal) return;
    emitDigest(status);
  };

  return { observe, finish };
}
