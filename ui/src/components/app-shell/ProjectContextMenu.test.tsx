/**
 * The space row's menu.
 *
 * Three things and one rule: rename, the Bot block, then a divider and delete.
 * The Bot block is where the space differs from a chat row — it carries the
 * binding state and opens a window instead of writing a binding itself.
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

    // rename, the Bot action, delete — nothing else on a space.
    expect(screen.getAllByRole('menuitem')).toHaveLength(3);
    expect(screen.getByRole('menuitem', { name: 'Rename' })).toBeTruthy();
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

    expect(screen.getByText('Not bound')).toBeTruthy();
    await userEvent.click(screen.getByRole('menuitem', { name: 'Bind Bot' }));
    expect(onOpenBotDialog).toHaveBeenCalledTimes(1);
  });

  it('keeps the binding state in one fixed slot for both states', () => {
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
    expect(screen.getByText('Not bound')).toBeTruthy();

    // The same badge carries the names once a Bot answers for the space: a caption
    // line that only appears when bound moved the action below it down a row.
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
    expect(screen.getByText('Bound to: 小D')).toBeTruthy();
    expect(screen.queryByText('Not bound')).toBeNull();
    expect(screen.getAllByRole('menuitem')).toHaveLength(3);
  });

  it('separates rename, the Bot block and delete with two rules', () => {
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

    expect(screen.getByText('Bound to: 小D')).toBeTruthy();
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
