/**
 * The shared row menu's claim entries (§16.6 ①).
 *
 * The menu renders one item per bot the caller passes and nothing when it passes
 * none — which is how a row with no chat to bind ends up with no dead entry.
 */

import { describe, expect, it, vi } from 'vitest';
import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import '../../i18n/config';
import SessionContextMenu from './SessionContextMenu';

describe('SessionContextMenu', () => {
  it('renders one claim entry per bot and forwards the click', async () => {
    const onSelect = vi.fn();
    render(
      <SessionContextMenu
        x={10}
        y={10}
        onRename={() => {}}
        bindTargets={[{ id: 'dev', label: 'Make “空间” an entry point for 小D', onSelect }]}
        onDelete={() => {}}
      />,
    );

    await userEvent.click(
      screen.getByRole('menuitem', { name: 'Make “空间” an entry point for 小D' }),
    );
    expect(onSelect).toHaveBeenCalledTimes(1);
  });

  it('shows no claim entry when the caller has no chat to bind', () => {
    render(<SessionContextMenu x={10} y={10} onRename={() => {}} onDelete={() => {}} />);

    expect(screen.getAllByRole('menuitem')).toHaveLength(2);
  });
});
