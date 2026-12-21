import type { SiteAdapter } from '../types.js';
import { NovelPhoenixAdapter } from './novelphoenix.js';
import { RanobesAdapter } from './ranobes.js';
import { RoyalRoadAdapter } from './royalroad.js';

export class AdapterRegistry {
  private adapters: SiteAdapter[] = [];

  register(adapter: SiteAdapter): this {
    this.adapters.push(adapter);
    return this;
  }

  /** Find the first adapter that claims this URL. */
  find(url: string): SiteAdapter | null {
    return this.adapters.find((a) => a.canHandle(url)) ?? null;
  }

  all(): SiteAdapter[] {
    return [...this.adapters];
  }
}

export function createDefaultAdapters(): AdapterRegistry {
  return new AdapterRegistry()
    .register(new RoyalRoadAdapter())
    .register(new NovelPhoenixAdapter())
    .register(new RanobesAdapter());
}
