import { describe, expect, it } from 'vitest';
import {
  JOB_CARD_MAX_LINES,
  isLiveStatus,
  jobElapsedMs,
  jobStatusBadgeClass,
  jobStatusKey,
  jobStatusTone,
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
});
