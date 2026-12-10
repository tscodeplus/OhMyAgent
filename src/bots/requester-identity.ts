/**
 * Who asked for a job (MyDocs/BOT_FEATURE_PLAN.md §9.4, §5.2's `requested_by`).
 *
 * The column wants the platform identity — a Feishu `open_id`, a QQ `openid` —
 * because that is what an operator reads when asking "whose dispatch was this?".
 * The tool call cannot see it: the sender id is known where the *turn* is
 * assembled (the channel hands it to the agent service, which hands it to the
 * factory), while `worker_run` only receives a `ToolExecutionContext` carrying
 * the session id. This store is the one hop between the two, keyed by session.
 *
 * Only a bot turn writes here. `agent-factory` records the sender immediately
 * after the router says the chat belongs to a bot, so a chat on the plain
 * single-agent path leaves no entry — its jobs keep the session-id fallback the
 * tool passes instead, which is the pre-existing behaviour and still names a
 * session an operator can find.
 *
 * The map is bounded because it is keyed by session, and sessions are unbounded:
 * the oldest entry is dropped when the cap is reached (a job dispatched from a
 * session older than the cap falls back to the session id, which is a worse
 * audit string, not a broken job).
 */

/** How many sessions keep their sender id. */
const MAX_ENTRIES = 500;

export class RequesterIdentityStore {
  private readonly senders = new Map<string, string>();

  constructor(private readonly maxEntries: number = MAX_ENTRIES) {}

  /**
   * Record the platform sender behind `sessionId`.
   *
   * Re-recording moves the entry to the newest position: a busy chat keeps its
   * sender long after quieter sessions have been dropped.
   */
  remember(sessionId: string | undefined, senderId: string | undefined): void {
    if (!sessionId || !senderId) return;
    this.senders.delete(sessionId);
    this.senders.set(sessionId, senderId);
    while (this.senders.size > this.maxEntries) {
      const oldest = this.senders.keys().next();
      if (oldest.done) break;
      this.senders.delete(oldest.value);
    }
  }

  /** The platform sender of that session, or `undefined` when none was recorded. */
  resolve(sessionId: string | undefined): string | undefined {
    if (!sessionId) return undefined;
    return this.senders.get(sessionId);
  }

  get size(): number {
    return this.senders.size;
  }
}
