import type { InboxMessagesQuery, InboxPage, InboxQuery, InboxSessionDetail } from '../types/inbox';
import type { ArchivePage, ArchiveQuery, DeleteSessionsResult } from '../types/archive';
import type { SearchContextResponse } from '../types/search';
import type { Session, SessionListPage } from '../types/session';
import type {
  BotBinding,
  BotBoardPayload,
  BotChatRef,
  BotJobPayload,
  BotJobsPayload,
  BotOutputPage,
  BotWorker,
  BotWorkerProbe,
  BotsOverviewPayload,
  BotConfigInput,
  BotConfigPayload,
  BotConfigView,
  WorkerConfigInput,
  WorkerConfigView,
} from '../types/bots';

const TOKEN_KEY = 'ohmyagent_token';

/** Default request timeout (10s) to prevent hanging when remote gateway is unreachable. */
const DEFAULT_TIMEOUT_MS = 10_000;

export function getToken(): string | null {
  return localStorage.getItem(TOKEN_KEY);
}

export function setToken(token: string): void {
  localStorage.setItem(TOKEN_KEY, token);
}

export function clearToken(): void {
  localStorage.removeItem(TOKEN_KEY);
}

export interface ApiError {
  status: number;
  message: string;
  /**
   * The parsed response body, when there was one.
   *
   * `message` is the one sentence a toast shows; some routes answer with structure a
   * caller has to act on (notes: `{ code: 'duplicate', duplicates: [...] }`), and
   * flattening that into a string loses the only useful part of the answer.
   */
  body?: Record<string, unknown>;
}

export async function apiRequest<T>(
  path: string,
  options: RequestInit & { timeoutMs?: number } = {},
): Promise<T> {
  const token = getToken();
  const hasBody = !!options.body;
  const headers: Record<string, string> = {
    ...(hasBody ? { 'Content-Type': 'application/json' } : {}),
    ...((options.headers as Record<string, string>) || {}),
  };

  if (token && !headers['Authorization']) {
    headers['Authorization'] = `Bearer ${token}`;
  }

  // Apply timeout via AbortController (respects any caller-supplied signal)
  //
  // One controller reaches `fetch`, so the two reasons to abort compose instead of
  // overwriting each other: the timer aborts the request this call owns, and the
  // caller's signal is forwarded into the same controller. A caller that cancels
  // therefore cancels the request rather than merely ignoring its answer.
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), timeoutMs);
  const callerSignal = options.signal;
  const abortFromCaller = () => controller.abort();
  if (callerSignal) {
    // A signal that is already aborted never fires again, so it has to be read,
    // not waited for.
    if (callerSignal.aborted) controller.abort();
    else callerSignal.addEventListener('abort', abortFromCaller);
  }

  try {
    const response = await fetch(path, {
      ...options,
      headers,
      signal: controller.signal,
    });

    if (!response.ok) {
      const body = await response.json().catch(() => ({ message: response.statusText }));
      throw {
        status: response.status,
        message: body.message || body.error || response.statusText,
        body,
      } as ApiError;
    }

    if (response.status === 204) {
      return undefined as T;
    }

    return response.json();
  } finally {
    clearTimeout(timeout);
    // Otherwise the listener outlives the request: a caller that keeps one
    // controller for a page's lifetime would collect one per request.
    callerSignal?.removeEventListener('abort', abortFromCaller);
  }
}

export function createSWRFetcher<T>() {
  return async (url: string): Promise<T> => {
    return apiRequest<T>(url);
  };
}

/**
 * Requests already in flight, keyed by path.
 *
 * The shell keeps two copies of the navigation trays mounted at once (the
 * sidebar and the collapsed rail's flyout), so every list on the first screen
 * was requested twice — four times for a list that also refetches on mount.
 * Sharing an *in-flight* request hides the twins without remembering a finished
 * answer, so nothing a caller reads can ever be stale.
 */
const inFlightGets = new Map<string, Promise<unknown>>();

/** A GET whose duplicate callers share one request (see `inFlightGets`). */
export function apiRequestShared<T>(path: string): Promise<T> {
  const existing = inFlightGets.get(path);
  if (existing) return existing as Promise<T>;

  const request = apiRequest<T>(path).finally(() => {
    if (inFlightGets.get(path) === request) inFlightGets.delete(path);
  });
  inFlightGets.set(path, request);
  return request;
}

/** Build a `?a=1&b=2` suffix, skipping params the caller left undefined or empty. */
function queryString(params: Record<string, string | number | undefined>): string {
  const search = new URLSearchParams();
  for (const [key, value] of Object.entries(params)) {
    if (value === undefined || value === '') continue;
    search.set(key, String(value));
  }
  const qs = search.toString();
  return qs ? `?${qs}` : '';
}

/**
 * IM inbox listing. Errors surface as `ApiError` like every other endpoint, so
 * callers use the same try/catch-and-toast style as the rest of the app.
 */
/** Conversation window around one search hit (see GET /api/search/context). */
export function fetchSearchContext(params: {
  session_id: string;
  message_id?: string;
  radius?: number;
}): Promise<SearchContextResponse> {
  return apiRequest<SearchContextResponse>(
    `/api/search/context${queryString({
      session_id: params.session_id,
      message_id: params.message_id,
      radius: params.radius,
    })}`,
  );
}

export function fetchInbox(params: InboxQuery = {}): Promise<InboxPage> {
  return apiRequestShared<InboxPage>(
    `/api/inbox${queryString({
      channel: params.channel,
      limit: params.limit,
      before: params.before,
      beforeId: params.beforeId,
    })}`,
  );
}

/** One page of an IM session's transcript (404 when the id is not an IM session). */
export function fetchInboxSession(
  id: string,
  params: InboxMessagesQuery = {},
): Promise<InboxSessionDetail> {
  return apiRequest<InboxSessionDetail>(
    `/api/inbox/${encodeURIComponent(id)}/messages${queryString({
      limit: params.limit,
      before: params.before,
      beforeId: params.beforeId,
    })}`,
  );
}

/** Archived conversations of both trees (project chats + IM inbox), paged. */
export function fetchArchive(params: ArchiveQuery = {}): Promise<ArchivePage> {
  return apiRequestShared<ArchivePage>(
    `/api/archive${queryString({
      kind: params.kind,
      limit: params.limit,
      before: params.before,
      beforeId: params.beforeId,
    })}`,
  );
}

/** Query for `GET /api/projects/:id/sessions`. `before`/`beforeId` are the cursor. */
export interface SessionListQuery {
  /** 1..200 */
  limit?: number;
  before?: number;
  /** Id of the `before` row — completes the cursor into `(updated_at, id)`. */
  beforeId?: string;
  /** Include archived conversations (default false). */
  includeArchived?: boolean;
  /** Narrow to one known session — the desktop caption's title lookup. */
  id?: string;
}

/**
 * A project's own chats (the 对话 list), newest activity first, paged.
 *
 * Every caller goes through this rather than touching `apiRequest` directly:
 * the cursor is the pair `(updated_at, id)`, and one caller that forgets the id
 * silently loses rows at a page boundary.
 */
export function fetchProjectSessions(
  projectId: string,
  query: SessionListQuery = {},
): Promise<SessionListPage> {
  return apiRequestShared<SessionListPage>(
    `/api/projects/${encodeURIComponent(projectId)}/sessions${queryString({
      limit: query.limit,
      before: query.before,
      beforeId: query.beforeId,
      includeArchived: query.includeArchived ? 1 : undefined,
      id: query.id,
    })}`,
  );
}

/** Resolve one session of a project by id (archived ones included). */
export async function fetchProjectSession(
  projectId: string,
  sessionId: string,
): Promise<Session | null> {
  const page = await fetchProjectSessions(projectId, { id: sessionId, includeArchived: true });
  return page.items[0] ?? null;
}

/**
 * Archive (`archived: true`, default) or restore a batch of conversations.
 * Ids from both trees are accepted; the response counts rows that actually
 * changed, so a selection another device already moved is not an error.
 */
export function setArchived(
  ids: string[],
  archived = true,
): Promise<{ ok: boolean; updated: number }> {
  return apiRequest<{ ok: boolean; updated: number }>('/api/archive', {
    method: 'POST',
    body: JSON.stringify({ ids, archived }),
  });
}

/**
 * Delete a batch of conversations from any of the three lists.
 *
 * Partial by design: a row that is mid-reply or already gone comes back in
 * `skipped` with a reason key instead of failing the whole batch, so a selection
 * of twenty rows is never lost because one of them moved.
 */
export function deleteSessions(ids: string[]): Promise<DeleteSessionsResult> {
  return apiRequest<DeleteSessionsResult>('/api/sessions/delete', {
    method: 'POST',
    body: JSON.stringify({ ids }),
  });
}

// ── Bot layer (MyDocs/BOT_FEATURE_PLAN.md §16) ──
//
// Every call returns `enabled: false` while the layer is off (§17.1): the
// endpoints exist unconditionally and the pages render their "how to enable"
// state from that flag rather than from a 404.

/** Every bot with its live counts — the overview grid. */
export function fetchBots(): Promise<BotsOverviewPayload> {
  return apiRequestShared<BotsOverviewPayload>('/api/bots');
}

/** One bot's board: running jobs, the "needs you" zone and recent completions. */
export function fetchBotBoard(botId: string): Promise<BotBoardPayload> {
  return apiRequest<BotBoardPayload>(`/api/bots/${encodeURIComponent(botId)}`);
}

/** One bot's jobs, newest first. `before` is the previous page's last `startedAt`. */
export function fetchBotJobs(
  botId: string,
  params: { limit?: number; before?: number } = {},
): Promise<BotJobsPayload> {
  return apiRequest(
    `/api/bots/${encodeURIComponent(botId)}/jobs${queryString({
      limit: params.limit,
      before: params.before,
    })}`,
  );
}

/** One job with the fields only the detail page needs (prompt, command line). */
export function fetchBotJob(jobId: string): Promise<BotJobPayload> {
  return apiRequest(`/api/bots/jobs/${encodeURIComponent(jobId)}`);
}

/** One page of a job's output, read through the same pager `worker_output` uses. */
export function fetchBotJobOutput(
  jobId: string,
  params: { offset?: number; limit?: number } = {},
): Promise<BotOutputPage & { enabled: boolean }> {
  return apiRequest(
    `/api/bots/jobs/${encodeURIComponent(jobId)}/output${queryString({
      offset: params.offset,
      limit: params.limit,
    })}`,
  );
}

/** Stop a job (SIGTERM, then SIGKILL). A settled job answers `cancelled: false`. */
export function cancelBotJob(
  jobId: string,
): Promise<{ ok: boolean; cancelled: boolean; status?: string }> {
  return apiRequest(`/api/bots/jobs/${encodeURIComponent(jobId)}/cancel`, { method: 'POST' });
}

/** Dispatch the same prompt again as a new job. */
export function rerunBotJob(jobId: string): Promise<{ ok: boolean; jobId?: string }> {
  return apiRequest(`/api/bots/jobs/${encodeURIComponent(jobId)}/rerun`, { method: 'POST' });
}

/** One more turn of a job's harness session. */
export function continueBotJob(
  jobId: string,
  prompt?: string,
): Promise<{ ok: boolean; jobId?: string }> {
  return apiRequest(`/api/bots/jobs/${encodeURIComponent(jobId)}/continue`, {
    method: 'POST',
    body: JSON.stringify(prompt === undefined ? {} : { prompt }),
  });
}

/** The bot's newest IM transcript, or `null` when it only answers in 对话. */
export function fetchBotChat(
  botId: string,
): Promise<{ enabled: boolean; chat: BotChatRef | null }> {
  return apiRequest(`/api/bots/${encodeURIComponent(botId)}/chat`);
}

/** Worker rows (status + last sighting) for the settings table. */
export function fetchBotWorkers(): Promise<{ enabled: boolean; workers: BotWorker[] }> {
  return apiRequestShared('/api/bots/workers');
}

/** "Test SSH": one probe of one worker, with per-harness presence. */
export function testBotWorker(
  workerId: string,
  botId?: string,
): Promise<{ enabled: boolean; ok: boolean; probe?: BotWorkerProbe }> {
  return apiRequest(`/api/bots/workers/${encodeURIComponent(workerId)}/health`, {
    method: 'POST',
    body: JSON.stringify(botId === undefined ? {} : { botId }),
    // A probe is one ssh round trip with a 15 s budget on the server, so the
    // default 10 s client timeout would abort a legitimately slow host.
    timeoutMs: 30_000,
  });
}

/** Every binding in the deployment, for the settings table. */
export function fetchBotBindings(): Promise<{ enabled: boolean; bindings: BotBinding[] }> {
  return apiRequestShared('/api/bots/bindings');
}

/** Claim a chat for a bot (the inbox's "make this 小D's entry", §16.6 ①). */
export function bindBotChat(
  botId: string,
  channel: string,
  chatId: string,
): Promise<{ ok: boolean }> {
  return apiRequest(`/api/bots/${encodeURIComponent(botId)}/bindings`, {
    method: 'POST',
    body: JSON.stringify({ channel, chatId }),
  });
}

/** Drop one binding. A `fromConfig` binding comes back at the next boot. */
export function unbindBotChat(
  botId: string,
  channel: string,
  chatId: string,
): Promise<{ ok: boolean }> {
  return apiRequest(
    `/api/bots/${encodeURIComponent(botId)}/bindings/${encodeURIComponent(channel)}/${encodeURIComponent(chatId)}`,
    { method: 'DELETE' },
  );
}

/** The editable `bots.items[]` / `workers[]` sections (Settings → Bot). */
export function fetchBotConfig(): Promise<BotConfigPayload> {
  return apiRequest<BotConfigPayload>('/api/bots/config');
}

/** Turn the layer on/off. A flip needs a restart; the answer says so. */
export function setBotsEnabled(
  enabled: boolean,
): Promise<{ ok: boolean; enabled: boolean; restartRequired?: boolean }> {
  return apiRequest('/api/bots/config/enabled', {
    method: 'PATCH',
    body: JSON.stringify({ enabled }),
  });
}

/** Add one `bots.items[]` entry (written to config.yaml). */
export function createBotConfig(
  input: BotConfigInput,
): Promise<{ ok: boolean; bot: BotConfigView }> {
  return apiRequest('/api/bots/config/bots', {
    method: 'POST',
    body: JSON.stringify(input),
  });
}

/** Replace one bot; the id in the path is its identity. */
export function updateBotConfig(
  botId: string,
  input: Omit<BotConfigInput, 'id'>,
): Promise<{ ok: boolean; bot: BotConfigView }> {
  return apiRequest(`/api/bots/config/bots/${encodeURIComponent(botId)}`, {
    method: 'PUT',
    body: JSON.stringify(input),
  });
}

/** Remove one bot (its bindings go with it on the next reload). */
export function deleteBotConfig(botId: string): Promise<{ ok: boolean }> {
  return apiRequest(`/api/bots/config/bots/${encodeURIComponent(botId)}`, { method: 'DELETE' });
}

/** Add one `workers[]` entry. */
export function createBotWorkerConfig(
  input: WorkerConfigInput,
): Promise<{ ok: boolean; worker: WorkerConfigView }> {
  return apiRequest('/api/bots/config/workers', {
    method: 'POST',
    body: JSON.stringify(input),
  });
}

/** Replace one worker; the id in the path is its identity. */
export function updateBotWorkerConfig(
  workerId: string,
  input: Omit<WorkerConfigInput, 'id'>,
): Promise<{ ok: boolean; worker: WorkerConfigView }> {
  return apiRequest(`/api/bots/config/workers/${encodeURIComponent(workerId)}`, {
    method: 'PUT',
    body: JSON.stringify(input),
  });
}

/** Remove one worker; refused while any bot still names it. */
export function deleteBotWorkerConfig(workerId: string): Promise<{ ok: boolean }> {
  return apiRequest(`/api/bots/config/workers/${encodeURIComponent(workerId)}`, {
    method: 'DELETE',
  });
}
