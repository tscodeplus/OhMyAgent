// ---------------------------------------------------------------------------
// v4 ToolDefinition for worker_run — dispatch a job to a LAN worker (§5.3, §7)
// ---------------------------------------------------------------------------

import { Type } from 'typebox';
import type { ToolDefinition } from '../../platform/tool-definition.js';
import type { ToolCapabilityDescriptor } from '../../platform/tool-capabilities.js';
import type { ToolExecutionContext } from '../../platform/tool-context.js';
import { textResult, errorResult } from '../../platform/tool-result.js';
import { DEFAULT_DISPATCH_GRACE_MS } from './deps.js';
import {
  describeRunResult,
  waitExceedsSyncCeiling,
  WORKER_SYNC_TIMEOUT_CEILING_MS,
  type WorkerToolDeps,
} from './deps.js';

/**
 * Dispatching a job runs an agent on another machine, so it is not read-only —
 * but `approvalDefault` is `none` **on purpose**: §15 designs the bot path for
 * zero clicks, and §15.3 explains why an approval prompt is worse than useless
 * here (a 20-minute job blocked on a card occupies a concurrency slot, and a QQ
 * approval card cannot even be sent once the 5-minute passive window closes).
 *
 * The safety net is not a prompt: it is the cwd allowlist, the four §15.4 circuit
 * breakers, the full audit row, and `worker_cancel`.
 */
export const workerRunCapability: ToolCapabilityDescriptor = {
  category: 'task',
  readOnly: false,
  readsFiles: false,
  writesFiles: false,
  // No command line is composed from model input — the prompt travels on stdin
  // (§7.1), so the shell policy has nothing to inspect here.
  usesShell: false,
  usesNetwork: true,
  usesComputerUse: false,
  pathAccess: 'none',
  approvalDefault: 'none',
};

const WorkerRunParams = Type.Object({
  worker: Type.Optional(
    Type.String({
      description: "Worker id from config workers:. Defaults to the bot's first worker.",
    }),
  ),
  harness: Type.Union(
    [Type.Literal('codex'), Type.Literal('claude'), Type.Literal('pi'), Type.Literal('dsh')],
    { description: 'Which external agent CLI to run on the worker.' },
  ),
  title: Type.String({
    description:
      'One-line human title for the chat card: what this job does. <= 60 chars, no markdown.',
  }),
  prompt: Type.String({
    description:
      'Instruction for the remote agent. Sent on stdin, never interpolated into a command line.',
  }),
  cwd: Type.String({
    description:
      "Absolute working directory on the worker, e.g. E:/Code/shop. Must be under one of the worker's workspace_roots.",
  }),
  session_ref: Type.Optional(
    Type.String({ description: 'session_ref of an earlier job to continue that conversation.' }),
  ),
  timeout_ms: Type.Optional(
    Type.Number({ description: 'Wall-clock ceiling in ms; capped by the bot policy.' }),
  ),
  wait: Type.Optional(
    Type.Boolean({
      description: `Wait for the result instead of returning a job id. Only allowed with timeout_ms <= ${WORKER_SYNC_TIMEOUT_CEILING_MS}. Default false.`,
    }),
  ),
});

interface WorkerRunArgs {
  worker?: string;
  harness: 'codex' | 'claude' | 'pi' | 'dsh';
  title: string;
  prompt: string;
  cwd: string;
  session_ref?: string;
  timeout_ms?: number;
  wait?: boolean;
}

export function createWorkerRunToolDefinition(deps: WorkerToolDeps): ToolDefinition {
  return {
    name: 'worker_run',
    label: 'Run on worker',
    description:
      'Dispatch a job to a LAN worker (SSH) and return its job id immediately. ' +
      'Use worker_status / worker_output / worker_cancel to follow it. ' +
      'Long work belongs here, not in the local shell.',
    category: 'task',
    parametersSchema: WorkerRunParams,
    capability: workerRunCapability,
    execute: async (args: WorkerRunArgs, ctx: ToolExecutionContext) => {
      // §5.3: the synchronous form exists only for genuinely short work. Letting
      // `wait` cover a 30-minute job would blow through the tool timeout and wedge
      // the session — so an unset timeout is refused too, not defaulted.
      if (args.wait) {
        const timeoutMs = args.timeout_ms;
        if (waitExceedsSyncCeiling(args.wait, timeoutMs)) {
          return errorResult(
            `wait: true requires timeout_ms <= ${WORKER_SYNC_TIMEOUT_CEILING_MS}. ` +
              'Dispatches run asynchronously by default — drop wait and poll with worker_status.',
          );
        }
      }

      const result = await deps.plane.run({
        botId: deps.botId,
        // The completion reports back to this session (§16.3): the tool is the
        // only place that knows which conversation asked, and a job whose session
        // is unknown can only be announced, never answered.
        sessionId: ctx.sessionId ?? null,
        harness: args.harness,
        title: args.title,
        prompt: args.prompt,
        cwd: args.cwd,
        channel: ctx.channel ?? 'unknown',
        chatId: ctx.chatId ?? 'unknown',
        // §9.4 wants the platform user id. The agent factory records it per
        // session when the bot turn is assembled; a session it never saw (a job
        // dispatched from an older build, or a chat we could not resolve) falls
        // back to the session key, which is still something an operator can grep
        // for — and never to an empty audit column.
        requestedBy: deps.requester.resolve(ctx.sessionId) ?? ctx.sessionId ?? 'owner',
        // §8: the message that opened QQ's passive window. It is the same id the
        // channel already hands the agent service as `messageId`.
        triggerMsg: ctx.messageId ?? null,
        ...(args.worker ? { workerId: args.worker } : {}),
        ...(args.session_ref ? { sessionRef: args.session_ref } : {}),
        ...(args.timeout_ms !== undefined ? { timeoutMs: args.timeout_ms } : {}),
        wait: args.wait === true,
        // Progress reaches the turn as a tool update; the chat-push throttle is
        // the plane's (≥3 s, §16.4).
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
        ...(result.rejection ? { rejection: result.rejection } : {}),
      };

      if (result.status === 'rejected') {
        // A refusal is an error the model must report, and the metadata still
        // carries the job id so the chat can key the red rule-violation card on
        // it (§15.4) instead of dropping the audit row.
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

      // A short job is worth a short wait (§16.3): the dispatch already owns the
      // tool round, so thirty more seconds turn "dispatched" into "here is the
      // answer" for the common 20–60 s harness run — and a model that has the
      // answer does not poll for it, nor re-dispatch it because it got impatient.
      // Long jobs keep today's shape: the call returns `running`, the plane wakes
      // the conversation when the job settles.
      let settled =
        result.status === 'success' ||
        result.status === 'error' ||
        result.status === 'cancelled' ||
        result.status === 'timeout';
      if (!settled && !args.wait) {
        // Claimed BEFORE the wait, not after it: the plane announces a settling job
        // to the completion waker from inside the same promise resolution that ends
        // this wait, so a mark set afterwards loses the race — and the wake then
        // tells the model about the result it is already holding in this turn.
        deps.plane.markAnswered(result.jobId);
        settled = await deps.plane.waitForSettle(
          deps.botId,
          result.jobId,
          deps.graceMs ?? DEFAULT_DISPATCH_GRACE_MS,
        );
        // A job that outlived the grace was not answered here: the wake is the only
        // thing that will report it.
        if (!settled) deps.plane.clearAnswered(result.jobId);
      }

      const lines = [describeRunResult(result)];
      if (!settled) {
        if (result.summary) lines.push('', result.summary);
        if (result.sessionRef) lines.push('', `session_ref: ${result.sessionRef}`);
        lines.push(
          '',
          `Still running. This conversation is woken with the result when it settles — end the turn` +
            ` and answer then. worker_status("${result.jobId}") only to check it is alive,` +
            ` worker_output("${result.jobId}") for more than the tail.`,
        );
        return textResult(lines.join('\n'), {
          ...metadata,
          // The transcript anchors the task card at this call. `details` never
          // reaches the model, so the title costs no context.
          workerTask: { jobId: result.jobId, title: result.title },
        });
      }

      // Settled inside the grace: report it as a finished job, tail included, so
      // the model's next move is an answer rather than another tool call.
      const view = deps.plane.getStatus(deps.botId, result.jobId);
      const finalStatus = view?.status ?? result.status;
      const seconds = view ? Math.round(((view.endedAt ?? Date.now()) - view.startedAt) / 1000) : 0;
      lines.unshift(
        `job ${result.jobId} finished: ${finalStatus}` +
          (view && view.exitCode !== null ? `, exit ${view.exitCode}` : '') +
          (seconds > 0 ? ` after ${seconds}s` : ''),
      );
      if (view?.lastLines) lines.push('', 'last lines:', view.lastLines);
      if (view?.sessionRef) lines.push('', `session_ref: ${view.sessionRef}`);
      if (finalStatus === 'cancelled') {
        // The user pressed stop while this call waited. Say whose decision it
        // was, or the model reads a cancelled job as a failed one and redoes it.
        lines.push(
          '',
          'The user cancelled this job. Do not dispatch the same work again unless they ask.',
        );
      }
      return textResult(lines.join('\n'), {
        ...metadata,
        ...(view ? { status: view.status } : {}),
        workerTask: { jobId: result.jobId, title: result.title },
      });
    },
  };
}
