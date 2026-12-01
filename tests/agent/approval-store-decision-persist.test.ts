import { describe, it, expect, vi } from 'vitest';
import { PendingApprovalStore } from '../../src/agent/approval-store';
import type { ApprovalRequestRepository } from '../../src/memory/repositories/approval-request-repository';

/**
 * A human decision must close the durable `approval_requests` row.
 *
 * Only the timeout / stop / steer paths used to touch it, so every WebUI (and
 * Telegram/QQ) decision left the row `pending`. `recoverFromDB()` then re-rejected
 * all of them on the next startup — flipping already-approved tool cards in the
 * transcript to "auto-rejected (timeout)".
 */

interface Row {
  id: string;
  status: string;
  decision_mode?: string | null;
  reason?: string | null;
}

/** Minimal repo: enough for create/update/findPending. */
function makeRepo() {
  const rows = new Map<string, Row>();
  const repo = {
    create: vi.fn((input: { id: string } & Partial<Row>) => {
      rows.set(input.id, { ...input, status: input.status ?? 'pending' } as Row);
      return rows.get(input.id)!;
    }),
    update: vi.fn((id: string, input: Partial<Row>) => {
      const row = rows.get(id);
      if (!row) return undefined;
      Object.assign(row, input);
      return row;
    }),
    findPending: vi.fn(() => [...rows.values()].filter((r) => r.status === 'pending')),
    findById: (id: string) => rows.get(id),
  } as unknown as ApprovalRequestRepository;
  return { repo, rows };
}

function createWith(store: PendingApprovalStore, repo: ApprovalRequestRepository, id: string) {
  return store.create(id, 60_000, repo, 'session-1', 'rm -rf /tmp/x', 'high', {
    targetKind: 'shell',
  });
}

describe('PendingApprovalStore durable decision', () => {
  it('marks the request approved when the user approves it', async () => {
    const { repo, rows } = makeRepo();
    const store = new PendingApprovalStore({ timeoutAction: 'deny' });

    const decision = createWith(store, repo, 'req-approve');
    expect(store.resolve('req-approve', 'approve_once')).toBe(true);
    await decision;

    expect(rows.get('req-approve')).toMatchObject({
      status: 'approved',
      decision_mode: 'approve_once',
    });
  });

  it('marks the request rejected when the user denies it', async () => {
    const { repo, rows } = makeRepo();
    const store = new PendingApprovalStore({ timeoutAction: 'deny' });

    const decision = createWith(store, repo, 'req-reject');
    store.resolve('req-reject', 'reject_once');
    await decision;

    expect(rows.get('req-reject')).toMatchObject({
      status: 'rejected',
      decision_mode: 'reject_once',
    });
  });

  it('closes the row through the session-level bulk resolution paths too', async () => {
    const { repo, rows } = makeRepo();
    const store = new PendingApprovalStore({ timeoutAction: 'deny' });

    const first = createWith(store, repo, 'req-first');
    const second = createWith(store, repo, 'req-second');

    expect(store.resolveFirstForSession('session-1', 'approve_session')).toBe(true);
    await first;
    expect(store.resolveAllForSession('session-1', 'approve_always')).toBe(1);
    await second;

    expect(rows.get('req-first')?.status).toBe('approved');
    expect(rows.get('req-second')?.status).toBe('approved');
    expect(rows.get('req-second')?.decision_mode).toBe('approve_always');
  });

  it('does not let the next startup re-reject an approval the user already made', async () => {
    // The reported bug: restore the process (new store over the same rows) after
    // an approval was granted, and the recovery pass relabelled it as rejected.
    const { repo, rows } = makeRepo();

    const first = new PendingApprovalStore({ timeoutAction: 'deny' });
    const decision = createWith(first, repo, 'req-restart');
    first.resolve('req-restart', 'approve_once');
    await decision;

    const onAutoReject = vi.fn();
    const restarted = new PendingApprovalStore({ timeoutAction: 'deny', onAutoReject });
    expect(restarted.recoverFromDB(repo)).toBe(0);
    expect(onAutoReject).not.toHaveBeenCalled();
    expect(rows.get('req-restart')?.status).toBe('approved');
  });

  it('still re-rejects a genuinely pending request on startup', () => {
    const { repo, rows } = makeRepo();
    const onAutoReject = vi.fn();
    const store = new PendingApprovalStore({ timeoutAction: 'deny', onAutoReject });
    // A row left pending by a crash: created but never resolved.
    repo.create({
      id: 'req-orphan',
      session_key: 'session-1',
      target_kind: 'shell',
      expires_at: new Date(Date.now() + 60_000).toISOString(),
    });

    expect(store.recoverFromDB(repo)).toBe(1);
    expect(onAutoReject).toHaveBeenCalledWith('req-orphan', 'stale_after_restart');
    expect(rows.get('req-orphan')).toMatchObject({
      status: 'rejected',
      decision_mode: 'reject_once',
    });
  });
});
