import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';

/**
 * The composer's whole state — unsent text, the agent / model / reasoning
 * picks, uploaded attachments — must survive the page going away: iOS reclaims
 * a suspended web app without warning, so anything that lived only in React
 * state came back empty (and the gateway's session pins do not survive a
 * gateway restart either). These tests pin the storage contract the composer
 * relies on.
 */

/** Minimal in-memory `localStorage` (this suite runs in the node environment). */
class MemoryStorage implements Storage {
  private map = new Map<string, string>();

  get length(): number {
    return this.map.size;
  }
  clear(): void {
    this.map.clear();
  }
  getItem(key: string): string | null {
    return this.map.get(key) ?? null;
  }
  key(index: number): string | null {
    return [...this.map.keys()][index] ?? null;
  }
  removeItem(key: string): void {
    this.map.delete(key);
  }
  setItem(key: string, value: string): void {
    this.map.set(key, value);
  }
}

const store = new MemoryStorage();

const {
  clearComposer,
  composerKey,
  readComposer,
  writeComposerSettings,
  writeComposerText,
  writeComposerUploads,
} = await import('../../ui/src/utils/chat-composer');

/** The stored text of one composer. */
const readComposerText = (key: string): string => readComposer(key).text;

beforeEach(() => {
  store.clear();
  vi.stubGlobal('localStorage', store);
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe('chat composer state — survives a reload', () => {
  it('round-trips the text typed for one conversation', () => {
    writeComposerText(composerKey('project-1', 'session-1'), '还没发出去的一段话');

    // Same conversation, fresh page (the component's useState initializer).
    expect(readComposerText(composerKey('project-1', 'session-1'))).toBe('还没发出去的一段话');
  });

  it('keeps conversations apart, including the composer with no session yet', () => {
    writeComposerText(composerKey('project-1', 'session-1'), 'first');
    writeComposerText(composerKey('project-1', 'session-2'), 'second');
    writeComposerText(composerKey('project-1'), 'quick start');

    expect(readComposerText(composerKey('project-1', 'session-1'))).toBe('first');
    expect(readComposerText(composerKey('project-1', 'session-2'))).toBe('second');
    expect(readComposerText(composerKey('project-1'))).toBe('quick start');
    expect(composerKey('project-1')).not.toBe(composerKey('project-1', 'session-1'));
  });

  it('restores the agent / model / reasoning picks', () => {
    const key = composerKey('project-1', 'session-1');
    writeComposerSettings(key, {
      agentId: 'agent-7',
      model: 'deepseek/deepseek-chat',
      reasoningLevel: 'high',
    });

    expect(readComposer(composerKey('project-1', 'session-1')).settings).toEqual({
      agentId: 'agent-7',
      model: 'deepseek/deepseek-chat',
      reasoningLevel: 'high',
    });
  });

  it('mirroring settings into the project draft keeps its unsent text', () => {
    // ChatInput mirrors a pick made inside a session into the project-level
    // draft so the next new conversation shows it; the merge must not clobber
    // text or uploads already waiting there.
    const projectKey = composerKey('project-1');
    writeComposerText(projectKey, 'half-written idea');
    writeComposerUploads(projectKey, [{ name: 'a.png', path: '/tmp/a.png', size: 10 }]);
    writeComposerSettings(projectKey, {
      agentId: null,
      model: 'Subq/subq-savant-latest',
      reasoningLevel: null,
    });

    const restored = readComposer(projectKey);
    expect(restored.settings.model).toBe('Subq/subq-savant-latest');
    expect(restored.text).toBe('half-written idea');
    expect(restored.uploads).toEqual([{ name: 'a.png', path: '/tmp/a.png', size: 10 }]);
  });

  it('restores uploaded attachments, and keeps them when the text changes', () => {
    const key = composerKey('project-1', 'session-1');
    writeComposerUploads(key, [{ name: 'report.pdf', path: '/tmp/report.pdf', size: 2048 }]);
    writeComposerText(key, '看看这个');

    const restored = readComposer(composerKey('project-1', 'session-1'));
    expect(restored.text).toBe('看看这个');
    expect(restored.uploads).toEqual([{ name: 'report.pdf', path: '/tmp/report.pdf', size: 2048 }]);
  });

  it('forgets what was sent but keeps the selections', () => {
    const key = composerKey('project-1', 'session-1');
    writeComposerText(key, 'sending this');
    writeComposerUploads(key, [{ name: 'a.png', path: '/tmp/a.png' }]);
    writeComposerSettings(key, { agentId: null, model: 'p/m', reasoningLevel: 'low' });

    clearComposer(key);

    const after = readComposer(key);
    expect(after.text).toBe('');
    expect(after.uploads).toEqual([]);
    expect(after.settings.model).toBe('p/m');
  });

  it('treats an emptied composer as no state at all', () => {
    const key = composerKey('project-1', 'session-1');
    writeComposerSettings(key, { agentId: null, model: null, reasoningLevel: null });
    writeComposerText(key, 'typed');
    writeComposerText(key, '   ');
    expect(readComposerText(key)).toBe('');
    // Nothing left worth restoring → the key is gone, not an empty husk.
    expect(store.getItem(key)).toBeNull();
  });

  it('bounds how many abandoned composers are kept', () => {
    // A phone that opens dozens of conversations must not accumulate a record
    // per conversation forever; the oldest entries are dropped.
    vi.useFakeTimers();
    for (let i = 0; i < 60; i += 1) {
      writeComposerText(composerKey('project-1', `session-${i}`), `draft ${i}`);
      vi.advanceTimersByTime(50);
    }
    // The prune pass is throttled, so it lands on a later write.
    vi.advanceTimersByTime(1_100);
    writeComposerText(composerKey('project-1', 'session-final'), 'newest');

    const kept = [...Array(60).keys()].filter(
      (i) => readComposerText(composerKey('project-1', `session-${i}`)) !== '',
    );
    expect(kept.length).toBeLessThanOrEqual(40);
    // The newest write is always kept.
    expect(readComposerText(composerKey('project-1', 'session-final'))).toBe('newest');
  });

  it('degrades to an empty composer when storage is unavailable', () => {
    vi.stubGlobal('localStorage', undefined);
    expect(readComposerText(composerKey('project-1', 'session-1'))).toBe('');
    expect(() => writeComposerText(composerKey('project-1', 'session-1'), 'text')).not.toThrow();
  });
});
