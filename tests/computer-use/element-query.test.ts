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
    expect(first.pageInfo.nextCursor).toBe('snap-1:2');

    const second = paginateElements(elements, {
      cursor: first.pageInfo.nextCursor,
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
    expect(() =>
      paginateElements(elements, {
        cursor: 'snap-old:2',
        defaultPageSize: 100,
        snapshotId: 'snap-1',
        filtered: false,
      }),
    ).toThrow(/older snapshot/);
  });
});
