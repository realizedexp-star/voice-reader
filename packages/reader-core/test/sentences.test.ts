import { test } from 'node:test';
import assert from 'node:assert/strict';
import { splitSentences } from '@voice-reader/core';

const split = (t: string) => splitSentences(t).sentences;

test('splits simple sentences', () => {
  assert.deepEqual(split('Hello world. How are you? I am fine!'), [
    'Hello world.',
    'How are you?',
    'I am fine!',
  ]);
});

test('keeps abbreviations together', () => {
  assert.deepEqual(split('Dr. Smith arrived. It was late.'), [
    'Dr. Smith arrived.',
    'It was late.',
  ]);
  assert.deepEqual(split('He works for e.g. Google. Right?'), [
    'He works for e.g. Google.',
    'Right?',
  ]);
  assert.deepEqual(split('They met at 3.14 in the lab. It was odd.'), [
    'They met at 3.14 in the lab.',
    'It was odd.',
  ]);
});

test('ellipsis inside open dialogue continues the sentence', () => {
  const s = split('"It\'s\u2026 this is a big one."');
  assert.deepEqual(s, ['"It\'s\u2026 this is a big one."']);
  const s2 = split('"Maybe... we should wait." He nodded.');
  assert.deepEqual(s2, ['"Maybe... we should wait."', 'He nodded.']);
});

test('splits dialogue and keeps quotes attached', () => {
  const s = split('"Hey!" someone hissed. "I\'m sorry."');
  assert.deepEqual(s, ['"Hey!"', 'someone hissed.', '"I\'m sorry."']);
});

test('dialogue flag detection', () => {
  const { dialogue } = splitSentences('"We know," the cat answers. "It\'s… this is a big one."');
  assert.deepEqual(dialogue, [true, true]);
  // ellipsis-led continuation still counts as dialogue
  const d2 = splitSentences('"…There\'s more than one?"');
  assert.deepEqual(d2.dialogue, [true]);
});

test('handles exclamation runs and mixed punctuation', () => {
  assert.deepEqual(split('No!!! Wait?! Really.'), ['No!!!', 'Wait?!', 'Really.']);
});

test('handles ellipsis and trailing', () => {
  assert.deepEqual(split('She trailed off... then spoke.'), [
    'She trailed off...',
    'then spoke.',
  ]);
  assert.deepEqual(split('He hesitated\u2026 finally answering.'), [
    'He hesitated\u2026',
    'finally answering.',
  ]);
});

test('single-letter initials and ordinals', () => {
  const s = split('J. K. Rowling wrote it. The book was long.');
  assert.deepEqual(s, ['J. K. Rowling wrote it.', 'The book was long.']);
  // "2." followed by an uppercase word is a real boundary
  const s2 = split('Chapter 2. The meeting began.');
  assert.deepEqual(s2, ['Chapter 2.', 'The meeting began.']);
  // but "Chapter 2. begins" (lowercase continuation) stays together
  const s3 = split('Chapter 2. begins now.');
  assert.deepEqual(s3, ['Chapter 2. begins now.']);
});

test('numeric-only abbreviations (No. 5)', () => {
  const s = split('He took No. 5. The bus was late.');
  assert.deepEqual(s, ['He took No. 5.', 'The bus was late.']);
  // but "No." as a sentence is a real boundary
  const s2 = split('No. That is wrong.');
  assert.deepEqual(s2, ['No.', 'That is wrong.']);
});

test('keeps commas and dashes inside sentences', () => {
  assert.deepEqual(split('She paused — then ran. He waited.'), [
    'She paused — then ran.',
    'He waited.',
  ]);
});
