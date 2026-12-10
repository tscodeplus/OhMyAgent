/**
 * Which chat a row is claimed as when an operator binds it to a bot (§16.6 ①).
 *
 * Three lists offer "make this the bot's entry point" — the project sessions, the
 * project row itself and the IM inbox — and all three hand `POST
 * /api/bots/:id/bindings` the same `(channel, chatId)` pair. Resolving that pair
 * in one place is what keeps them from disagreeing, and what makes the two
 * different semantics explicit:
 *
 *  - a **project chat** is claimed through its project (`webui:<projectId>` —
 *    the handle every WebUI turn runs under, see `src/app/webui/chat-routes.ts`),
 *    so one binding covers the whole space;
 *  - an **IM conversation** is claimed through its transport handle
 *    (`sessions.external_chat_id`), so the binding covers that chat only.
 */

/** The channel + chat id a bot binding names. */
export interface ClaimableChat {
  channel: string;
  chatId: string;
}

/** The channel a project chat is recorded under. */
export const WEBUI_CHANNEL = 'webui';

/**
 * The chat handle a project chat binds as.
 *
 * Deliberately derived from the project rather than from the row: a brand-new
 * conversation has `external_chat_id = NULL` until its first turn, and every
 * conversation in the space shares this handle anyway.
 */
export function webuiClaimableChat(projectId: string): ClaimableChat {
  return { channel: WEBUI_CHANNEL, chatId: `${WEBUI_CHANNEL}:${projectId}` };
}

/**
 * The `sessions` fields a claim needs.
 *
 * Satisfied by a project-list row and by an inbox row alike; `channel` and
 * `external_chat_id` are optional because a response from a server older than
 * those columns carries neither.
 */
export interface ClaimableChatSource {
  /** `sessions.chat_id`: `webui:<projectId>` for a project chat, the slot for IM. */
  chat_id?: string | null;
  /** `sessions.project_id`; null for an IM conversation. */
  project_id?: string | null;
  /** `sessions.channel` (v9). */
  channel?: string | null;
  /** `sessions.external_chat_id`: the transport handle an IM binding names. */
  external_chat_id?: string | null;
}

/**
 * Whether this row is a WebUI conversation, i.e. one claimed per project.
 *
 * `chat_id` carries the marker even for rows whose `channel` column was never
 * filled, so both are checked rather than trusting either alone.
 */
export function isWebuiSession(row: ClaimableChatSource): boolean {
  return row.channel === WEBUI_CHANNEL || (row.chat_id ?? '').startsWith(`${WEBUI_CHANNEL}:`);
}

/**
 * The chat `row` would be claimed as, or `null` when it has no chat to claim.
 *
 * `fallbackProjectId` is the project to claim a WebUI row against when the row
 * itself does not name one — the enclosing project in the session list, the
 * default space in the inbox. `null` is a real answer: a menu drops the entry
 * instead of offering one whose click would fail.
 */
export function claimableChatForSession(
  row: ClaimableChatSource,
  fallbackProjectId?: string | null,
): ClaimableChat | null {
  if (isWebuiSession(row)) {
    const projectId = row.project_id || fallbackProjectId;
    return projectId ? webuiClaimableChat(projectId) : null;
  }
  const channel = row.channel?.trim();
  const chatId = row.external_chat_id?.trim();
  return channel && chatId ? { channel, chatId } : null;
}
