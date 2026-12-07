import { describe, it, expect, beforeEach } from 'vitest';
import {
  computeHeadFingerprint,
  declarableTools,
  forgetHead,
  getHeadFingerprint,
  getCacheVerdictSnapshot,
  rememberHead,
  attachHeadFingerprint,
  noteTurnCacheUsage,
  computePrefixFingerprint,
  rememberPrefix,
  consumePrefixDirty,
  consumeProviderMissAlert,
} from '../../src/agent/cache-head.js';
import type { AgentTool } from '../../src/pi-mono/agent/types.js';

/**
 * Tool stubs. `computeHeadFingerprint` only reads name/description/parameters,
 * so the rest of AgentTool is irrelevant here.
 */
function tool(name: string, description = `${name} tool`, deferred = false): AgentTool {
  return {
    name,
    label: name,
    description,
    parameters: { type: 'object', properties: { q: { type: 'string' } } },
    execute: async () => ({ content: [] }),
    ...(deferred ? { deferred: true } : {}),
  } as unknown as AgentTool;
}

const SESSION = 'sess-cache-head';

beforeEach(() => {
  forgetHead(SESSION);
  // The prefix-changed probe below uses a second session id; clear it too so
  // the verdict-snapshot aggregation sees no stray last readings.
  forgetHead(`${SESSION}-miss`);
});

describe('deferred tools are not part of the head', () => {
  it('excludes deferred declarations, so a per-turn deferral flip cannot change the head', () => {
    const tools = [
      tool('shell'),
      tool('web_search', 'search', true),
      tool('cronjob', 'cron', true),
    ];
    expect(declarableTools(tools).map((t) => t.name)).toEqual(['shell']);

    const withCatalog = computeHeadFingerprint(SESSION, 'sys', tools);
    // Same declarations, different deferred pool (web_search/cronjob unlocked
    // into … nothing: a deferred tool stays out either way).
    const unlocked = computeHeadFingerprint(SESSION, 'sys', [
      tool('shell'),
      tool('web_search', 'search'),
      tool('cronjob', 'cron', true),
    ]);
    expect(withCatalog.hash).not.toBe(unlocked.hash);
    expect(withCatalog.tools).toEqual(['shell']);
  });
});

describe('rememberHead', () => {
  it('returns undefined on the first turn and no change when the head repeats', () => {
    const tools = [tool('shell'), tool('file_read')];
    expect(rememberHead(computeHeadFingerprint(SESSION, 'sys', tools))).toBeUndefined();

    const again = rememberHead(computeHeadFingerprint(SESSION, 'sys', tools));
    expect(again?.added).toEqual([]);
    expect(again?.removed).toEqual([]);
    expect(again?.toolsStable).toBe(true);
    expect(again?.sysPromptCharsDelta).toBe(0);
  });

  it('reports added/removed declarations and the system-prompt delta', () => {
    rememberHead(computeHeadFingerprint(SESSION, 'sys', [tool('shell')]));
    const change = rememberHead(
      computeHeadFingerprint(SESSION, 'sys plus one line', [tool('shell'), tool('web_search')]),
    );
    expect(change?.added).toEqual(['web_search']);
    expect(change?.removed).toEqual([]);
    expect(change?.toolsStable).toBe(false);
    expect(change?.sysPromptCharsDelta).toBe('sys plus one line'.length - 'sys'.length);
  });

  it('treats a reordered declaration array as a change (order is part of the bytes)', () => {
    rememberHead(computeHeadFingerprint(SESSION, 'sys', [tool('a'), tool('b')]));
    const change = rememberHead(computeHeadFingerprint(SESSION, 'sys', [tool('b'), tool('a')]));
    expect(change).toBeDefined();
    expect(change!.toolsStable).toBe(false);
  });

  it('keeps sessions independent', () => {
    rememberHead(computeHeadFingerprint(SESSION, 'sys', [tool('shell')]));
    expect(
      rememberHead(computeHeadFingerprint('other-session', 'sys', [tool('shell')])),
    ).toBeUndefined();
  });
});

describe('noteTurnCacheUsage', () => {
  const fp = computeHeadFingerprint(SESSION, 'sys', [tool('shell')]);

  beforeEach(() => forgetHead(SESSION));

  it('calls the first turn of a session cold-start, whatever it read', () => {
    expect(noteTurnCacheUsage(fp, { cacheRead: 0, input: 6300 })).toBe('cold-start');
  });

  it('blames the head when the fingerprint changed', () => {
    noteTurnCacheUsage(fp, { cacheRead: 6000, input: 300 });
    const other = computeHeadFingerprint(SESSION, 'sys', [tool('shell'), tool('web_search')]);
    expect(noteTurnCacheUsage(other, { cacheRead: 0, input: 6600 })).toBe('head-changed');
  });

  it('blames the provider when the head is identical but the hit vanished', () => {
    noteTurnCacheUsage(fp, { cacheRead: 6000, input: 300 });
    expect(noteTurnCacheUsage(fp, { cacheRead: 0, input: 6600 })).toBe('provider-miss');
  });

  it('stays quiet when the previous turn also read nothing (cold backend)', () => {
    noteTurnCacheUsage(fp, { cacheRead: 0, input: 6300 });
    expect(noteTurnCacheUsage(fp, { cacheRead: 0, input: 6400 })).toBe('warm');
  });

  it('is warm when the cache kept working', () => {
    noteTurnCacheUsage(fp, { cacheRead: 6000, input: 300 });
    expect(noteTurnCacheUsage(fp, { cacheRead: 6400, input: 200 })).toBe('warm');
  });
});

describe('agent attachment', () => {
  it('round-trips the fingerprint off the agent object', () => {
    const fingerprint = computeHeadFingerprint(SESSION, 'sys', [tool('shell')]);
    const agent = {} as never;
    expect(getHeadFingerprint(agent)).toBeUndefined();
    attachHeadFingerprint(agent, fingerprint);
    expect(getHeadFingerprint(agent)).toEqual(fingerprint);
    expect(getHeadFingerprint(undefined)).toBeUndefined();
  });
});

describe('prefix fingerprint (the replayed message chain)', () => {
  const user = (text: string) => ({
    role: 'user',
    content: [{ type: 'text', text }],
    timestamp: 1,
  });
  const assistant = (text: string) => ({
    role: 'assistant',
    content: [{ type: 'text', text }],
    timestamp: 2,
    usage: { input: 10, output: 2 },
    responseId: 'gen_1',
  });

  it('ignores the bookkeeping fields the provider never sees', () => {
    const a = computePrefixFingerprint(SESSION, [user('hi'), assistant('hello')]);
    const b = computePrefixFingerprint(SESSION, [
      { ...user('hi'), timestamp: 999 },
      { ...assistant('hello'), timestamp: 1234, usage: { input: 77 }, responseId: 'gen_2' },
    ]);
    expect(b.hashes).toEqual(a.hashes);
    expect(b.anchor).toBe(a.anchor);
  });

  it('reports nothing on the first call of a session', () => {
    expect(rememberPrefix(computePrefixFingerprint(SESSION, [user('hi')]))).toBeUndefined();
  });

  it('treats an appended turn as an extension, not a change', () => {
    rememberPrefix(computePrefixFingerprint(SESSION, [user('a'), assistant('b')]));
    const change = rememberPrefix(
      computePrefixFingerprint(SESSION, [user('a'), assistant('b'), user('c')]),
    );
    expect(change).toBeDefined();
    expect(change?.firstDiffIndex).toBeUndefined();
    expect(change?.anchorChanged).toBe(false);
    expect(change?.sharedMessages).toBe(2);
    expect(change?.sharedChars).toBeGreaterThan(0);
  });

  it('names the index and roles of the message that diverged', () => {
    rememberPrefix(
      computePrefixFingerprint(SESSION, [user('a'), assistant('b'), user('c'), assistant('d')]),
    );
    const change = rememberPrefix(
      computePrefixFingerprint(SESSION, [
        user('a'),
        assistant('b'),
        user('REWRITTEN'),
        assistant('d'),
      ]),
    );
    expect(change?.firstDiffIndex).toBe(2);
    expect(change?.previousRole).toBe('user');
    expect(change?.currentRole).toBe('user');
    expect(change?.sharedMessages).toBe(2);
    // the anchor pair (system + first user message) is untouched here
    expect(change?.anchorChanged).toBe(false);
    expect(consumePrefixDirty(SESSION)).toBe(true);
    // consumed exactly once, so a later turn is judged on its own prefix
    expect(consumePrefixDirty(SESSION)).toBe(false);
  });

  it('treats a replaced trailing per-turn block as normal, not a change', () => {
    const trailing = (text: string) => ({ role: 'user', content: text, timestamp: 3 });
    rememberPrefix(
      computePrefixFingerprint(SESSION, [user('a'), assistant('b'), user('c'), trailing('ctx-1')]),
    );
    const change = rememberPrefix(
      computePrefixFingerprint(SESSION, [user('a'), assistant('b'), user('c'), assistant('d')]),
    );
    expect(change?.firstDiffIndex).toBe(3);
    expect(change?.tailReplaced).toBe(true);
    expect(consumePrefixDirty(SESSION)).toBe(false);
  });

  it('flags a changed anchor when the first user message is rewritten', () => {
    rememberPrefix(computePrefixFingerprint(SESSION, [user('a'), user('b')]));
    const change = rememberPrefix(
      computePrefixFingerprint(SESSION, [user('a'), user('[2026-12-07] b')]),
    );
    expect(change?.firstDiffIndex).toBe(1);
    expect(change?.anchorChanged).toBe(true);
  });

  it('does not report a change when the chain was trimmed without a diff', () => {
    rememberPrefix(
      computePrefixFingerprint(SESSION, [user('a'), assistant('b'), user('c'), user('d')]),
    );
    const change = rememberPrefix(computePrefixFingerprint(SESSION, [user('a'), user('b')]));
    expect(change?.firstDiffIndex).toBe(1);
    expect(consumePrefixDirty(SESSION)).toBe(true);
  });

  it('upgrades a same-head zero to prefix-changed instead of blaming the provider', () => {
    const fp = computeHeadFingerprint(SESSION, 'sys', [tool('shell')]);
    const miss = computeHeadFingerprint(`${SESSION}-miss`, 'sys', [tool('shell')]);
    noteTurnCacheUsage(fp, { cacheRead: 6000, input: 300 });
    expect(noteTurnCacheUsage(fp, { cacheRead: 0, input: 6300 }, true)).toBe('prefix-changed');
    noteTurnCacheUsage(miss, { cacheRead: 6000, input: 300 });
    expect(noteTurnCacheUsage(miss, { cacheRead: 0, input: 6300 }, false)).toBe('provider-miss');
  });

  it('drops the prefix state on eviction so the next turn is not a false diff', () => {
    rememberPrefix(computePrefixFingerprint(SESSION, [user('a'), assistant('b')]));
    forgetHead(SESSION);
    expect(
      rememberPrefix(computePrefixFingerprint(SESSION, [user('a'), assistant('c')])),
    ).toBeUndefined();
    expect(consumePrefixDirty(SESSION)).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// getCacheVerdictSnapshot (review 2026-12-07 #P10)
// ---------------------------------------------------------------------------

describe('getCacheVerdictSnapshot', () => {
  const A = 'snap-cold';
  const B = 'snap-head';
  const C = 'snap-miss';

  beforeEach(() => {
    forgetHead(A);
    forgetHead(B);
    forgetHead(C);
  });

  afterEach(() => {
    forgetHead(A);
    forgetHead(B);
    forgetHead(C);
  });

  it('aggregates the verdict distribution and the mean hit rate over the last readings', () => {
    noteTurnCacheUsage(computeHeadFingerprint(A, 'sys', [tool('shell')]), {
      cacheRead: 6000,
      input: 300,
    }); // cold-start, hit rate 95.2
    noteTurnCacheUsage(computeHeadFingerprint(B, 'sys', [tool('shell')]), {
      cacheRead: 6000,
      input: 300,
    });
    noteTurnCacheUsage(computeHeadFingerprint(B, 'sys', [tool('shell'), tool('web_search')]), {
      cacheRead: 0,
      input: 6600,
    }); // head-changed, hit rate 0
    noteTurnCacheUsage(computeHeadFingerprint(C, 'sys', [tool('shell')]), {
      cacheRead: 6000,
      input: 300,
    });
    noteTurnCacheUsage(computeHeadFingerprint(C, 'sys', [tool('shell')]), {
      cacheRead: 0,
      input: 6300,
    }); // provider-miss, hit rate 0

    const snapshot = getCacheVerdictSnapshot();
    expect(snapshot.sessions).toBe(3);
    expect(snapshot.verdicts).toEqual({
      'cold-start': 1,
      'head-changed': 1,
      'prefix-changed': 0,
      'provider-miss': 1,
      warm: 0,
    });
    // (95.2 + 0 + 0) / 3
    expect(snapshot.avgCacheHitRate).toBe(31.7);
  });

  it('counts only the LAST reading of each session, not every turn', () => {
    noteTurnCacheUsage(computeHeadFingerprint(B, 'sys', [tool('shell')]), {
      cacheRead: 6000,
      input: 300,
    });
    noteTurnCacheUsage(computeHeadFingerprint(B, 'sys', [tool('shell')]), {
      cacheRead: 6000,
      input: 200,
    }); // warm — and it replaces the previous reading

    const snapshot = getCacheVerdictSnapshot();
    expect(snapshot.sessions).toBe(1);
    expect(snapshot.verdicts['warm']).toBe(1);
    expect(snapshot.verdicts['cold-start']).toBe(0);
    // mean of the one retained reading: 6000 / 6200
    expect(snapshot.avgCacheHitRate).toBe(96.8);
  });
});

// provider-miss windowed alert (review 2026-12-07: provider-miss alert)

describe('provider-miss windowed alert', () => {
  beforeEach(() => {
    forgetHead(SESSION);
    forgetHead(`${SESSION}-streak`);
  });

  it('alerts on 2 misses inside the window, once per episode', () => {
    const fp = computeHeadFingerprint(`${SESSION}-streak`, 'sys', [tool('shell')]);
    noteTurnCacheUsage(fp, { cacheRead: 0, input: 100 }); // cold-start
    noteTurnCacheUsage(fp, { cacheRead: 500, input: 100 }); // warm
    noteTurnCacheUsage(fp, { cacheRead: 0, input: 100 }); // miss #1 — blip
    expect(getCacheVerdictSnapshot().providerMissStreakSessions).toBe(0);
    expect(consumeProviderMissAlert(`${SESSION}-streak`)).toBeUndefined();
    // Warm between misses is the alternation pattern — the window keeps it.
    noteTurnCacheUsage(fp, { cacheRead: 500, input: 100 }); // warm
    noteTurnCacheUsage(fp, { cacheRead: 0, input: 100 }); // miss #2 — crossing
    expect(getCacheVerdictSnapshot().providerMissStreakSessions).toBe(1);
    expect(consumeProviderMissAlert(`${SESSION}-streak`)).toBe(2);
    // Already alerted this episode: further misses stay silent.
    noteTurnCacheUsage(fp, { cacheRead: 500, input: 100 });
    noteTurnCacheUsage(fp, { cacheRead: 0, input: 100 }); // miss #3
    expect(consumeProviderMissAlert(`${SESSION}-streak`)).toBeUndefined();
  });

  it('re-arms once the window has slid the misses out', () => {
    const fp = computeHeadFingerprint(`${SESSION}-streak`, 'sys', [tool('shell')]);
    noteTurnCacheUsage(fp, { cacheRead: 0, input: 100 });
    noteTurnCacheUsage(fp, { cacheRead: 500, input: 100 });
    noteTurnCacheUsage(fp, { cacheRead: 0, input: 100 });
    noteTurnCacheUsage(fp, { cacheRead: 500, input: 100 });
    noteTurnCacheUsage(fp, { cacheRead: 0, input: 100 }); // 2 misses — alert
    expect(consumeProviderMissAlert(`${SESSION}-streak`)).toBe(2);
    // Six clean turns slide both misses out of the window; count back to 0.
    for (let i = 0; i < 6; i++) {
      noteTurnCacheUsage(fp, { cacheRead: 500, input: 100 });
    }
    expect(getCacheVerdictSnapshot().providerMissStreakSessions).toBe(0);
    expect(consumeProviderMissAlert(`${SESSION}-streak`)).toBeUndefined();
    // A fresh episode alerts again.
    noteTurnCacheUsage(fp, { cacheRead: 500, input: 100 });
    noteTurnCacheUsage(fp, { cacheRead: 0, input: 100 });
    noteTurnCacheUsage(fp, { cacheRead: 500, input: 100 });
    noteTurnCacheUsage(fp, { cacheRead: 0, input: 100 });
    expect(consumeProviderMissAlert(`${SESSION}-streak`)).toBe(2);
  });

  it('forgetHead clears the window (evicted session starts clean)', () => {
    const fp = computeHeadFingerprint(`${SESSION}-streak`, 'sys', [tool('shell')]);
    noteTurnCacheUsage(fp, { cacheRead: 0, input: 100 });
    noteTurnCacheUsage(fp, { cacheRead: 500, input: 100 });
    noteTurnCacheUsage(fp, { cacheRead: 0, input: 100 });
    noteTurnCacheUsage(fp, { cacheRead: 500, input: 100 });
    noteTurnCacheUsage(fp, { cacheRead: 0, input: 100 });
    expect(getCacheVerdictSnapshot().providerMissStreakSessions).toBe(1);
    forgetHead(`${SESSION}-streak`);
    expect(getCacheVerdictSnapshot().providerMissStreakSessions).toBe(0);
  });
});
