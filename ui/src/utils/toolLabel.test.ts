/**
 * The one-line tool digest: a worker call reads as a task (its title), every
 * other tool keeps its subject-first preference.
 */

import { describe, expect, it } from 'vitest';
import { describeToolCall } from './toolLabel';

describe('describeToolCall', () => {
  it('prefers the title of a worker task over its prompt', () => {
    const args = {
      prompt: 'Investigate the flaky login test and fix it',
      title: 'Fix the login test',
    };
    expect(describeToolCall('worker_run', args)).toBe('Fix the login test');
    expect(describeToolCall('worker_exec', args)).toBe('Fix the login test');
  });

  it('falls back to the prompt when a worker call has no title', () => {
    expect(describeToolCall('worker_run', { prompt: 'Investigate the flake' })).toBe(
      'Investigate the flake',
    );
  });

  it('leaves the subject order of other tools alone', () => {
    expect(describeToolCall('bash', { command: 'pnpm test', title: 'Run tests' })).toBe(
      'pnpm test',
    );
  });
});
