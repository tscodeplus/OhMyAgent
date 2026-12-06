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
import { DEFAULT_MAX_CALL_TIMEOUT_MS, resolveCallTimeout } from './timeout.js';

// ── Types ──

interface ShellToolParams {
  command: string;
  description?: string;
  timeout_ms?: number;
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
  // One store per definition; `OffloadStore` holds only a base directory.
  const offloadStore = options.offload?.enabled
    ? new OffloadStore(options.offload.baseDir)
    : undefined;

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
      // Forward to desktop bridge if one is registered for this session
      if (ctx.desktopBridge) {
        // The bridge is the gateway's patience for a call executed on the
        // user's machine, so it has to cover the timeout the call asked for.
        // It used to be a flat 60s: the same `timeout_ms: 900000` ran 10
        // minutes locally and died at 60s through the bridge, with the same
        // "timed out" text either way.
        const bridgeTimeoutMs =
          resolveCallTimeout(
            (args as ShellToolParams).timeout_ms,
            commandTimeoutMs,
            maxCallTimeoutMs,
          ).ms + WATCHDOG_SETTLE_GRACE_MS;
        try {
          const result = await ctx.desktopBridge.callTool('shell', args, bridgeTimeoutMs);
          if (result.ok) {
            const data = result.data as { content?: string } | undefined;
            return {
              content: [
                { type: 'text' as const, text: data?.content ?? String(result.data ?? '') },
              ],
              isError: false,
              metadata: {} as Record<string, unknown>,
            };
          }
          return {
            content: [{ type: 'text' as const, text: `Shell error: ${result.error}` }],
            isError: true,
            metadata: {} as Record<string, unknown>,
          };
        } catch (err: unknown) {
          const message = err instanceof Error ? err.message : String(err);
          return {
            content: [{ type: 'text' as const, text: `Desktop bridge error: ${message}` }],
            isError: true,
            metadata: {} as Record<string, unknown>,
          };
        }
      }

      // A silent command (build, install, test run) produces no output events,
      // so without this the turn looks frozen for its whole duration — the same
      // reason `spawn_agent` heartbeats. The watchdog is already satisfied by
      // `runtimeBudgetMs`; this is for the human and for the channel UI.
      const heartbeat = startProgressHeartbeat(
        ctx.onProgress,
        (elapsedMs) =>
          i18n.t('tools-builtins:shell.running', { seconds: Math.round(elapsedMs / 1000) }),
        progressIntervalMs,
      );
      // Forward the run's abort signal so /stop kills the shell command
      // instead of letting it run to the exec timeout.
      let result: ShellToolResult;
      try {
        result = await legacyTool.execute('', args as ShellToolParams, ctx.signal);
      } finally {
        heartbeat.stop();
      }

      // `fullOutput` is the pre-truncation text the legacy layer kept on the
      // side. It must never survive into `metadata` (that row is persisted and
      // replayed); it becomes a file the model reads with `file_read`.
      const fullOutput = result.details?.fullOutput;
      const metadata: Record<string, unknown> = result.details ? { ...result.details } : {};
      delete metadata.fullOutput;

      const content = (result.content ?? []) as ToolResultContent[];
      if (typeof fullOutput === 'string' && offloadStore && ctx.sessionId) {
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
          // A failed spill must not lose the (already truncated) result: the
          // model still has head + tail, it just cannot page the rest.
          metadata.spillError = err instanceof Error ? err.message : String(err);
        }
      }

      return {
        content,
        isError: result.isError ?? !result.content?.length,
        metadata,
      };
    },
  };
}
