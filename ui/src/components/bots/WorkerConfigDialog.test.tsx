/**
 * `exec_shell` in the worker form.
 *
 * It is a property of the machine, so the form seeds it from the OS the operator
 * picks (Windows → powershell, Linux/macOS → bash) and then leaves it alone:
 * the odd box that has the other shell installed must still be expressible, and
 * editing an existing worker must not silently rewrite its saved choice.
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';
import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import '../../i18n/config';
import WorkerConfigDialog from './WorkerConfigDialog';
import type { WorkerConfigView } from '../../types/bots';

const savedLinux: WorkerConfigView = {
  id: 'linux-main',
  host: '10.0.0.5',
  port: 22,
  user: 'ops',
  keyPath: '~/.ssh/id_worker',
  hostKeyChecking: 'accept-new',
  os: 'linux',
  runner: '/opt/oma/runner.js',
  shell: 'node',
  execShell: 'powershell',
  harnesses: [],
  workspaceRoots: ['/srv/app'],
};

beforeEach(() => {
  // jsdom has no layout: Select's "keep the active option visible" is a no-op.
  Element.prototype.scrollIntoView = vi.fn();
});

function renderDialog(worker: WorkerConfigView | null) {
  return render(
    <WorkerConfigDialog
      open
      worker={worker}
      onSave={vi.fn().mockResolvedValue(false)}
      onClose={vi.fn()}
    />,
  );
}

describe('WorkerConfigDialog exec_shell', () => {
  it('fills exec_shell from the chosen OS and still lets the operator change it', async () => {
    renderDialog(null);

    // The trigger's accessible name is its label (htmlFor points at the button),
    // so the value is asserted through its text.
    const execTrigger = () => screen.getByRole('button', { name: 'exec interpreter' });

    // New worker: OS defaults to windows, so the interpreter is powershell.
    expect(execTrigger().textContent).toContain('powershell');

    await userEvent.click(screen.getByRole('button', { name: 'OS' }));
    await userEvent.click(screen.getByRole('option', { name: 'linux' }));
    // …picking linux refills it with the platform's native shell.
    expect(execTrigger().textContent).toContain('bash');

    // …but the field is editable: a Linux box with pwsh installed can say so.
    await userEvent.click(execTrigger());
    await userEvent.click(screen.getByRole('option', { name: 'powershell' }));
    expect(execTrigger().textContent).toContain('powershell');
  });

  it('keeps a saved worker’s interpreter instead of deriving it from its OS', () => {
    renderDialog(savedLinux);

    // os is linux, yet the saved value wins: no silent rewrite on open.
    const exec = screen.getByRole('button', { name: 'exec interpreter' }).textContent ?? '';
    expect(exec).toContain('powershell');
    expect(exec).not.toContain('bash');
  });
});
