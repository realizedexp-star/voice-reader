import { test } from 'node:test';
import assert from 'node:assert/strict';
import { RoyalRoadAdapter, NovelPhoenixAdapter } from '@voice-reader/core';
import { readFixture } from './helpers.js';

test('royalroad: extracts story info and chapter list from the fiction page', () => {
  const adapter = new RoyalRoadAdapter();
  const storyUrl =
    'https://www.royalroad.com/fiction/106438/magical-girl-mechanical-heart';
  const html = readFixture('royalroad-story.html');

  const story = adapter.extractStory(html, storyUrl);

  assert.equal(story.title, 'Magical Girl Mechanical Heart');
  assert.equal(story.author, 'Thundamoo');
  assert.equal(story.site, 'royalroad');
  assert.ok(story.chapters.length >= 70, 'lists most chapters');
  assert.equal(story.chapters[0]!.number, 1);
  assert.equal(story.chapters[0]!.label, 'Chapter 1');
  assert.match(story.chapters[0]!.url, /\/chapter\/2075134\/1-beautiful-little-weapon$/);
  assert.ok(story.chapters[0]!.title.length > 0, 'has a title');
  // chapter numbers ascend
  for (let i = 1; i < story.chapters.length; i++) {
    assert.ok(
      (story.chapters[i]!.number ?? 0) > (story.chapters[i - 1]!.number ?? 0),
      'chapters sorted ascending'
    );
  }
});

test('royalroad: a chapter URL resolves to the story page', () => {
  const adapter = new RoyalRoadAdapter();
  const chapterUrl =
    'https://www.royalroad.com/fiction/106438/magical-girl-mechanical-heart/chapter/2075134/1-beautiful-little-weapon';
  assert.equal(
    adapter.normalizeStoryUrl(chapterUrl),
    'https://www.royalroad.com/fiction/106438/magical-girl-mechanical-heart'
  );
  assert.ok(adapter.isStoryUrl('https://www.royalroad.com/fiction/106438/x'));
  assert.ok(!adapter.isStoryUrl(chapterUrl));
});

test('novelphoenix: extracts story info, chapters, and pagination from the listing', () => {
  const adapter = new NovelPhoenixAdapter();
  const listingUrl = 'https://novelphoenix.com/novel/absolute-regression/chapters';
  const html = readFixture('novelphoenix-story.html');

  const story = adapter.extractStory(html, listingUrl);

  assert.equal(story.title, 'Absolute Regression');
  assert.equal(story.site, 'novelphoenix');
  assert.equal(story.totalChapters, 825);
  assert.equal(story.page, 1);
  assert.ok(story.hasMore, '825 chapters -> more pages');
  assert.equal(story.nextPageUrl, 'https://novelphoenix.com/novel/absolute-regression/chapters?page=2');
  assert.ok(story.chapters.length >= 100, 'page 1 lists ~100 chapters');
  assert.equal(story.chapters[0]!.number, 1);
  assert.equal(story.chapters[0]!.label, 'Chapter 1');
  assert.match(story.chapters[0]!.url, /\/chapter-1$/);
  assert.ok(story.chapters[0]!.title.includes('Send Me to the Past'));
  // later pages keep numbering
  const page2 = adapter.extractStory(html.replace('?page=1', '?page=2'), 'https://novelphoenix.com/novel/absolute-regression/chapters?page=2', { page: 2 });
  assert.equal(page2.page, 2);
});

test('novelphoenix: chapter and story URLs resolve correctly', () => {
  const adapter = new NovelPhoenixAdapter();
  const chapterUrl = 'https://novelphoenix.com/novel/absolute-regression/chapter-12';
  assert.equal(
    adapter.chapterListUrl(chapterUrl),
    'https://novelphoenix.com/novel/absolute-regression/chapters'
  );
  assert.equal(
    adapter.normalizeStoryUrl(chapterUrl),
    'https://novelphoenix.com/novel/absolute-regression'
  );
  assert.ok(adapter.isChapterUrl(chapterUrl));
  assert.ok(adapter.isStoryUrl('https://novelphoenix.com/novel/absolute-regression'));
});
