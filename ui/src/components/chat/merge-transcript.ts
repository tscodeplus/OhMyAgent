/**
 * Merge the API transcript with the live streaming messages of one session.
 *
 * Two kinds of duplicate are possible while a turn settles, and they need
 * different answers:
 *
 *  - **the same message twice** (a row and its stream copy share an id, or the
 *    same page arrives twice) - deduplicated by id, the stream copy dropped;
 *  - **the same task twice** (the persisted row anchors a job while the live
 *    bubble still holds its task segment, until the stream bubble is pruned) -
 *    the row's anchor is the durable copy, so the live segment is hidden for
 *    as long as the anchor exists.
 *
 * A message whose only content was that segment keeps its other segments and
 * its text: this is a render-time filter, never a store mutation - the inputs
 * are copied, not edited.
 */
import { toEpochMs } from '../../lib/utils';
import type { Message } from '../../types/session';

export function mergeTranscript(history: Message[], streaming?: Message[]): Message[] {
  if (!streaming || streaming.length === 0) return history;

  const seen = new Set(history.map((m) => m.id));
  const merged = [...history];
  for (const message of streaming) {
    if (seen.has(message.id)) continue;
    merged.push(message);
    seen.add(message.id);
  }
  merged.sort((a, b) => toEpochMs(a.created_at) - toEpochMs(b.created_at));

  // One task, one card: every job some message anchors (its persisted form).
  const anchored = new Set<string>();
  for (const message of merged) {
    for (const task of message.tasks ?? []) anchored.add(task.jobId);
  }
  if (anchored.size === 0) return merged;

  return merged.map((message) => {
    const segments = message.segments;
    if (!segments?.some((seg) => seg.type === 'task' && seg.jobId && anchored.has(seg.jobId))) {
      return message;
    }
    return {
      ...message,
      segments: segments.filter(
        (seg) => !(seg.type === 'task' && seg.jobId && anchored.has(seg.jobId)),
      ),
    };
  });
}
