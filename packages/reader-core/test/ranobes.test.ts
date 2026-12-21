import { test } from 'node:test';
import assert from 'node:assert/strict';
import { RanobesAdapter, isBrowserChallenge } from '@voice-reader/core';
import { readFixture } from './helpers.js';

const STORY_URL = 'https://ranobes.net/novels/1205249-shadow-slave-v741610.html';
const LIST_URL = 'https://ranobes.net/chapters/1205249/';
const CHAPTER_URL = 'https://ranobes.net/shadow-slave-v741610-1205249/2168439.html';

test('ranobes: chapter list from the chapters-data JSON script', () => {
  const adapter = new RanobesAdapter();
  const html = readFixture('ranobes-chapters-data.html');
  const story = adapter.extractStory(html, 'https://ranobes.net/novels/1207277-tearing-up-my-cannon-fodder-script.html');

  assert.equal(story.site, 'ranobes');
  assert.equal(story.title, 'Tearing Up My Cannon Fodder Script');
  assert.equal(story.url, 'https://ranobes.net/chapters/1207277/');
  assert.equal(story.totalChapters, 724);
  assert.equal(story.hasMore, false, 'later listing pages are robots-disallowed');
  assert.equal(story.nextPageUrl, null);
  // Only the newest chapters are listed; the first entry redirects to chapter 1.
  assert.deepEqual(story.chapters.map((c) => c.number), [1, 699, 700, 701]);
  assert.equal(story.chapters[0]!.url, 'https://ranobes.net/chapters/1207277/first');
  assert.equal(story.chapters[0]!.label, 'Start from Chapter 1');
  assert.equal(story.chapters[1]!.url, 'https://ranobes.net/tearing-up-my-cannon-fodder-script-1207277/3456847.html');
});

test('ranobes: chapter list from the older window.__DATA__ object', () => {
  const adapter = new RanobesAdapter();
  const html = readFixture('ranobes-story.html');
  const story = adapter.extractStory(html, STORY_URL);

  assert.equal(story.title, 'Shadow Slave');
  assert.equal(story.url, LIST_URL);
  assert.deepEqual(story.chapters.map((c) => c.number), [1, 2, 3], 'oldest first');
  assert.equal(story.chapters[0]!.url, 'https://ranobes.net/shadow-slave-v741610-1205249/1806169.html');
  assert.equal(story.chapters[0]!.label, 'Chapter 1');
  assert.equal(story.chapters[0]!.title, 'Chapter 1: Nightmare Begins');
  assert.equal(story.hasMore, false);
  assert.equal(story.nextPageUrl, null);
});

test('ranobes: chapter list falls back to the anchors on the page', () => {
  const adapter = new RanobesAdapter();
  const html = readFixture('ranobes-story.html').replace(/<script>[\s\S]*?<\/script>/, '');
  const story = adapter.extractStory(html, LIST_URL);
  assert.deepEqual(story.chapters.map((c) => c.number), [1, 2, 3]);
  assert.equal(story.hasMore, false);
});

test('ranobes: URL handling', () => {
  const adapter = new RanobesAdapter();
  assert.ok(adapter.canHandle(STORY_URL));
  assert.ok(adapter.canHandle(CHAPTER_URL));
  assert.ok(!adapter.canHandle('https://example.com/'));
  assert.ok(adapter.isStoryUrl(STORY_URL));
  assert.ok(adapter.isStoryUrl(LIST_URL));
  assert.ok(adapter.isChapterUrl(CHAPTER_URL));
  assert.ok(adapter.isChapterUrl(CHAPTER_URL.replace('.html', ',2.html')));
  assert.ok(!adapter.isChapterUrl(LIST_URL));
  assert.equal(adapter.chapterListUrl(CHAPTER_URL), LIST_URL);
  assert.equal(adapter.chapterListUrl('https://ranobes.net/chapters/1205249/first'), LIST_URL);
  assert.equal(adapter.chapterListUrl('https://ranobes.net/chapters/1205249/page/2/'), LIST_URL);
  assert.equal(adapter.normalizeChapterUrl(CHAPTER_URL + '?x=1#frag'), CHAPTER_URL);
  assert.equal(adapter.storyKey(CHAPTER_URL), 'ranobes:1205249');
  assert.equal(adapter.storyKey(LIST_URL), 'ranobes:1205249');
  assert.equal(adapter.storyKey('https://ranobes.net/chapters/1205249/first'), 'ranobes:1205249');
});

test('ranobes: extracts chapter title, body and next link', () => {
  const adapter = new RanobesAdapter();
  const html = readFixture('ranobes-chapter.html');
  const chapter = adapter.extractChapter(html, CHAPTER_URL);

  assert.equal(chapter.site, 'ranobes');
  assert.equal(chapter.title, 'Chapter 929: Swarm');
  assert.equal(chapter.storyTitle, 'Shadow Slave');
  assert.equal(chapter.nextChapterUrl, 'https://ranobes.net/shadow-slave-v741610-1205249/2168440.html');
  const texts = chapter.blocks.map((b) => b.text);
  assert.ok(texts.some((t) => t.includes('Devouring Cloud')));
  assert.ok(texts.some((t) => t.includes('\u201cSomeone better blow up that entrance, fast...\u201d')));
  assert.ok(chapter.blocks.some((b) => b.kind === 'authorNote'));
});

test('ranobes: a "Next" link to page 2 of the same chapter is not the next chapter', () => {
  const adapter = new RanobesAdapter();
  const html = readFixture('ranobes-chapter.html').replace(/2168440\.html/g, '2168439,2.html');
  assert.equal(adapter.extractNextChapterUrl(html, CHAPTER_URL), null);
});

test('browser challenge detection', () => {
  const challenge = '<html><head><title>Just a moment...</title></head><body>Checking</body></html>';
  assert.ok(isBrowserChallenge(403, challenge));
  assert.ok(isBrowserChallenge(503, challenge));
  assert.ok(isBrowserChallenge(403, '<html></html>', new Headers({ 'cf-mitigated': 'challenge' })));
  assert.ok(!isBrowserChallenge(200, '<title>Shadow Slave</title>'));
  assert.ok(!isBrowserChallenge(404, 'Not found'));
});
