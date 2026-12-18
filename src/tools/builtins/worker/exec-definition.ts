// ---------------------------------------------------------------------------
// v4 ToolDefinition for worker_exec — one PowerShell script on a worker (§5.3, §7.6)
// ---------------------------------------------------------------------------

import { Type } from 'typebox';
import type { ToolDefinition } from '../../platform/tool-definition.js';
import type { ToolCapabilityDescriptor } from '../../platform/tool-capabilities.js';
import type { ToolExecutionContext } from '../../platform/tool-context.js';
import { textResult, errorResult } from '../../platform/tool-result.js';
import {
  DEFAULT_DISPATCH_GRACE_MS,
  describeRunResult,
  waitExceedsSyncCeiling,
  WORKER_SYNC_TIMEOUT_CEILING_MS,
  type WorkerToolDeps,
} from './deps.js';

/**
 * A single documented command, not an agent task.
 *
 * The capability is `usesShell: true` and `approvalDefault: 'none'`, which are
 * both deliberate: the command *is* the job (there is no agent to reason about
 * it), and §15 keeps the bot path click-free — the guard rails for this tool are
 * the bot policy (`allow_elevated`), the worker allowlist, the hourly ceiling and
 * the audit row, not a card nobody can answer.
 */
export const workerExecCapability: ToolCapabilityDescriptor = {
  category: 'task',
  readOnly: false,
  readsFiles: false,
  writesFiles: false,
  usesShell: true,
  usesNetwork: true,
  usesComputerUse: false,
  pathAccess: 'none',
  approvalDefault: 'none',
};

const WorkerExecParams = Type.Object({
  worker: Type.Optional(
    Type.String({
      description: "Worker id from config workers:. Defaults to the bot's first worker.",
    }),
  ),
  script: Type.String({
    description:
      'Script to run on the worker: PowerShell by default, bash when that worker is configured ' +
      'with exec_shell: bash. Sent on stdin — never interpolated into a command line.',
  }),
  title: Type.Optional(
    Type.String({
      description:
        'One-line human title for the chat card: what this command does. <= 60 chars, no markdown.',
    }),
  ),
  cwd: Type.Optional(
    Type.String({
      description:
        "Working directory on the worker. Defaults to the worker's first workspace_root; must be under one of them.",
    }),
  ),
  elevated: Type.Optional(
    Type.Boolean({
      description:
        'Run as the worker administrator (system-level installs, services, HKLM). Requires the ' +
        "bot's policy.allow_elevated and the worker's elevation bridge. Default false.",
    }),
  ),
  timeout_ms: Type.Optional(
    Type.Number({ description: 'Wall-clock ceiling in ms; capped by the bot policy.' }),
  ),
  wait: Type.Optional(
    Type.Boolean({
      description:
        'Wait for the result instead of returning a job id. Default false; a silent MSI can run for minutes.',
    }),
  ),
});

interface WorkerExecArgs {
  worker?: string;
  script: string;
  title?: string;
  cwd?: string;
  elevated?: boolean;
  timeout_ms?: number;
  wait?: boolean;
}

export function createWorkerExecToolDefinition(deps: WorkerToolDeps): ToolDefinition {
  return {
    name: 'worker_exec',
    label: 'Exec on worker',
    description:
      "Run one script on a LAN worker and stream its output. The interpreter is the worker's " +
      'exec_shell (PowerShell by default, bash when the worker capability block says so). Use it ' +
      'for a single documented command (an installer, a service query, a registry read) — not for ' +
      'work that needs reasoning; that is worker_run. elevated: true runs it as the worker ' +
      'administrator (PowerShell workers only).',
    category: 'task',
    parametersSchema: WorkerExecParams,
    capability: workerExecCapability,
    execute: async (args: WorkerExecArgs, ctx: ToolExecutionContext) => {
      // Same rule as worker_run: `wait` exists for short work only, and a wait
      // with no timeout would otherwise block for the whole 30-minute budget -
      // including time spent queued behind another job on the same directory.
      if (args.wait) {
        const timeoutMs = args.timeout_ms;
        if (waitExceedsSyncCeiling(args.wait, timeoutMs)) {
          return errorResult(
            `wait: true requires timeout_ms <= ${WORKER_SYNC_TIMEOUT_CEILING_MS}. ` +
              'Execs run asynchronously by default — drop wait and poll with worker_status.',
          );
        }
      }

      const cwd = args.cwd ?? deps.plane.defaultCwd(deps.botId, args.worker);
      if (!cwd) {
        return errorResult(
          'No cwd: the bot has no worker with a workspace_root configured, so pass cwd explicitly.',
        );
      }

      const result = await deps.plane.run({
        botId: deps.botId,
        sessionId: ctx.sessionId ?? null,
        harness: 'exec',
        // The script travels in the prompt slot because that slot is the one
        // that reaches the runner on stdin — the same guarantee a prompt has.
        prompt: args.script,
        ...(args.title ? { title: args.title } : {}),
        cwd,
        channel: ctx.channel ?? 'unknown',
        chatId: ctx.chatId ?? 'unknown',
        requestedBy: deps.requester.resolve(ctx.sessionId) ?? ctx.sessionId ?? 'owner',
        triggerMsg: ctx.messageId ?? null,
        ...(args.worker ? { workerId: args.worker } : {}),
        ...(args.elevated === true ? { elevated: true } : {}),
        ...(args.timeout_ms !== undefined ? { timeoutMs: args.timeout_ms } : {}),
        wait: args.wait === true,
        ...(ctx.onProgress ? { onProgress: (update) => ctx.onProgress?.(update.line) } : {}),
        // The card opens when the job exists, not when this call returns:
        // `wait` can hold the call until the task is over.
        ...(ctx.onTaskAnchor ? { onStarted: (task) => ctx.onTaskAnchor?.(task) } : {}),
      });

      const metadata = {
        jobId: result.jobId,
        status: result.status,
        workerId: result.workerId,
        harness: result.harness,
        ...(args.elevated === true ? { elevated: true } : {}),
        ...(result.rejection ? { rejection: result.rejection } : {}),
      };

      if (result.status === 'rejected') {
        return {
          content: [
            {
              type: 'text',
              text: `${describeRunResult(result)}\nRecorded as rejected job ${result.jobId}.`,
            },
          ],
          isError: true,
          metadata,
        };
      }

      let settled =
        result.status === 'success' ||
        result.status === 'error' ||
        result.status === 'cancelled' ||
        result.status === 'timeout';
      if (!settled && !args.wait) {
        deps.plane.markAnswered(result.jobId);
        settled = await deps.plane.waitForSettle(
          deps.botId,
          result.jobId,
          deps.graceMs ?? DEFAULT_DISPATCH_GRACE_MS,
        );
        if (!settled) deps.plane.clearAnswered(result.jobId);
      }

      const elevatedNote = args.elevated === true ? ' (elevated)' : '';
      const lines = [`${describeRunResult(result)}${elevatedNote}`];
      if (!settled) {
        if (result.summary) lines.push('', result.summary);
        lines.push(
          '',
          'Still running. This conversation is woken with the result when it settles — end the turn',
          `and answer then. worker_status("${result.jobId}") only to check it is alive,`,
          `worker_output("${result.jobId}") for more than the tail.`,
        );
        return textResult(lines.join('\n'), {
          ...metadata,
          // Same anchor as worker_run: the card sits at the call, not only in
          // the wake notice. `details` is not sent to the model.
          workerTask: { jobId: result.jobId, title: result.title },
        });
      }

      const view = deps.plane.getStatus(deps.botId, result.jobId);
      if ((view?.status ?? result.status) === 'cancelled') {
        // The user pressed stop while this call waited. Say whose decision it
        // was, or the model reads a cancelled job as a failed one and redoes it.
        lines.push(
          '',
          'The user cancelled this job. Do not dispatch the same work again unless they ask.',
        );
      }
      if (view?.lastLines) lines.push('', 'last lines:', view.lastLines);
      return textResult(lines.join('\n'), {
        ...metadata,
        ...(view ? { status: view.status, exitCode: view.exitCode } : {}),
        workerTask: { jobId: result.jobId, title: result.title },
      });
    },
  };
}
