import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  AutoNextController,
  defaultSettings,
  type Chapter,
  type ProgressionEvent,
} from '@voice-reader/core';

const chapter = (url: string, next: string | null): Chapter => ({
  url,
  site: 'test',
  title: url,
  storyTitle: null,
  author: null,
  nextChapterUrl: next,
  fetchedAt: new Date().toISOString(),
  blocks: [],
  rawHtmlHash: 'h',
});

test('auto-next: announces, waits, loads next, emits sequence', async () => {
  const events: string[] = [];
  const controller = new AutoNextController(
    {
      loadChapter: async (url) => chapter(url, null),
      getSettings: () => defaultSettings,
      labelFor: (url) => `Chapter ${url.slice(-1)}`,
      sleep: async () => {},
    },
    defaultSettings
  );
  controller.on((e: ProgressionEvent) => events.push(e.type));
  const { next, ok } = await controller.onChapterEnded(chapter('c1', 'c2'));
  assert.equal(ok, true);
  assert.equal(next?.url, 'c2');
  assert.deepEqual(events, ['chapter-ended', 'announce', 'fetching-next', 'chapter-ready']);
});

test('auto-next: skips announcement when disabled', async () => {
  const events: string[] = [];
  const controller = new AutoNextController(
    {
      loadChapter: async (url) => chapter(url, null),
      getSettings: () => defaultSettings,
      labelFor: () => null,
      sleep: async () => {},
    },
    { ...defaultSettings, announceNextChapter: false }
  );
  controller.on((e: ProgressionEvent) => events.push(e.type));
  await controller.onChapterEnded(chapter('c1', 'c2'));
  assert.deepEqual(events, ['chapter-ended', 'fetching-next', 'chapter-ready']);
});

test('auto-next: disabled -> next-unavailable', async () => {
  const events: string[] = [];
  const controller = new AutoNextController(
    {
      loadChapter: async () => {
        throw new Error('should not load');
      },
      getSettings: () => defaultSettings,
      labelFor: () => null,
      sleep: async () => {},
    },
    { ...defaultSettings, autoNext: false }
  );
  controller.on((e: ProgressionEvent) => events.push(e.type));
  const { next } = await controller.onChapterEnded(chapter('c1', 'c2'));
  assert.equal(next, null);
  assert.deepEqual(events, ['next-unavailable']);
});

test('auto-next: no next URL -> next-unavailable', async () => {
  const events: string[] = [];
  const controller = new AutoNextController(
    {
      loadChapter: async () => {
        throw new Error('should not load');
      },
      getSettings: () => defaultSettings,
      labelFor: () => null,
      sleep: async () => {},
    },
    defaultSettings
  );
  controller.on((e: ProgressionEvent) => events.push(e.type));
  const { next } = await controller.onChapterEnded(chapter('c1', null));
  assert.equal(next, null);
  assert.deepEqual(events, ['next-unavailable']);
});

test('auto-next: retries once then reports error', async () => {
  const events: string[] = [];
  let calls = 0;
  const controller = new AutoNextController(
    {
      loadChapter: async () => {
        calls += 1;
        throw new Error('boom');
      },
      getSettings: () => defaultSettings,
      labelFor: () => null,
      sleep: async () => {},
    },
    defaultSettings
  );
  controller.on((e: ProgressionEvent) => events.push(e.type));
  const { ok } = await controller.onChapterEnded(chapter('c1', 'c2'));
  assert.equal(ok, false);
  assert.equal(calls, 2, 'one retry');
  assert.deepEqual(events, ['chapter-ended', 'announce', 'fetching-next', 'error']);
});

test('auto-next: consecutive invocations do not overlap', async () => {
  const controller = new AutoNextController(
    {
      loadChapter: async (url) => chapter(url, null),
      getSettings: () => defaultSettings,
      labelFor: () => null,
      sleep: async () => {},
    },
    defaultSettings
  );
  const first = controller.onChapterEnded(chapter('c1', 'c2'));
  const second = await controller.onChapterEnded(chapter('c1', 'c2'));
  assert.equal(second.ok, false, 'second call rejected while busy');
  await first;
});
