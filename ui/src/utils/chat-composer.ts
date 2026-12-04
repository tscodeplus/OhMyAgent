/**
 * Persisted chat-composer state: the unsent text, the agent / model / reasoning
 * selections, and the attachments that were already uploaded.
 *
 * None of it can live only in React state. iOS reclaims a backgrounded web app
 * under memory pressure without warning, so coming back after an app switch or
 * a lock screen reloads the page from scratch — the typed-but-unsent message
 * was gone, and the picks above the input fell back to their defaults. The
 * gateway's session pins (`/chat/session-overrides`) cover the selections only
 * while that process lives, and cover nothing before a session exists.
 *
 * One record per composer, in `localStorage`:
 *   `s:<sessionId>`  a conversation
 *   `p:<projectId>`  the composer that has no session yet (quick start)
 */

const PREFIX = 'oma.chatComposer.';

/** A draft longer than this is a pasted document, not a message being typed. */
const MAX_TEXT_CHARS = 20_000;

/** Kept composer records; the oldest are dropped beyond this. */
const MAX_RECORDS = 40;

/** One already-uploaded attachment (the `File` itself cannot be persisted). */
export interface ComposerUpload {
  name: string;
  /** Server-side path returned by `/api/files/upload`. */
  path: string;
  size?: number;
}

/** The selectors above the composer. `null` means "follow the defaults". */
export interface ComposerSettings {
  agentId: string | null;
  model: string | null;
  reasoningLevel: string | null;
}

export interface ComposerState {
  text: string;
  settings: ComposerSettings;
  uploads: ComposerUpload[];
}

export const EMPTY_SETTINGS: ComposerSettings = {
  agentId: null,
  model: null,
  reasoningLevel: null,
};

export const EMPTY_COMPOSER: ComposerState = {
  text: '',
  settings: EMPTY_SETTINGS,
  uploads: [],
};

/** On-disk shape (`at` orders the prune pass). */
interface StoredRecord extends ComposerSettings {
  v: 1;
  at: number;
  text: string;
  uploads: ComposerUpload[];
}

let lastPruneAt = 0;

/** localStorage, or null where the browser refuses it (Safari private mode). */
function storage(): Storage | null {
  try {
    return typeof localStorage === 'undefined' ? null : localStorage;
  } catch {
    return null;
  }
}

/**
 * Storage key of one composer. Before the first message there is no session
 * yet, so the project-scoped composer keeps a record of its own.
 *
 * @param projectId - owning project, used when no session exists yet.
 * @param sessionId - conversation id, once there is one.
 */
export function composerKey(projectId?: string, sessionId?: string): string {
  return `${PREFIX}${sessionId ? `s:${sessionId}` : `p:${projectId ?? 'none'}`}`;
}

function parseRecord(raw: string | null): StoredRecord | null {
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as Partial<StoredRecord> | null;
    if (!parsed || typeof parsed !== 'object') return null;
    return {
      v: 1,
      at: Number(parsed.at) || 0,
      text: typeof parsed.text === 'string' ? parsed.text : '',
      agentId: typeof parsed.agentId === 'string' ? parsed.agentId : null,
      model: typeof parsed.model === 'string' ? parsed.model : null,
      reasoningLevel: typeof parsed.reasoningLevel === 'string' ? parsed.reasoningLevel : null,
      uploads: Array.isArray(parsed.uploads)
        ? parsed.uploads
            .filter(
              (u): u is ComposerUpload =>
                !!u && typeof u.name === 'string' && typeof u.path === 'string',
            )
            .map((u) => ({ name: u.name, path: u.path, size: Number(u.size) || undefined }))
        : [],
    };
  } catch {
    return null;
  }
}

/** The stored record of a composer (empty values when there is none). */
export function readComposer(key: string): ComposerState {
  const store = storage();
  if (!store) return EMPTY_COMPOSER;
  try {
    const record = parseRecord(store.getItem(key));
    if (!record) return EMPTY_COMPOSER;
    return {
      text: record.text,
      uploads: record.uploads,
      settings: {
        agentId: record.agentId,
        model: record.model,
        reasoningLevel: record.reasoningLevel,
      },
    };
  } catch {
    return EMPTY_COMPOSER;
  }
}

/**
 * Merge a patch into one composer's record.
 *
 * Writes are dropped when the resulting record carries nothing worth
 * restoring, so an emptied composer leaves no trace.
 */
function updateComposer(key: string, patch: Partial<Omit<StoredRecord, 'v' | 'at'>>): void {
  const store = storage();
  if (!store) return;
  try {
    const current = parseRecord(store.getItem(key));
    const next: StoredRecord = {
      v: 1,
      at: Date.now(),
      text: current?.text ?? '',
      agentId: current?.agentId ?? null,
      model: current?.model ?? null,
      reasoningLevel: current?.reasoningLevel ?? null,
      uploads: current?.uploads ?? [],
      ...patch,
    };
    const text = next.text.slice(0, MAX_TEXT_CHARS);
    const empty =
      !text.trim() &&
      next.uploads.length === 0 &&
      !next.agentId &&
      !next.model &&
      !next.reasoningLevel;
    if (empty) {
      store.removeItem(key);
      return;
    }
    store.setItem(key, JSON.stringify({ ...next, text }));
  } catch {
    // Quota exceeded or storage disabled. Make room and try once more; the
    // composer itself is unaffected either way.
    pruneComposers(store, true);
    try {
      const current = parseRecord(store.getItem(key));
      store.setItem(
        key,
        JSON.stringify({ ...current, v: 1, at: Date.now(), ...patch } as StoredRecord),
      );
    } catch {
      /* give up — the in-memory composer still holds the text */
    }
    return;
  }
  pruneComposers(store, false);
}

/** Mirror the composer's text; an empty (or whitespace-only) value clears it. */
export function writeComposerText(key: string, text: string): void {
  updateComposer(key, { text });
}

/** Mirror the composer's agent / model / reasoning selections. */
export function writeComposerSettings(key: string, settings: ComposerSettings): void {
  updateComposer(key, settings);
}

/** Mirror the attachments that finished uploading. */
export function writeComposerUploads(key: string, uploads: ComposerUpload[]): void {
  updateComposer(key, { uploads });
}

/**
 * Forget what was sent — the text and the attachments — while keeping the
 * selections, which the user expects to stay where they left them.
 */
export function clearComposer(key: string): void {
  updateComposer(key, { text: '', uploads: [] });
}

/**
 * Bound the number of stored composers: a phone that opens dozens of
 * conversations would otherwise keep every abandoned one forever.
 */
function pruneComposers(store: Storage, force: boolean): void {
  // `length` is O(1); enumerating every key is not. Only pay for it when the
  // origin actually holds more keys than the cap (or after a quota failure).
  if (!force && store.length <= MAX_RECORDS) return;
  const now = Date.now();
  if (!force && now - lastPruneAt < 1_000) return;
  lastPruneAt = now;
  try {
    const entries: Array<{ key: string; at: number }> = [];
    for (let i = 0; i < store.length; i += 1) {
      const key = store.key(i);
      if (!key || !key.startsWith(PREFIX)) continue;
      entries.push({ key, at: parseRecord(store.getItem(key))?.at ?? 0 });
    }
    if (entries.length <= MAX_RECORDS) return;
    entries.sort((a, b) => a.at - b.at);
    for (const entry of entries.slice(0, entries.length - MAX_RECORDS)) {
      store.removeItem(entry.key);
    }
  } catch {
    /* pruning is best effort */
  }
}
