import { mkdirSync, readFileSync, writeFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import type { Cache } from './types.js';

/**
 * Filesystem cache — a flat directory of hash-keyed files with TTLs stored
 * in a sidecar index. Simple and robust; used by the server.
 */
export class FileCache implements Cache {
  private indexPath: string;
  private index: Map<string, { file: string; expiresAt: number; size: number }>;
  private bytes = 0;

  constructor(private readonly dir: string, private readonly defaultTtlMs = 0) {
    mkdirSync(dir, { recursive: true });
    this.indexPath = join(dir, 'index.json');
    try {
      const raw = JSON.parse(readFileSync(this.indexPath, 'utf8')) as Record<
        string,
        { file: string; expiresAt: number; size: number }
      >;
      this.index = new Map(Object.entries(raw));
    } catch {
      this.index = new Map();
    }
    this.bytes = [...this.index.values()].reduce((a, e) => a + e.size, 0);
  }

  private filePath(file: string): string {
    return join(this.dir, file);
  }

  private persistIndex(): void {
    writeFileSync(this.indexPath, JSON.stringify(Object.fromEntries(this.index), null, 1));
  }

  async get(key: string): Promise<Uint8Array | null> {
    const e = this.index.get(key);
    if (!e) return null;
    if (e.expiresAt !== 0 && e.expiresAt < Date.now()) {
      this.index.delete(key);
      this.bytes -= e.size;
      try {
        rmSync(this.filePath(e.file), { force: true });
      } catch {
        /* ignore */
      }
      this.persistIndex();
      return null;
    }
    try {
      return new Uint8Array(readFileSync(this.filePath(e.file)));
    } catch {
      this.index.delete(key);
      this.persistIndex();
      return null;
    }
  }

  async set(key: string, value: Uint8Array, ttlMs?: number): Promise<void> {
    const prev = this.index.get(key);
    if (prev) {
      this.bytes -= prev.size;
      try {
        rmSync(this.filePath(prev.file), { force: true });
      } catch {
        /* ignore */
      }
    }
    const ttl = ttlMs ?? this.defaultTtlMs;
    const file = `${key}.bin`;
    writeFileSync(this.filePath(file), Buffer.from(value));
    this.index.set(key, { file, expiresAt: ttl > 0 ? Date.now() + ttl : 0, size: value.byteLength });
    this.bytes += value.byteLength;
    this.persistIndex();
  }

  async stats(): Promise<{ entries: number; bytes: number }> {
    return { entries: this.index.size, bytes: this.bytes };
  }
}
