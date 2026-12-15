import { describe, it, expect } from 'vitest';
import {
  ComputerRefStore,
  isElementRef,
  matchElementByLocator,
} from '../../src/computer-use/ref-store';
import type { UIElement } from '../../src/computer-use/types';

const SCOPE = { sessionPath: 'sess-1', agentId: 'agent-1', leaseId: 'lease-1', deviceId: 'win' };

function element(overrides: Partial<UIElement> & { elementId: string }): UIElement {
  return {
    role: 'button',
    label: 'Save',
    bounds: { x: 0, y: 0, width: 10, height: 10 },
    enabled: true,
    ...overrides,
  };
}

describe('ComputerRefStore', () => {
  it('mints a ref per element and resolves it in the same scope', () => {
    const store = new ComputerRefStore();
    const refs = store.registerSnapshot(SCOPE, 'snap-1', [
      element({ elementId: 'win-1:0:0' }),
      element({ elementId: 'win-1:0:1', role: 'textbox', label: 'Name' }),
    ]);
    expect(refs.get('win-1:0:0')).toBe('@snap-1:e1');
    expect(isElementRef('@snap-1:e1')).toBe(true);

    const entry = store.resolve(SCOPE, '@snap-1:e2');
    expect(entry).toMatchObject({ elementId: 'win-1:0:1', snapshotId: 'snap-1' });
  });

  it('returns undefined for a plain element id (caller falls back)', () => {
    const store = new ComputerRefStore();
    expect(store.resolve(SCOPE, 'win-1:0:0')).toBeUndefined();
  });

  it('rejects a ref from another lease', () => {
    const store = new ComputerRefStore();
    store.registerSnapshot(SCOPE, 'snap-1', [element({ elementId: 'a' })]);
    expect(() => store.resolve({ ...SCOPE, leaseId: 'lease-2' }, '@snap-1:e1')).toThrow(
      /another lease/,
    );
    try {
      store.resolve({ ...SCOPE, leaseId: 'lease-2' }, '@snap-1:e1');
    } catch (err) {
      expect((err as { code?: string }).code).toBe('REF_SCOPE_MISMATCH');
    }
  });

  it('rejects a ref from another device', () => {
    const store = new ComputerRefStore();
    store.registerSnapshot(SCOPE, 'snap-1', [element({ elementId: 'a' })]);
    expect(() => store.resolve({ ...SCOPE, deviceId: 'phone' }, '@snap-1:e1')).toThrow(
      /another lease, session or device/,
    );
  });

  it('expires refs after the TTL', () => {
    let now = 1_000;
    const store = new ComputerRefStore({ now: () => now, ttlMs: 100 });
    store.registerSnapshot(SCOPE, 'snap-1', [element({ elementId: 'a' })]);
    now += 101;
    expect(() => store.resolve(SCOPE, '@snap-1:e1')).toThrow(/expired/);
  });

  it('rebinds an old ref to the same control after a tree refresh', () => {
    const store = new ComputerRefStore();
    store.registerSnapshot(SCOPE, 'snap-1', [
      element({
        elementId: 'win-1:0:3',
        label: 'Save',
        locator: { automationId: 'saveButton', role: 'button', name: 'Save' },
      }),
    ]);
    // DFS index shifted (3 → 7) but the locator evidence is unchanged.
    store.registerSnapshot(SCOPE, 'snap-2', [
      element({
        elementId: 'win-1:1:0',
        label: 'Other',
        locator: { automationId: 'other', role: 'button', name: 'Other' },
      }),
      element({
        elementId: 'win-1:1:7',
        label: 'Save',
        locator: { automationId: 'saveButton', role: 'button', name: 'Save' },
      }),
    ]);
    const entry = store.resolve(SCOPE, '@snap-1:e1');
    expect(entry).toMatchObject({ snapshotId: 'snap-2', elementId: 'win-1:1:7' });
  });

  it('never stores a sensitive element value', () => {
    const store = new ComputerRefStore();
    store.registerSnapshot(SCOPE, 'snap-1', [
      element({ elementId: 'pw', role: 'textbox', value: 'hunter2', sensitive: true }),
    ]);
    const entry = store.resolve(SCOPE, '@snap-1:e1');
    expect(entry?.value).toBeUndefined();
    expect(JSON.stringify(entry)).not.toContain('hunter2');
  });

  it('drops a rebinding target value when it is sensitive', () => {
    const store = new ComputerRefStore();
    store.registerSnapshot(SCOPE, 'snap-1', [
      element({ elementId: 'a', value: 'old', locator: { automationId: 'pw' } }),
    ]);
    store.registerSnapshot(SCOPE, 'snap-2', [
      element({
        elementId: 'b',
        value: 'new-secret',
        sensitive: true,
        locator: { automationId: 'pw' },
      }),
    ]);
    const entry = store.resolve(SCOPE, '@snap-1:e1');
    expect(entry?.elementId).toBe('b');
    expect(entry?.value).toBeUndefined();
  });

  it('drops refs when the lease is released', () => {
    const store = new ComputerRefStore();
    store.registerSnapshot(SCOPE, 'snap-1', [element({ elementId: 'a' })]);
    store.releaseLease(SCOPE);
    expect(store.size()).toBe(0);
  });
});

describe('matchElementByLocator', () => {
  it('prefers automationId evidence over a role-only match', () => {
    const elements = [
      element({ elementId: 'x', role: 'button', label: 'Other' }),
      element({
        elementId: 'y',
        role: 'button',
        label: 'Save',
        locator: { automationId: 'save', role: 'button', name: 'Save' },
      }),
    ];
    const match = matchElementByLocator(
      { locator: { automationId: 'save', role: 'button', name: 'Save' } },
      elements,
    );
    expect(match?.elementId).toBe('y');
  });

  it('rejects a tie between two elements with the same role and name', () => {
    const elements = [
      element({ elementId: 'x', role: 'button', label: 'Save' }),
      element({ elementId: 'y', role: 'button', label: 'Save' }),
    ];
    expect(matchElementByLocator({ role: 'button', name: 'Save' }, elements)).toBeUndefined();
  });

  it('rejects a tie between two elements with the same automationId', () => {
    const elements = [
      element({ elementId: 'x', locator: { automationId: 'save' } }),
      element({ elementId: 'y', locator: { automationId: 'save' } }),
    ];
    expect(matchElementByLocator({ locator: { automationId: 'save' } }, elements)).toBeUndefined();
  });

  it('does not match on role alone', () => {
    const elements = [element({ elementId: 'x', role: 'button', label: 'Other' })];
    expect(matchElementByLocator({ role: 'button' }, elements)).toBeUndefined();
  });
});
