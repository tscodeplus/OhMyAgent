/**
 * The bot layer's status, shared by the shell and the pages (§16.2, §17.1).
 *
 * Three questions are answered here, and all of them the same way in the three
 * places that ask (the sidebar entry, the settings tab, the pages): *is the layer
 * configured?*, *is it on?* and *which bots are there?* One endpoint,
 * `GET /api/bots`, answers all three — and it answers `{ enabled: false,
 * configured: false, bots: [] }` while `bots:` is absent, so the UI never has to
 * parse `config.yaml` or treat a 404 as "off". `configured` is what separates the
 * two off-states §17.1 gives different screens (§17.1): a section that is off
 * keeps the entry point, an absent one has none.
 *
 * The cache exists for the same reason `list-cache` does: the shell mounts the
 * sidebar twice (expanded tray + collapsed rail's flyout) and each copy wants the
 * flag on first paint. `TTL_MS` keeps a bot added in `config.yaml` visible without
 * a reload; `refreshBotsOverview` is for the moments the page knows better (a
 * config save, an action that changed a count).
 */

import { useCallback, useEffect, useState } from 'react';
import { fetchBots } from '../utils/api';
import type { BotOverview } from '../types/bots';

const TTL_MS = 10_000;

interface OverviewSnapshot {
  enabled: boolean;
  /** Whether `bots:` exists at all — the entry point's gate (§17.1). */
  configured: boolean;
  bots: BotOverview[];
  at: number;
}

let snapshot: OverviewSnapshot | null = null;
/** In-flight read, so the two mounts share one request instead of racing. */
let inFlight: Promise<OverviewSnapshot> | null = null;
const listeners = new Set<() => void>();

function notify(): void {
  for (const listener of [...listeners]) {
    try {
      listener();
    } catch {
      /* a subscriber that throws must not fail the read it is reacting to */
    }
  }
}

/** The bot layer's status + bots, from cache when it is still fresh. */
export function readBotsOverview(force = false): Promise<OverviewSnapshot> {
  if (!force && snapshot && Date.now() - snapshot.at < TTL_MS) return Promise.resolve(snapshot);
  if (inFlight) return inFlight;

  inFlight = fetchBots()
    .then((payload) => {
      const next: OverviewSnapshot = {
        enabled: payload.enabled,
        configured: payload.configured === true,
        bots: payload.bots,
        at: Date.now(),
      };
      snapshot = next;
      notify();
      return next;
    })
    .finally(() => {
      // Cleared either way: a failed read must be retried by the next caller, not
      // remembered as this page's answer.
      inFlight = null;
    });
  return inFlight;
}

/** Drop the cached answer (after a config save, or an action that changed counts). */
export function invalidateBotsOverview(): void {
  snapshot = null;
}

/** The last answer, if this page already has one — the first-paint seed. */
export function peekBotsOverview(): OverviewSnapshot | null {
  return snapshot;
}

export interface BotsOverviewState {
  /** `null` until the first answer arrives — "unknown", not "off". */
  enabled: boolean | null;
  /** `null` until the first answer arrives. The sidebar and settings gate on it. */
  configured: boolean | null;
  bots: BotOverview[];
  /** True only while the first answer is missing. */
  loading: boolean;
  /** Set when the read failed; the pages show a retry instead of an empty grid. */
  error: boolean;
  reload: (force?: boolean) => void;
}

/**
 * Subscribe to the shared bot overview.
 *
 * Used by the sidebar and the settings tab (for `configured`), the overview grid
 * (for `bots`) and the pages (for `enabled`); all of them read the same cached
 * answer, so the app asks the server once per page load.
 */
export function useBotsOverview(): BotsOverviewState {
  const [state, setState] = useState<{
    enabled: boolean | null;
    configured: boolean | null;
    bots: BotOverview[];
    error: boolean;
  }>(() => {
    const seed = peekBotsOverview();
    return {
      enabled: seed?.enabled ?? null,
      configured: seed?.configured ?? null,
      bots: seed?.bots ?? [],
      error: false,
    };
  });

  const load = useCallback((force = false) => {
    readBotsOverview(force)
      .then((next) => {
        setState({
          enabled: next.enabled,
          configured: next.configured,
          bots: next.bots,
          error: false,
        });
      })
      .catch(() => {
        setState((prev) => ({ ...prev, error: true }));
      });
  }, []);

  useEffect(() => {
    load(false);
    const listener = () => {
      const next = peekBotsOverview();
      if (next) {
        setState({
          enabled: next.enabled,
          configured: next.configured,
          bots: next.bots,
          error: false,
        });
      }
    };
    listeners.add(listener);
    return () => {
      listeners.delete(listener);
    };
  }, [load]);

  return {
    enabled: state.enabled,
    configured: state.configured,
    bots: state.bots,
    loading: state.enabled === null && !state.error,
    error: state.error,
    reload: load,
  };
}
