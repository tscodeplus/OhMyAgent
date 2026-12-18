/**
 * The SSH transport's *argv shape* (§7.1, §7.2).
 *
 * No connection is opened here: what must not drift is the command the phone
 * builds, because the prompt-in-argv class of bug is exactly what §7.1 forbids —
 * a Chinese quote or a `&&` in a prompt becomes a different command on the far
 * side. The ssh options are pinned too: `BatchMode` (a missing key fails instead
 * of hanging on a prompt) and `-T` (no pty for a runner that closes stdin).
 */

import { describe, expect, it } from 'vitest';
import {
  buildJobProbeCommand,
  buildRemoteCommand,
  buildSshArgs,
  quoteRemoteArg,
  type SshTarget,
} from '../../src/bots/ssh-transport';

const TARGET: SshTarget = {
  host: '192.168.1.203',
  port: 8022,
  user: 'ThinkPad',
  keyPath: '~/.ssh/id_ed25519_worker',
  hostKeyChecking: 'accept-new',
  os: 'windows',
};

const SSH_OPTIONS = {
  controlDir: '/home/agent/.ohmyagent/ssh',
  connectTimeoutMs: 10_000,
  keepAliveIntervalMs: 15_000,
  controlPersistMs: 120_000,
};

describe('buildRemoteCommand', () => {
  it('builds the runner contract with the prompt left for stdin', () => {
    const command = buildRemoteCommand({
      shell: 'node',
      runner: 'E:/Tools/oma-runner/runner.js',
      harness: 'codex',
      cwd: 'E:/Code/shop',
      os: 'windows',
    });
    expect(command).toBe(
      'node E:/Tools/oma-runner/runner.js --harness codex --prompt-file - --cwd E:/Code/shop --json',
    );
    expect(command).toContain('--prompt-file -');
  });

  it('appends --resume for a continued conversation', () => {
    const command = buildRemoteCommand({
      shell: 'node',
      runner: 'E:/Tools/oma-runner/runner.js',
      harness: 'claude',
      cwd: 'E:/Code/shop',
      os: 'windows',
      resume: '9f2c-uuid',
    });
    expect(command).toContain('--harness claude');
    expect(command).toContain('--resume 9f2c-uuid');
  });

  it('quotes a path with a space instead of splitting it', () => {
    const command = buildRemoteCommand({
      shell: 'node',
      runner: 'E:/Tools/oma-runner/runner.js',
      harness: 'codex',
      cwd: 'E:/Code/my shop',
      os: 'windows',
    });
    expect(command).toContain('--cwd "E:/Code/my shop"');
  });
});

describe('quoteRemoteArg', () => {
  it('leaves ordinary paths alone on both shells', () => {
    expect(quoteRemoteArg('E:/Code/shop', 'windows')).toBe('E:/Code/shop');
    expect(quoteRemoteArg('/home/agent/work', 'linux')).toBe('/home/agent/work');
    expect(quoteRemoteArg('--prompt-file', 'linux')).toBe('--prompt-file');
  });

  it('doubles quotes for the Windows shells', () => {
    expect(quoteRemoteArg('a"b c', 'windows')).toBe('"a""b c"');
  });

  it('single-quotes for POSIX shells and escapes an embedded quote', () => {
    expect(quoteRemoteArg("a'b c", 'linux')).toBe(`'a'\\''b c'`);
  });

  it('never returns an empty argument for an empty value', () => {
    expect(quoteRemoteArg('', 'windows')).toBe('""');
  });
});

describe('buildSshArgs', () => {
  const args = buildSshArgs(TARGET, 'node runner.js', SSH_OPTIONS);

  it('targets the configured user, host and port', () => {
    expect(args[args.length - 2]).toBe('ThinkPad@192.168.1.203');
    expect(args[args.indexOf('-p') + 1]).toBe('8022');
    expect(args[args.indexOf('-i') + 1]).toBe('~/.ssh/id_ed25519_worker');
  });

  it('reuses a ControlMaster socket so the second job pays no handshake (§7.1)', () => {
    expect(args).toContain('ControlMaster=auto');
    // The socket path is joined with the local separator, so assert the shape
    // (template + the configured directory) rather than one spelling of it.
    const controlPath = args.find((arg) => arg.startsWith('ControlPath='));
    expect(controlPath).toContain('cm-%r@%h:%p');
    expect(controlPath).toContain('ohmyagent');
    expect(args).toContain('ControlPersist=120s');
  });

  it('fails on a missing key instead of waiting for a password prompt', () => {
    expect(args).toContain('BatchMode=yes');
    expect(args).toContain('-T');
  });

  it('honours the configured host-key policy and keepalive', () => {
    expect(args).toContain('StrictHostKeyChecking=accept-new');
    expect(args).toContain('ServerAliveInterval=15');
    expect(args).toContain('ServerAliveCountMax=3');

    const strict = buildSshArgs({ ...TARGET, hostKeyChecking: 'strict' }, 'x', SSH_OPTIONS);
    expect(strict).toContain('StrictHostKeyChecking=yes');
  });

  it('passes the whole remote command as one argv element', () => {
    expect(args[args.length - 1]).toBe('node runner.js');
  });
});

describe('buildRemoteCommand — exec, state and elevation (§7.6)', () => {
  it('turns an exec job into a script on stdin, not a harness invocation', () => {
    const command = buildRemoteCommand({
      shell: 'node',
      runner: 'E:/Tools/oma-runner/runner.js',
      harness: 'exec',
      cwd: 'E:/Code',
      os: 'windows',
    });
    expect(command).toContain('--exec-file -');
    expect(command).not.toContain('--harness');
    expect(command).not.toContain('--prompt-file');
  });

  it('carries the job id and state dir so a restart can read the job back', () => {
    const command = buildRemoteCommand({
      shell: 'node',
      runner: 'E:/Tools/oma-runner/runner.js',
      harness: 'codex',
      cwd: 'E:/Code',
      os: 'windows',
      jobId: 'job_abc123',
      stateDir: 'E:/Tools/oma-runner/state',
    });
    expect(command).toContain('--job-id job_abc123');
    expect(command).toContain('--state-dir E:/Tools/oma-runner/state');
  });

  it('quotes a state dir that contains a space', () => {
    const command = buildRemoteCommand({
      shell: 'node',
      runner: 'E:/Tools/oma-runner/runner.js',
      harness: 'exec',
      cwd: 'E:/Code',
      os: 'windows',
      jobId: 'job_1',
      stateDir: 'E:/Tools/oma runner/state',
    });
    expect(command).toContain('--state-dir "E:/Tools/oma runner/state"');
  });

  it('repeats every workspace root so the runner can re-check the real path', () => {
    // The gateway's own allowlist check is textual (the remote path does not
    // exist here); only the runner can resolve a junction, so it needs the list.
    const command = buildRemoteCommand({
      shell: 'node',
      runner: 'E:/Tools/oma-runner/runner.js',
      harness: 'codex',
      cwd: 'E:/Code/shop',
      os: 'windows',
      workspaceRoots: ['E:/Code', 'D:/work space'],
    });
    expect(command).toContain('--workspace-root E:/Code');
    expect(command).toContain('--workspace-root "D:/work space"');
  });

  it('passes --elevated as the bridge root, never as a bare flag', () => {
    const command = buildRemoteCommand({
      shell: 'node',
      runner: 'E:/Tools/oma-runner/runner.js',
      harness: 'exec',
      cwd: 'E:/Code',
      os: 'windows',
      elevatedRoot: 'E:/Tools/oma-runner/elevated',
    });
    expect(command).toContain('--elevated E:/Tools/oma-runner/elevated');
  });

  it('names the exec interpreter only for an exec job', () => {
    const exec = buildRemoteCommand({
      shell: 'node',
      runner: '/opt/oma/runner.js',
      harness: 'exec',
      cwd: '/srv/app',
      os: 'linux',
      execShell: 'bash',
    });
    expect(exec).toContain('--exec-file - --exec-shell bash');

    // A harness job has no script interpreter: the flag would be noise the
    // runner rejects as unknown.
    const codex = buildRemoteCommand({
      shell: 'node',
      runner: '/opt/oma/runner.js',
      harness: 'codex',
      cwd: '/srv/app',
      os: 'linux',
      execShell: 'bash',
    });
    expect(codex).not.toContain('--exec-shell');
  });

  it('builds the probe line with the job id and state dir', () => {
    const command = buildJobProbeCommand({
      shell: 'node',
      runner: 'E:/Tools/oma-runner/runner.js',
      os: 'windows',
      jobId: 'job_abc',
      stateDir: 'E:/Tools/oma-runner/state',
    });
    expect(command).toBe(
      'node E:/Tools/oma-runner/runner.js --probe --json --job-id job_abc --state-dir E:/Tools/oma-runner/state',
    );
  });

  it('adds the bridge root so an elevated job can be probed too', () => {
    // An elevated job has no state file: the bridge task owns the process. Without
    // this flag recovery would call a job that is provably running "lost".
    const command = buildJobProbeCommand({
      shell: 'node',
      runner: 'E:/Tools/oma-runner/runner.js',
      os: 'windows',
      jobId: 'job_abc',
      stateDir: 'E:/Tools/oma-runner/state',
      elevatedRoot: 'E:/Tools/oma-runner/elevated',
    });
    expect(command).toContain('--elevated E:/Tools/oma-runner/elevated');
  });
});
