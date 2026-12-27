/**
 * Shared types for the foreground voice dialogue layer.
 *
 * These types are the contract between the deterministic helpers (facts,
 * intent), the LLM adapters (writer, narrator, status answers) and the
 * dialogue session controller. Keep this module type-only.
 */

export type DialogueIntent = 'backchannel' | 'steer' | 'abort' | 'queryStatus';

export interface IntentResult {
  intent: DialogueIntent;
  confidence: 'high' | 'low';
  reason: string;
}

export interface DialogueLlmRequest {
  system: string;
  prompt: string;
  maxTokens?: number;
  temperature?: number;
  timeoutMs?: number;
}

export interface DialogueLlm {
  complete(req: DialogueLlmRequest): Promise<string | null>;
}

export interface TaskFacts {
  files: string[];
  numbers: string[];
}

export interface ToolTrace {
  toolName: string;
  toolCallId?: string;
  argsSummary?: string;
  resultSummary?: string;
  isError: boolean;
  durationMs?: number;
}

export interface TaskDigest {
  turnId: string;
  status: 'success' | 'error' | 'aborted';
  facts: TaskFacts;
  screen: { messageId?: string; hasDetails: boolean };
  spoken?: string;
  followUp?: string;
}

export type SemanticEvent =
  | { type: 'task.started'; turnId: string; userText: string }
  | { type: 'phase.changed'; turnId: string; phase: string; toolName?: string }
  | {
      type: 'tool.started';
      turnId: string;
      toolName: string;
      toolCallId?: string;
      argsSummary?: string;
    }
  | {
      type: 'tool.progress';
      turnId: string;
      toolName: string;
      toolCallId?: string;
      summary: string;
    }
  | {
      type: 'tool.finished';
      turnId: string;
      toolName: string;
      toolCallId?: string;
      isError: boolean;
      durationMs?: number;
      resultSummary?: string;
    }
  | { type: 'task.digest'; digest: TaskDigest; screenText: string }
  | { type: 'task.failed'; turnId: string; error: string }
  | { type: 'task.aborted'; turnId: string };

export interface DialogueContextEntry {
  turnId: string;
  userText: string;
  spoken?: string;
  followUp?: string;
  status: string;
  facts?: TaskFacts;
}

export interface DialogueStatus {
  active: boolean;
  turnId?: string;
  userText?: string;
  phase?: string;
  activeTools: string[];
  lastFinishedTool?: string;
  progressSummary?: string;
  elapsedMs?: number;
  narrationCount: number;
}

export interface NarrationMeta {
  reason: string;
  source: 'llm' | 'template';
  grounded: boolean;
}

export interface StatusAnswer {
  text: string;
  source: 'llm' | 'template';
}
