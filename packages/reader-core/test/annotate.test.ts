import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  classifySentence,
  computeProsody,
  defaultSettings,
  heuristicEmotion,
  inferSpeakerId,
  processChapter,
  type ProsodyState,
  type Sentence,
} from '@voice-reader/core';

const sent = (text: string, extra: Partial<Sentence> = {}): Sentence => ({
  index: 0,
  blockIndex: 0,
  text,
  kind: classifySentence(text),
  dialogue: false,
  emphasis: false,
  emotion: null,
  ...extra,
});

const state = (): ProsodyState => ({ dialogueToggle: false });

test('classifies sentence types', () => {
  assert.equal(classifySentence('Is it true?'), 'question');
  assert.equal(classifySentence('Run!'), 'exclamation');
  assert.equal(classifySentence('Maybe...'), 'trailing');
  assert.equal(classifySentence('It is true.'), 'statement');
});

test('questions get a pitch rise, exclamations volume, trailing slows down', () => {
  const settings = defaultSettings;
  const q = computeProsody(sent('Is it true?'), settings, state());
  assert.ok(q.pitch > 0, `question pitch > 0 (${q.pitch})`);
  const e = computeProsody(sent('Run!'), settings, state());
  assert.ok(e.volume > 100, `exclamation volume > 100 (${e.volume})`);
  const t = computeProsody(sent('Maybe...'), settings, state());
  assert.ok(t.rate < 1, `trailing rate < 1 (${t.rate})`);
  assert.ok(t.pauseAfterMs > 300, `trailing pause long (${t.pauseAfterMs})`);
});

test('expressiveness scales prosody contrast', () => {
  const loud = { ...defaultSettings, expressiveness: 1 };
  const flat = { ...defaultSettings, expressiveness: 0 };
  const a = computeProsody(sent('Run!'), loud, state());
  const b = computeProsody(sent('Run!'), flat, state());
  assert.ok(a.pitch > b.pitch, 'expressiveness increases pitch contrast');
  assert.ok(a.volume >= b.volume, 'expressiveness increases volume contrast');
});

test('dialogue attribution is stable when a speaker is named', () => {
  assert.equal(inferSpeakerId('"Hello," said Alice.', true), 'alice');
  assert.equal(inferSpeakerId('Alice asked, "Why?"', true), 'alice');
  assert.equal(inferSpeakerId('"Hello there."', true, 'dialogue-unknown'), 'dialogue-unknown');
});

test('speaker identity keeps exact names distinct and ignores first-person pronouns', () => {
  assert.equal(inferSpeakerId('"Go," said George.', true), 'george');
  assert.equal(inferSpeakerId('"Go," said Georges.', true), 'georges');
  assert.equal(inferSpeakerId('"I said nothing."', true, 'george'), null);
});

test('unattributed dialogue keeps one stable pitch tint', () => {
  const settings = defaultSettings;
  const st = state();
  const d1 = computeProsody(sent('"Hello."', { dialogue: true }), settings, st);
  const d2 = computeProsody(sent('"Hi."', { dialogue: true }), settings, st);
  const d3 = computeProsody(sent('"Hey."', { dialogue: true }), settings, st);
  assert.ok(d1.pitch !== 0, 'dialogue gets a pitch shift');
  assert.equal(d1.pitch, d2.pitch, 'unattributed dialogue does not randomly switch');
  assert.equal(d2.pitch, d3.pitch, 'unattributed dialogue remains stable');
});

test('adaptive reading changes pacing by sentence shape without changing voice identity', () => {
  const adaptive = { ...defaultSettings, adaptiveReading: true, adaptiveIntensity: 1 };
  const fixed = { ...defaultSettings, adaptiveReading: false, adaptiveIntensity: 0 };
  const longText = 'This is a deliberately long sentence with enough words to invite a calmer adaptive reading pace for the listener while the narrator gives each idea room to breathe.';
  const short = computeProsody(sent('Wait.'), adaptive, state());
  const fixedShort = computeProsody(sent('Wait.'), fixed, state());
  const long = computeProsody(sent(longText), adaptive, state());
  const fixedLong = computeProsody(sent(longText), fixed, state());
  assert.ok(short.rate > fixedShort.rate, 'short lines receive a small natural lift');
  assert.ok(long.rate < fixedLong.rate, 'long lines receive a small natural slowdown');
  assert.equal(short.pitch, fixedShort.pitch, 'adaptive pacing does not alter voice pitch assignment');
});

test('baseRate multiplies into rate', () => {
  const slow = { ...defaultSettings, baseRate: 0.75 };
  const normal = defaultSettings;
  const a = computeProsody(sent('Hello there.'), slow, state());
  const b = computeProsody(sent('Hello there.'), normal, state());
  assert.equal(a.rate, b.rate * 0.75);
});

test('paragraph boundaries keep unattributed dialogue tint stable', () => {
  const settings = defaultSettings;
  const st: ProsodyState = { dialogueToggle: false };
  const p1 = computeProsody(sent('"A."', { dialogue: true }), settings, st);
  st.dialogueToggle = false; // new paragraph
  const p2 = computeProsody(sent('"B."', { dialogue: true }), settings, st);
  assert.equal(p1.pitch, p2.pitch, 'same speaker position after paragraph reset');
});

test('emotion heuristic finds known tones', () => {
  assert.equal(heuristicEmotion('Her heart pounded with fear.'), 'tense');
  assert.equal(heuristicEmotion('He laughed and smiled at the warmth.'), 'joyful');
  assert.equal(heuristicEmotion('Tears streamed down her face as she sobbed.'), 'sad');
  assert.equal(heuristicEmotion('The dishwasher hummed quietly.'), null);
});

test('sad emotion slows and lowers prosody', () => {
  const settings = defaultSettings;
  const sad = computeProsody(sent('Tears fell.', { emotion: 'sad' }), settings, state());
  const plain = computeProsody(sent('Tears fell.'), settings, state());
  assert.ok(sad.rate < plain.rate);
  assert.ok(sad.pitch < plain.pitch);
});

test('emphasis boosts volume', () => {
  const settings = defaultSettings;
  const em = computeProsody(sent('Very dangerous.', { emphasis: true }), settings, state());
  const plain = computeProsody(sent('Very dangerous.'), settings, state());
  assert.ok(em.volume > plain.volume);
});
