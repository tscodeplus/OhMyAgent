// ---------------------------------------------------------------------------
// v4 ToolDefinition wrapper for the shell tool
// ---------------------------------------------------------------------------

import type { ToolDefinition } from '../../platform/tool-definition.js';
import type { ToolCapabilityDescriptor } from '../../platform/tool-capabilities.js';
import type { ToolResultContent } from '../../platform/tool-result.js';
import { OffloadStore, resolveOffloadBaseDir } from '../../../runtime-artifacts/offload-store.js';
import { startProgressHeartbeat } from '../../../shared/progress-heartbeat.js';
import { i18n } from '../../../i18n/index.js';
import { createShellTool, type ShellToolOptions } from '../shell-tool.js';
import { limitOutputHeadTail } from './limit-output.js';
import {
  DEFAULT_MAX_CALL_TIMEOUT_MS,
  formatTimeoutSeconds,
  resolveCallTimeout,
  timeoutNotice,
} from './timeout.js';
import { describeExit } from './exit-status.js';

// ── Types ──

interface ShellToolParams {
  command: string;
  description?: string;
  timeout_ms?: number;
}

/**
 * What a current sidecar reports about a finished call. Older sidecars send
 * only `{ content }` — every field here is optional for that reason.
 */
interface RemoteShellFacts {
  content?: string;
  exitCode?: number | null;
  signal?: string | null;
  timedOut?: boolean;
  cancelled?: boolean;
  truncated?: boolean;
  spillPath?: string;
}

type ShellToolResult = {
  content: Array<{ type: string; text?: string }>;
  details?: Record<string, unknown>;
  /** True when the command failed (non-zero exit, timeout, abort). */
  isError?: boolean;
};

/**
 * Where a truncated shell output is spilled so the model can page it back in.
 *
 * Mirrors `mcp.max_output_bytes`'s spill: the same `OffloadStore`, the same
 * `{baseDir}/offload/` root (which `policy-services` adds to the read policy —
 * without that injection the path this tool hands back cannot be opened), and
 * the same hygiene sweep. Only `writeSpill` is used — a spill allocates no
 * `node-NNN` id and consumes no `maxRefsInContext` budget, because the output
 * never left the context.
 */
export interface ShellOffloadOptions {
  enabled: boolean;
  /** Absolute directory holding per-session offload dirs (config `memory.offloading`). */
  baseDir: string;
}

export const shellToolCapability: ToolCapabilityDescriptor = {
  category: 'shell',
  readOnly: false,
  readsFiles: true,
  writesFiles: true,
  usesShell: true,
  usesNetwork: false,
  usesComputerUse: false,
  pathAccess: 'read_write',
  approvalDefault: 'mutating',
};

/** Grace the watchdog adds on top of a declared tool budget. */
const WATCHDOG_SETTLE_GRACE_MS = 5_000;

/**
 * Resolve the offload sink for a shell definition. `baseDir` must be absolute —
 * the path handed to the model is only useful if `file_read` can open it.
 *
 * Mirrors `agent-factory`: an explicit `refDir` wins, otherwise the offload root
 * sits next to the database.
 */
export function shellOffloadFromConfig(
  offloading: { enabled?: boolean; refDir?: string } | undefined,
  databasePath: string,
): ShellOffloadOptions | undefined {
  if (!offloading?.enabled) return undefined;
  return { enabled: true, baseDir: resolveOffloadBaseDir(offloading.refDir, databasePath) };
}

/** How often a still-running command reports itself to the turn. */
const SHELL_PROGRESS_INTERVAL_MS = 15_000;

export function createShellToolDefinition(
  options: ShellToolOptions & {
    offload?: ShellOffloadOptions;
    /** Heartbeat period; exposed so tests do not wait 15s for one tick. */
    progressIntervalMs?: number;
  } = {},
): ToolDefinition {
  const legacyTool = createShellTool(options);
  // A silent command (build, download) emits no events while it runs, so the
  // turn watchdog needs this tool's own ceiling to avoid killing it as if the
  // model had stalled. +5s covers the SIGTERM→SIGKILL grace in shell-tool.
  const progressIntervalMs = options.progressIntervalMs ?? SHELL_PROGRESS_INTERVAL_MS;
  const commandTimeoutMs = options.timeoutMs ?? 60_000;
  const maxCallTimeoutMs = options.maxCallTimeoutMs ?? DEFAULT_MAX_CALL_TIMEOUT_MS;
  const maxOutputLength = options.maxOutputLength ?? 12_000;
  // One store per definition; `OffloadStore` holds only a base directory.
  const offloadStore = options.offload?.enabled
    ? new OffloadStore(options.offload.baseDir)
    : undefined;

  /**
   * Point the model at the full text once the visible part was truncated.
   *
   * Shared by both execution paths: the local one spills from the legacy
   * layer's `details.fullOutput`, the bridged one spills the remote text
   * itself. `fullOutput` must never survive into `metadata` (that row is
   * persisted and replayed) — it becomes a file `file_read` can page.
   */
  const attachSpillLink = (
    ctx: { sessionId?: string },
    content: ToolResultContent[],
    metadata: Record<string, unknown>,
    fullOutput: string,
  ): void => {
    if (!offloadStore || !ctx.sessionId) return;
    try {
      const { absPath } = offloadStore.writeSpill(ctx.sessionId, 'shell', fullOutput);
      const last = content[content.length - 1];
      if (last && last.type === 'text' && typeof last.text === 'string') {
        last.text = `${last.text}\n\n${i18n.t('tools-builtins:shell.fullOutput', { path: absPath })}`;
      } else {
        content.push({
          type: 'text',
          text: i18n.t('tools-builtins:shell.fullOutput', { path: absPath }),
        });
      }
      metadata.fullOutputPath = absPath;
    } catch (err) {
      // A failed spill must not lose the (already truncated) result: the model
      // still has head + tail, it just cannot page the rest.
      metadata.spillError = err instanceof Error ? err.message : String(err);
    }
  };

  /** Same head/tail budget the local path applies, for text from the bridge. */
  const shapeRemoteOutput = (
    ctx: { sessionId?: string },
    rawText: string,
    isError: boolean,
    options: { skipSpill?: boolean } = {},
  ): { content: ToolResultContent[]; isError: boolean; metadata: Record<string, unknown> } => {
    const limited = limitOutputHeadTail(rawText, maxOutputLength);
    const metadata: Record<string, unknown> = limited.truncated
      ? { truncated: true, omittedChars: limited.omittedChars }
      : {};
    const content: ToolResultContent[] = [{ type: 'text', text: limited.text }];
    // When the desktop already spilled the full text, this text is only a
    // preview — a second spill here would just orphan a copy nobody reads.
    if (limited.truncated && !options.skipSpill) attachSpillLink(ctx, content, metadata, rawText);
    return { content, isError, metadata };
  };

  /** Progress tick text, identical for both paths. */
  const progressText = (elapsedMs: number) =>
    i18n.t('tools-builtins:shell.running', { seconds: formatTimeoutSeconds(elapsedMs) });

  /** Run on the gateway. */
  const runLocal = async (
    args: ShellToolParams,
    ctx: { sessionId?: string; signal?: AbortSignal },
  ) => {
    // Forward the run's abort signal so /stop kills the shell command instead
    // of letting it run to the exec timeout.
    const result = (await legacyTool.execute('', args, ctx.signal)) as ShellToolResult;

    // `fullOutput` is the pre-truncation text the legacy layer kept on the
    // side. It must never survive into `metadata` (that row is persisted and
    // replayed); it becomes a file the model reads with `file_read`.
    const fullOutput = result.details?.fullOutput;
    const metadata: Record<string, unknown> = result.details ? { ...result.details } : {};
    delete metadata.fullOutput;

    const content = (result.content ?? []) as ToolResultContent[];
    if (typeof fullOutput === 'string') attachSpillLink(ctx, content, metadata, fullOutput);

    return {
      content,
      isError: result.isError ?? !result.content?.length,
      metadata,
    };
  };

  /**
   * Run on the user's desktop machine through the bridge.
   *
   * The remote executor is deliberately thin: it returns text (and, later, exit
   * facts), not a shaped result. Everything the model is allowed to see — the
   * head/tail budget, the spill file, the error wording — is decided here, so
   * the desktop path cannot drift from the local one by having its own copy.
   */
  const runBridged = async (
    args: ShellToolParams,
    ctx: {
      sessionId?: string;
      signal?: AbortSignal;
      desktopBridge?: {
        callTool: (
          tool: string,
          args: unknown,
          timeoutMs: number,
          signal?: AbortSignal,
        ) => Promise<{ ok: boolean; data?: unknown; error?: string }>;
      };
    },
  ) => {
    const call = resolveCallTimeout(args.timeout_ms, commandTimeoutMs, maxCallTimeoutMs);
    // Forward the *resolved* timeout: the sidecar builds from its own rootDir
    // and cannot import our clamp, so the gateway is the single place that
    // decides how long a call may run. Without this the sidecar saw a key
    // nobody sends (`timeoutMs`) and used its own 60s for everything.
    const forwarded: ShellToolParams = { ...args, timeout_ms: call.ms };
    const errorResult = (message: string) => ({
      content: [{ type: 'text' as const, text: i18n.t('tools-builtins:shell.error', { message }) }],
      isError: true,
      metadata: {} as Record<string, unknown>,
    });
    try {
      const result = await ctx.desktopBridge!.callTool(
        'shell',
        forwarded,
        call.ms + WATCHDOG_SETTLE_GRACE_MS,
        ctx.signal,
      );
      const facts = (result.data ?? {}) as RemoteShellFacts;
      const raw = facts.content ?? (typeof result.data === 'string' ? result.data : '');

      // The four endings are worded exactly like a local run's, so the model
      // cannot learn two stories from the same failure.
      if (facts.cancelled) {
        return {
          content: [{ type: 'text' as const, text: i18n.t('tools-builtins:shell.cancelled') }],
          isError: true,
          metadata: {} as Record<string, unknown>,
        };
      }
      if (facts.timedOut) {
        return {
          content: [{ type: 'text' as const, text: timeoutNotice(call) }],
          isError: true,
          metadata: {} as Record<string, unknown>,
        };
      }
      if (!result.ok && facts.exitCode === undefined) {
        // An older sidecar reports only ok/error — keep its message verbatim.
        return errorResult(result.error ?? 'desktop bridge reported a failure');
      }
      const failed = facts.exitCode !== undefined && facts.exitCode !== 0;
      const shaped = shapeRemoteOutput(ctx, raw, failed, { skipSpill: Boolean(facts.spillPath) });
      if (failed) {
        const last = shaped.content[shaped.content.length - 1];
        // The wire carries a signal *name*; `describeExit` only needs it when
        // it is a real Node signal (it prints whatever it is given otherwise).
        const exitText = describeExit(
          facts.exitCode ?? null,
          (facts.signal as NodeJS.Signals | null | undefined) ?? null,
        );
        if (last && last.type === 'text') {
          last.text = i18n.t('tools-builtins:shell.error', {
            message: raw.trim() ? `${raw}\n\n${exitText}` : exitText,
          });
        }
      }
      // A desktop overflow was written to a file on that machine; point the
      // model at it the same way a local spill is pointed at.
      if (facts.spillPath) {
        const last = shaped.content[shaped.content.length - 1];
        const notice = i18n.t('tools-builtins:shell.fullOutput', { path: facts.spillPath });
        if (last && last.type === 'text') last.text = `${last.text}\n\n${notice}`;
        else shaped.content.push({ type: 'text', text: notice });
        shaped.metadata.fullOutputPath = facts.spillPath;
      }
      return shaped;
    } catch (err: unknown) {
      // `/stop` rejects the pending call; it is a cancellation, not a failure.
      if (err instanceof Error && err.name === 'BridgeCallCancelledError') {
        return {
          content: [{ type: 'text' as const, text: i18n.t('tools-builtins:shell.cancelled') }],
          isError: true,
          metadata: {} as Record<string, unknown>,
        };
      }
      const message = err instanceof Error ? err.message : String(err);
      return errorResult(`desktop bridge: ${message}`);
    }
  };

  return {
    name: legacyTool.name,
    label: legacyTool.label,
    description: legacyTool.description,
    category: 'shell',
    parametersSchema: legacyTool.parameters,
    capability: shellToolCapability,
    // Argument-derived: a call that asks for 8 minutes must not be killed by a
    // watchdog still sized for the 60s default.
    runtimeBudgetMs: (args) =>
      resolveCallTimeout(
        (args as ShellToolParams | undefined)?.timeout_ms,
        commandTimeoutMs,
        maxCallTimeoutMs,
      ).ms + WATCHDOG_SETTLE_GRACE_MS,
    execute: async (args, ctx) => {
      // One heartbeat for both paths: a command is equally silent to the user
      // whether it runs here or on their desktop. It used to start only after
      // the bridge branch, so a long bridged command showed nothing at all.
      const heartbeat = startProgressHeartbeat(ctx.onProgress, progressText, progressIntervalMs);
      try {
        return ctx.desktopBridge
          ? await runBridged(args as ShellToolParams, ctx)
          : await runLocal(args as ShellToolParams, ctx);
      } finally {
        heartbeat.stop();
      }
    },
  };
}
