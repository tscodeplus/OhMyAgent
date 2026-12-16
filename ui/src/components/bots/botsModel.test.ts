import { describe, expect, it } from 'vitest';
import {
  JOB_CARD_MAX_LINES,
  asJobStatus,
  groupJobFamilies,
  isLiveStatus,
  jobElapsedMs,
  jobStatusBadgeClass,
  jobStatusKey,
  jobStatusTone,
  shortenCwd,
  tailLines,
} from './botsModel';
import type { BotJobSummary } from '../../types/bots';

function job(overrides: Partial<BotJobSummary> = {}): BotJobSummary {
  return {
    id: 'job_1',
    botId: 'dev',
    workerId: 'win-main',
    harness: 'codex',
    cwd: 'E:/Code/shop',
    status: 'running',
    startedAt: 1_000,
    endedAt: null,
    exitCode: null,
    sessionRef: null,
    channel: 'feishu',
    chatId: 'oc_1',
    requestedBy: 'ou_owner',
    needsApproval: false,
    progressLine: null,
    rejection: null,
    outputBytes: 0,
    title: null,
    rootJobId: null,
    round: 1,
    stageHistory: [],
    timeoutMs: null,
    ...overrides,
  };
}

describe('bot job presentation', () => {
  it('treats only queued and running as live', () => {
    expect(isLiveStatus('queued')).toBe(true);
    expect(isLiveStatus('running')).toBe(true);
    for (const status of [
      'success',
      'error',
      'timeout',
      'cancelled',
      'orphaned',
      'rejected',
    ] as const) {
      expect(isLiveStatus(status), status).toBe(false);
    }
  });

  it('gives every status its own label and keeps rejected apart from error', () => {
    const statuses = [
      'queued',
      'running',
      'success',
      'error',
      'timeout',
      'cancelled',
      'orphaned',
      'rejected',
    ] as const;
    const keys = statuses.map(jobStatusKey);
    expect(new Set(keys).size).toBe(statuses.length);
    expect(jobStatusKey('rejected')).toBe('bots.jobStatus.rejected');
    // A rule refusal must not borrow the failure tone (§5.4).
    expect(jobStatusTone('rejected')).not.toBe(jobStatusTone('error'));
    expect(jobStatusBadgeClass('rejected')).not.toBe(jobStatusBadgeClass('success'));
  });

  it('freezes elapsed time once the job has ended', () => {
    expect(jobElapsedMs(job({ startedAt: 1_000 }), 61_000)).toBe(60_000);
    expect(jobElapsedMs(job({ startedAt: 1_000, endedAt: 31_000 }), 999_999)).toBe(30_000);
  });

  it('cuts a card tail to its last lines and drops blank ones', () => {
    const text = Array.from({ length: 50 }, (_, i) => `line ${i + 1}`).join('\n\n');
    const tail = tailLines(text, JOB_CARD_MAX_LINES);
    expect(tail).toHaveLength(JOB_CARD_MAX_LINES);
    expect(tail[tail.length - 1]).toBe('line 50');
    expect(tail.every((line) => line.trim().length > 0)).toBe(true);
    expect(tailLines(null, 5)).toEqual([]);
    expect(tailLines('only one', 5)).toEqual(['only one']);
  });

  it('narrows a string from the wire only to a known status', () => {
    expect(asJobStatus('running')).toBe('running');
    expect(asJobStatus('rejected')).toBe('rejected');
    // A status the server grew later must not be forced into a known badge.
    expect(asJobStatus('paused')).toBeUndefined();
    expect(asJobStatus(undefined)).toBeUndefined();
  });

  it('shortens a cwd from the left, keeping the drive and the last components', () => {
    expect(shortenCwd('E:/Code/shop')).toBe('E:/Code/shop');
    expect(shortenCwd('E:/Code/OhMyAgent/ui/src/components/bots', 25)).toBe('E:/…/components/bots');
    expect(shortenCwd(null)).toBe('');
  });
});

describe('job families', () => {
  it('keeps the rounds of one task together, newest round first', () => {
    const families = groupJobFamilies([
      job({ id: 'job_r1', rootJobId: 'job_root', round: 1, title: 'fix the build' }),
      job({ id: 'job_other', rootJobId: 'job_other', round: 1, title: 'other task' }),
      job({ id: 'job_r3', rootJobId: 'job_root', round: 3, title: 'fix the build' }),
      job({ id: 'job_r2', rootJobId: 'job_root', round: 2, title: 'fix the build' }),
    ]);

    expect(families).toHaveLength(2);
    expect(families[0]?.key).toBe('job_root');
    expect(families[0]?.jobs.map((item) => item.id)).toEqual(['job_r3', 'job_r2', 'job_r1']);
    expect(families[0]?.round).toBe(3);
    expect(families[0]?.title).toBe('fix the build');
    expect(families[1]?.jobs.map((item) => item.id)).toEqual(['job_other']);
  });

  it('treats a row without a rootJobId as its own family', () => {
    const families = groupJobFamilies([
      job({ id: 'job_a', rootJobId: null }),
      job({ id: 'job_b', rootJobId: null }),
    ]);
    expect(families.map((family) => family.key)).toEqual(['job_a', 'job_b']);
  });
});
