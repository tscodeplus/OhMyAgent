// src/computer-use/element-query.ts
//
// Filtering and pagination for the element list a screen read returns (A6).
// Kept provider-agnostic: providers return whatever tree they have, and this
// layer turns it into a bounded, pageable, machine-readable result so a large
// window never floods the model with hundreds of elements.
//
// A page cursor is bound to the snapshot, page size and filter that minted it.
// Reusing it with a different filter or page size is rejected rather than
// silently returning a page from a different list.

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

// ---------------------------------------------------------------------------
// Page cursor
// ---------------------------------------------------------------------------

export interface PageCursor {
  v: 1;
  /** Snapshot the cursor was minted from. */
  s: string;
  /** Zero-based offset of the first element. */
  o: number;
  /** Page size. */
  p: number;
  /** Normalized filter ('' when none). */
  f: string;
}

export function encodePageCursor(cursor: PageCursor): string {
  return Buffer.from(JSON.stringify(cursor), 'utf8').toString('base64url');
}

/** Decode a cursor; malformed tokens are rejected, never treated as page 1. */
export function decodePageCursor(value: string): PageCursor {
  let parsed: unknown;
  try {
    parsed = JSON.parse(Buffer.from(value, 'base64url').toString('utf8'));
  } catch {
    throw cursorInvalid(value, 'not a valid page cursor');
  }
  if (!parsed || typeof parsed !== 'object') throw cursorInvalid(value, 'not a valid page cursor');
  const record = parsed as Record<string, unknown>;
  if (
    record.v !== 1 ||
    typeof record.s !== 'string' ||
    !record.s ||
    typeof record.o !== 'number' ||
    !Number.isFinite(record.o) ||
    record.o < 0 ||
    typeof record.p !== 'number' ||
    !Number.isFinite(record.p) ||
    record.p <= 0 ||
    typeof record.f !== 'string'
  ) {
    throw cursorInvalid(value, 'incomplete page cursor');
  }
  return { v: 1, s: record.s, o: Math.floor(record.o), p: Math.floor(record.p), f: record.f };
}

function cursorInvalid(cursor: string, why: string) {
  return computerUseError('CURSOR_INVALID', `Invalid page cursor (${why})`, {
    cursor,
    retryable: true,
    suggestion: 'Re-read the screen (view_screen) without a cursor to start a fresh page list.',
  });
}

/** Snapshot id embedded in a page cursor, when it is well formed. */
export function parseCursorSnapshot(cursor: string | undefined): string | undefined {
  if (!cursor) return undefined;
  return decodePageCursor(cursor).s;
}

// ---------------------------------------------------------------------------
// Pagination
// ---------------------------------------------------------------------------

export interface PaginateOptions {
  /** Page size; falls back to `defaultPageSize`. */
  maxElements?: number;
  /** One-based page (ignored when `cursor` is set). */
  page?: number;
  /** Opaque cursor from a previous page, bound to snapshot + page size + filter. */
  cursor?: string;
  /** Active element filter, echoed into (and validated against) the cursor. */
  filter?: string;
  defaultPageSize: number;
  snapshotId: string;
  filtered: boolean;
  truncated?: boolean;
}

export interface PaginatedElements {
  elements: UIElement[];
  pageInfo: ElementPageInfo;
}

export function paginateElements(
  elements: readonly UIElement[],
  options: PaginateOptions,
): PaginatedElements {
  const pageSize = Math.max(1, Math.floor(options.maxElements ?? options.defaultPageSize));
  const filter = options.filter?.trim() ?? '';
  const total = elements.length;

  let offset: number;
  if (options.cursor) {
    const cursor = decodePageCursor(options.cursor);
    if (cursor.s !== options.snapshotId) {
      throw computerUseError(
        'STALE_SNAPSHOT',
        'Page cursor belongs to an older snapshot; re-read the screen',
        { cursor: options.cursor, snapshotId: options.snapshotId, cursorSnapshot: cursor.s },
      );
    }
    if (cursor.p !== pageSize) {
      throw cursorInvalid(
        options.cursor,
        `page size ${cursor.p} does not match the requested ${pageSize}`,
      );
    }
    if (cursor.f !== filter) {
      throw cursorInvalid(
        options.cursor,
        `filter "${cursor.f}" does not match the requested filter "${filter}"`,
      );
    }
    if (cursor.o > total) {
      throw cursorInvalid(
        options.cursor,
        `offset ${cursor.o} is past the end of the ${total}-element list`,
      );
    }
    offset = cursor.o;
  } else {
    offset = Math.min(Math.max(0, ((options.page ?? 1) - 1) * pageSize), total);
  }

  const pageElements = elements.slice(offset, offset + pageSize);
  const nextOffset = offset + pageElements.length;
  const nextCursor =
    nextOffset < total
      ? encodePageCursor({ v: 1, s: options.snapshotId, o: nextOffset, p: pageSize, f: filter })
      : undefined;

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
): Pick<AppStateOptions, 'fullscreen' | 'depth' | 'screenshot'> {
  return {
    ...(options?.fullscreen ? { fullscreen: true } : {}),
    ...(options?.depth !== undefined ? { depth: options.depth } : {}),
    ...(options?.screenshot === false ? { screenshot: false } : {}),
  };
}
