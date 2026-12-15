import { describe, it, expect } from 'vitest';
import {
  elementMatchesFilter,
  filterElements,
  paginateElements,
} from '../../src/computer-use/element-query';
import type { UIElement } from '../../src/computer-use/types';

function element(elementId: string, overrides?: Partial<UIElement>): UIElement {
  return {
    elementId,
    role: 'button',
    label: elementId,
    bounds: { x: 0, y: 0, width: 10, height: 10 },
    enabled: true,
    ...overrides,
  };
}

const elements = [
  element('e1', { label: 'Save', role: 'button' }),
  element('e2', { label: 'Open', role: 'button', locator: { automationId: 'openBtn' } }),
  element('e3', { label: 'Name', role: 'textbox' }),
];

describe('element query', () => {
  it('matches role, name and automationId case-insensitively', () => {
    expect(elementMatchesFilter(elements[0], 'SAVE')).toBe(true);
    expect(elementMatchesFilter(elements[1], 'openbtn')).toBe(true);
    expect(elementMatchesFilter(elements[2], 'textbox')).toBe(true);
    expect(elementMatchesFilter(elements[0], 'missing')).toBe(false);
  });

  it('filters the list', () => {
    expect(filterElements(elements, 'button').map((e) => e.elementId)).toEqual(['e1', 'e2']);
    expect(filterElements(elements)).toHaveLength(3);
  });

  it('pages the list with a snapshot-scoped cursor', () => {
    const first = paginateElements(elements, {
      maxElements: 2,
      defaultPageSize: 100,
      snapshotId: 'snap-1',
      filtered: false,
    });
    expect(first.elements.map((e) => e.elementId)).toEqual(['e1', 'e2']);
    expect(first.pageInfo).toMatchObject({ total: 3, shown: 2, offset: 0, page: 1 });
    expect(first.pageInfo.nextCursor).toBeDefined();

    const second = paginateElements(elements, {
      cursor: first.pageInfo.nextCursor,
      maxElements: 2,
      defaultPageSize: 100,
      snapshotId: 'snap-1',
      filtered: false,
    });
    expect(second.elements.map((e) => e.elementId)).toEqual(['e3']);
    expect(second.pageInfo.nextCursor).toBeUndefined();
  });

  it('supports one-based pages', () => {
    const page2 = paginateElements(elements, {
      maxElements: 2,
      page: 2,
      defaultPageSize: 100,
      snapshotId: 'snap-1',
      filtered: false,
    });
    expect(page2.elements.map((e) => e.elementId)).toEqual(['e3']);
    expect(page2.pageInfo.page).toBe(2);
  });

  it('rejects a cursor from an older snapshot', () => {
    const first = paginateElements(elements, {
      maxElements: 2,
      defaultPageSize: 100,
      snapshotId: 'snap-1',
      filtered: false,
    });
    expect(() =>
      paginateElements(elements, {
        cursor: first.pageInfo.nextCursor,
        maxElements: 2,
        defaultPageSize: 100,
        snapshotId: 'snap-2',
        filtered: false,
      }),
    ).toThrow(/older snapshot/);
  });

  it('rejects a cursor minted with a different filter', () => {
    const filtered = filterElements(elements, 'button');
    const first = paginateElements(filtered, {
      maxElements: 1,
      filter: 'button',
      defaultPageSize: 100,
      snapshotId: 'snap-1',
      filtered: true,
    });
    expect(() =>
      paginateElements(filtered, {
        cursor: first.pageInfo.nextCursor,
        maxElements: 1,
        filter: 'textbox',
        defaultPageSize: 100,
        snapshotId: 'snap-1',
        filtered: true,
      }),
    ).toThrow(/filter/);
  });

  it('rejects a malformed cursor instead of falling back to page 1', () => {
    expect(() =>
      paginateElements(elements, {
        cursor: 'not-a-cursor',
        defaultPageSize: 100,
        snapshotId: 'snap-1',
        filtered: false,
      }),
    ).toThrow(/Invalid page cursor/);
  });

  it('rejects a cursor offset past the end of the list', () => {
    const first = paginateElements(elements, {
      maxElements: 1,
      defaultPageSize: 100,
      snapshotId: 'snap-1',
      filtered: false,
    });
    expect(() =>
      paginateElements(elements.slice(0, 0), {
        cursor: first.pageInfo.nextCursor,
        maxElements: 1,
        defaultPageSize: 100,
        snapshotId: 'snap-1',
        filtered: false,
      }),
    ).toThrow(/past the end/);
  });
});
