import { open } from 'fs/promises';
import path from 'path';
import os from 'os';
import { Type } from 'typebox';
import { i18n } from '../../i18n/index.js';
import { isWithinRoot, allowedRootsWithFallback } from '../../shared/path-utils.js';
import { isDeniedByPatterns } from '../../shared/glob.js';
import { MAX_READ_CHARS, isPagedRead, readFilePaged } from './files/paged-read.js';
import type { AgentTool } from '../../pi-mono/agent/types.js';
import type { PolicyCenter } from '../../policy/types.js';
import type { AppConfig } from '../../app/types.js';

const MAX_FILE_SIZE = MAX_READ_CHARS; // 100K characters

export interface FileReadToolOptions {
  /** Absolute directory paths that are allowed for reading. Empty falls back to [process.cwd()]. */
  allowedRoots?: string[];
  /** Glob patterns to deny. Supports * wildcard. */
  deniedPatterns?: string[];
  /**
   * Live access rules, resolved on every call.
   *
   * A tool instance lives for the whole process while `config.yaml` does not: the
   * arrays passed to the constructor are a snapshot of whatever was loaded at
   * boot, so `tools.fileRead.allowedRoots` / `deniedPatterns` edits needed a
   * restart for this tool while the policy layer (pathPolicy, approvalGate)
   * applied them immediately — the two halves of one check disagreed, and a
   * newly added root was still refused by this inline test.
   */
  resolveAccess?: () => { allowedRoots?: readonly string[]; deniedPatterns?: readonly string[] };
}

/**
 * v4: extended deps with optional PolicyCenter for path access evaluation.
 */
export interface FileReadToolDeps {
  /** Application configuration (used for fileRead settings). */
  config: AppConfig;
  /**
   * Live config getter. Preferred over `config` (a startup snapshot): the
   * tool reads its roots and deny patterns through it on every call, so a
   * settings save applies without a restart.
   */
  getConfig?: () => AppConfig;
  /** v4 PolicyCenter for path access evaluation. When provided, replaces the inline path check. */
  policyCenter?: PolicyCenter;
}

/** @deprecated Use `createFileReadToolDefinition` from `./files/read-definition.js` instead.
 * Create a file reading AgentTool.
 *
 * Security model: resolve to absolute path, check deny patterns, check allowed roots.
 * path.resolve() naturally handles `..` traversal — no separate flag needed.
 * `~` is always expanded for convenience; allowed roots check blocks escape attempts.
 *
 * Two calling conventions are supported for backward compatibility:
 * 1. v4: `createFileReadTool({ config, policyCenter? })` — new style with PolicyCenter
 * 2. Legacy: `createFileReadTool({ allowedRoots?, deniedPatterns? })` — old inline path check
 */
export function createFileReadTool(deps: FileReadToolDeps): AgentTool<any>;
export function createFileReadTool(options?: FileReadToolOptions): AgentTool<any>;
export function createFileReadTool(param?: FileReadToolDeps | FileReadToolOptions): AgentTool<any> {
  // Detect which calling convention was used
  const isNewStyle = param !== undefined && 'config' in param;

  // Pre-compute the access rules from whichever form was passed. `resolveAccess`
  // (and the v4 `getConfig`) re-read them per call — see FileReadToolOptions.
  const policyCenter: PolicyCenter | undefined = isNewStyle
    ? (param as FileReadToolDeps).policyCenter
    : undefined;
  const staticOptions = isNewStyle ? undefined : ((param || {}) as FileReadToolOptions);
  const newStyleDeps = isNewStyle ? (param as FileReadToolDeps) : undefined;
  const resolveAccess =
    staticOptions?.resolveAccess ??
    (newStyleDeps?.getConfig
      ? () => {
          const fileRead = newStyleDeps.getConfig!().tools.fileRead;
          return { allowedRoots: fileRead.allowedRoots, deniedPatterns: fileRead.deniedPatterns };
        }
      : undefined);

  const currentAccess = (): { allowedRoots: string[]; deniedPatterns: string[] } => {
    const live = resolveAccess?.();
    const configuredRoots = live?.allowedRoots ?? staticOptions?.allowedRoots ?? [];
    const patterns =
      live?.deniedPatterns ??
      staticOptions?.deniedPatterns ??
      newStyleDeps?.config.tools.fileRead.deniedPatterns ??
      [];
    return {
      allowedRoots: [...allowedRootsWithFallback(configuredRoots)],
      deniedPatterns: [...patterns],
    };
  };

  return {
    name: 'file_read',
    label: 'File Read',
    description:
      'Read file contents. Use for ANY file — do not pre-check paths. The approval system handles restricted paths.',
    parameters: Type.Object({
      path: Type.String({ description: 'The file path to read' }),
      offset: Type.Optional(
        Type.Integer({
          minimum: 1,
          description:
            'Line number to start from (1-based). Use to page through a file too large to read in one call.',
        }),
      ),
      limit: Type.Optional(
        Type.Integer({
          minimum: 1,
          description: 'Maximum number of lines to return. Omit to read to the end of the file.',
        }),
      ),
    }),
    execute: async (
      _toolCallId: string,
      params: { path: string; offset?: number; limit?: number },
      ctx?: any,
    ) => {
      try {
        const rawPath = params.path;
        // Resolved per call: a `tools.fileRead` edit applies to this instance
        // without a restart (see FileReadToolOptions.resolveAccess).
        const { allowedRoots, deniedPatterns } = currentAccess();

        // Resolve to absolute path (always expand ~)
        let resolvedPath: string;
        if (rawPath.startsWith('~')) {
          resolvedPath = path.resolve(
            os.homedir(),
            rawPath.slice(rawPath.startsWith('~/') ? 2 : 1),
          );
        } else {
          resolvedPath = path.resolve(rawPath);
        }

        // ---- Path access check (dual approach) ----

        if (policyCenter) {
          // v4: use PolicyCenter for path access evaluation
          const decision = policyCenter.evaluatePathAccess({
            path: resolvedPath,
            operation: 'read',
            sessionId: ctx?.sessionId,
            scope: {
              toolsProfile: 'standard',
              readRoots: allowedRoots,
              writeRoots: [],
              deniedPatterns,
              shellExecMode: 'balanced',
              sessionApprovals: [],
              appApprovals: [],
              readOnly: false,
              computerUseEnabled: false,
              policyMode: 'balanced',
            },
          });
          if (!decision.allowed) {
            return {
              content: [
                { type: 'text' as const, text: i18n.t('tools-builtins:fileRead.accessDenied') },
              ],
              isError: true,
            };
          }
        } else {
          // ── Legacy path (policyCenter not available) ──
          if (isDeniedByPatterns(resolvedPath, path.basename(resolvedPath), deniedPatterns)) {
            return {
              content: [
                { type: 'text' as const, text: i18n.t('tools-builtins:fileRead.accessDenied') },
              ],
            };
          }

          // Check that resolved path is within an allowed root
          // Use path.relative() which handles mixed separators and is case-insensitive on Windows
          const allowed = allowedRoots.some((root) =>
            isWithinRoot(resolvedPath, path.resolve(root)),
          );
          if (!allowed) {
            return {
              content: [
                { type: 'text' as const, text: i18n.t('tools-builtins:fileRead.accessDenied') },
              ],
            };
          }
        }

        // ---- Read the file ----
        //
        // A paged read (`offset`/`limit`) streams just the requested range, so
        // it is the only way into an artifact larger than MAX_FILE_SIZE —
        // including the ones this gateway itself spills to disk. The whole-file
        // read keeps the size pre-check below.
        if (isPagedRead(params)) {
          const paged = await readFilePaged(resolvedPath, {
            offset: params.offset,
            limit: params.limit,
          });
          return { content: [{ type: 'text' as const, text: paged.text }] };
        }

        // Size pre-check: stat the opened fd (symlink-safe — the path cannot
        // be swapped between check and read) and reject oversized files before
        // reading, so a multi-GB file is never pulled into memory. The fd read
        // is bounded to the stat'd size, capping memory even if the file grows
        // between stat and read.
        let handle: Awaited<ReturnType<typeof open>> | undefined;
        try {
          handle = await open(resolvedPath, 'r');
          const stats = await handle.stat();
          if (stats.size > MAX_FILE_SIZE) {
            return {
              content: [
                {
                  type: 'text' as const,
                  text: i18n.t('tools-builtins:fileRead.tooLarge', {
                    size: stats.size,
                    limit: MAX_FILE_SIZE,
                  }),
                },
              ],
              isError: true,
            };
          }
          // Read at most MAX_FILE_SIZE bytes: UTF-8 bytes >= chars, so a file
          // within the byte limit is also within the character display limit.
          const buffer = Buffer.alloc(Math.max(stats.size, 1));
          let total = 0;
          while (total < buffer.length) {
            const { bytesRead } = await handle.read(buffer, total, buffer.length - total, total);
            if (bytesRead === 0) break;
            total += bytesRead;
          }
          const content = buffer.subarray(0, total).toString('utf-8');
          return { content: [{ type: 'text' as const, text: content }] };
        } finally {
          await handle?.close();
        }
      } catch (error: any) {
        if (error.code === 'ENOENT') {
          return {
            content: [{ type: 'text' as const, text: i18n.t('tools-builtins:fileRead.notFound') }],
            isError: true,
          };
        }
        return {
          content: [{ type: 'text' as const, text: i18n.t('tools-builtins:fileRead.error') }],
          isError: true,
        };
      }
    },
  } as AgentTool<any>;
}
