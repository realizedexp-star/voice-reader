import { test } from 'node:test';
import assert from 'node:assert/strict';
import { NovelPhoenixAdapter, RoyalRoadAdapter } from '@voice-reader/core';
import { readFixture } from './helpers.js';

const RR_URL = 'https://www.royalroad.com/fiction/106438/magical-girl-mechanical-heart/chapter/2075134/1-beautiful-little-weapon';
const NF_URL = 'https://novelphoenix.com/novel/absolute-regression/chapter-1';

test('royalroad: extracts metadata and content, drops ads', () => {
  const adapter = new RoyalRoadAdapter();
  const html = readFixture('royalroad-chapter.html');
  const chapter = adapter.extractChapter(html, RR_URL);

  assert.equal(chapter.site, 'royalroad');
  assert.equal(chapter.title, '1. Beautiful Little Weapon');
  assert.equal(chapter.storyTitle, 'Magical Girl Mechanical Heart');
  assert.equal(
    chapter.nextChapterUrl,
    'https://www.royalroad.com/fiction/106438/magical-girl-mechanical-heart/chapter/2077194/2-self-sustaining-nightmare'
  );
  assert.ok(chapter.blocks.length > 20, 'many content blocks');

  const texts = chapter.blocks.map((b) => b.text);
  assert.ok(texts.some((t) => t.includes('Remarkably good')), 'first paragraph present');
  assert.ok(!texts.some((t) => t.toLowerCase().includes('advertisement')), 'ads removed');
  assert.ok(!texts.some((t) => t.toLowerCase().includes('patreon')), 'patreon rows removed');
  assert.ok(texts.some((t) => t.includes('gay way')), 'nbsp decoded to spaces');
  assert.ok(chapter.blocks.some((b) => b.emphasis), 'emphasis preserved from <em>');
  assert.ok(!texts.some((t) => /<[a-z]/.test(t)), 'no stray tags in text');
  assert.ok(chapter.blocks.filter((b) => b.kind === 'heading').length === 0, 'nav/donation headings dropped');
});

test('royalroad: URL handling', () => {
  const adapter = new RoyalRoadAdapter();
  assert.ok(adapter.canHandle('https://www.royalroad.com/fiction/1/x/chapter/2/y'));
  assert.ok(adapter.canHandle('https://royalroad.com/fiction/1/x'));
  assert.ok(!adapter.canHandle('https://example.com/'));
  assert.ok(adapter.isChapterUrl('https://www.royalroad.com/fiction/1/x/chapter/2/y'));
  assert.ok(!adapter.isChapterUrl('https://www.royalroad.com/fiction/1/x'));
  assert.equal(
    adapter.normalizeChapterUrl(RR_URL + '?x=1#frag'),
    'https://www.royalroad.com/fiction/106438/magical-girl-mechanical-heart/chapter/2075134/1-beautiful-little-weapon'
  );
  assert.equal(adapter.chapterLabel(RR_URL), 'Chapter 1');
});

test('novelphoenix: extracts metadata and content, classifies translator notes', () => {
  const adapter = new NovelPhoenixAdapter();
  const html = readFixture('novelphoenix-chapter.html');
  const chapter = adapter.extractChapter(html, NF_URL);

  assert.equal(chapter.site, 'novelphoenix');
  assert.equal(chapter.title, 'Chapter 1 : Send Me to the Past');
  assert.equal(chapter.storyTitle, 'Absolute Regression');
  assert.equal(chapter.nextChapterUrl, 'https://novelphoenix.com/novel/absolute-regression/chapter-2');

  const texts = chapter.blocks.map((b) => b.text);
  assert.ok(texts.some((t) => t.includes('Spirit Master Seo Gong')), 'first paragraph present');
  assert.ok(!texts.some((t) => t.includes('Restore scroll position')), 'widget removed');
  const notes = chapter.blocks.filter((b) => b.kind === 'authorNote');
  assert.ok(notes.length > 0, 'translator notes classified');
  assert.ok(notes.some((n) => n.text.includes('Translator: FenrirTL')));
  // curly quotes decoded
  assert.ok(texts.some((t) => t.includes('\u201cHave we met before?\u201d')));
});

test('novelphoenix: next chapter via rel=next and numeric fallback', () => {
  const adapter = new NovelPhoenixAdapter();
  const html = readFixture('novelphoenix-chapter.html');
  assert.equal(
    adapter.extractNextChapterUrl(html, NF_URL),
    'https://novelphoenix.com/novel/absolute-regression/chapter-2'
  );
  // last chapter: no next
  const noNext = html.replace('rel="next"', 'rel="prev"').replace('/chapter-2', '/chapter-999');
  assert.equal(
    adapter.extractNextChapterUrl(noNext, NF_URL),
    'https://novelphoenix.com/novel/absolute-regression/chapter-999'
  );
});
