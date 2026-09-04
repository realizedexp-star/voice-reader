import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import type { KeyValueStore } from './types.js';

/** JSON file store with atomic (tmp + rename) writes, coalesced. */
export class FileStore implements KeyValueStore {
  private mem = new Map<string, string>();
  private dirty = false;

  constructor(private readonly file: string) {
    mkdirSync(dirname(file), { recursive: true });
    try {
      const raw = JSON.parse(readFileSync(file, 'utf8')) as Record<string, string>;
      for (const [k, v] of Object.entries(raw)) this.mem.set(k, v);
    } catch {
      /* start empty */
    }
  }

  async get(key: string): Promise<string | null> {
    return this.mem.get(key) ?? null;
  }

  async set(key: string, value: string): Promise<void> {
    this.mem.set(key, value);
    if (this.dirty) return; // coalesce writes while one is pending
    this.dirty = true;
    queueMicrotask(() => this.flush());
  }

  private flush(): void {
    this.dirty = false;
    const tmp = this.file + '.tmp';
    writeFileSync(tmp, JSON.stringify(Object.fromEntries(this.mem), null, 1));
    renameSync(tmp, this.file);
  }
}
