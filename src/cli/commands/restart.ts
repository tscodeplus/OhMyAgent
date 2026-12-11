import { stopCommand } from './stop.js';
import { startCommand } from './start.js';
import { checkPortInUse, sleep } from '../utils.js';
import { t } from '../i18n.js';

/**
 * Stop, wait for the listener, start.
 *
 * The wait is the whole point: `stop` goes through a process manager (runit's
 * `sv force-stop` on Termux) and returns before the socket is released, so a
 * bare stop-then-start can find port 9191 still held and exit — a restart that
 * leaves the gateway down. Manager-specific restart verbs are not a better
 * answer here: `sv restart` reports 111 even when it worked, so it cannot be
 * checked, while "is the port free yet" is the actual precondition for `start`.
 */
export async function restartCommand(): Promise<void> {
  console.log(t('restart.restarting'));
  console.log('');
  await stopCommand();
  for (let attempt = 0; attempt < 15; attempt += 1) {
    if (!(await checkPortInUse())) break;
    await sleep(1000);
  }
  console.log('');
  await startCommand();
}
