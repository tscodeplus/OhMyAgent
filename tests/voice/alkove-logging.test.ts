import { describe, expect, it, vi } from 'vitest';

const alkoveMock = vi.hoisted(() => ({
  configure: vi.fn(),
  stream: vi.fn(),
}));

vi.mock('alkove', () => ({
  Alkove: {
    configure: alkoveMock.configure,
    stream: alkoveMock.stream,
  },
}));

import { loadAlkove } from '../../src/voice/isolation/alkove.js';

describe('Alkove startup logging', () => {
  it('logs structured native backend metadata through the configured logger level', async () => {
    const info = vi.fn();
    const logger = {
      level: 'info',
      child() {
        return this;
      },
      trace: vi.fn(),
      debug: vi.fn(),
      info,
      warn: vi.fn(),
      error: vi.fn(),
      fatal: vi.fn(),
    };

    await loadAlkove(logger);

    expect(info).toHaveBeenCalledWith(
      expect.objectContaining({
        backend: 'native',
        nativePackage: expect.stringMatching(/^@alkove\/node-/),
        nativeVersion: expect.any(String),
      }),
      'Alkove Focus isolation assets configured',
    );
  });
});
