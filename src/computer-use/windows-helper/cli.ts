/**
 * CLI entry for the Windows Computer Use helper.
 *
 * Install it as a logon scheduled task (see
 * `scripts/install-windows-cua-helper.ps1`), not as a Windows service: a
 * service runs in Session 0 and cannot see the interactive desktop.
 */

import { mkdirSync, readFileSync } from 'node:fs';
import { dirname } from 'node:path';
import pino from 'pino';
import { UiaClient } from '../win-uia/uia-client.js';
import { createWindowsHelperServer } from './server.js';

const SERVICE_VERSION = process.env.npm_package_version ?? 'dev';

interface CliOptions {
  host: string;
  port: number;
  token: string;
  logFile?: string;
  logLevel: string;
}

function readArg(name: string): string | undefined {
  const args = process.argv.slice(2);
  const index = args.indexOf(`--${name}`);
  return index === -1 ? undefined : args[index + 1];
}

function readToken(): string {
  const direct = readArg('token') ?? process.env.OMA_CUA_HELPER_TOKEN;
  if (direct?.trim()) return direct.trim();
  const tokenFile = readArg('token-file') ?? process.env.OMA_CUA_HELPER_TOKEN_FILE;
  if (tokenFile) return readFileSync(tokenFile, 'utf8').trim();
  return '';
}

function parseOptions(): CliOptions {
  const rawPort = readArg('port') ?? process.env.OMA_CUA_HELPER_PORT ?? '8765';
  const port = Number.parseInt(rawPort, 10);
  if (!Number.isInteger(port) || port < 0 || port > 65535) {
    throw new Error(`Invalid port: ${rawPort}`);
  }
  return {
    host: readArg('host') ?? process.env.OMA_CUA_HELPER_HOST ?? '127.0.0.1',
    port,
    token: readToken(),
    logFile: readArg('log-file') ?? process.env.OMA_CUA_HELPER_LOG_FILE,
    logLevel: readArg('log-level') ?? process.env.OMA_CUA_HELPER_LOG_LEVEL ?? 'info',
  };
}

async function main(): Promise<void> {
  const options = parseOptions();
  if (!options.token) {
    throw new Error(
      'A helper token is required: pass --token, --token-file, OMA_CUA_HELPER_TOKEN or OMA_CUA_HELPER_TOKEN_FILE',
    );
  }

  const logFile = options.logFile;
  const destination = logFile
    ? (() => {
        mkdirSync(dirname(logFile), { recursive: true });
        return pino.destination({ dest: logFile, sync: true });
      })()
    : undefined;
  const logger = pino({ level: options.logLevel, name: 'windows-cua-helper' }, destination);

  const client = new UiaClient({ logger });
  const helper = createWindowsHelperServer({
    client,
    token: options.token,
    host: options.host,
    port: options.port,
    version: SERVICE_VERSION,
    logger,
  });

  let shuttingDown = false;
  const shutdown = async (reason: string): Promise<void> => {
    if (shuttingDown) return;
    shuttingDown = true;
    logger.info({ reason }, 'Windows CUA helper stopping');
    await helper.stop().catch((err: unknown) => logger.warn({ err }, 'Helper server close failed'));
    await client.stop();
    process.exit(0);
  };

  process.once('SIGINT', () => {
    shutdown('SIGINT').catch((err: unknown) => logger.error({ err }, 'Shutdown failed'));
  });
  process.once('SIGTERM', () => {
    shutdown('SIGTERM').catch((err: unknown) => logger.error({ err }, 'Shutdown failed'));
  });

  const address = await helper.start();
  logger.info(
    {
      host: address.host,
      port: address.port,
      user: process.env.USERNAME ?? null,
      pid: process.pid,
    },
    'Windows CUA helper listening',
  );
}

try {
  await main();
} catch (err) {
  console.error(err instanceof Error ? err.message : err);
  process.exitCode = 1;
}
