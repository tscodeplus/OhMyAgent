// ---------------------------------------------------------------------------
// v4 ToolDefinition wrapper for the shell tool
// ---------------------------------------------------------------------------

import type { ToolDefinition } from '../../platform/tool-definition.js';
import type { ToolCapabilityDescriptor } from '../../platform/tool-capabilities.js';
import type { ToolResultContent } from '../../platform/tool-result.js';
import { createShellTool, type ShellToolOptions } from '../shell-tool.js';

// ── Types ──

interface ShellToolParams {
  command: string;
}

type ShellToolResult = {
  content: Array<{ type: string; text?: string }>;
  details?: Record<string, unknown>;
  /** True when the command failed (non-zero exit, timeout, abort). */
  isError?: boolean;
};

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

export function createShellToolDefinition(options: ShellToolOptions = {}): ToolDefinition {
  const legacyTool = createShellTool(options);
  // A silent command (build, download) emits no events while it runs, so the
  // turn watchdog needs this tool's own ceiling to avoid killing it as if the
  // model had stalled. +5s covers the SIGTERM→SIGKILL grace in shell-tool.
  const commandTimeoutMs = options.timeoutMs ?? 60_000;

  return {
    name: legacyTool.name,
    label: legacyTool.label,
    description: legacyTool.description,
    category: 'shell',
    parametersSchema: legacyTool.parameters,
    capability: shellToolCapability,
    runtimeBudgetMs: commandTimeoutMs + 5_000,
    execute: async (args, ctx) => {
      // Forward to desktop bridge if one is registered for this session
      if (ctx.desktopBridge) {
        try {
          const result = await ctx.desktopBridge.callTool('shell', args, 60_000);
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

      // Forward the run's abort signal so /stop kills the shell command
      // instead of letting it run to the exec timeout.
      const result: ShellToolResult = await legacyTool.execute(
        '',
        args as ShellToolParams,
        ctx.signal,
      );
      return {
        content: (result.content ?? []) as ToolResultContent[],
        isError: result.isError ?? !result.content?.length,
        metadata: result.details as Record<string, unknown> | undefined,
      };
    },
  };
}
