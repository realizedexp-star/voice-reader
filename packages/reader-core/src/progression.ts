/**
 * Auto-next-chapter controller.
 *
 * The playback layer calls `onChapterEnded()` when the final sentence of a
 * chapter finishes. If auto-next is enabled and the adapter provided a next
 * URL, this controller:
 *
 *   1. emits 'announce' ("Chapter 42") — the playback layer speaks it,
 *   2. waits the configured inter-chapter pause,
 *   3. fetches and annotates the next chapter,
 *   4. emits 'chapter-ready' with the new chapter.
 *
 * Failures are reported via 'error' after one automatic retry.
 */

import type { Chapter, ProgressionEvent, ProgressionListener, ReaderSettings } from './types.js';

export interface AutoNextDeps {
  loadChapter: (url: string) => Promise<Chapter>;
  getSettings: () => ReaderSettings;
  /** Human label for a chapter URL ("Chapter 42"). */
  labelFor: (url: string) => string | null;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
}

export class AutoNextController {
  private listeners = new Set<ProgressionListener>();
  private busy = false;
  private deps: AutoNextDeps;
  private settings: ReaderSettings;

  constructor(deps: AutoNextDeps, settings: ReaderSettings) {
    this.deps = deps;
    this.settings = settings;
  }

  on(listener: ProgressionListener): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  private emit(e: ProgressionEvent): void {
    for (const l of this.listeners) {
      try {
        l(e);
      } catch {
        /* listener errors must not break progression */
      }
    }
  }

  /** Update settings live (autoNext, pause, announce flags). */
  setSettings(settings: ReaderSettings): void {
    this.settings = settings;
  }

  async onChapterEnded(chapter: Chapter): Promise<{ next: Chapter | null; ok: boolean }> {
    if (this.busy) return { next: null, ok: false };
    this.busy = true;
    try {
      if (!this.settings.autoNext) {
        this.emit({ type: 'next-unavailable' });
        return { next: null, ok: true };
      }
      if (!chapter.nextChapterUrl) {
        this.emit({ type: 'next-unavailable' });
        return { next: null, ok: true };
      }
      this.emit({ type: 'chapter-ended' });

      const label = this.deps.labelFor(chapter.nextChapterUrl) ?? 'next chapter';
      if (this.settings.announceNextChapter) {
        this.emit({ type: 'announce', text: label });
      }

      const sleep = this.deps.sleep ?? ((ms: number) => new Promise((r) => setTimeout(r, ms)));
      if (this.settings.interChapterPauseMs > 0) {
        await sleep(this.settings.interChapterPauseMs);
      }

      this.emit({ type: 'fetching-next' });
      let next: Chapter;
      try {
        next = await this.deps.loadChapter(chapter.nextChapterUrl);
      } catch (err) {
        // one automatic retry
        await sleep(1500);
        try {
          next = await this.deps.loadChapter(chapter.nextChapterUrl);
        } catch (err2) {
          const message = err2 instanceof Error ? err2.message : String(err2);
          this.emit({ type: 'error', message: `Could not load next chapter: ${message}` });
          return { next: null, ok: false };
        }
      }
      this.emit({ type: 'chapter-ready', chapter: next });
      return { next, ok: true };
    } finally {
      this.busy = false;
    }
  }
}
