/**
 * The space row's menu.
 *
 * Three items and two rules: rename, the Bot entry, delete.
 *
 * The binding state is not repeated here — the space row already names its Bot —
 * so the item's wording carries the distinction instead: 绑定 Bot before the
 * first binding, 修改 Bot 绑定 after it.
 */

import { describe, expect, it, vi } from 'vitest';
import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import '../../i18n/config';
import ProjectContextMenu from './ProjectContextMenu';

describe('ProjectContextMenu', () => {
  it('offers exactly rename, the Bot block and delete', () => {
    render(
      <ProjectContextMenu
        x={10}
        y={10}
        boundNames={[]}
        onRename={() => {}}
        onOpenBotDialog={() => {}}
        onDelete={() => {}}
      />,
    );

    // rename, the Bot item, delete — nothing else on a space.
    expect(screen.getAllByRole('menuitem')).toHaveLength(3);
    expect(screen.getByRole('menuitem', { name: 'Rename' })).toBeTruthy();
    expect(screen.getByRole('menuitem', { name: 'Bind Bot' })).toBeTruthy();
    expect(screen.getByRole('menuitem', { name: 'Delete' })).toBeTruthy();
  });

  it('offers Bind Bot, and opens the dialog rather than binding here', async () => {
    const onOpenBotDialog = vi.fn();
    render(
      <ProjectContextMenu
        x={10}
        y={10}
        boundNames={[]}
        onRename={() => {}}
        onOpenBotDialog={onOpenBotDialog}
        onDelete={() => {}}
      />,
    );

    // No badge repeating what the sidebar row already says.
    expect(screen.queryByText('Not bound')).toBeNull();
    await userEvent.click(screen.getByRole('menuitem', { name: 'Bind Bot' }));
    expect(onOpenBotDialog).toHaveBeenCalledTimes(1);
  });

  it('words the same item differently once a Bot answers for the space', () => {
    const { rerender } = render(
      <ProjectContextMenu
        x={10}
        y={10}
        boundNames={[]}
        onRename={() => {}}
        onOpenBotDialog={() => {}}
        onDelete={() => {}}
      />,
    );
    expect(screen.getByRole('menuitem', { name: 'Bind Bot' })).toBeTruthy();

    // Bound: the item offers the change, and the menu keeps its three items —
    // an extra state row would push delete down for spaces that differ by nothing.
    rerender(
      <ProjectContextMenu
        x={10}
        y={10}
        boundNames={['小D']}
        onRename={() => {}}
        onOpenBotDialog={() => {}}
        onDelete={() => {}}
      />,
    );
    expect(screen.getByRole('menuitem', { name: 'Change Bot binding' })).toBeTruthy();
    expect(screen.queryByRole('menuitem', { name: 'Bind Bot' })).toBeNull();
    expect(screen.getAllByRole('menuitem')).toHaveLength(3);
  });

  it('separates rename, the Bot item and delete with two rules', () => {
    const { container } = render(
      <ProjectContextMenu
        x={10}
        y={10}
        boundNames={['小D']}
        onRename={() => {}}
        onOpenBotDialog={() => {}}
        onDelete={() => {}}
      />,
    );

    expect(container.querySelectorAll('.h-px')).toHaveLength(2);
  });

  it('names the bound Bot and offers to change the binding', async () => {
    const onOpenBotDialog = vi.fn();
    render(
      <ProjectContextMenu
        x={10}
        y={10}
        boundNames={['小D']}
        onRename={() => {}}
        onOpenBotDialog={onOpenBotDialog}
        onDelete={() => {}}
      />,
    );

    await userEvent.click(screen.getByRole('menuitem', { name: 'Change Bot binding' }));
    expect(onOpenBotDialog).toHaveBeenCalledTimes(1);
  });

  it('keeps the menu on screen when opened near the bottom-right corner', () => {
    const innerWidth = window.innerWidth;
    const innerHeight = window.innerHeight;
    Object.defineProperty(window, 'innerWidth', { value: 360, configurable: true });
    Object.defineProperty(window, 'innerHeight', { value: 640, configurable: true });

    const { container } = render(
      <ProjectContextMenu
        x={357}
        y={637}
        boundNames={['小D']}
        onRename={() => {}}
        onOpenBotDialog={() => {}}
        onDelete={() => {}}
      />,
    );
    const menu = container.querySelector('[role="menu"]') as HTMLElement;

    // Clamped, never negative and never past the edge it was opened against.
    expect(parseInt(menu.style.left, 10)).toBeLessThanOrEqual(360 - 208 - 4);
    expect(parseInt(menu.style.top, 10)).toBeGreaterThan(0);
    expect(parseInt(menu.style.top, 10)).toBeLessThan(640);

    Object.defineProperty(window, 'innerWidth', { value: innerWidth, configurable: true });
    Object.defineProperty(window, 'innerHeight', { value: innerHeight, configurable: true });
  });
});
