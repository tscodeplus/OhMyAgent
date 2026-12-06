// ---------------------------------------------------------------------------
// Shell exit status → human sentence
//
// `code` is `null` when a process died from a signal rather than exiting, and
// the previous fallback printed `exit code null` — a string that reads like a
// bug in the gateway and hides the one thing worth knowing (who stopped it).
// A signal nobody in this module sent means an OOM killer, an operator's `kill`,
// or a crash; all three are worth naming.
// ---------------------------------------------------------------------------

import { i18n } from '../../../i18n/index.js';

/**
 * Describe a non-zero exit for the model.
 *
 * Prefers the signal when there is one: `code` is null in that case, and when
 * both are present (a shell that converts a child's signal death into an exit
 * code) the code is the shell's own verdict, so it wins.
 */
export function describeExit(code: number | null, signal: NodeJS.Signals | null): string {
  if (signal) return i18n.t('tools-builtins:shell.killedBySignal', { signal });
  return i18n.t('tools-builtins:shell.exitCode', { code: String(code) });
}
