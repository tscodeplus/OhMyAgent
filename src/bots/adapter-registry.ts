/**
 * Harness adapters, looked up by id (§7.4).
 *
 * One table, so "which harnesses exist" is answered in exactly one place: the
 * plane validates a dispatch against it before any row is written, and the
 * WebUI's harness list (§16.6) reads it rather than duplicating the union.
 */

import type { WorkerHarnessId } from '../app/types.js';
import type { HarnessAdapter } from './types.js';
import { codexAdapter } from './adapters/codex.js';
import { claudeAdapter } from './adapters/claude.js';
import { piAdapter } from './adapters/pi.js';
import { dshAdapter } from './adapters/dsh.js';
import { execAdapter } from './adapters/exec.js';

const HARNESS_IDS: ReadonlySet<string> = new Set<string>(['codex', 'claude', 'pi', 'dsh', 'exec']);

const ADAPTERS: Record<WorkerHarnessId, HarnessAdapter> = {
  codex: codexAdapter,
  claude: claudeAdapter,
  pi: piAdapter,
  dsh: dshAdapter,
  exec: execAdapter,
};

/** True when `value` names a harness this build speaks to. */
export function isWorkerHarnessId(value: string): value is WorkerHarnessId {
  // A `Set`, not `in`: `in` walks the prototype chain, so `'toString'` would
  // pass as a harness id and reach the plane as an adapter that is a function.
  return HARNESS_IDS.has(value);
}

/** The adapter for `id`, or `undefined` for an id we do not support. */
export function getHarnessAdapter(id: string): HarnessAdapter | undefined {
  return isWorkerHarnessId(id) ? ADAPTERS[id] : undefined;
}

/** Every supported harness id, in a stable order. */
export function listHarnessAdapters(): HarnessAdapter[] {
  return [ADAPTERS.codex, ADAPTERS.claude, ADAPTERS.pi, ADAPTERS.dsh, ADAPTERS.exec];
}
