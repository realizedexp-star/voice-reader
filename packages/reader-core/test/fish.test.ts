import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  FishAudioProvider,
  parseVoiceList,
  createDefaultRegistry,
  costFor,
  estimateCostUsdForBytes,
  utf8ByteLength,
} from '@voice-reader/core';

const voice = { id: 'voice-123', name: 'Guyzo', languageCode: 'en-US', providerId: 'fish' };

/** Stub global fetch with a single canned response and record the request. */
async function withFetch<T>(
  response: () => Response,
  run: (calls: Array<{ url: string; init: RequestInit }>) => Promise<T>
): Promise<T> {
  const calls: Array<{ url: string; init: RequestInit }> = [];
  const original = globalThis.fetch;
  globalThis.fetch = (async (url: unknown, init: unknown) => {
    calls.push({ url: String(url), init: (init ?? {}) as RequestInit });
    return response();
  }) as unknown as typeof fetch;
  try {
    return await run(calls);
  } finally {
    globalThis.fetch = original;
  }
}

test('parseVoiceList accepts semicolon and newline separated entries', () => {
  assert.deepEqual(parseVoiceList(null), []);
  assert.deepEqual(parseVoiceList('   '), []);
  const out = parseVoiceList('a=Alpha;b\nc=Beta, calm');
  assert.deepEqual(
    out.map((v) => [v.id, v.name]),
    [
      ['a', 'Alpha'],
      ['b', 'b'],
      ['c', 'Beta, calm'],
    ]
  );
  assert.ok(out.every((v) => v.providerId === 'fish'));
});

test('built-in voices are English narration voices and custom ones win by id', () => {
  const builtin = new FishAudioProvider({ apiKey: 'k' }).listVoices();
  assert.ok(builtin.length >= 5, 'ships a usable default voice set');
  assert.ok(builtin.every((v) => v.providerId === 'fish'));
  assert.ok(builtin.every((v) => v.languageCode.startsWith('en')), 'English-only menus');

  const custom = new FishAudioProvider({
    apiKey: 'k',
    voices: 'mine-1=My Voice; 8ec9973300874562962bbcb300f82213=Renamed',
  }).listVoices();
  assert.equal(custom[0]!.id, 'mine-1', 'custom voices come first');
  assert.equal(custom[0]!.name, 'My Voice');
  const renamed = custom.filter((v) => v.id === '8ec9973300874562962bbcb300f82213');
  assert.equal(renamed.length, 1, 'a built-in with the same id is replaced, not duplicated');
  assert.equal(renamed[0]!.name, 'Renamed');
});

test('the default registry exposes the fish provider', () => {
  const registry = createDefaultRegistry();
  assert.ok(registry.has('fish'));
  const provider = registry.get('fish');
  assert.equal(provider.name, 'Fish Audio');
  assert.equal(provider.needsCredentials, true);
  assert.equal(provider.supportsSSML, false, 'Fish Audio does not document SSML');
});

test('synthesize sends the documented request and returns raw MP3 bytes', async () => {
  const payload = new Uint8Array([0xff, 0xfb, 0x90, 0x00, 0x01, 0x02, 0x03]);
  await withFetch(
    () => new Response(payload, { status: 200, headers: { 'content-type': 'audio/mpeg' } }),
    async (calls) => {
      const provider = new FishAudioProvider({ apiKey: 'test-key', model: 's2.1-pro' });
      const res = await provider.synthesize({
        ssml: '<speak>Hi there.</speak>',
        text: 'Hi there.',
        voice,
        providerId: 'fish',
      });

      assert.equal(calls.length, 1);
      assert.equal(calls[0]!.url, 'https://api.fish.audio/v1/tts');
      const init = calls[0]!.init;
      assert.equal(init.method, 'POST');
      const headers = init.headers as Record<string, string>;
      assert.equal(headers.Authorization, 'Bearer test-key');
      assert.equal(headers.model, 's2.1-pro', 'the model travels as a request header');

      const body = JSON.parse(String(init.body)) as Record<string, unknown>;
      assert.equal(body.text, 'Hi there.', 'plain text is sent, not SSML');
      assert.equal(body.reference_id, voice.id, 'the voice id is the reference_id');
      assert.equal(body.format, 'mp3');

      assert.equal(res.providerId, 'fish');
      assert.equal(res.audio.contentType, 'audio/mpeg');
      assert.equal(res.audio.bytes.length, payload.length, 'raw audio bytes, not JSON');
    }
  );
});

test('a JSON error body is surfaced as a readable message', async () => {
  await withFetch(
    () =>
      new Response(JSON.stringify({ message: 'Invalid API key' }), {
        status: 401,
        headers: { 'content-type': 'application/json' },
      }),
    async () => {
      const provider = new FishAudioProvider({ apiKey: 'bad' });
      await assert.rejects(
        () => provider.synthesize({ ssml: '', text: 'Hi.', voice, providerId: 'fish' }),
        /Fish Audio error 401: Invalid API key/
      );
    }
  );
});

test('an empty audio response is reported instead of returning silent audio', async () => {
  await withFetch(
    () => new Response(new Uint8Array(0), { status: 200 }),
    async () => {
      const provider = new FishAudioProvider({ apiKey: 'k' });
      await assert.rejects(
        () => provider.synthesize({ ssml: '', text: 'Hi.', voice, providerId: 'fish' }),
        /empty audio/
      );
    }
  );
});

test('missing credentials fail clearly without any network call', async () => {
  const provider = new FishAudioProvider({ apiKey: '' });
  assert.equal(provider.isAvailable(), false);
  await assert.rejects(
    () => provider.synthesize({ ssml: '', text: 'Hi.', voice, providerId: 'fish' }),
    /FISH_AUDIO_API_KEY/
  );
});

test('cost is estimated per UTF-8 byte, not per character', () => {
  assert.equal(estimateCostUsdForBytes('fish', 1_000_000), 15);
  assert.equal(utf8ByteLength('abc'), 3);
  assert.equal(utf8ByteLength('é'), 2, 'multibyte characters cost more than one byte');
  assert.equal(utf8ByteLength('日本'), 6);
  assert.match(costFor('fish').note, /UTF-8 bytes/);
});
