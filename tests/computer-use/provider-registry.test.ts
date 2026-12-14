import { describe, it, expect, beforeEach } from 'vitest';
import { ComputerProviderRegistry } from '../../src/computer-use/provider-registry.js';
import type { ComputerUseProvider } from '../../src/computer-use/provider-contract.js';

function stubProvider(id: string): ComputerUseProvider {
  return { providerId: id } as ComputerUseProvider;
}

// ---------------------------------------------------------------------------
// ComputerProviderRegistry
// ---------------------------------------------------------------------------

describe('ComputerProviderRegistry', () => {
  let registry: ComputerProviderRegistry;

  beforeEach(() => {
    registry = new ComputerProviderRegistry();
  });

  it('register and get a provider by id', () => {
    const provider = stubProvider('test-provider');
    registry.register(provider);
    expect(registry.get('test-provider')).toBe(provider);
  });

  it('get returns undefined for an unknown id', () => {
    expect(registry.get('nonexistent')).toBeUndefined();
  });

  it('require returns the provider when registered', () => {
    const provider = stubProvider('my-provider');
    registry.register(provider);
    expect(registry.require('my-provider')).toBe(provider);
  });

  it('require throws PROVIDER_UNAVAILABLE when provider is not found', () => {
    expect(() => registry.require('missing')).toThrow('Computer provider not found: missing');
  });

  it('list returns all registered providers in registration order', () => {
    const p1 = stubProvider('p1');
    const p2 = stubProvider('p2');
    registry.register(p1);
    registry.register(p2);
    expect(registry.list()).toEqual([p1, p2]);
  });

  it('list returns empty array when no providers are registered', () => {
    expect(registry.list()).toEqual([]);
  });

  it('has returns true when the provider is registered', () => {
    registry.register(stubProvider('active-provider'));
    expect(registry.has('active-provider')).toBe(true);
  });

  it('has returns false when the provider is not registered', () => {
    expect(registry.has('missing')).toBe(false);
  });

  it('register can replace an existing provider with the same id', () => {
    const original = stubProvider('dup');
    const replacement = stubProvider('dup');
    registry.register(original);
    registry.register(replacement);
    expect(registry.get('dup')).toBe(replacement);
  });
});
