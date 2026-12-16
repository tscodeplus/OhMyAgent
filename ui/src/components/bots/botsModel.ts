/**
 * Shared presentation rules for the bot pages (MyDocs/BOT_FEATURE_PLAN.md §16.3–16.5).
 *
 * Everything here is a pure function over a job/event, because the same three
 * facts are read on three surfaces and must not drift: the status *tone*, the
 * status *label*, and the "which zone does this job belong to" split. Keeping them
 * in one module is also what makes them testable without a DOM.
 */

import type { BotJobStatus, BotJobSummary } from '../../types/bots';

/** Statuses that mean "this process still holds it" (§7.5). */
export function isLiveStatus(status: BotJobStatus): boolean {
  return status === 'queued' || status === 'running';
}

const JOB_STATUSES: readonly BotJobStatus[] = [
  'queued',
  'running',
  'success',
  'error',
  'timeout',
  'cancelled',
  'orphaned',
  'rejected',
];

/**
 * Narrow a string from the wire (a socket frame, a transcript segment) to a status.
 *
 * The server may grow a status the UI does not know yet; an unknown one must
 * render as text, not be forced into the wrong badge or tone.
 */
export function asJobStatus(value: string | null | undefined): BotJobStatus | undefined {
  return JOB_STATUSES.find((status) => status === value);
}

/**
 * i18n key for a status.
 *
 * `rejected` and `orphaned` get their own words on purpose: a rule that stopped a
 * dispatch is not a failure, and a job whose owner vanished is not a cancellation
 * (§5.4, §7.5).
 */
export function jobStatusKey(status: BotJobStatus): string {
  return `bots.jobStatus.${status}`;
}

/**
 * Tailwind text colour for a status dot or icon.
 *
 * The palette tokens §16.4 names (`text-success` / `text-warning` / `text-danger`)
 * are not defined in `ui/src/index.css`, so the real shades this app already uses
 * for the same meanings are used instead: blue = in flight, green = done, red =
 * failed, amber = a rule or a clock stopped it, neutral = nobody is running it.
 */
export function jobStatusTone(status: BotJobStatus): string {
  switch (status) {
    case 'running':
    case 'queued':
      return 'text-blue-600 dark:text-blue-400';
    case 'success':
      return 'text-green-600 dark:text-green-400';
    case 'error':
      return 'text-red-600 dark:text-red-400';
    case 'timeout':
      return 'text-amber-600 dark:text-amber-400';
    case 'rejected':
      return 'text-red-500 dark:text-red-300';
    case 'orphaned':
      return 'text-amber-600 dark:text-amber-400';
    case 'cancelled':
    default:
      return 'text-neutral-400 dark:text-neutral-500';
  }
}

/** Background tint for a status badge. */
export function jobStatusBadgeClass(status: BotJobStatus): string {
  switch (status) {
    case 'running':
    case 'queued':
      return 'bg-blue-50 text-blue-700 dark:bg-blue-950/50 dark:text-blue-300';
    case 'success':
      return 'bg-green-50 text-green-700 dark:bg-green-950/50 dark:text-green-300';
    case 'error':
      return 'bg-red-50 text-red-700 dark:bg-red-950/50 dark:text-red-300';
    case 'timeout':
    case 'orphaned':
      return 'bg-amber-50 text-amber-700 dark:bg-amber-950/50 dark:text-amber-300';
    case 'rejected':
      return 'bg-red-50 text-red-700 dark:bg-red-950/50 dark:text-red-300';
    case 'cancelled':
    default:
      return 'bg-neutral-100 text-neutral-600 dark:bg-neutral-800 dark:text-neutral-400';
  }
}

/** How many output lines a card may expand to before it has to link to the detail page (§16.4). */
export const JOB_CARD_MAX_LINES = 20;

/**
 * The last `max` non-empty lines of a text block, joined for a `<pre>`.
 *
 * Cards never show full output: a `npm test` run would push megabytes through the
 * transcript. Cutting here (rather than with CSS) is also what keeps the payload
 * small — the server sends one line, and the detail page pages the rest.
 */
export function tailLines(text: string | null | undefined, max: number): string[] {
  if (!text) return [];
  const lines = text.split('\n').filter((line) => line.trim().length > 0);
  return lines.slice(Math.max(0, lines.length - max));
}

/** Elapsed milliseconds, frozen at `endedAt` once the job settled. */
export function jobElapsedMs(job: BotJobSummary, now: number): number {
  const end = job.endedAt ?? now;
  return Math.max(0, end - job.startedAt);
}

/**
 * A cwd narrowed for a card's meta row.
 *
 * Cards are narrow and a workspace path is not: keeping the drive (or the leading
 * segment) plus the last two components says *where* without wrapping the line.
 * A path that already fits is returned untouched.
 */
export function shortenCwd(cwd: string | null | undefined, max = 40): string {
  if (!cwd) return '';
  if (cwd.length <= max) return cwd;
  const parts = cwd.split(/[\\/]+/).filter((part) => part.length > 0);
  const head = parts.length > 2 && /^[A-Za-z]:$/.test(parts[0] ?? '') ? `${parts[0]}/…` : '…';
  const tail = parts.slice(-2).join('/');
  const candidate = tail ? `${head}/${tail}` : head;
  return candidate.length <= max ? candidate : `…${cwd.slice(-(max - 1))}`;
}

/** One task family: a root job and the rounds dispatched from it. */
export interface JobFamily {
  /** `rootJobId` when the row has one, else the job's own id. */
  key: string;
  /** The newest title the family reported. */
  title: string | null;
  /** Highest round in the family — what the board's family header shows. */
  round: number;
  /** Newest round first. */
  jobs: BotJobSummary[];
}

/**
 * Group a board zone into task families.
 *
 * A round is the same task dispatched again (continue, rerun, a retry), and the
 * server links them through `rootJobId`. Without this the board interleaves the
 * rounds of different tasks and a reader cannot tell a retry from a new job. A
 * row from a server that does not send `rootJobId` is its own family, so the
 * grouping degrades to the flat list instead of dropping rows.
 *
 * Family order follows first appearance (the zones are already newest-first);
 * members are sorted by round, then start time, descending.
 */
export function groupJobFamilies(jobs: BotJobSummary[]): JobFamily[] {
  const groups = new Map<string, BotJobSummary[]>();
  for (const job of jobs) {
    const key = job.rootJobId ?? job.id;
    const members = groups.get(key);
    if (members) members.push(job);
    else groups.set(key, [job]);
  }
  return [...groups.entries()].map(([key, members]) => {
    const sorted = [...members].sort((a, b) => b.round - a.round || b.startedAt - a.startedAt);
    return {
      key,
      title: sorted.find((job) => job.title)?.title ?? null,
      round: Math.max(0, ...sorted.map((job) => job.round)),
      jobs: sorted,
    };
  });
}
