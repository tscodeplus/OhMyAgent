// ---------------------------------------------------------------------------
// v4 ToolDefinition for worker_cancel — SIGTERM, then SIGKILL (§7.5)
// ---------------------------------------------------------------------------

import { Type } from 'typebox';
import type { ToolDefinition } from '../../platform/tool-definition.js';
import type { ToolCapabilityDescriptor } from '../../platform/tool-capabilities.js';
import type { ToolExecutionContext } from '../../platform/tool-context.js';
import { textResult, errorResult } from '../../platform/tool-result.js';
import type { WorkerToolDeps } from './deps.js';

/**
 * Not read-only (it kills a process), still `approvalDefault: 'none'`: §15.4's
 * "一键击杀" is a safety mechanism, and a safety mechanism behind a prompt you
 * cannot reach from a phone is not one.
 */
export const workerCancelCapability: ToolCapabilityDescriptor = {
  category: 'task',
  readOnly: false,
  readsFiles: false,
  writesFiles: false,
  usesShell: false,
  usesNetwork: true,
  usesComputerUse: false,
  pathAccess: 'none',
  approvalDefault: 'none',
};

const WorkerCancelParams = Type.Object({
  job_id: Type.String({ description: 'Job id returned by worker_run (job_…).' }),
});

interface WorkerCancelArgs {
  job_id: string;
}

export function createWorkerCancelToolDefinition(deps: WorkerToolDeps): ToolDefinition {
  return {
    name: 'worker_cancel',
    label: 'Cancel worker job',
    description:
      'Stop a dispatched worker job: SIGTERM to the SSH channel, SIGKILL after the grace period. ' +
      'A queued job leaves the queue instead.',
    category: 'task',
    parametersSchema: WorkerCancelParams,
    capability: workerCancelCapability,
    execute: async (args: WorkerCancelArgs, _ctx: ToolExecutionContext) => {
      const result = await deps.plane.cancel(deps.botId, args.job_id);
      if (!result.cancelled) {
        return errorResult(
          `job "${args.job_id}" is not running here` +
            (result.status ? ` (status: ${result.status})` : ' (unknown job for this bot)'),
        );
      }
      const lines = [`job ${args.job_id} cancelled${result.status ? ` → ${result.status}` : ''}.`];
      if (result.killedPid !== undefined) {
        lines.push(
          `Signalled local ssh pid ${result.killedPid}.`,
          // §7.5: the runner does not report the far side's pid, so a surviving
          // child on the worker is found by name.
          'If the Windows process survived the channel closing, stop it on the worker with ' +
            '`taskkill /IM <agent>.exe /T /F` (Get-Process to find it).',
        );
      }
      if (result.killUnconfirmed) {
        lines.push(
          'The transport did not confirm the process exited within the grace deadline, so the job row still says running. Check the worker before re-dispatching; a restart lets boot recovery settle it.',
        );
      }
      return textResult(lines.join('\n'), {
        jobId: args.job_id,
        cancelled: true,
        status: result.status,
        killedPid: result.killedPid,
        ...(result.killUnconfirmed ? { killUnconfirmed: true } : {}),
      });
    },
  };
}
