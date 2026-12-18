// ---------------------------------------------------------------------------
// v4 ToolDefinition for worker_output — page a job's full output (§5.3, §16.5)
// ---------------------------------------------------------------------------

import { Type } from 'typebox';
import type { ToolDefinition } from '../../platform/tool-definition.js';
import type { ToolCapabilityDescriptor } from '../../platform/tool-capabilities.js';
import type { ToolExecutionContext } from '../../platform/tool-context.js';
import { textResult, errorResult } from '../../platform/tool-result.js';
import { DEFAULT_PAGE_BYTES } from '../../../bots/output-spill.js';
import type { WorkerToolDeps } from './deps.js';

/**
 * Reads the spill file under `data/worker-output/` — a read, and never a way to
 * write. `writesFiles: false` is what keeps the WebUI's job-detail page and the
 * model on the same read-only path.
 */
export const workerOutputCapability: ToolCapabilityDescriptor = {
  category: 'task',
  readOnly: true,
  readsFiles: true,
  writesFiles: false,
  usesShell: false,
  usesNetwork: false,
  usesComputerUse: false,
  pathAccess: 'read',
  approvalDefault: 'none',
};

const WorkerOutputParams = Type.Object({
  job_id: Type.String({ description: 'Job id returned by worker_run (job_…).' }),
  offset: Type.Optional(Type.Number({ description: 'Byte offset to start at (default 0).' })),
  limit: Type.Optional(
    Type.Number({ description: `How many bytes to return (default ${DEFAULT_PAGE_BYTES}).` }),
  ),
});

interface WorkerOutputArgs {
  job_id: string;
  offset?: number;
  limit?: number;
}

export function createWorkerOutputToolDefinition(deps: WorkerToolDeps): ToolDefinition {
  return {
    name: 'worker_output',
    label: 'Worker job output',
    description:
      'One page of a worker job output, by byte offset. Long output is not inlined anywhere else — ' +
      'page it here instead of dumping it into the conversation.',
    category: 'task',
    parametersSchema: WorkerOutputParams,
    capability: workerOutputCapability,
    execute: async (args: WorkerOutputArgs, _ctx: ToolExecutionContext) => {
      const page = await deps.plane.readOutput(deps.botId, args.job_id, {
        offset: args.offset ?? 0,
        limit: args.limit ?? DEFAULT_PAGE_BYTES,
      });
      if (!page) return errorResult(`No worker job "${args.job_id}" for this bot.`);

      const header =
        `job ${page.jobId}${page.live ? ' (live)' : ''} — bytes ${page.offset}–${page.nextOffset} of ${page.totalBytes}` +
        (page.eof ? ' (end)' : ` — next offset ${page.nextOffset}`);
      if (page.text.length === 0) {
        return textResult(`${header}\n\n(no output in this range)`, {
          jobId: page.jobId,
          offset: page.offset,
          nextOffset: page.nextOffset,
          totalBytes: page.totalBytes,
          eof: page.eof,
          ...(page.live ? { live: true } : {}),
        });
      }
      return textResult(`${header}\n\n${page.text}`, {
        jobId: page.jobId,
        offset: page.offset,
        nextOffset: page.nextOffset,
        totalBytes: page.totalBytes,
        eof: page.eof,
        ...(page.live ? { live: true } : {}),
      });
    },
  };
}
