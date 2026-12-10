/**
 * `JobOutputPane` — when it stops reading (§16.5).
 *
 * The server's `eof` means "no more bytes *right now*": a running job's row has no
 * output until it settles, so its first page comes back `eof: true`. Treating that
 * as terminal froze a pane opened mid-run forever, which is what these cases pin.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, render } from '@testing-library/react';
import '../../i18n/config';
import JobOutputPane from './JobOutputPane';

const fetchBotJobOutput = vi.hoisted(() => vi.fn());

vi.mock('../../utils/api', () => ({ fetchBotJobOutput }));

/** One output page, defaulting to "nothing written yet". */
function page(text: string, eof: boolean, nextOffset = text.length) {
  return { enabled: true, text, offset: 0, nextOffset, totalBytes: nextOffset, eof };
}

/** Let the pending fetch's promise chain settle inside React's act(). */
async function flush(): Promise<void> {
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
  });
}

describe('JobOutputPane', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    fetchBotJobOutput.mockReset();
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.clearAllMocks();
  });

  it('keeps reading a live job after the first page reports eof', async () => {
    fetchBotJobOutput.mockResolvedValueOnce(page('', true, 0));
    render(<JobOutputPane jobId="job_1" live />);
    await flush();

    // The running job has produced nothing yet — that answer is not the end.
    fetchBotJobOutput.mockResolvedValueOnce(page('PASS src/a.test.ts\nPASS src/b.test.ts', true));
    await act(async () => {
      await vi.advanceTimersByTimeAsync(3_000);
    });

    expect(fetchBotJobOutput).toHaveBeenCalledTimes(2);
    expect(fetchBotJobOutput).toHaveBeenLastCalledWith('job_1', {
      offset: 0,
      limit: 8 * 1024,
    });
    expect(document.body.textContent).toContain('PASS src/a.test.ts');
  });

  it('reads the tail once more when the job settles', async () => {
    fetchBotJobOutput.mockResolvedValue(page('line 1', true, 6));
    const view = render(<JobOutputPane jobId="job_1" live />);
    await flush();

    // The job settled: the interval stops with `live`, and the row now carries the
    // tail this pane was waiting for.
    fetchBotJobOutput.mockResolvedValueOnce(page('line 1\nline 2', true, 13));
    view.rerender(<JobOutputPane jobId="job_1" live={false} />);
    await flush();

    expect(document.body.textContent).toContain('line 2');
  });

  it('stops reading a settled job that has reached the end', async () => {
    fetchBotJobOutput.mockResolvedValue(page('only line', true, 9));
    render(<JobOutputPane jobId="job_1" live={false} />);
    await flush();
    const calls = fetchBotJobOutput.mock.calls.length;

    // A settled job at `eof` is terminal: nothing may keep asking.
    await act(async () => {
      await vi.advanceTimersByTimeAsync(9_000);
    });

    expect(fetchBotJobOutput.mock.calls.length).toBe(calls);
  });
});
