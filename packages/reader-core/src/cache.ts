import type { Cache } from './types.js';

interface MemoryEntry {
  value: Uint8Array;
  expiresAt: number;
}

export class MemoryCache implements Cache {
  private store = new Map<string, MemoryEntry>();
  private bytes = 0;

  constructor(private readonly defaultTtlMs = 0) {}

  async get(key: string): Promise<Uint8Array | null> {
    const e = this.store.get(key);
    if (!e) return null;
    if (e.expiresAt !== 0 && e.expiresAt < Date.now()) {
      this.store.delete(key);
      this.bytes -= e.value.byteLength;
      return null;
    }
    return e.value;
  }

  async set(key: string, value: Uint8Array, ttlMs?: number): Promise<void> {
    const prev = this.store.get(key);
    if (prev) this.bytes -= prev.value.byteLength;
    const ttl = ttlMs ?? this.defaultTtlMs;
    this.store.set(key, { value, expiresAt: ttl > 0 ? Date.now() + ttl : 0 });
    this.bytes += value.byteLength;
  }

  async stats(): Promise<{ entries: number; bytes: number }> {
    return { entries: this.store.size, bytes: this.bytes };
  }
}

export { cacheKey } from './hash.js';
