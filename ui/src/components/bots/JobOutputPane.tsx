/**
 * The virtualized output pane of a job (§16.5).
 *
 * Three constraints decide this implementation:
 *
 *  - **The text is paged, not downloaded.** `GET /api/bots/jobs/:id/output` returns
 *    8 KB pages (`offset`/`limit`), read through the same pager the `worker_output`
 *    tool uses. Appending pages keeps memory bounded by what was scrolled through.
 *  - **A page boundary splits lines.** Pages are byte ranges, so a page almost
 *    never ends on a newline; the trailing fragment is carried over to the next
 *    page instead of being rendered as a broken half-line.
 *  - **Only the visible rows are in the DOM.** The pane is a fixed-height window
 *    over `lines`, with a translated slice and two spacers — the same trick as a
 *    virtual list, without adding a dependency for one screen.
 */

import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { fetchBotJobOutput } from '../../utils/api';

/** One rendered row. Keep in sync with the row's `leading-4` (16 px). */
const ROW_PX = 16;
/** Rows rendered above and below the viewport, so a fast scroll does not blank. */
const OVERSCAN = 8;
/** Bytes per page: the endpoint's own default, so the pane and `worker_output` agree. */
const PAGE_BYTES = 8 * 1024;
/** Cadence for picking up new output while the job is still running. */
const LIVE_REFRESH_MS = 3_000;
/** Fallback before the first ResizeObserver callback. */
const FALLBACK_HEIGHT_PX = 480;

export interface JobOutputPaneProps {
  jobId: string;
  /** A running job keeps appending: poll for new pages until it is `eof`. */
  live: boolean;
}

export default function JobOutputPane({ jobId, live }: JobOutputPaneProps) {
  const { t } = useTranslation('common');
  const [lines, setLines] = useState<string[]>([]);
  const [eof, setEof] = useState(false);
  // Starts true: the first page is always in flight on mount, and "No output yet"
  // must not flash before the server has answered.
  const [loading, setLoading] = useState(true);
  const [failed, setFailed] = useState(false);
  const [scrollTop, setScrollTop] = useState(0);
  const [height, setHeight] = useState(FALLBACK_HEIGHT_PX);

  const scrollerRef = useRef<HTMLDivElement>(null);
  /** Next byte offset to read, and the unfinished last line of the previous page. */
  const nextOffsetRef = useRef(0);
  const remainderRef = useRef('');
  /** Guards against two pages in flight from a scroll event and the live timer. */
  const inFlightRef = useRef(false);
  /** Whether the read after the job settled has already happened. */
  const settleReadRef = useRef(false);

  /**
   * `eof` means "no more bytes *right now*", not "the job is over".
   *
   * A running job's row has no `output_head`/`output_tail` yet (they are written at
   * settle), so its very first page comes back `eof: true`. Treating that as
   * terminal would leave a pane opened mid-run empty forever, so terminality is
   * `eof && !live`: while the job is live the timer below keeps asking.
   */
  const atEnd = eof && !live;

  const loadPage = useCallback(
    async (force = false) => {
      if (inFlightRef.current) return;
      if (!force && atEnd) return;
      inFlightRef.current = true;
      setLoading(true);
      try {
        const page = await fetchBotJobOutput(jobId, {
          offset: nextOffsetRef.current,
          limit: PAGE_BYTES,
        });
        nextOffsetRef.current = page.nextOffset;
        const text = remainderRef.current + page.text;
        const parts = text.split('\n');
        // A non-final page ends mid-line: keep that fragment for the next page.
        remainderRef.current = page.eof ? '' : (parts.pop() ?? '');
        setLines((prev) => {
          const next = [...prev, ...parts];
          // A trailing empty line from a file that ends with a newline is noise.
          while (next.length > 0 && next[next.length - 1] === '') next.pop();
          return next;
        });
        setFailed(false);
        // Followed rather than latched: an `eof` from a job that is still writing is
        // this page's answer, not the file's length.
        setEof(page.eof);
      } catch {
        setFailed(true);
      } finally {
        inFlightRef.current = false;
        setLoading(false);
      }
    },
    [jobId, atEnd],
  );

  // First page on mount / when the pane moves to another job.
  useEffect(() => {
    nextOffsetRef.current = 0;
    remainderRef.current = '';
    settleReadRef.current = false;
    setLines([]);
    setEof(false);
    setFailed(false);
    setScrollTop(0);
    // `force`: the offsets were just reset, and `eof` in this render is still the
    // previous job's answer (state updates land after the effect).
    void loadPage(true);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [jobId]);

  // Keep reading while the job is still producing output. `eof` deliberately does
  // not stop it — the job outgrows an `eof` answer, and this timer is the only
  // thing that notices.
  useEffect(() => {
    if (!live) return;
    settleReadRef.current = false;
    const interval = setInterval(() => {
      void loadPage();
    }, LIVE_REFRESH_MS);
    return () => clearInterval(interval);
  }, [live, loadPage]);

  // …and read once more when it settles: the interval above stops with `live`, and
  // that is exactly when the job writes the tail this pane is waiting for. Forced,
  // because the last page read during the run may already have answered `eof`
  // (there was nothing to report then), and once per transition so the forced read
  // cannot feed itself.
  useEffect(() => {
    if (live || settleReadRef.current) return;
    settleReadRef.current = true;
    void loadPage(true);
  }, [live, loadPage]);

  // The window's height is measured, not guessed: the pane sits in a flex column
  // whose size depends on the viewport, and a wrong number means either a blank
  // gap or a jump when the user reaches the end.
  useLayoutEffect(() => {
    const element = scrollerRef.current;
    if (!element || typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver((entries) => {
      const box = entries[0]?.contentRect;
      if (box && box.height > 0) setHeight(box.height);
    });
    observer.observe(element);
    return () => observer.disconnect();
  }, []);

  const onScroll = useCallback(
    (event: React.UIEvent<HTMLDivElement>) => {
      const element = event.currentTarget;
      setScrollTop(element.scrollTop);
      const nearBottom =
        element.scrollTop + element.clientHeight >= element.scrollHeight - ROW_PX * 4;
      if (nearBottom) void loadPage();
    },
    [loadPage],
  );

  const first = Math.max(0, Math.floor(scrollTop / ROW_PX) - OVERSCAN);
  const visibleCount = Math.ceil(height / ROW_PX) + OVERSCAN * 2;
  const slice = lines.slice(first, first + visibleCount);

  if (failed) {
    return (
      <div className="flex h-full items-center justify-center px-4 text-sm text-red-600 dark:text-red-400">
        {t('bots.job.outputError')}
      </div>
    );
  }

  if (lines.length === 0) {
    return (
      <div className="flex h-full items-center justify-center px-4 text-sm text-neutral-500 dark:text-neutral-400">
        {loading ? t('bots.job.loadingOutput') : t('bots.job.noOutput')}
      </div>
    );
  }

  return (
    <div
      ref={scrollerRef}
      onScroll={onScroll}
      className="h-full overflow-auto bg-neutral-50 px-3 py-2 font-mono text-[11px] leading-4 text-neutral-800 dark:bg-neutral-950 dark:text-neutral-200"
    >
      <div style={{ height: `${lines.length * ROW_PX}px`, position: 'relative' }}>
        <div
          style={{
            transform: `translateY(${first * ROW_PX}px)`,
            willChange: 'transform',
          }}
        >
          {slice.map((line, index) => (
            <div
              key={first + index}
              style={{ height: `${ROW_PX}px` }}
              className="overflow-hidden whitespace-pre"
            >
              {line === '' ? '\u00a0' : line}
            </div>
          ))}
        </div>
      </div>
      {!atEnd && (
        <div className="py-1 text-center text-[10px] text-neutral-400 dark:text-neutral-500">
          {loading ? t('bots.job.loadingOutput') : t('bots.job.scrollForMore')}
        </div>
      )}
    </div>
  );
}
