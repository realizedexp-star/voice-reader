import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  defaultSettings,
  MemoryCache,
  MemoryStore,
  ReaderEngine,
  resetRobotsCache,
  type SiteContentSignals,
  type ToneAnalyzer,
  type Sentence,
  type EmotionTag,
} from '@voice-reader/core';
import { CountingTTS, FakeHttpClient, readFixture } from './helpers.js';

const RR_URL = 'https://www.royalroad.com/fiction/106438/magical-girl-mechanical-heart/chapter/2075134/1-beautiful-little-weapon';

function makeEngine(
  over: {
    tts?: CountingTTS;
    http?: FakeHttpClient;
    settings?: Partial<typeof defaultSettings>;
    store?: MemoryStore;
  } = {}
) {
  const http = over.http ?? new FakeHttpClient({ [RR_URL]: readFixture('royalroad-chapter.html') });
  http.addRobots('www.royalroad.com');
  const tts = over.tts ?? new CountingTTS();
  const engine = new ReaderEngine({
    http,
    tts: [tts],
    cache: new MemoryCache(),
    store: over.store ?? new MemoryStore(),
    settings: over.settings,
  });
  return { engine, http, tts };
}

test('loads, parses, and annotates a chapter end to end', async () => {
  const { engine, http } = makeEngine();
  const chapter = await engine.loadChapter(RR_URL);

  assert.equal(chapter.storyTitle, 'Magical Girl Mechanical Heart');
  assert.ok(chapter.sentences.length > 30, 'many sentences');
  assert.ok(http.requested.includes('https://www.royalroad.com/robots.txt'), 'robots fetched');
  assert.ok(http.requested.includes(RR_URL), 'chapter fetched');

  // sentence variety: dialogue + questions present
  const kinds = new Set(chapter.sentences.map((s) => s.kind));
  assert.ok(kinds.has('question') || kinds.has('exclamation'));
  assert.ok(chapter.sentences.some((s) => s.dialogue), 'dialogue detected');
  for (const s of chapter.sentences) {
    assert.ok(s.prosody.rate >= 0.5 && s.prosody.rate <= 2, 'rate in range');
    assert.ok(s.prosody.pauseAfterMs > 0, 'pauses computed');
  }
});

test('synthesizes segments through the provider with cache hits', async () => {
  const tts = new CountingTTS();
  const { engine } = makeEngine({ tts });
  await engine.loadChapter(RR_URL);

  const first = await engine.synthesizeSegment(0);
  assert.equal(first.cache, 'miss');
  assert.equal(first.providerId, 'counting');

  const second = await engine.synthesizeSegment(0);
  assert.equal(second.cache, 'hit', 'audio cached');
  assert.equal(tts.synthesizeCalls, 1, 'provider called exactly once');

  const usage = engine.getUsage();
  assert.equal(usage.cacheMisses, 1);
  assert.equal(usage.cacheHits, 1);
  assert.ok(usage.charsSynthesized > 0);
});

test('html is cached: second load does not refetch', async () => {
  const http = new FakeHttpClient({ [RR_URL]: readFixture('royalroad-chapter.html') });
  http.addRobots('www.royalroad.com');
  const { engine } = makeEngine({ http });
  await engine.loadChapter(RR_URL);
  const requestsAfterFirst = http.requested.length;
  await engine.loadChapter(RR_URL);
  assert.equal(http.requested.length, requestsAfterFirst, 'no refetch on cache hit');
});

test('robots disallow is enforced before fetching', async () => {
  resetRobotsCache();
  const http = new FakeHttpClient({ [RR_URL]: readFixture('royalroad-chapter.html') });
  http.addRobots('www.royalroad.com', 'User-agent: *\nDisallow: /fiction/');
  const { engine } = makeEngine({ http });
  await assert.rejects(
    () => engine.loadChapter(RR_URL),
    /robots\.txt/,
    'rejects robots-disallowed chapter'
  );
});

test('403 chapters surface a login-friendly error', async () => {
  resetRobotsCache();
  const http = new FakeHttpClient({});
  http.addRobots('www.royalroad.com');
  http.addRoute(RR_URL, 403, '<html>forbidden</html>');
  const { engine } = makeEngine({ http });
  await assert.rejects(() => engine.loadChapter(RR_URL), /login/);
});

test('position save/load roundtrip per story', async () => {
  const { engine } = makeEngine();
  await engine.loadChapter(RR_URL);
  assert.equal(engine.storyKeyFor(RR_URL), 'royalroad:fiction/106438');
  await engine.savePosition(12, 400);
  const pos = await engine.loadPosition('royalroad:fiction/106438');
  assert.equal(pos?.sentenceIndex, 12);
  assert.equal(pos?.offsetMs, 400);
  assert.equal(pos?.chapterUrl, RR_URL);
});

test('settings persist and affect cache keys', async () => {
  const store = new MemoryStore();
  const tts = new CountingTTS();
  const { engine } = makeEngine({ tts, store, settings: { expressiveness: 0.9 } });
  await engine.loadChapter(RR_URL);
  await engine.synthesizeSegment(0);
  await engine.updateSettings({ expressiveness: 0.4 });
  await engine.synthesizeSegment(0);
  assert.equal(tts.synthesizeCalls, 2, 'different expressiveness -> different cache key');

  const engine2 = new ReaderEngine({
    tts: [new CountingTTS()],
    cache: new MemoryCache(),
    store,
  });
  await engine2.loadPersistedSettings();
  assert.equal(engine2.getSettings().expressiveness, 0.4, 'persisted settings survive restart');
});

test('author-note filter toggles content', async () => {
  const NF_URL = 'https://novelphoenix.com/novel/absolute-regression/chapter-1';
  const http = new FakeHttpClient({ [NF_URL]: readFixture('novelphoenix-chapter.html') });
  http.addRobots('novelphoenix.com');
  const engine = new ReaderEngine({
    http,
    tts: [new CountingTTS()],
    cache: new MemoryCache(),
    store: new MemoryStore(),
  });
  const hidden = await engine.loadChapter(NF_URL);
  assert.equal(hidden.blocks.filter((b) => b.kind === 'authorNote').length, 0, 'notes hidden by default');
  assert.ok(hidden.sentences.length > 0);

  await engine.updateSettings({ filters: { includeAuthorNotes: true, includeComments: false } });
  const shown = await engine.loadChapter(NF_URL, { force: true });
  assert.ok(shown.blocks.filter((b) => b.kind === 'authorNote').length > 0, 'notes shown after toggle');
  assert.ok(shown.sentences.length > hidden.sentences.length, 'more sentences when notes included');
});

test('tone analyzer gated by site content signals', async () => {
  const calls: string[] = [];
  const gated: ToneAnalyzer = {
    id: 'gated',
    analyze: async (sentences: Sentence[]): Promise<(EmotionTag | null)[]> => {
      calls.push('analyze');
      return sentences.map(() => 'sad' as EmotionTag);
    },
    needsUserOptInFor: (signals: SiteContentSignals) => signals.aiTrain === false,
  };

  resetRobotsCache();
  const http = new FakeHttpClient({ [RR_URL]: readFixture('royalroad-chapter.html') });
  http.addRobots('www.royalroad.com', 'User-agent: *\nContent-Signal: search=yes,ai-train=no,use=reference\n');
  const engine2 = new ReaderEngine({
    http,
    tts: [new CountingTTS()],
    cache: new MemoryCache(),
    store: new MemoryStore(),
    toneAnalyzer: gated,
  });
  const ch = await engine2.loadChapter(RR_URL);
  assert.equal(calls.length, 0, 'LLM-gated analyzer skipped by default');
  // fallback is the local heuristic — tags may exist but were computed locally
  assert.ok(ch.sentences.length > 0);

  await engine2.loadChapter(RR_URL, { force: true, allowLLMTone: true });
  assert.equal(calls.length, 1, 'opt-in allows the analyzer');
});

test('next chapter loads via adapter link', async () => {
  const nextUrl = 'https://www.royalroad.com/fiction/106438/magical-girl-mechanical-heart/chapter/2077194/2-self-sustaining-nightmare';
  const http = new FakeHttpClient({
    [RR_URL]: readFixture('royalroad-chapter.html'),
    [nextUrl]: readFixture('royalroad-chapter.html').replace('1-beautiful-little-weapon', '2-self-sustaining-nightmare'),
  });
  http.addRobots('www.royalroad.com');
  const { engine } = makeEngine({ http });
  await engine.loadChapter(RR_URL);
  assert.equal(engine.currentChapterMeta?.nextChapterUrl, nextUrl);
  const next = await engine.next();
  assert.equal(next?.url, nextUrl);
});
