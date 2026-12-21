import { test } from 'node:test';
import assert from 'node:assert/strict';
import { extractPdfChapter } from '../dist/pdf.js';
import { defaultSettings } from '@voice-reader/core';

// Small text PDF fixture generated as a valid PDF with one page. The test is
// intentionally self-contained so it does not need a checked-in binary file.
function onePagePdf(lines) {
  const stream = `BT /F1 12 Tf 72 730 Td ${lines.map((line, i) => `(${line.replace(/[()\\]/g, '\\$&')}) Tj ${i < lines.length - 1 ? '0 -18 Td' : ''}`).join(' ')} ET`;
  const objects = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 4 0 R >> >> /Contents 5 0 R >>',
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
    `<< /Length ${stream.length} >>\nstream\n${stream}\nendstream`,
  ];
  let pdf = '%PDF-1.4\n';
  const offsets = [0];
  objects.forEach((object, index) => { offsets[index + 1] = pdf.length; pdf += `${index + 1} 0 obj\n${object}\nendobj\n`; });
  const xref = pdf.length;
  pdf += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
  for (let i = 1; i <= objects.length; i++) pdf += `${String(offsets[i]).padStart(10, '0')} 00000 n \n`;
  pdf += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF`;
  return new TextEncoder().encode(pdf);
}

// Multi-page variant, for books whose chapter map only makes sense across pages
// (a numbered contents page followed by one page per chapter).
function multiPagePdf(pages) {
  const fontObject = 3;
  const pageObjectStart = 4;
  const contentObjectStart = pageObjectStart + pages.length;
  const objects = [];
  objects[0] = '<< /Type /Catalog /Pages 2 0 R >>';
  objects[1] = `<< /Type /Pages /Kids [${pages.map((_, index) => `${pageObjectStart + index} 0 R`).join(' ')}] /Count ${pages.length} >>`;
  objects[2] = '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>';
  pages.forEach((lines, index) => {
    objects[pageObjectStart - 1 + index] =
      `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 ${fontObject} 0 R >> >> /Contents ${contentObjectStart + index} 0 R >>`;
    const stream = `BT /F1 12 Tf 72 730 Td ${lines.map((line, i) => `(${line.replace(/[()\\]/g, '\\$&')}) Tj ${i < lines.length - 1 ? '0 -18 Td' : ''}`).join(' ')} ET`;
    objects[contentObjectStart - 1 + index] = `<< /Length ${stream.length} >>\nstream\n${stream}\nendstream`;
  });
  let pdf = '%PDF-1.4\n';
  const offsets = [0];
  objects.forEach((object, index) => { offsets[index + 1] = pdf.length; pdf += `${index + 1} 0 obj\n${object}\nendobj\n`; });
  const xref = pdf.length;
  pdf += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
  for (let i = 1; i <= objects.length; i++) pdf += `${String(offsets[i]).padStart(10, '0')} 00000 n \n`;
  pdf += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF`;
  return new TextEncoder().encode(pdf);
}

test('PDF import maps chapters from the book’s own numbered contents list', async () => {
  // Regression: a book that heads every chapter with just its title (no
  // "Chapter" word, and letterspaced in the PDF) imported with no chapters at
  // all. Its contents list is the chapter map.
  const titles = ['Strange Business', 'Of Course Magic is a Thing', 'Local Cuisine', 'Cannibals and Spelunking', 'Wizard'];
  const spaced = (title) => title.toUpperCase().split('').join(' ').replace(/\s+/g, ' ').trim();
  // Two short lines per page: a single very long line is clipped at the page
  // edge by the PDF reader, which would leave the chapter under the 80
  // characters the importer needs to treat it as substantial.
  const body = (n) => [
    `Prose number ${n} runs long enough to count as a real chapter rather than front matter.`,
    'It keeps going for a while after that, so the importer reads it as substantial.',
  ];
  const pages = [['CONTENTS', ...titles.map((title, index) => `${index + 1}. ${title}`)]];
  titles.forEach((title, index) => pages.push([spaced(title), ...body(index + 1)]));
  // The advertising page after the story is headed "Epilogue Chapter 8". It used
  // to be the only heading the detector found, which folded the whole novel into
  // a single chapter named after the ad.
  pages.push(['Epilogue Chapter 8', 'Thank you for reading this book. The story continues in the next volume, available now.' ]);
  const result = await extractPdfChapter(multiPagePdf(pages), 'titled-book.pdf', defaultSettings);
  assert.deepEqual(result.chapters.map((chapter) => chapter.title), titles.map((title, index) => `${index + 1}. ${title}`));
  result.chapters.forEach((chapter, index) => assert.match(chapter.sentences[0].text, new RegExp(`^Prose number ${index + 1} runs`)));
});

test('PDF import skips contents and starts with first chapter words', async () => {
  const filler = 'A substantial opening paragraph follows here with enough ordinary prose to prove this is a real chapter and not merely a table of contents entry.';
  const bytes = onePagePdf(['Table of Contents', 'Chapter 1 ........ 7', 'Chapter 2 ........ 20', 'Chapter 1', filler]);
  const result = await extractPdfChapter(bytes, 'storybook.pdf', defaultSettings);
  assert.equal(result.firstChapter, 'Chapter 1');
  assert.ok(result.chapter.sentences.length > 0);
  assert.match(result.chapter.sentences[0].text, /^A substantial opening paragraph/);
  assert.doesNotMatch(result.chapter.sentences[0].text, /Table of Contents|Chapter 1/);
});

test('PDF import recognizes long written chapter numbers used by the sample book', async () => {
  const body = 'This chapter has enough readable prose to prove that written chapter numbers beyond ten are real chapter headings and should be retained in the imported book.';
  const bytes = onePagePdf(['Chapter Twenty-Five', body]);
  const result = await extractPdfChapter(bytes, 'long-numbered.pdf', defaultSettings);
  assert.deepEqual(result.chapters.map((chapter) => chapter.title), ['Chapter Twenty-Five']);
  assert.match(result.chapter.sentences[0].text, /^This chapter has enough readable prose/);
});

test('PDF import keeps a chapter whose title line is itself heading-shaped', async () => {
  // Regression: this book titles a chapter "Introduction". The title sits on
  // the line under "Chapter Thirteen" and used to be taken as a heading, which
  // discarded the real chapter and promoted its title to a chapter of its own.
  const body = 'They called Summerholm the Gate of the East, and for centuries the great city-fortress had served as a lock on the heartlands of the Old Kingdom.';
  const bytes = onePagePdf(['Chapter Thirteen', 'Introduction', body]);
  const result = await extractPdfChapter(bytes, 'titled.pdf', defaultSettings);
  assert.deepEqual(result.chapters.map((chapter) => chapter.title), ['Chapter Thirteen']);
  assert.match(result.chapter.sentences[0].text, /^Introduction They called Summerholm/);
});

test('PDF import keeps a chapter on a page whose prose mentions "contents" and numbered stat lines', async () => {
  // Regression: the word "contents" appears in ordinary prose ("...its
  // contents ruined") and stat lines end in numbers ("Log Entry 476"). Both
  // used to mark the page as a table of contents, which discarded the chapter
  // heading on it and merged that chapter into the previous one.
  const first = 'Most of the bags within the tent had seen their contents ruined by the feral pig, and everything left behind had mildewed in the damp.';
  const second = 'Dragging her legs to the nearest wall, Claire placed a hand over her chest and slowly took a breath before scanning the camp again.';
  const bytes = onePagePdf([
    'Chapter One', 'The Opening Salvo', first,
    'Log Entry 476', 'Log Entry 477', 'Log Entry 478',
    'Chapter Two', 'The Debauched Immortal', second,
  ]);
  const result = await extractPdfChapter(bytes, 'prose-contents.pdf', defaultSettings);
  assert.deepEqual(result.chapters.map((chapter) => chapter.title), ['Chapter One', 'Chapter Two']);
  assert.match(result.chapters[1].sentences[0].text, /^The Debauched Immortal Dragging her legs/);
});

test('PDF import returns every substantial chapter and links them for Next chapter', async () => {
  const first = 'The first chapter has enough readable prose to pass the importer and should remain available from the first word onward.';
  const second = 'The second chapter also has enough readable prose to become a separate chapter in the imported book and continue playback.';
  const bytes = onePagePdf(['Chapter 1', first, 'Chapter 2', second]);
  const result = await extractPdfChapter(bytes, 'multi.pdf', defaultSettings);
  assert.equal(result.chapters.length, 2);
  assert.equal(result.chapters[0].title, 'Chapter 1');
  assert.equal(result.chapters[1].title, 'Chapter 2');
  assert.equal(result.chapter.nextChapterUrl, result.chapters[1].url);
  assert.match(result.chapters[1].sentences[0].text, /^The second chapter/);
});

// One page laid out with two typefaces: F1 (Helvetica) carries the prose and
// F2 (Courier) stands in for the book's game/system interface.
function layoutPdf(lines) {
  const escape = (text) => text.replace(/[()]/g, (character) => String.fromCharCode(92) + character);
  const body = lines.map((line, index) => {
    const font = line.font === 'F2' ? '/F2 12 Tf' : '/F1 12 Tf';
    const move = index === 0 ? '72 730 Td' : `0 -${line.dy ?? 18} Td`;
    return `${font} ${move} (${escape(line.text)}) Tj`;
  }).join(' ');
  const stream = `BT ${body} ET`;
  const objects = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Kids [5 0 R] /Count 1 >>',
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
    '<< /Type /Font /Subtype /Type1 /BaseFont /Courier >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 3 0 R /F2 4 0 R >> >> /Contents 6 0 R >>',
    `<< /Length ${stream.length} >>\nstream\n${stream}\nendstream`,
  ];
  let pdf = '%PDF-1.4\n';
  const offsets = [0];
  objects.forEach((object, index) => { offsets[index + 1] = pdf.length; pdf += `${index + 1} 0 obj\n${object}\nendobj\n`; });
  const xref = pdf.length;
  pdf += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
  for (let i = 1; i <= objects.length; i++) pdf += `${String(offsets[i]).padStart(10, '0')} 00000 n \n`;
  pdf += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF`;
  return new TextEncoder().encode(pdf);
}

// Each page embeds its own pair of font faces, the way real books embed a fresh
// subset per chapter: the same prose is `g_d0_f9` on one page and `g_d0_f27` on
// the next.
function perPageFontPdf(pages) {
  const bodyFaces = ['Helvetica', 'Times-Roman', 'Helvetica-Bold'];
  const escape = (text) => text.replace(/[()]/g, (character) => String.fromCharCode(92) + character);
  const objects = [];
  const pageRefs = [];
  objects[0] = '<< /Type /Catalog /Pages 2 0 R >>';
  pages.forEach((page, index) => {
    const bodyId = 3 + index * 5;
    const systemId = 4 + index * 5;
    const accentId = 5 + index * 5;
    const pageId = 6 + index * 5;
    const contentId = 7 + index * 5;
    objects[bodyId - 1] = `<< /Type /Font /Subtype /Type1 /BaseFont /${bodyFaces[index % bodyFaces.length]} >>`;
    objects[systemId - 1] = '<< /Type /Font /Subtype /Type1 /BaseFont /Courier >>';
    objects[accentId - 1] = '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica-Oblique >>';
    objects[pageId - 1] =
      `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /FB ${bodyId} 0 R /FS ${systemId} 0 R /FA ${accentId} 0 R >> >> /Contents ${contentId} 0 R >>`;
    const drawn = page.lines.map((line, lineIndex) => {
      const font = line.font === 'system' ? '/FS 12 Tf' : line.font === 'accent' ? '/FA 12 Tf' : '/FB 12 Tf';
      const move = lineIndex === 0 ? '72 730 Td' : `0 -${line.dy ?? 18} Td`;
      return `${font} ${move} (${escape(line.text)}) Tj`;
    }).join(' ');
    const stream = `BT ${drawn} ET`;
    objects[contentId - 1] = `<< /Length ${stream.length} >>\nstream\n${stream}\nendstream`;
    pageRefs.push(`${pageId} 0 R`);
  });
  objects[1] = `<< /Type /Pages /Kids [${pageRefs.join(' ')}] /Count ${pages.length} >>`;
  let pdf = '%PDF-1.4\n';
  const offsets = [0];
  objects.forEach((object, index) => { offsets[index + 1] = pdf.length; pdf += `${index + 1} 0 obj\n${object}\nendobj\n`; });
  const xref = pdf.length;
  pdf += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
  for (let i = 1; i <= objects.length; i++) pdf += `${String(offsets[i]).padStart(10, '0')} 00000 n \n`;
  pdf += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF`;
  return new TextEncoder().encode(pdf);
}

test('PDF import measures the prose font per chapter, not once for the whole book', async () => {
  // Regression: every chapter of this book embeds its own font subset, so a
  // book-wide body font made later chapters' ordinary prose look like the
  // game/system typeface and read entire chapters in the system voice.
  const result = await extractPdfChapter(perPageFontPdf([
    { lines: [
      { text: 'Chapter One' },
      { text: 'The first chapter opens with ordinary prose set in the face this chapter uses for its body text.' },
      { text: 'New Quest: Stranger in a Strange Land. Objective: explore the hedge maze.', font: 'system' },
    ] },
    { lines: [
      { text: 'Chapter Two' },
      { text: 'The second chapter continues the story in a different embedded subset of the same typeface.' },
      { text: 'Ability: [Eye of the Storm] (Storm). Cost: 20 mana. Cooldown: one minute.', font: 'system' },
    ] },
    { lines: [
      { text: 'Chapter Three' },
      { text: 'A third chapter is set in yet another subset, and its prose is still ordinary narration.' },
      { text: 'Reward: one magic quintessence gem and a silver rank advancement token.', font: 'system' },
    ] },
  ]), 'subset-fonts.pdf', defaultSettings);
  assert.deepEqual(result.chapters.map((chapter) => chapter.title), ['Chapter One', 'Chapter Two', 'Chapter Three']);
  result.chapters.forEach((chapter, index) => {
    const systemBlocks = chapter.blocks.filter((block) => block.voiceHint === 'system');
    const systemSentences = chapter.sentences.filter((sentence) => sentence.speakerId === 'system');
    assert.equal(systemBlocks.length, 1, `chapter ${index + 1} has one system block (${systemBlocks.length})`);
    assert.ok(
      systemSentences.length >= 1 && systemSentences.every((sentence) => systemBlocks[0].text.includes(sentence.text)),
      `chapter ${index + 1} keeps prose out of the system voice (${systemSentences.length} system sentences)`,
    );
  });
});

test('PDF import does not give a stray italic run the system voice', async () => {
  // Regression: a couple of words set in a leftover fallback face ("Gabriel
  // said.") were treated as the book's system typeface, so ordinary prose was
  // read in the System voice. Only a face that carries a share of the chapter
  // is a voice of its own.
  const result = await extractPdfChapter(perPageFontPdf([
    { lines: [
      { text: 'Chapter One' },
      { text: 'Jason sat down at the table and poured himself a cup of tea while the others argued.' },
      { text: '“A few minutes.”', font: 'accent', dy: 40 },
      { text: 'He said nothing else for a while, and the room went quiet around him.', dy: 40 },
      { text: 'New Quest: Stranger in a Strange Land. Objective: explore the hedge maze.', font: 'system' },
    ] },
  ]), 'stray-italic.pdf', defaultSettings);
  const chapter = result.chapters[0];
  const systemBlocks = chapter.blocks.filter((block) => block.voiceHint === 'system');
  assert.equal(systemBlocks.length, 1, `only the quest block is system (${systemBlocks.length})`);
  assert.match(systemBlocks[0].text, /^New Quest/);
  assert.equal(chapter.sentences.find((sentence) => sentence.text.includes('A few minutes')).speakerId, null);
});

test('PDF import gives the system-interface font its own voice and keeps paragraphs apart', async () => {
  // Regression: every chapter arrived as a single paragraph, so a character
  // named anywhere in the chapter was given every unattributed line in it, and
  // the book's different typefaces all read in the narrator's voice.
  const result = await extractPdfChapter(layoutPdf([
    { text: 'Chapter 1' },
    { text: 'Jason woke face down in the grass with no idea where he was or how he had got there.' },
    { text: 'He pushed himself up and looked around the clearing for something familiar.' },
    { text: 'New Quest: Stranger in a Strange Land. Objective: explore the hedge maze. Reward: pants.', font: 'F2' },
    { text: 'A blue box of text hovered in the air in front of his face until he waved it away.', dy: 40 },
  ]), 'system-font.pdf', defaultSettings);
  const chapter = result.chapters[0];
  const systemBlocks = chapter.blocks.filter((block) => block.voiceHint === 'system');
  assert.equal(systemBlocks.length, 1);
  assert.match(systemBlocks[0].text, /^New Quest/);
  assert.ok(chapter.blocks.length >= 3, `paragraphs stay separate (${chapter.blocks.length})`);
  assert.equal(chapter.sentences.find((sentence) => sentence.text.startsWith('New Quest')).speakerId, 'system');
  assert.equal(chapter.sentences.find((sentence) => sentence.text.startsWith('Jason woke')).speakerId, null);
});

// One page with every line placed by hand, the way a book indents the box its
// quest logs and stat screens are printed in.
function positionedPdf(lines) {
  const escape = (text) => text.replace(/[()]/g, (character) => String.fromCharCode(92) + character);
  const drawn = lines.map((line) => `/F1 12 Tf 1 0 0 1 ${line.x} ${line.y} Tm (${escape(line.text)}) Tj`).join(' ');
  const stream = `BT ${drawn} ET`;
  const objects = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 4 0 R >> >> /Contents 5 0 R >>',
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
    `<< /Length ${stream.length} >>\nstream\n${stream}\nendstream`,
  ];
  let pdf = '%PDF-1.4\n';
  const offsets = [0];
  objects.forEach((object, index) => { offsets[index + 1] = pdf.length; pdf += `${index + 1} 0 obj\n${object}\nendobj\n`; });
  const xref = pdf.length;
  pdf += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
  for (let i = 1; i <= objects.length; i++) pdf += `${String(offsets[i]).padStart(10, '0')} 00000 n \n`;
  pdf += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF`;
  return new TextEncoder().encode(pdf);
}

test('PDF import reads an inset quest box as the system voice even in the body typeface', async () => {
  // Regression: books four onwards print their stat screens in the same face as
  // the prose, so no font distinguishes them and the whole book read in the
  // narrator's voice. The box's indent is the remaining signal.
  const result = await extractPdfChapter(positionedPdf([
    { x: 72, y: 730, text: 'Chapter One' },
    { x: 72, y: 712, text: 'Jason pushed the door open and stepped into the workshop where Clive was waiting.' },
    { x: 72, y: 694, text: 'The room smelled of oil and hot metal, and something on the bench was still smoking.' },
    { x: 100, y: 640, text: 'Item: [Necklace of the Deep] (iron rank, uncommon)' },
    { x: 100, y: 612, text: 'Effect: Breathe water and ignore the effects of high pressure.' },
    { x: 72, y: 570, text: 'He put the necklace away and turned back to the smoking bench.' },
  ]), 'inset-box.pdf', defaultSettings);
  const chapter = result.chapters[0];
  const system = chapter.blocks.filter((block) => block.voiceHint === 'system');
  assert.equal(system.length, 2, `both box lines are system (${system.length})`);
  assert.match(system[0].text, /^Item:/);
  assert.match(system[1].text, /^Effect:/);
  assert.equal(chapter.sentences.find((sentence) => sentence.text.startsWith('Jason pushed')).speakerId, null);
  assert.equal(chapter.sentences.find((sentence) => sentence.text.startsWith('He put the necklace')).speakerId, null);
});

test('PDF import maps chapters from a contents list that starts at zero', async () => {
  // Book twelve numbers its contents "0. Don't Tell Humphrey" and used to import
  // as a single chapter because the run had to start at 1.
  const titles = ["Don't Tell Humphrey", "Why He Hasn't", "If We Can't Change For the Better", "We're All Stuck in a Hole", 'A Silent City'];
  const spaced = (title) => title.toUpperCase().split('').join(' ').replace(/\s+/g, ' ').trim();
  const body = (n) => [
    `Prose number ${n} runs long enough to count as a real chapter rather than front matter.`,
    'It keeps going for a while after that, so the importer reads it as substantial.',
  ];
  const pages = [['CONTENTS', ...titles.map((title, index) => `${index}. ${title}`)]];
  titles.forEach((title, index) => pages.push([spaced(title), ...body(index)]));
  const result = await extractPdfChapter(multiPagePdf(pages), 'zero-based.pdf', defaultSettings);
  // Helvetica's standard encoding prints an ASCII apostrophe as a curly one.
  const printed = (title) => title.replace(/'/g, '’');
  assert.deepEqual(result.chapters.map((chapter) => chapter.title), titles.map((title, index) => `${index}. ${printed(title)}`));
});

// A run of letters printed one glyph at a time, the way a book sets its
// chapter-opening lead-in, with a wide jump standing in for each word space.
function letterspaced(text, x, y, wordGap = 20) {
  // Advance by each glyph's own width plus a fraction of a point, which is what
  // a letter-spaced run does: the letters stay tight, only the word gaps open up.
  const advances = { I: 3.3, J: 6, M: 10, W: 9.3, m: 9.3, w: 8.7, i: 2.7, l: 2.7, j: 2.7, f: 3.3, t: 3.3, r: 4 };
  const drawn = [];
  let cursor = x;
  for (const character of text) {
    if (character === ' ') { cursor += wordGap; continue; }
    drawn.push({ x: cursor, y, text: character });
    cursor += (advances[character] ?? 6.6) + 0.6;
  }
  return drawn;
}

test('PDF import joins a letter-spaced lead-in back into words', async () => {
  // Regression: the lead-in was read one letter at a time ("T H E S T O R M"),
  // so the speech engine spelled it out.
  const result = await extractPdfChapter(positionedPdf([
    { x: 72, y: 730, text: 'Chapter One' },
    ...letterspaced('THE STORM KINGDOM WAS EMPTY', 72, 700),
    { x: 72, y: 676, text: 'Jason walked the empty streets of the storm kingdom and found nobody at all.' },
    { x: 72, y: 658, text: 'He kept walking until the sun went down and the wind picked up again.' },
  ]), 'letterspaced.pdf', defaultSettings);
  const text = result.chapters[0].blocks.map((block) => block.text).join(' ');
  assert.match(text, /THE STORM KINGDOM WAS EMPTY/);
  assert.doesNotMatch(text, /T H E/);
});

test('PDF import drops a repeated letter-spaced chapter heading from the text', async () => {
  // The heading is printed in letterspaced capitals above the line the contents
  // map picks, so it stayed in the previous chapter and was read out as letters.
  const result = await extractPdfChapter(positionedPdf([
    { x: 72, y: 730, text: 'Chapter One' },
    { x: 72, y: 700, text: 'Jason walked into the workshop and looked around at the benches.' },
    { x: 72, y: 682, text: 'Every tool was hung on its hook, and nothing was out of place at all.' },
    // The real heading is one text item that carries its own inner spacing, and
    // it is often only the first part of the title the contents list holds.
    { x: 72, y: 640, text: '1 C H A P T E R O' },
  ]), 'repeat-heading.pdf', defaultSettings);
  const text = result.chapters[0].blocks.map((block) => block.text).join(' ');
  assert.doesNotMatch(text, /C H A P T E R/);
  assert.match(text, /Jason walked into the workshop/);
});

test('PDF import collapses a letter-spaced line that is not a chapter heading', async () => {
  const result = await extractPdfChapter(onePagePdf([
    'Chapter One',
    'The author lives in Australia and writes books about monsters and magic.',
    'A B O U T T H E A U T H O R',
  ]), 'spaced-line.pdf', defaultSettings);
  const text = result.chapters[0].blocks.map((block) => block.text).join(' ');
  assert.doesNotMatch(text, /A B O U T/);
  assert.match(text, /ABOUTTHEAUTHOR/);
});

test('PDF import uses the printed space glyphs as the word separator', async () => {
  // The two pieces sit tight enough that the distance rule alone would glue them;
  // the space glyph the book prints between them is what separates the words.
  const result = await extractPdfChapter(positionedPdf([
    { x: 72, y: 730, text: 'Chapter One' },
    { x: 72, y: 700, text: 'BY' },
    { x: 91, y: 700, text: ' ' },
    { x: 102.4, y: 700, text: 'A' },
    { x: 72, y: 682, text: 'Jason walked into the workshop and looked around at the benches.' },
    { x: 72, y: 664, text: 'Every tool was hung on its hook, and nothing was out of place at all.' },
  ]), 'space-glyph.pdf', defaultSettings);
  const text = result.chapters[0].blocks.map((block) => block.text).join(' ');
  assert.match(text, /BY A/);
  assert.doesNotMatch(text, /BYA/);
});

test('PDF import keeps a ligature glyph run inside its word', async () => {
  // The face prints "ff" as a single glyph in its own text run. With no space
  // glyph around it the pieces stay one word ("Effect"), while a printed
  // hyphenated word like "sci-fi" is left alone.
  const result = await extractPdfChapter(positionedPdf([
    { x: 72, y: 730, text: 'Chapter One' },
    { x: 72, y: 700, text: 'E' },
    { x: 80, y: 700, text: 'ff' },
    { x: 87.5, y: 700, text: 'ect' },
    { x: 200, y: 700, text: ' ' },
    { x: 211, y: 700, text: 'sci-fi' },
    { x: 260, y: 700, text: ' ' },
    { x: 271, y: 700, text: 'blasters' },
    { x: 72, y: 682, text: 'Jason walked into the workshop and looked around at the benches.' },
    { x: 72, y: 664, text: 'Every tool was hung on its hook, and nothing was out of place at all.' },
  ]), 'ligatures.pdf', defaultSettings);
  const text = result.chapters[0].blocks.map((block) => block.text).join(' ');
  assert.match(text, /Effect sci-fi blasters/);
  assert.doesNotMatch(text, /efiblasters|scifiblasters/);
});

test('PDF import does not start a chapter at a sentence beginning "introduction,"', async () => {
  // Book twelve's only chapter was named after a prose line that happened to
  // open with the word "introduction".
  const first = 'Jason had read the whole briefing twice before the meeting and still did not understand the plan.';
  const stray = 'introduction, every fun anecdote, reminded him of all the time he had spent away from home.';
  const second = 'He closed the folder and looked out of the window at the city below him.';
  const result = await extractPdfChapter(onePagePdf(['Chapter One', first, stray, second]), 'intro-prose.pdf', defaultSettings);
  assert.deepEqual(result.chapters.map((chapter) => chapter.title), ['Chapter One']);
});
