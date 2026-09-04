import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  classifyAuthorNotes,
  decodeEntities,
  extractContentBlocks,
  isSceneBreakText,
  normalizeWhitespace,
} from '@voice-reader/core';

test('decodes named and numeric entities', () => {
  assert.equal(decodeEntities('Tom &amp; Jerry &lt;3 &quot;hi&quot;'), 'Tom & Jerry <3 "hi"');
  assert.equal(decodeEntities('&nbsp;&mdash;&hellip;&ldquo;x&rdquo;'), ' \u2014\u2026\u201cx\u201d');
  assert.equal(decodeEntities('&#65;&#x42;'), 'AB');
  assert.equal(decodeEntities('no-entity-here'), 'no-entity-here');
});

test('normalizes whitespace including nbsp', () => {
  assert.equal(normalizeWhitespace('  Hello\u00a0\u00a0world \n\t again  '), 'Hello world again');
});

test('detects scene-break text', () => {
  assert.ok(isSceneBreakText('***'));
  assert.ok(isSceneBreakText('* * *'));
  assert.ok(isSceneBreakText('~ ~ ~'));
  assert.ok(isSceneBreakText('\u2014'));
  assert.ok(!isSceneBreakText('The story continues here.'));
  assert.ok(!isSceneBreakText('***** this is too long ***********'));
});

test('extracts paragraphs, headings, and br-run scene breaks', () => {
  const html = `<html><body><div class="chapter-content">
    <p>First paragraph with <em>emphasis</em>.</p>
    <p>Second paragraph.</p>
    <br><br>
    <p>After the break.</p>
    <h2>Subsection</h2>
    <div class="ad">Skip me</div>
  </div></body></html>`;
  const blocks = extractContentBlocks(html, { containerMarker: 'chapter-content' });
  assert.deepEqual(
    blocks.map((b) => [b.kind, b.text]),
    [
      ['paragraph', 'First paragraph with emphasis.'],
      ['paragraph', 'Second paragraph.'],
      ['sceneBreak', '\u22EE'],
      ['paragraph', 'After the break.'],
      ['heading', 'Subsection'],
    ]
  );
  assert.equal(blocks[0]!.emphasis, true, 'em preserved');
  assert.equal(blocks[1]!.emphasis, false);
});

test('star separators become scene breaks', () => {
  const html = `<div class="chapter-content"><p>One.</p><p>***</p><p>Two.</p></div>`;
  const blocks = extractContentBlocks(html, { containerMarker: 'chapter-content' });
  assert.equal(blocks[1]!.kind, 'sceneBreak');
});

test('author note containers are captured with a label', () => {
  const html = `<div class="chapter-content">
    <p>Main text.</p>
    <div class="portlet author-note">Thanks for reading!</div>
  </div>`;
  const blocks = extractContentBlocks(html, {
    containerMarker: 'chapter-content',
    authorNoteMarkers: ['author-note'],
  });
  assert.equal(blocks[1]!.kind, 'authorNote');
  assert.equal(blocks[1]!.text, 'Thanks for reading!');
});

test('translator/editor note paragraphs are classified', () => {
  const blocks = classifyAuthorNotes([
    { kind: 'paragraph', text: 'Translator: FenrirTL', emphasis: false },
    { kind: 'paragraph', text: 'Editor Notes: fixed typos', emphasis: false },
    { kind: 'paragraph', text: 'The sun rose over the valley.', emphasis: false },
  ]);
  assert.equal(blocks[0]!.kind, 'authorNote');
  assert.equal(blocks[1]!.kind, 'authorNote');
  assert.equal(blocks[2]!.kind, 'paragraph');
});

test('heading filter drops site widgets', () => {
  const html = `<div class="chapter-content">
    <h5>Support &quot;The Story&quot; Patreon</h5>
    <p>Real prose.</p>
  </div>`;
  const blocks = extractContentBlocks(html, {
    containerMarker: 'chapter-content',
    dropHeadingPatterns: [/^support\s+["\u201c]/i],
  });
  assert.deepEqual(
    blocks.map((b) => b.text),
    ['Real prose.']
  );
});

test('missing container throws', () => {
  assert.throws(
    () => extractContentBlocks('<html><body><p>nope</p></body></html>', { containerMarker: 'chapter-content' }),
    /not found/
  );
});
