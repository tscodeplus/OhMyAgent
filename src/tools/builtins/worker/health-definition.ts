// ---------------------------------------------------------------------------
// v4 ToolDefinition for worker_health — is the worker reachable, is a harness there
// ---------------------------------------------------------------------------

import { Type } from 'typebox';
import type { ToolDefinition } from '../../platform/tool-definition.js';
import type { ToolCapabilityDescriptor } from '../../platform/tool-capabilities.js';
import type { ToolExecutionContext } from '../../platform/tool-context.js';
import { textResult, errorResult } from '../../platform/tool-result.js';
import type { WorkerProbeResult } from '../../../bots/health.js';
import type { WorkerHealthToolDeps } from './deps.js';

/**
 * Read-only in the sense that matters at the approval gate: nothing on the
 * worker is started, written or kept. It does reach the network (one ssh command
 * per worker), which `usesNetwork` declares, and it writes exactly one column
 * pair — `workers.status` / `last_seen_at` — because a probe nobody records is a
 * probe that has to be redone on the next question.
 *
 * `approvalDefault: 'none'` for the same reason as the rest of the family (§15):
 * diagnosing "why did my job not start" behind a card is not diagnosis.
 */
export const workerHealthCapability: ToolCapabilityDescriptor = {
  category: 'task',
  readOnly: true,
  readsFiles: false,
  writesFiles: false,
  usesShell: false,
  usesNetwork: true,
  usesComputerUse: false,
  pathAccess: 'none',
  approvalDefault: 'none',
};

const WorkerHealthParams = Type.Object({
  worker_id: Type.Optional(
    Type.String({
      description: 'Worker id from config `workers:`. Omit to probe every worker this bot may use.',
    }),
  ),
});

interface WorkerHealthArgs {
  worker_id?: string;
}

export function createWorkerHealthToolDefinition(deps: WorkerHealthToolDeps): ToolDefinition {
  return {
    name: 'worker_health',
    label: 'Worker health',
    description:
      'Probe the worker hosts over SSH: node plus each configured harness CLI ' +
      '(--version). Use it before dispatching when a worker may be off or a harness missing.',
    category: 'task',
    parametersSchema: WorkerHealthParams,
    capability: workerHealthCapability,
    execute: async (args: WorkerHealthArgs, _ctx: ToolExecutionContext) => {
      const results = args.worker_id
        ? [await deps.health.probe(args.worker_id, deps.botId)]
        : await deps.health.probeAll(deps.botId);

      // An id this bot may not reach is a question with a wrong premise, not a
      // health answer: say so as an error so the model corrects the id.
      const unknown = results.find((result) => result.status === 'unknown');
      if (unknown) return errorResult(unknown.error ?? `no worker "${unknown.workerId}" here`);
      if (results.length === 0) {
        return textResult(
          'No workers are configured for this bot (see `workers:` in config.yaml).',
          {
            workers: [],
          },
        );
      }

      const lines = results.map((result) => renderWorker(result)).join('\n\n');
      return textResult(lines, {
        workers: results.map((result) => ({
          workerId: result.workerId,
          status: result.status,
          nodeVersion: result.nodeVersion,
          harnesses: result.harnesses,
          checkedAt: result.checkedAt,
          elapsedMs: result.elapsedMs,
        })),
      });
    },
  };
}

/** One worker: the verdict line, then node and one row per harness. */
function renderWorker(result: WorkerProbeResult): string {
  const head = `${result.workerId} — ${result.status} (${result.elapsedMs}ms)`;
  const rows: string[] = [
    `  node    ${result.nodePresent ? (result.nodeVersion ?? 'ok') : '✗ missing'}`,
  ];
  for (const harness of result.harnesses) {
    rows.push(
      `  ${harness.harness.padEnd(7)} ${harness.present ? `✓ ${harness.version ?? 'ok'}` : '✗ missing'}`,
    );
  }
  if (result.timedOut) rows.push(`  probe timed out — ${result.error ?? 'no answer'}`);
  else if (result.error && result.status !== 'ok') rows.push(`  ${result.error}`);
  return [head, ...rows].join('\n');
}
