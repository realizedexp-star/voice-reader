import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { VoiceReaderServer } from '../dist/index.js';

const FIXTURES = fileURLToPath(new URL('../../packages/reader-core/test/fixtures/', import.meta.url));

const RR_CHAPTER =
  'https://www.royalroad.com/fiction/106438/magical-girl-mechanical-heart/chapter/2075134/1-beautiful-little-weapon';
const RR_STORY = 'https://www.royalroad.com/fiction/106438/magical-girl-mechanical-heart';

/** Minimal fake HttpClient for offline tests. */
class FakeHttp {
  requested = [];
  routes = [];
  add(url, body) {
    this.routes.push({ url, body });
  }
  async fetch(opts) {
    this.requested.push(opts.url);
    const route = this.routes.find((r) => r.url === opts.url);
    if (!route) return { status: 404, headers: new Headers(), text: 'missing', arrayBuffer: new ArrayBuffer(0) };
    return {
      status: 200,
      headers: new Headers({ 'content-type': 'text/html; charset=utf-8' }),
      text: route.body,
      arrayBuffer: new TextEncoder().encode(route.body).buffer,
    };
  }
}

let server, http, port, base, fakeHttp, dataDir;

before(async () => {
  dataDir = join(tmpdir(), `vr-server-test-${Date.now()}`);
  fakeHttp = new FakeHttp();
  fakeHttp.add('https://www.royalroad.com/robots.txt', 'User-agent: *\nDisallow:\n');
  fakeHttp.add(RR_CHAPTER, readFileSync(join(FIXTURES, 'royalroad-chapter.html'), 'utf8'));
  fakeHttp.add(RR_STORY, readFileSync(join(FIXTURES, 'royalroad-story.html'), 'utf8'));

  server = new VoiceReaderServer({ dataDir, httpClient: fakeHttp, logger: () => {} });
  http = createServer(server.handle);
  await new Promise((r) => http.listen(0, r));
  port = http.address().port;
  base = `http://127.0.0.1:${port}`;
});

after(async () => {
  await new Promise((r) => http.close(r));
  try {
    rmSync(dataDir, { recursive: true, force: true });
  } catch { /* ignore */ }
});

async function call(path, { method = 'GET', body, token } = {}) {
  const headers = {};
  if (body !== undefined) headers['content-type'] = 'application/json';
  if (token) headers['authorization'] = `Bearer ${token}`;
  const res = await fetch(base + path, {
    method,
    headers,
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const ct = res.headers.get('content-type') || '';
  const data = ct.includes('application/json') ? await res.json() : await res.arrayBuffer();
  return { status: res.status, data, headers: res.headers };
}

test('register → login → me roundtrip with bad-password rejection', async () => {
  const reg = await call('/api/auth/register', { method: 'POST', body: { username: 'readerfan', password: 'hunter22' } });
  assert.equal(reg.status, 201);
  assert.ok(reg.data.token, 'session token issued');

  // duplicate registration rejected
  const dup = await call('/api/auth/register', { method: 'POST', body: { username: 'readerfan', password: 'hunter22' } });
  assert.equal(dup.status, 409);
  assert.equal(dup.data.error.code, 'username_taken');

  // wrong password rejected
  const bad = await call('/api/auth/login', { method: 'POST', body: { username: 'readerfan', password: 'wrong' } });
  assert.equal(bad.status, 401);

  const login = await call('/api/auth/login', { method: 'POST', body: { username: 'readerfan', password: 'hunter22' } });
  assert.equal(login.status, 200);

  const me = await call('/api/auth/me', { token: login.data.token });
  assert.equal(me.status, 200);
  assert.equal(me.data.user.username, 'readerfan');

  // Browser clients can use the HttpOnly session cookie without depending on
  // localStorage or a JavaScript-readable token.
  const cookie = login.headers.get('set-cookie');
  assert.ok(cookie, 'login sets a durable HttpOnly session cookie');
  const cookieMe = await fetch(base + '/api/auth/me', { headers: { cookie } });
  assert.equal(cookieMe.status, 200);
  assert.equal((await cookieMe.json()).user.username, 'readerfan');

  // A fresh server instance must still see accounts created by the previous
  // instance; this protects against losing the account between deploys/restarts.
  const restarted = new VoiceReaderServer({ dataDir, httpClient: fakeHttp, logger: () => {} });
  const restartedHttp = createServer(restarted.handle);
  await new Promise((r) => restartedHttp.listen(0, r));
  const restartedBase = `http://127.0.0.1:${restartedHttp.address().port}`;
  const restartedLogin = await fetch(restartedBase + '/api/auth/login', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ username: 'readerfan', password: 'hunter22' }),
  });
  assert.equal(restartedLogin.status, 200, 'account survives a server restart');
  await new Promise((r) => restartedHttp.close(r));

  // logout invalidates the token
  await call('/api/auth/logout', { method: 'POST', token: login.data.token });
  const meAfter = await call('/api/auth/me', { token: login.data.token });
  assert.equal(meAfter.data.user, null);
});

test('weak passwords and bad usernames are rejected with friendly errors', async () => {
  const weak = await call('/api/auth/register', { method: 'POST', body: { username: 'okname', password: '123' } });
  assert.equal(weak.status, 400);
  assert.match(weak.data.error.message, /6 characters/);
  const badName = await call('/api/auth/register', { method: 'POST', body: { username: 'a b!', password: 'hunter22' } });
  assert.equal(badName.status, 400);
  assert.match(badName.data.error.message, /3-24 characters/);
});

test('voices endpoint lists mock + cloud + browser-speech', async () => {
  const { status, data } = await call('/api/voices');
  assert.equal(status, 200);
  const ids = data.providers.map((p) => p.id);
  assert.ok(ids.includes('mock'));
  assert.ok(ids.includes('browser-speech'));
  const mock = data.providers.find((p) => p.id === 'mock');
  assert.ok(mock.voices.length > 0, 'mock lists voices');
  assert.equal(mock.available, true);
  assert.equal(mock.status, 'local');
  const cloud = data.providers.find((p) => p.id === 'azure');
  assert.equal(cloud.status, 'needs_credentials');
  assert.match(cloud.credentialHint, /AZURE_SPEECH_KEY/);
});

test('voices endpoint exposes Fish Audio with its credential hint and voices', async () => {
  const { status, data } = await call('/api/voices');
  assert.equal(status, 200);
  const fish = data.providers.find((p) => p.id === 'fish');
  assert.ok(fish, 'fish provider is exposed to the player');
  assert.equal(fish.name, 'Fish Audio');
  assert.equal(fish.needsCredentials, true);
  assert.match(fish.credentialHint, /FISH_AUDIO_API_KEY/);
  // Availability depends on whether FISH_AUDIO_API_KEY is set in this
  // environment, so assert the contract rather than a local key state.
  assert.ok(['configured', 'needs_credentials'].includes(fish.status));
  assert.ok(fish.voices.length >= 1, 'built-in narration voices are listed');
  assert.ok(
    fish.voices.every((v) => /^en/i.test(v.languageCode)),
    'voice menus stay English-only'
  );
});

test('provider verification endpoint exercises the offline mock voice', async () => {
  const res = await call('/api/voices/verify', {
    method: 'POST',
    body: { providerId: 'mock', voiceId: 'mock-tone', text: 'A quick readiness check.' },
  });
  assert.equal(res.status, 200);
  assert.equal(res.data.ok, true);
  assert.equal(res.data.providerId, 'mock');
  assert.match(res.data.contentType, /audio\/wav/);
  assert.ok(res.data.audioBytes > 1000);
});

test('stateless synthesis accepts an annotated sentence payload', async () => {
  const sentence = {
    index: 0,
    blockIndex: 0,
    text: 'A bright morning began.',
    kind: 'statement',
    dialogue: false,
    emphasis: false,
    emotion: null,
    prosody: { pitch: 0, rate: 1, volume: 100, pauseBeforeMs: 0, pauseAfterMs: 0 },
  };
  const res = await fetch(base + '/api/synthesize', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ sentence, chapterUrl: RR_CHAPTER, chapterHash: 'test', settings: { ttsProviderId: 'mock', voice: { id: 'mock-tone', name: 'Mock', languageCode: 'en-US' } } }),
  });
  assert.equal(res.status, 200);
  assert.match(res.headers.get('content-type'), /audio\/wav/);
});

test('mock voice preview returns playable WAV audio', async () => {
  const res = await fetch(base + '/api/voices/preview', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ providerId: 'mock', voiceId: 'mock-tone' }),
  });
  assert.equal(res.status, 200);
  assert.match(res.headers.get('content-type'), /audio\/wav/);
  const bytes = new Uint8Array(await res.arrayBuffer());
  assert.ok(bytes.length > 1000, 'audio bytes present');
  const header = new TextDecoder().decode(bytes.slice(0, 4));
  assert.equal(header, 'RIFF', 'valid WAV header');
});

test('story endpoint returns the chapter picker list', async () => {
  const { status, data } = await call('/api/story?url=' + encodeURIComponent(RR_STORY));
  assert.equal(status, 200);
  assert.equal(data.title, 'Magical Girl Mechanical Heart');
  assert.equal(data.site, 'royalroad');
  assert.ok(data.chapters.length >= 70);
  assert.equal(data.chapters[0].number, 1);
});

test('story endpoint accepts a chapter URL and resolves the story', async () => {
  const { status, data } = await call('/api/story?url=' + encodeURIComponent(RR_CHAPTER));
  assert.equal(status, 200);
  assert.ok(data.chapters.length >= 70, 'resolved chapter URL to story list');
});

test('chapter endpoint returns an annotated chapter', async () => {
  const { status, data } = await call('/api/chapter', {
    method: 'POST',
    body: { url: RR_CHAPTER, settings: {} },
  });
  assert.equal(status, 200);
  const ch = data.chapter;
  assert.equal(ch.storyTitle, 'Magical Girl Mechanical Heart');
  assert.ok(ch.sentences.length > 30);
  assert.ok(ch.sentences.every((s) => typeof s.prosody.pauseAfterMs === 'number'));
  assert.ok(ch.nextChapterUrl.includes('chapter/2077194'), 'next chapter resolved');
});

test('chapter endpoint surfaces login-required chapters with a clear error', async () => {
  // A separate server whose fake HTTP returns 403 for the chapter page.
  const http403 = new FakeHttp();
  http403.add('https://novelphoenix.com/robots.txt', 'User-agent: *\nDisallow:\n');
  const nf = 'https://novelphoenix.com/novel/absolute-regression/chapter-1';
  http403.routes.push({ url: nf, status: 403 });
  const srv2 = new VoiceReaderServer({
    dataDir: join(tmpdir(), `vr2-${Date.now()}`),
    httpClient: {
      async fetch(opts) {
        const route = http403.routes.find((r) => r.url === opts.url);
        if (route) return { status: route.status, headers: new Headers(), text: 'forbidden', arrayBuffer: new ArrayBuffer(0) };
        return { status: 404, headers: new Headers(), text: 'missing', arrayBuffer: new ArrayBuffer(0) };
      },
    },
    logger: () => {},
  });
  const http = createServer(srv2.handle);
  await new Promise((r) => http.listen(0, r));
  const b2 = `http://127.0.0.1:${http.address().port}`;
  const res = await fetch(b2 + '/api/chapter', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ url: nf, settings: {} }),
  });
  const data = await res.json();
  assert.equal(res.status, 401);
  assert.equal(data.error.code, 'login_required');
  assert.match(data.error.message, /login/);
  http.close();
});

test('per-user settings and positions roundtrip', async () => {
  const reg = await call('/api/auth/register', { method: 'POST', body: { username: 'storager', password: 'hunter22' } });
  const token = reg.data.token;

  const put = await call('/api/settings', {
    method: 'PUT',
    token,
    body: { settings: { baseRate: 1.3, expressiveness: 0.4, filters: { includeAuthorNotes: true, includeComments: false } } },
  });
  assert.equal(put.status, 200);
  assert.equal(put.data.settings.baseRate, 1.3);

  const get = await call('/api/settings', { token });
  assert.equal(get.data.settings.baseRate, 1.3);
  assert.equal(get.data.settings.filters.includeAuthorNotes, true);

  const pos = { storyKey: 'royalroad:fiction/106438', chapterUrl: RR_CHAPTER, sentenceIndex: 12, offsetMs: 0, updatedAt: new Date().toISOString() };
  await call('/api/position', { method: 'PUT', token, body: { storyKey: pos.storyKey, position: pos } });
  const list = await call('/api/positions', { token });
  assert.ok(list.data.positions['royalroad:fiction/106438']);
  assert.equal(list.data.positions['royalroad:fiction/106438'].sentenceIndex, 12);
});

test('anonymous guest usage works for reading', async () => {
  const { status, data } = await call('/api/chapter', { method: 'POST', body: { url: RR_CHAPTER, settings: {} } });
  assert.equal(status, 200);
  assert.ok(data.chapter.sentences.length > 0);
});

test('static web player is served at /', async () => {
  const res = await fetch(base + '/');
  assert.equal(res.status, 200);
  const html = await res.text();
  assert.match(html, /Voice Reader/);
  const app = await fetch(base + '/app.js');
  assert.equal(app.status, 200);
  assert.match(app.headers.get('content-type'), /javascript/);
});

test('unknown API routes return structured 404s', async () => {
  const { status, data } = await call('/api/nope');
  assert.equal(status, 404);
  assert.ok(data.error.code);
});
