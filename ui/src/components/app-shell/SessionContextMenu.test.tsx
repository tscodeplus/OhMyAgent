/**
 * The shared row menu's bind entry (§16.6 ①).
 *
 * One item, and a second page for the bot list: the menu must not grow with the
 * number of bots, and an already-bound row must offer 取消绑定 / 修改 Bot 绑定
 * instead of the same "bind" it was born with.
 */

import { describe, expect, it, vi } from 'vitest';
import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import '../../i18n/config';
import SessionContextMenu from './SessionContextMenu';

const bots = [
  { id: 'dev', name: '小D' },
  { id: 'ops', name: '小O' },
];

describe('SessionContextMenu', () => {
  it('offers one bind entry and lists the bots on its second page', async () => {
    const onBind = vi.fn();
    render(
      <SessionContextMenu
        x={10}
        y={10}
        onRename={() => {}}
        bindMenu={{ bots, bound: [], onBind }}
        onDelete={() => {}}
      />,
    );

    // The space-level wording: no bot name in the row itself.
    await userEvent.click(screen.getByRole('menuitem', { name: 'Bind Bot' }));
    expect(onBind).not.toHaveBeenCalled();

    await userEvent.click(screen.getByRole('menuitem', { name: '小D' }));
    expect(onBind).toHaveBeenCalledWith('dev');
  });

  it('offers unbind and rebind when the row is already bound', async () => {
    const onBind = vi.fn();
    const onUnbind = vi.fn();
    render(
      <SessionContextMenu
        x={10}
        y={10}
        bindMenu={{ bots, bound: [{ botId: 'dev', name: '小D' }], onBind, onUnbind }}
      />,
    );

    expect(screen.getByText('Bound to: 小D')).toBeTruthy();
    await userEvent.click(screen.getByRole('menuitem', { name: 'Unbind 小D' }));
    expect(onUnbind).toHaveBeenCalledWith('dev');

    await userEvent.click(screen.getByRole('menuitem', { name: 'Change Bot binding' }));
    await userEvent.click(screen.getByRole('menuitem', { name: '小O' }));
    expect(onBind).toHaveBeenCalledWith('ops');
  });

  it('says so when no bot is configured', async () => {
    render(
      <SessionContextMenu x={10} y={10} bindMenu={{ bots: [], bound: [], onBind: () => {} }} />,
    );

    await userEvent.click(screen.getByRole('menuitem', { name: 'Bind Bot' }));
    expect(screen.getByText('No Bots configured')).toBeTruthy();
  });

  it('shows no bind entry when the caller has no chat to bind', () => {
    render(<SessionContextMenu x={10} y={10} onRename={() => {}} onDelete={() => {}} />);

    expect(screen.getAllByRole('menuitem')).toHaveLength(2);
  });
});
