import { test } from 'node:test';
import assert from 'node:assert/strict';
import { MockTTSProvider, synthesizeMockWav, type MockSentenceParams } from '@voice-reader/core';

const params = (over: Partial<MockSentenceParams> = {}): MockSentenceParams => ({
  text: 'Hello there, how are you today?',
  pitch: 0,
  rate: 1,
  volume: 100,
  kind: 'statement',
  emphasis: false,
  emotion: null,
  dialogue: false,
  ...over,
});

test('produces a valid WAV header', () => {
  const wav = synthesizeMockWav(params());
  const view = new DataView(wav.buffer);
  assert.equal(String.fromCharCode(...wav.slice(0, 4)), 'RIFF');
  assert.equal(String.fromCharCode(...wav.slice(8, 12)), 'WAVE');
  assert.equal(String.fromCharCode(...wav.slice(36, 40)), 'data');
  assert.equal(view.getUint16(22, true), 1, 'mono');
  assert.equal(view.getUint16(20, true), 1, 'PCM');
  assert.ok(wav.length > 44, 'has samples');
});

test('duration scales with words and rate', () => {
  const short = synthesizeMockWav(params({ text: 'Hi.', rate: 2 }));
  const long = synthesizeMockWav(params({ text: 'This is a much longer sentence with many more words inside it.', rate: 0.6 }));
  assert.ok(long.length > short.length, 'longer text at slower rate -> longer audio');
});

test('question vs statement differ in waveform', () => {
  const q = synthesizeMockWav(params({ kind: 'question', pitch: 2 }));
  const s = synthesizeMockWav(params({ kind: 'statement', pitch: 0 }));
  assert.notDeepEqual([...q.slice(44, 200)], [...s.slice(44, 200)], 'contours differ');
});

test('provider synthesizes with zero cost', async () => {
  const p = new MockTTSProvider();
  assert.ok(p.isAvailable());
  const res = await p.synthesize({
    ssml: '',
    text: 'Hello.',
    voice: { id: 'mock-tone', name: 'tone', languageCode: 'en-US', providerId: 'mock' },
    providerId: 'mock',
    options: { prosody: { pitch: 0, rate: 1, volume: 100 }, kind: 'statement' },
  });
  assert.equal(res.cost.usd, 0);
  assert.equal(res.audio.contentType, 'audio/wav');
  assert.ok(res.durationMs > 400);
});
