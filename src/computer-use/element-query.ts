// src/computer-use/element-query.ts
//
// Filtering and pagination for the element list a screen read returns (A6).
// Kept provider-agnostic: providers return whatever tree they have, and this
// layer turns it into a bounded, pageable, machine-readable result so a large
// window never floods the model with hundreds of elements.

import type { AppStateOptions, ElementPageInfo, UIElement } from './types.js';
import { computerUseError } from './errors.js';

/** Case-insensitive substring match over role, name, value and automationId. */
export function elementMatchesFilter(element: UIElement, filter: string): boolean {
  const needle = filter.trim().toLowerCase();
  if (!needle) return true;
  const haystack = [
    element.role,
    element.label,
    element.value,
    element.description,
    element.elementId,
    element.locator?.automationId,
    element.locator?.name,
    element.locator?.role,
  ]
    .filter((part): part is string => typeof part === 'string' && part.length > 0)
    .join(' ')
    .toLowerCase();
  return haystack.includes(needle);
}

export function filterElements(elements: readonly UIElement[], filter?: string): UIElement[] {
  if (!filter || !filter.trim()) return [...elements];
  return elements.filter((element) => elementMatchesFilter(element, filter));
}

export interface PaginateOptions {
  /** Page size; falls back to `defaultPageSize`. */
  maxElements?: number;
  /** One-based page (ignored when `cursor` is set). */
  page?: number;
  /** Opaque cursor from a previous page: `<snapshotId>:<offset>`. */
  cursor?: string;
  defaultPageSize: number;
  snapshotId: string;
  filtered: boolean;
  truncated?: boolean;
}

export interface PaginatedElements {
  elements: UIElement[];
  pageInfo: ElementPageInfo;
}

/** Snapshot id embedded in a page cursor (`<snapshotId>:<offset>`). */
export function parseCursorSnapshot(cursor: string | undefined): string | undefined {
  if (!cursor) return undefined;
  const separator = cursor.lastIndexOf(':');
  if (separator < 0) return undefined;
  const snapshot = cursor.slice(0, separator);
  return snapshot || undefined;
}

/** Parse a page cursor, rejecting one minted from a different snapshot. */
export function parseCursorOffset(
  cursor: string | undefined,
  snapshotId: string,
): number | undefined {
  if (!cursor) return undefined;
  const trimmed = cursor.trim();
  if (!trimmed) return undefined;
  const separator = trimmed.lastIndexOf(':');
  if (separator < 0) {
    const plain = Number(trimmed);
    return Number.isFinite(plain) && plain >= 0 ? Math.floor(plain) : undefined;
  }
  const cursorSnapshot = trimmed.slice(0, separator);
  const offset = Number(trimmed.slice(separator + 1));
  if (cursorSnapshot && cursorSnapshot !== snapshotId) {
    throw computerUseError(
      'STALE_SNAPSHOT',
      'Page cursor belongs to an older snapshot; re-read the screen',
      { cursor, snapshotId, cursorSnapshot },
    );
  }
  return Number.isFinite(offset) && offset >= 0 ? Math.floor(offset) : undefined;
}

export function paginateElements(
  elements: readonly UIElement[],
  options: PaginateOptions,
): PaginatedElements {
  const pageSize = Math.max(1, Math.floor(options.maxElements ?? options.defaultPageSize));
  const total = elements.length;

  const cursorOffset = parseCursorOffset(options.cursor, options.snapshotId);
  const requestedOffset = cursorOffset ?? Math.max(0, ((options.page ?? 1) - 1) * pageSize);
  const offset = Math.min(requestedOffset, total);

  const pageElements = elements.slice(offset, offset + pageSize);
  const nextOffset = offset + pageElements.length;
  const nextCursor = nextOffset < total ? `${options.snapshotId}:${nextOffset}` : undefined;

  return {
    elements: pageElements,
    pageInfo: {
      total,
      shown: pageElements.length,
      offset,
      page: Math.floor(offset / pageSize) + 1,
      pageSize,
      nextCursor,
      filtered: options.filtered,
      ...(options.truncated ? { truncated: true } : {}),
    },
  };
}

/** Provider tree-cap options (depth only; maxElements is a page size). */
export function providerTreeOptions(
  options: AppStateOptions | undefined,
): Pick<AppStateOptions, 'fullscreen' | 'depth'> {
  return {
    ...(options?.fullscreen ? { fullscreen: true } : {}),
    ...(options?.depth !== undefined ? { depth: options.depth } : {}),
  };
}
