/**
 * The window a space's Bot entry opens.
 *
 * The writes happen here, not on the menu click: 确定 is the only path to a bind,
 * a failed write keeps the window open, and 取消绑定 exists only when something is
 * bound. Unbound → nothing preselected → 确定 disabled.
 */

import { describe, expect, it, vi } from 'vitest';
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import '../../i18n/config';
import BotBindDialog, { type BotBindOption } from './BotBindDialog';

const dev: BotBindOption = {
  id: 'dev',
  name: '小D',
  agentId: 'dev-agent',
  workers: ['pc', 'phone'],
};
const bots: BotBindOption[] = [dev, { id: 'ops', name: '小O', agentId: 'ops-agent', workers: [] }];

describe('BotBindDialog', () => {
  it('leaves the confirm button unusable until a Bot is picked', async () => {
    const onBind = vi.fn().mockResolvedValue(true);
    const onClose = vi.fn();
    render(
      <BotBindDialog
        open
        spaceName="测试空间"
        bots={bots}
        boundNames={[]}
        onBind={onBind}
        onUnbind={vi.fn()}
        onClose={onClose}
      />,
    );

    expect(screen.getByText('Bind Bot')).toBeTruthy();
    expect(screen.getByText(/测试空间/)).toBeTruthy();
    const confirm = screen.getByRole('button', { name: 'Confirm' }) as HTMLButtonElement;
    expect(confirm.disabled).toBe(true);

    await userEvent.click(screen.getByRole('button', { name: /小D/ }));
    expect((screen.getByRole('button', { name: 'Confirm' }) as HTMLButtonElement).disabled).toBe(
      false,
    );

    await userEvent.click(screen.getByRole('button', { name: 'Confirm' }));
    await waitFor(() => expect(onBind).toHaveBeenCalledWith('dev'));
    await waitFor(() => expect(onClose).toHaveBeenCalled());
  });

  it('keeps the window open when the write fails', async () => {
    const onBind = vi.fn().mockResolvedValue(false);
    const onClose = vi.fn();
    render(
      <BotBindDialog
        open
        spaceName="测试空间"
        bots={bots}
        boundNames={[]}
        onBind={onBind}
        onUnbind={vi.fn()}
        onClose={onClose}
      />,
    );

    await userEvent.click(screen.getByRole('button', { name: /小D/ }));
    await userEvent.click(screen.getByRole('button', { name: 'Confirm' }));

    await waitFor(() => expect(onBind).toHaveBeenCalled());
    expect(onClose).not.toHaveBeenCalled();
  });

  it('preselects the current Bot and only enables confirm for a different one', async () => {
    const onBind = vi.fn().mockResolvedValue(true);
    render(
      <BotBindDialog
        open
        spaceName="测试空间"
        bots={[bots[1]!, { ...dev, bound: true }]}
        boundNames={['小D']}
        onBind={onBind}
        onUnbind={vi.fn()}
        onClose={vi.fn()}
      />,
    );

    expect(screen.getByText('Change Bot binding')).toBeTruthy();
    expect(screen.getByText('Bound to: 小D')).toBeTruthy();
    // Same choice as the current binding: nothing to commit.
    expect((screen.getByRole('button', { name: 'Confirm' }) as HTMLButtonElement).disabled).toBe(
      true,
    );
  });

  it('moves the check mark to the newly selected Bot', async () => {
    // The current Bot keeps its "current" badge, but the tick is the selection
    // indicator: leaving it on the old Bot made the dialog look like the click
    // did nothing.
    render(
      <BotBindDialog
        open
        spaceName="测试空间"
        bots={[dev, { ...bots[1]!, bound: true }]}
        boundNames={['小O']}
        onBind={vi.fn()}
        onUnbind={vi.fn()}
        onClose={vi.fn()}
      />,
    );

    const devButton = screen.getByRole('button', { name: /小D/ });
    const opsButton = screen.getByRole('button', { name: /小O/ });
    // Each card always draws its avatar; the tick is the second svg.
    expect(opsButton.querySelectorAll('svg')).toHaveLength(2);
    expect(devButton.querySelectorAll('svg')).toHaveLength(1);

    await userEvent.click(devButton);

    expect(devButton.querySelectorAll('svg')).toHaveLength(2);
    expect(opsButton.querySelectorAll('svg')).toHaveLength(1);
  });

  it('offers both 确定 and 取消绑定 when something is bound', async () => {
    const onUnbind = vi.fn().mockResolvedValue(true);
    const onClose = vi.fn();
    render(
      <BotBindDialog
        open
        spaceName="测试空间"
        bots={[{ ...dev, bound: true }]}
        boundNames={['小D']}
        onBind={vi.fn()}
        onUnbind={onUnbind}
        onClose={onClose}
      />,
    );

    const unbindButtons = screen.getAllByRole('button', { name: 'Unbind' });
    expect(unbindButtons.length).toBeGreaterThan(0);
    await userEvent.click(unbindButtons[0]!);
    await waitFor(() => expect(onUnbind).toHaveBeenCalled());
    await waitFor(() => expect(onClose).toHaveBeenCalled());
  });

  it('says so when no Bot is configured', () => {
    render(
      <BotBindDialog
        open
        spaceName="测试空间"
        bots={[]}
        boundNames={[]}
        onBind={vi.fn()}
        onUnbind={vi.fn()}
        onClose={vi.fn()}
      />,
    );

    expect(screen.getByText('No Bots configured')).toBeTruthy();
  });
});
