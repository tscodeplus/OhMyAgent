// src/computer-use/provider-registry.ts

import type { ComputerUseProvider } from './provider-contract.js';
import { computerUseError } from './errors.js';

export class ComputerProviderRegistry {
  private _providers = new Map<string, ComputerUseProvider>();

  register(provider: ComputerUseProvider): void {
    this._providers.set(provider.providerId, provider);
  }

  get(id: string): ComputerUseProvider | undefined {
    return this._providers.get(id);
  }

  require(id: string): ComputerUseProvider {
    const provider = this._providers.get(id);
    if (!provider) {
      throw computerUseError('PROVIDER_UNAVAILABLE', `Computer provider not found: ${id}`, {
        providerId: id,
      });
    }
    return provider;
  }

  list(): ComputerUseProvider[] {
    return Array.from(this._providers.values());
  }

  has(id: string): boolean {
    return this._providers.has(id);
  }
}
