/**
 * The YAML <-> AppConfig mapping is written by hand, field by field, in
 * config-loader.ts. Its failure mode is silent: a field that is missing from
 * the mapper falls back to its schema default, so a value in config.yaml (or a
 * WebUI save, which goes through the reverse mapper) is accepted, ignored, and
 * never reported.
 *
 * These tests are the alarm for that. They derive the expected key set from the
 * zod schema itself, so adding a config field without wiring it fails here
 * instead of in production.
 */

import { describe, it, expect } from 'vitest';
import { configSchema } from '../../src/app/config.js';
import { jsConfigToYaml, yamlToAppConfigRaw } from '../../src/app/config-loader.js';

/**
 * Schema keys that deliberately have no YAML representation, with the reason.
 *
 * `performance` is env-only: loadConfig() merges it from environment variables
 * AFTER yamlToAppConfigRaw() has run (config.ts, "Performance -- merge if any
 * performance env var is explicitly set").
 */
const NO_YAML_REPRESENTATION = new Set(['performance']);

/**
 * Paths the round trip is not expected to preserve, with the reason.
 *
 * `harness.interactive.enabled` and `harness.enabled` are the same thing in
 * YAML (one `harness.enabled` key), so a config that only sets the former comes
 * back with the latter filled in. Values are equal, the shape is not.
 */
const ROUND_TRIP_EXCEPTIONS = ['harness.interactive'];

/** Drop the documented exception paths before comparing. */
function normalize(config: Record<string, unknown>): Record<string, unknown> {
  const copy = structuredClone(config);
  for (const dotted of ROUND_TRIP_EXCEPTIONS) {
    const parts = dotted.split('.');
    let node: Record<string, unknown> | undefined = copy;
    for (const part of parts.slice(0, -1)) {
      node = node?.[part] as Record<string, unknown> | undefined;
    }
    if (node) delete node[parts[parts.length - 1]];
  }
  return copy;
}

const minimalYaml = {
  provider: { primary: 'openai/gpt-4o', api_key: 'sk-test-key' },
  channels: { feishu: { enabled: true, app_id: 'cli_test', app_secret: 'test-secret' } },
};

describe('config mapping completeness', () => {
  it('yamlToAppConfigRaw produces an entry for every schema key', () => {
    const raw = yamlToAppConfigRaw({});
    const missing = Object.keys(configSchema.shape).filter(
      (key) => !NO_YAML_REPRESENTATION.has(key) && !(key in raw),
    );

    // A key listed here is a config the user can write but cannot set.
    expect(missing).toEqual([]);
  });

  it('reads a leaf from any accepted spelling and writes the canonical one', () => {
    // `tools.shell_enabled` is the legacy spelling of `tools.shell.enabled`.
    // One table entry owns the pair: both spellings read, only the canonical
    // path is written.
    const raw = yamlToAppConfigRaw({ tools: { shell_enabled: false } });
    expect((raw.tools as Record<string, unknown>).shellEnabled).toBe(false);

    const yaml = jsConfigToYaml({ tools: { shellEnabled: false } }, {});
    expect((yaml.tools as Record<string, unknown>).shell).toEqual(
      expect.objectContaining({ enabled: false }),
    );
  });

  it('round-trips a config through YAML without losing values', () => {
    const config = configSchema.parse(yamlToAppConfigRaw(minimalYaml)) as Record<string, unknown>;

    const yaml = jsConfigToYaml(config, {});
    const back = configSchema.parse(yamlToAppConfigRaw(yaml)) as Record<string, unknown>;

    for (const key of Object.keys(config)) {
      expect(normalize(back)[key], `top-level key '${key}' changed across the round trip`).toEqual(
        normalize(config)[key],
      );
    }
  });

  it('is stable after one round trip (no value keeps drifting)', () => {
    // The first pass may normalize collapsed keys; a second pass must not change
    // anything, otherwise the mapping is lossy in a way that compounds.
    const once = configSchema.parse(
      yamlToAppConfigRaw(jsConfigToYaml(configSchema.parse(yamlToAppConfigRaw(minimalYaml)), {})),
    );
    const twice = configSchema.parse(
      yamlToAppConfigRaw(jsConfigToYaml(once as Record<string, unknown>, {})),
    );

    expect(twice).toEqual(once);
  });
});

describe('computer_use.devices round trip', () => {
  it('keeps `${...}` tokens and snake_case fields across a WebUI save', () => {
    const raw = yamlToAppConfigRaw({
      computer_use: {
        enabled: true,
        devices: {
          desktop: {
            platform: 'windows',
            provider: 'windows-helper',
            allowed_apps: ['notepad'],
            url: 'http://100.64.0.2:8765',
            token: '${CUA_HELPER_TOKEN}',
          },
          box: {
            platform: 'linux',
            provider: 'ssh',
            host: '10.0.0.5',
            user: 'me',
            key_path: '~/.ssh/id_ed25519',
            port: 22,
            display: ':0',
          },
        },
      },
    }) as Record<string, any>;

    // `yamlToAppConfigRaw` reads the un-interpolated YAML; the write side must
    // reproduce the same snake_case shape or the settings form silently drops it.
    const yaml = jsConfigToYaml(raw, {}) as Record<string, any>;
    expect(yaml.computer_use.devices.desktop).toEqual({
      platform: 'windows',
      provider: 'windows-helper',
      allowed_apps: ['notepad'],
      url: 'http://100.64.0.2:8765',
      token: '${CUA_HELPER_TOKEN}',
    });
    expect(yaml.computer_use.devices.box).toEqual({
      platform: 'linux',
      provider: 'ssh',
      host: '10.0.0.5',
      user: 'me',
      key_path: '~/.ssh/id_ed25519',
      port: 22,
      display: ':0',
    });
  });
});
