/**
 * Identity of a guard notice (OhMyAgent).
 *
 * A guard message is a system-injected steer: it never becomes a chat row, it
 * becomes a trace note on the row that follows. Two surfaces see the same
 * notice at different times — the live stream when the loop consumes it, the
 * transcript when the turn is persisted — and they must agree on which notice
 * they are talking about or the operator gets the card twice (or not at all).
 *
 * A notice that carries an explicit id (a `job_result` carries its job id) uses
 * it: the job is the identity, and the wording may differ between the live
 * notice and the persisted one. Everything else falls back to the wording,
 * which is exactly the key the persister has always deduped on.
 */
export function guardNoticeId(kind: string, text: string, explicit?: string): string {
  if (typeof explicit === 'string' && explicit.length > 0) return explicit;
  return `${kind}\u0000${text}`;
}
