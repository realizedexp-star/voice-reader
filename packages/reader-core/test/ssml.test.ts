import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  buildSentenceSSML,
  buildSpeakDocument,
  classifySentence,
  escapeXml,
  type AnnotatedSentence,
} from '@voice-reader/core';

const sentence = (text: string, extra: Partial<AnnotatedSentence> = {}): AnnotatedSentence => ({
  index: 0,
  blockIndex: 0,
  text,
  kind: classifySentence(text),
  dialogue: false,
  emphasis: false,
  emotion: null,
  prosody: { pitch: 0, rate: 1, volume: 100, pauseBeforeMs: 0, pauseAfterMs: 200 },
  ...extra,
});

const azureCtx = {
  capabilities: { emphasis: true, break: true, prosody: true },
  voiceName: 'en-US-AvaMultilingualNeural',
  languageCode: 'en-US',
};

test('escapes XML special characters', () => {
  assert.equal(escapeXml('A & B < C > "D" \'E\''), 'A &amp; B &lt; C &gt; &quot;D&quot; &apos;E&apos;');
});

test('builds a prosody + break sentence', () => {
  const s = buildSentenceSSML(
    sentence('Hello there.', { prosody: { pitch: 2, rate: 1.05, volume: 108, pauseBeforeMs: 0, pauseAfterMs: 250 } }),
    azureCtx
  );
  assert.match(s, /<prosody pitch="\+2%" rate="1\.05" volume="\+8%">/);
  assert.match(s, /<break time="250ms"\/>/);
  assert.match(s, /<s>/);
});

test('emphasis wraps in <emphasis> when supported', () => {
  const s = buildSentenceSSML(sentence('Very dangerous.', { emphasis: true }), azureCtx);
  assert.match(s, /<emphasis level="moderate">/);
});

test('drops unsupported tags per provider capabilities', () => {
  const noEmphasis = buildSentenceSSML(sentence('Very dangerous.', { emphasis: true }), {
    ...azureCtx,
    capabilities: { emphasis: false, break: true, prosody: true },
  });
  assert.doesNotMatch(noEmphasis, /<emphasis/);
  const noProsody = buildSentenceSSML(
    sentence('Plain text.'),
    { capabilities: { emphasis: false, break: false, prosody: false }, voiceName: null, languageCode: 'en-US' }
  );
  assert.equal(noProsody, '<s>Plain text.</s>');
});

test('full document wraps with speak/voice and xml:lang', () => {
  const doc = buildSpeakDocument(
    [sentence('One.'), sentence('Two!', { kind: 'exclamation' })],
    { id: 'en-US-AvaMultilingualNeural', name: 'Ava', languageCode: 'en-US', providerId: 'azure' },
    azureCtx
  );
  assert.match(doc, /^<speak version="1\.0"[^>]*xml:lang="en-US">/);
  assert.match(doc, /<voice name="en-US-AvaMultilingualNeural">/);
  assert.match(doc, /<speak[\s\S]*<\/speak>$/);
  assert.match(doc, /<break time="200ms"\/>/);
});
