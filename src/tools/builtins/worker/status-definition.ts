// ---------------------------------------------------------------------------
// v4 ToolDefinition for worker_status — one job's state and last lines (§5.3)
// ---------------------------------------------------------------------------

import { Type } from 'typebox';
import type { ToolDefinition } from '../../platform/tool-definition.js';
import type { ToolCapabilityDescriptor } from '../../platform/tool-capabilities.js';
import type { ToolExecutionContext } from '../../platform/tool-context.js';
import { textResult, errorResult } from '../../platform/tool-result.js';
import type { WorkerToolDeps } from './deps.js';

/** Reads the job row only — no network, no filesystem. */
export const workerStatusCapability: ToolCapabilityDescriptor = {
  category: 'task',
  readOnly: true,
  readsFiles: false,
  writesFiles: false,
  usesShell: false,
  usesNetwork: false,
  usesComputerUse: false,
  pathAccess: 'none',
  approvalDefault: 'none',
};

const WorkerStatusParams = Type.Object({
  job_id: Type.String({ description: 'Job id returned by worker_run (job_…).' }),
  // §5.3's signature is `worker_status(job_id)`; the extra flag is not part of it
  // and is deliberately absent — paging belongs to worker_output.
});

/**
 * Seconds of silence after which a status read says so out loud. The plane's own
 * stall watchdog only covers the *first* line (`first_output_timeout_ms`), so a
 * harness that spoke once and then blocked is exactly the case this hint is for.
 */
const SILENCE_HINT_SECONDS = 120;

interface WorkerStatusArgs {
  job_id: string;
}

export function createWorkerStatusToolDefinition(deps: WorkerToolDeps): ToolDefinition {
  return {
    name: 'worker_status',
    label: 'Worker job status',
    description:
      'Status of a dispatched worker job: state, elapsed time, exit code and the last few output lines.',
    category: 'task',
    parametersSchema: WorkerStatusParams,
    capability: workerStatusCapability,
    execute: async (args: WorkerStatusArgs, _ctx: ToolExecutionContext) => {
      const view = deps.plane.getStatus(deps.botId, args.job_id);
      if (!view) return errorResult(`No worker job "${args.job_id}" for this bot.`);

      const elapsedMs =
        view.endedAt !== null ? view.endedAt - view.startedAt : Date.now() - view.startedAt;
      const lines = [
        `job ${view.jobId}`,
        `status:   ${view.status}`,
        `worker:   ${view.workerId}`,
        `harness:  ${view.harness}`,
        `cwd:      ${view.cwd}`,
        `elapsed:  ${Math.round(elapsedMs / 1000)}s`,
        `exit:     ${view.exitCode === null ? '—' : view.exitCode}`,
      ];
      if (view.sessionRef) lines.push(`session:  ${view.sessionRef}`);
      // Liveness of a running job: characters written and seconds since the last
      // line. Without it a poll during a healthy run reads as an empty job, and
      // the model's only remaining option is to cancel work that is going fine.
      if (view.outputChars !== undefined) {
        lines.push(`output:   ${view.outputChars} chars`);
      }
      if (view.silenceMs !== undefined) {
        const quiet = Math.round(view.silenceMs / 1000);
        lines.push(
          `silence:  ${quiet}s since the harness last wrote` +
            (quiet >= SILENCE_HINT_SECONDS
              ? ' — it may be stuck; the plane aborts a job that never writes at all'
              : ''),
        );
      }
      if (view.rejection) {
        const detail = Object.entries(view.rejection.detail ?? {})
          .map(([key, value]) => `${key}=${String(value)}`)
          .join(' ');
        lines.push(`refused:  ${view.rejection.reason}${detail ? ` (${detail})` : ''}`);
      }
      // The dispatch prompt already says the job reports back, but a model that is
      // polling anyway reads this at the moment it matters (§16.3).
      if (view.live && view.wakeOnCompletion) {
        lines.push(
          '',
          'note: this conversation is woken with the result when the job settles —',
          'end the turn and answer then; polling is only for checking that it is alive.',
        );
      }
      if (view.lastLines) lines.push('', 'last lines:', view.lastLines);

      return textResult(lines.join('\n'), {
        jobId: view.jobId,
        status: view.status,
        exitCode: view.exitCode,
        sessionRef: view.sessionRef,
        live: view.live,
        ...(view.outputChars === undefined ? {} : { outputChars: view.outputChars }),
        ...(view.silenceMs === undefined ? {} : { silenceMs: view.silenceMs }),
        ...(view.wakeOnCompletion === undefined ? {} : { wakeOnCompletion: view.wakeOnCompletion }),
      });
    },
  };
}
