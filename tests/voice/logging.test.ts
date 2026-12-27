import { describe, expect, it, vi } from 'vitest';
import pino from 'pino';
import { adaptVoiceLogger, VOICE_LOG_LEVELS } from '../../src/voice/logging.js';

describe('realtime voice logger adapter', () => {
  it('maps message-first calls onto pino structured metadata and every log level', () => {
    const methods = Object.fromEntries(
      VOICE_LOG_LEVELS.map((level) => [level, vi.fn()]),
    ) as unknown as Record<(typeof VOICE_LOG_LEVELS)[number], ReturnType<typeof vi.fn>>;
    const structured = {
      level: 'debug',
      child() {
        return this;
      },
      ...methods,
    };
    const logger = adaptVoiceLogger(structured)!;

    const meta = { provider: 'alkove', frames: 12 };
    const err = new Error('boom');
    logger.trace?.('trace message', meta);
    logger.debug?.('debug message');
    logger.info?.('info message', err);
    logger.warn?.('warn message', meta);
    logger.error?.('error message', 'detail');
    logger.fatal?.('fatal message');

    expect(methods.trace).toHaveBeenCalledWith(meta, 'trace message');
    expect(methods.debug).toHaveBeenCalledWith('debug message');
    expect(methods.info).toHaveBeenCalledWith({ err }, 'info message');
    expect(methods.warn).toHaveBeenCalledWith(meta, 'warn message');
    expect(methods.error).toHaveBeenCalledWith({ value: 'detail' }, 'error message');
    expect(methods.fatal).toHaveBeenCalledWith('fatal message');
    expect(adaptVoiceLogger(logger)).toBe(logger);
  });

  it('preserves plain message-first loggers for tests and custom hosts', () => {
    const warn = vi.fn();
    const custom = { warn };
    expect(adaptVoiceLogger(custom)).toBe(custom);
    adaptVoiceLogger(custom)?.warn?.('custom warning', { reason: 'test' });
    expect(warn).toHaveBeenCalledWith('custom warning', { reason: 'test' });
  });

  it('honours the pino logger level and emits structured fields', async () => {
    const lines: string[] = [];
    const destination = {
      write(line: string) {
        lines.push(line);
      },
    };
    const pinoLogger = pino(
      { level: 'info', base: undefined, timestamp: false },
      destination as unknown as pino.DestinationStream,
    );
    const logger = adaptVoiceLogger(pinoLogger)!;

    logger.debug?.('debug should be filtered', { hidden: true });
    logger.info?.('visible info', { provider: 'alkove', nativeVersion: '0.6.4' });
    logger.warn?.('visible warning', new Error('native failure'));
    await new Promise<void>((resolve) => setImmediate(resolve));

    const parsed = lines
      .join('')
      .split('\n')
      .filter(Boolean)
      .map((line) => JSON.parse(line) as Record<string, unknown>);
    expect(parsed).toHaveLength(2);
    expect(parsed[0]).toMatchObject({
      level: 30,
      msg: 'visible info',
      provider: 'alkove',
      nativeVersion: '0.6.4',
    });
    expect(parsed[1]).toMatchObject({ level: 40, msg: 'visible warning' });
    expect(parsed[1].err).toMatchObject({ message: 'native failure' });
  });
});
