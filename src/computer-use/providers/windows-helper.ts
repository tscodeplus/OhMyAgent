/**
 * WindowsHelperProvider — controls a Windows desktop through the Session-1
 * CUA helper (`docs/WINDOWS_CUA_HELPER.md`).
 *
 * The helper process runs in the logged-in user's interactive session and owns
 * the resident UIA server; this provider only sends JSON commands over HTTP.
 * Behaviour (UIA element actions, screenshots, app launch/focus) is identical
 * to `windows:local`.
 */

import type { Logger } from 'pino';
import { LocalWindowsProvider } from './local-windows.js';
import { RemoteUiaClient } from '../win-uia/remote-uia-client.js';

export const WINDOWS_HELPER_PROVIDER_ID = 'windows:helper';

export interface WindowsHelperProviderOptions {
  /** Helper base URL, e.g. http://100.64.0.2:8765. */
  url: string;
  /** Bearer token configured on the helper. */
  token?: string;
  logger?: Logger;
  /** Bounded wait (ms) for the user to go idle before a foreground input. */
  userActiveWaitMs?: number;
}

export class WindowsHelperProvider extends LocalWindowsProvider {
  constructor(options: WindowsHelperProviderOptions) {
    super({
      logger: options.logger,
      providerId: WINDOWS_HELPER_PROVIDER_ID,
      userActiveWaitMs: options.userActiveWaitMs,
      client: new RemoteUiaClient({
        baseUrl: options.url,
        token: options.token,
        logger: options.logger,
      }),
    });
  }
}
