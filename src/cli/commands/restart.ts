import { execSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { stopCommand } from './stop.js';
import { startCommand } from './start.js';
import { t } from '../i18n.js';

/**
 * Restart through the installed process manager, when there is one.
 *
 * `stop` + `start` races: force-stop returns before the listener is released, so
 * `start` can find the port still held and exit — leaving the gateway down after
 * a command whose whole job is to bring it back. The manager's own restart verb
 * waits for the old process to be gone before starting the new one.
 */
function restartViaManager(): string | null {
  const isTermux = existsSync('/data/data/com.termux') || !!process.env.PREFIX;
  if (isTermux && existsSync(join(process.env.PREFIX ?? '', 'var', 'service', 'ohmyagent'))) {
    try {
      execSync('sv restart ohmyagent 2>/dev/null', { stdio: 'ignore' });
      return 'runit';
    } catch {
      /* fall through to stop + start */
    }
  }
  if (process.platform === 'linux' && !isTermux) {
    try {
      execSync('systemctl --user restart ohmyagent 2>/dev/null', { stdio: 'ignore' });
      return 'systemd';
    } catch {
      /* not installed */
    }
  }
  if (process.platform === 'darwin') {
    const plist = join(homedir(), 'Library', 'LaunchAgents', 'com.ohmyagent.plist');
    if (existsSync(plist)) {
      try {
        const uid = typeof process.getuid === 'function' ? process.getuid() : '';
        execSync(`launchctl kickstart -k gui/${uid}/com.ohmyagent 2>/dev/null`, {
          stdio: 'ignore',
        });
        return 'launchd';
      } catch {
        /* fall through */
      }
    }
  }
  if (process.platform === 'win32') {
    try {
      execSync('schtasks /End /TN "OhMyAgent" 2>nul', { stdio: 'ignore' });
      execSync('schtasks /Run /TN "OhMyAgent" 2>nul', { stdio: 'ignore' });
      return 'schtasks';
    } catch {
      /* not installed */
    }
  }
  return null;
}

export async function restartCommand(): Promise<void> {
  console.log(t('restart.restarting'));
  console.log('');
  const manager = restartViaManager();
  if (manager) {
    console.log(`Restarted via ${manager}.`);
    console.log('  Check: ohmyagent status');
    return;
  }
  await stopCommand();
  console.log('');
  await startCommand();
}
