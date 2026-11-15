/**
 * PDF import for the third input mode.
 *
 * PDFs are parsed in memory and are never fetched from a URL. The importer
 * ignores front matter/table-of-contents material, finds every substantial
 * chapter heading, and returns a linked chapter list so the normal player can
 * move through the whole book.
 *
 * Text is kept as styled line records rather than one paragraph per chapter:
 * the typeface of a line tells us which narration voice it belongs to (LitRPG
 * books print quest logs and stat screens in a different font), and the line
 * geometry gives us paragraph breaks so dialogue in one paragraph can never
 * borrow the voice of a character named in another.
 */
import { getDocument } from 'pdfjs-dist/legacy/build/pdf.mjs';
import type { Chapter, ContentBlock, ReaderSettings } from '@voice-reader/core';
import { hashString, processChapter } from '@voice-reader/core';

const MAX_PDF_PAGES = 2000;
const MAX_EXTRACTED_TEXT = 8 * 1024 * 1024;
const CHAPTER_NUMBER = '(?:[0-9]+|[ivxlcdm]+|(?:zero|one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve|thirteen|fourteen|fifteen|sixteen|seventeen|eighteen|nineteen|twenty|thirty|forty|fifty|sixty|seventy|eighty|ninety)(?:[- ](?:one|two|three|four|five|six|seven|eight|nine))?)';
const CHAPTER_PREFIX = `(?:chapter|ch\\.)\\s+${CHAPTER_NUMBER}`;
const CHAPTER_HEADING = new RegExp(`^(?:(?:${CHAPTER_PREFIX})(?:(?:\\s*[-:.–—]\\s*.*)|(?:\\s+.+))?|(?:prologue|epilogue|interlude|foreword|preface|introduction)\\b.*|part\\s+${CHAPTER_NUMBER}\\b.*)$`, 'i');
const TOC_HEADING_START = /^(?:table\s+of\s+contents|contents|index)\b/i;
const FRONT_MATTER = /^(?:copyright|published|all rights reserved|dedication|acknowledg(?:e)?ments|also by|about the author|title page|isbn)\b/i;
/** Voice key used for lines printed in a different typeface than the prose. */
export const SYSTEM_VOICE_KEY = 'system';

interface LineRecord {
  pageNumber: number;
  text: string;
  /** Font identity + size, e.g. `g_d0_f1|15`. */
  style: string;
  size: number;
  x: number;
  y: number;
  h: number;
}

interface PageText {
  pageNumber: number;
  text: string;
  records: LineRecord[];
}

interface ChapterMarker {
  pageIndex: number;
  lineIndex: number;
  title: string;
}

function itemString(item: unknown): string {
  if (!item || typeof item !== 'object') return '';
  const value = (item as { str?: unknown }).str;
  return typeof value === 'string' ? value : '';
}

function itemFont(item: unknown): { style: string; size: number } {
  const raw = item && typeof item === 'object' ? (item as { fontName?: unknown; height?: unknown }) : {};
  const fontName = typeof raw.fontName === 'string' ? raw.fontName : '';
  const height = typeof raw.height === 'number' && raw.height > 0 ? raw.height : 0;
  return { style: `${fontName}|${Math.round(height * 10) / 10}`, size: height };
}

/** Split a line wherever the book starts a new chapter heading inside it. */
function headingSplitParts(text: string): string[] {
  const breakRegex = new RegExp(`\\s+(?=(?:${CHAPTER_PREFIX})\\b)`, 'gi');
  const bodyRegex = new RegExp(`^(\\s*(?:${CHAPTER_PREFIX}))(\\s+[A-Z][a-z])`, 'i');
  const parts: string[] = [];
  for (const chunk of text.split(breakRegex)) {
    const trimmed = cleanLine(chunk);
    if (!trimmed) continue;
    const match = bodyRegex.exec(trimmed);
    if (match) {
      parts.push(cleanLine(match[1]!));
      const rest = cleanLine(trimmed.slice(match[1]!.length));
      // Text-only PDFs often omit line endings after a heading. Preserve the
      // first body word instead of swallowing it into the heading title.
      if (rest) parts.push(rest);
    } else {
      parts.push(trimmed);
    }
  }
  return parts;
}

function pageFromItems(items: unknown[], pageNumber: number): PageText {
  const positioned = items.map((item, index) => {
    const raw = itemString(item);
    const transform = item && typeof item === 'object' ? (item as { transform?: unknown }).transform : null;
    const values = Array.isArray(transform) ? transform : [];
    const x = typeof values[4] === 'number' ? values[4] : index;
    const y = typeof values[5] === 'number' ? values[5] : 0;
    const measured = item && typeof item === 'object' ? (item as { height?: unknown }).height : null;
    const h = typeof measured === 'number' && measured > 0
      ? measured
      : (typeof values[3] === 'number' ? Math.abs(values[3]) : 0);
    const hasEol = Boolean(item && typeof item === 'object' && (item as { hasEOL?: unknown }).hasEOL);
    const font = itemFont(item);
    const measuredWidth = item && typeof item === 'object' ? (item as { width?: unknown }).width : null;
    const w = typeof measuredWidth === 'number' && measuredWidth > 0 ? measuredWidth : 0;
    // Whitespace items are kept: where the PDF prints a space glyph it is the
    // word separator, and the gap between pieces is only a fallback.
    return { raw, x, y, h, w, space: !raw.trim(), index, hasEol, dropCap: false, style: font.style, size: font.size || h };
  }).filter((item) => item.raw.length > 0);
  if (!positioned.length) return { pageNumber, text: '', records: [] };
  if (new Set(positioned.map((item) => item.y)).size < 2) {
    // A page whose items share one baseline has no usable line geometry. Keep
    // one record per printed line anyway: chapter markers and chapter bodies
    // are sliced by line, so a single record per page would hide every heading.
    const style = dominantStyle(positioned);
    const first = positioned.find((item) => !item.space) ?? positioned[0]!;
    const printedLines: (typeof positioned)[] = [[]];
    for (const item of positioned) {
      printedLines[printedLines.length - 1]!.push(item);
      if (item.hasEol) printedLines.push([]);
    }
    const text = printedLines.map((line) => joinRowText(line)).filter(Boolean).join('\n');
    const records: LineRecord[] = [];
    for (const line of text.split(/\r?\n/)) {
      for (const part of headingSplitParts(cleanLine(line))) {
        records.push({ pageNumber, text: part, style, size: first.size || first.h, x: first.x, y: 0, h: first.h });
      }
    }
    return { pageNumber, text: records.map((record) => record.text).join('\n'), records };
  }
  // Drop caps are set several times larger than body text, so their baseline
  // sits between two body lines. Left alone they became a row of their own in
  // the middle of a paragraph: "The three…" extracted as "he three… T". Attach
  // each cap to the body line it overlaps, where its left edge puts it back at
  // the front of the word.
  const heights = positioned.map((item) => item.h).filter((value) => value > 0).sort((a, b) => a - b);
  const medianHeight = heights.length ? heights[Math.floor(heights.length / 2)]! : 0;
  const isDropCap = (item: (typeof positioned)[number]) =>
    medianHeight > 0 && item.h >= medianHeight * 1.5 && /^[A-Za-z]$/.test(item.raw.trim());
  const caps = positioned.filter(isDropCap);
  const bodyItems = caps.length ? positioned.filter((item) => !caps.includes(item)) : positioned;
  const rows = new Map<number, typeof positioned>();
  for (const item of bodyItems) {
    const key = Math.round(item.y * 10) / 10;
    const row = rows.get(key) ?? [];
    row.push(item);
    rows.set(key, row);
  }
  for (const cap of caps) {
    const capTop = cap.y + cap.h;
    let target: { row: (typeof positioned); overlap: number } | null = null;
    for (const row of rows.values()) {
      const rowY = row[0]!.y;
      const rowTop = rowY + Math.max(...row.map((item) => item.h), medianHeight);
      const overlap = Math.min(capTop, rowTop) - Math.max(cap.y, rowY);
      if (overlap <= 0) continue;
      const first = row.slice().sort((a, b) => a.x - b.x || a.index - b.index)[0]!;
      // A drop cap is continued in lowercase on the same line. That rule keeps
      // a large standalone letter or a chapter number from being swallowed.
      if (!/^[a-z]/.test(first.raw.trim())) continue;
      if (!target || overlap > target.overlap) target = { row, overlap };
    }
    if (target) target.row.push({ ...cap, dropCap: true });
    else {
      const key = Math.round(cap.y * 10) / 10;
      const row = rows.get(key) ?? [];
      row.push(cap);
      rows.set(key, row);
    }
  }
  const records: LineRecord[] = [];
  for (const [, row] of [...rows.entries()].sort(([a], [b]) => b - a)) {
    const sorted = row.sort((a, b) => a.x - b.x || a.index - b.index);
    const line = joinRowText(sorted);
    const style = dominantStyle(sorted);
    const first = sorted.find((item) => !item.space) ?? sorted[0]!;
    const height = Math.max(...sorted.map((item) => item.h), first.h);
    const size = sorted.find((item) => item.style === style)?.size || height;
    for (const part of headingSplitParts(line)) {
      records.push({ pageNumber, text: part, style, size, x: first.x, y: first.y, h: height });
    }
  }
  return { pageNumber, text: records.map((record) => record.text).join('\n'), records };
}

/**
 * Join the printed pieces of one line, using the gap between them as the word
 * separator.
 *
 * Books set their chapter-opening lead-ins letter by letter, and put the letters
 * of a word 0.6pt apart while a word gap is around 14pt. Joining every piece with
 * a space turned "THE STORM KINGDOM" into "T H E S T O R M K I N G D O M" and the
 * reader spelled it out one letter at a time. A split ligature glyph ("E ffect")
 * sits at the narrow end too, so it also comes back together here.
 */
function joinRowText(row: { raw: string; x: number; w: number; h: number; space?: boolean; dropCap?: boolean }[]): string {
  let line = '';
  let previousEnd = Number.NaN;
  let previousDropCap = false;
  let previousHeight = 0;
  let pendingSpace = false;
  for (const item of row) {
    if (item.space) {
      // A printed space glyph is the separator the book actually uses.
      if (line.length > 0) pendingSpace = true;
      continue;
    }
    const text = item.raw.trim();
    if (!text) continue;
    const width = item.w > 0 ? item.w : text.length * (item.h || previousHeight) * 0.5;
    const gap = item.x - previousEnd;
    const reference = Math.max(previousHeight, item.h) || 0;
    // Only when no space glyph sits between two pieces does the gap decide:
    // letterspaced runs and split ligatures stay tight, word gaps do not.
    const distanceSpace = Number.isFinite(gap) && gap > reference * 0.25;
    // A drop cap runs straight into the rest of its word: "T" + "he" = "The".
    const needsSpace = line.length > 0 && !previousDropCap && (pendingSpace || distanceSpace);
    line += needsSpace ? ` ${text}` : text;
    previousEnd = item.x + width;
    previousDropCap = Boolean(item.dropCap);
    previousHeight = item.h;
    pendingSpace = false;
  }
  return line;
}

/** The font that most of a line's characters are printed in. */
function dominantStyle(items: { style: string; raw: string; dropCap?: boolean }[]): string {
  const weights = new Map<string, number>();
  for (const item of items) {
    // A single drop-cap letter must not outvote the body text it sits in.
    const weight = item.dropCap || !item.raw.trim() ? 0 : item.raw.trim().length + 1;
    weights.set(item.style, (weights.get(item.style) ?? 0) + weight);
  }
  return [...weights.entries()].sort((a, b) => b[1] - a[1])[0]?.[0] ?? items[0]?.style ?? '';
}

/**
 * Rejoin a word the PDF split around a ligature glyph. The face prints "ff" as a
 * single glyph in its own text run, so a space lands inside the word: "E ff ect",
 * "fi rst", "Su ff er".
 */
function joinSplitLigatures(text: string): string {
  // Both sides must be spaced apart: a ligature glyph printed inside a word
  // keeps its neighbour's letters tight to it.
  return text
    .replace(/([A-Za-z])\s(ffi|ffl|ff|fi|fl)\s([a-z])/g, '$1$2$3')
    .replace(/\b(ffi|ffl|ff|fi|fl)\s([a-z])/g, '$1$2');
}

/**
 * Collapse a run of letters set one to a space ("E P I L O G U E").
 *
 * The spacing of these display lines carries no word boundaries, so the best
 * available result is one token: the reader then says the word instead of
 * spelling it. Only runs of five or more single capitals/digits qualify, which
 * ordinary prose does not contain.
 */
function collapseLetterSpacing(text: string): string {
  return text.replace(/(?:\b[A-Z0-9]\b ){4,}\b[A-Z0-9]\b/g, (run) => run.replace(/ /g, ''));
}

function cleanLine(line: string): string {
  // A letter-spaced run can lose the space after its punctuation too
  // ("TO GARY,CHATTING"). Only commas, semicolons and colons are repaired: a
  // full stop before a capital is also how initials and abbreviations print.
  return collapseLetterSpacing(joinSplitLigatures(line)
    .replace(/([,;:])([A-Za-z])/g, '$1 $2')
    .replace(/\s+/g, ' ')
    .trim());
}

function linesOf(text: string): string[] {
  return text.split(/\r?\n/).map(cleanLine).filter(Boolean);
}

function looksLikeTocPage(text: string): boolean {
  // "Contents" is an ordinary English word ("...its contents ruined by the
  // feral pig"), so a page only counts as contents when it *opens* with the
  // heading. Searching the whole page for the word made prose pages look like
  // contents pages, and chapterMarkers then discarded any chapter heading
  // that happened to share the page — silently merging that chapter into the
  // one before it.
  if (TOC_HEADING_START.test(text.trim())) return true;
  const lines = linesOf(text);
  if (lines.length < 4) return false;
  const headingLines = lines.filter((line) => CHAPTER_HEADING.test(line));
  const numberedEntries = lines.filter((line) => /^\d{1,3}[.)]\s+\S/.test(line));
  // Only a dot leader ending in a page number marks a contents entry. Matching
  // any line that merely ends in a number also caught ordinary prose and stat
  // lines ("Log Entry 476"), which is what a chapter page full of them needs
  // to not look like a contents page.
  const leaderLines = lines.filter((line) => /\.{3,}\s*\d+\s*$/.test(line));
  // Some generated books put the contents heading on the previous page. A
  // dense run of `1. Title`, `2. Title`, ... entries is still recognizable as
  // contents even without the word "Contents" on the current page.
  return headingLines.length >= 3 || numberedEntries.length >= 3 || leaderLines.length >= 3;
}

/** A whole line that is nothing but a named section ("Prologue", "Epilogue Chapter 1"). */
const NAMED_SECTION = /^(?:prologue|epilogue|interlude|foreword|preface|introduction)(?:[\s:.-]+[A-Za-z0-9’'’-]+){0,4}$/i;

function isChapterHeading(line: string): boolean {
  const text = cleanLine(line);
  if (!CHAPTER_HEADING.test(text)) return false;
  // The named-section branch is the loose one, so it has to own the whole line.
  // A prose sentence that merely opens with one of those words ("introduction,
  // every fun anecdote, reminded him…") used to become the book's only chapter.
  if (text.length > 48) return false;
  if (/^(?:prologue|epilogue|interlude|foreword|preface|introduction)\b/i.test(text) && !NAMED_SECTION.test(text)) return false;
  return true;
}

function removeLikelyHeadersAndFooters(pages: PageText[]): PageText[] {
  const repeated = new Map<string, number>();
  for (const page of pages) {
    const pageLines = linesOf(page.text);
    for (const line of [pageLines[0], pageLines[pageLines.length - 1]]) {
      if (line && line.length <= 100) repeated.set(line, (repeated.get(line) ?? 0) + 1);
    }
  }
  const boilerplate = new Set([...repeated.entries()].filter(([, count]) => count >= 3).map(([line]) => line));
  return pages.map((page) => {
    const records = page.records.filter((record) => record.text && !boilerplate.has(cleanLine(record.text)));
    return { ...page, records, text: records.map((record) => record.text).join('\n') };
  });
}

function stablePdfId(bytes: Uint8Array): string {
  let hash = 2166136261;
  for (const byte of bytes) {
    hash ^= byte;
    hash = Math.imul(hash, 16777619);
  }
  return `${bytes.length}:${(hash >>> 0).toString(16)}`;
}

interface ContentsEntry {
  number: number;
  title: string;
}

/** Lowercased, punctuation-free form used to match a contents title to a line. */
function matchKey(value: string): string {
  return value.toLowerCase().replace(/[^a-z0-9]+/g, '');
}

/**
 * Some books print a numbered contents list and then use the bare title as each
 * chapter heading, with no "Chapter" word anywhere. Their own list is the most
 * reliable chapter map available. Only a contiguous 1..N run that starts on a
 * contents page is accepted, so numbered stat lines, page numbers or indexes
 * can never masquerade as a chapter list.
 */
function contentsEntries(pages: PageText[]): { entries: ContentsEntry[]; lastPageIndex: number } | null {
  const entries: ContentsEntry[] = [];
  let lastPageIndex = -1;
  // Books number their contents from either 0 or 1 ("0. Don't Tell Humphrey"),
  // so the run's start decides where the sequence begins.
  let expected = -1;
  for (let pageIndex = 0; pageIndex < pages.length; pageIndex++) {
    if (!looksLikeTocPage(pages[pageIndex]!.text)) continue;
    const pageEntries: ContentsEntry[] = [];
    for (const line of linesOf(pages[pageIndex]!.text)) {
      const match = /^(\d{1,3})[.)]\s+(\S.*)$/.exec(line);
      if (!match) continue;
      const title = match[2]!.replace(/\s*\.{3,}\s*\d+\s*$/, '').trim();
      if (title.length >= 2 && title.length <= 120) pageEntries.push({ number: Number(match[1]), title });
    }
    if (!pageEntries.length) continue;
    if (expected < 0) {
      const start = pageEntries[0]!.number;
      if (start !== 0 && start !== 1) continue;
      expected = start;
    }
    if (pageEntries[0]!.number !== expected) {
      // A later contents block (an index, or a second book in the file) is not
      // part of the run that already started.
      if (entries.length >= 5) break;
      continue;
    }
    for (const entry of pageEntries) {
      if (entry.number !== expected) break;
      entries.push(entry);
      expected++;
    }
    lastPageIndex = pageIndex;
  }
  return entries.length >= 5 ? { entries, lastPageIndex } : null;
}

/** Locate every contents title in the body, in order, and use it as a chapter. */
function contentsMarkers(pages: PageText[], entries: ContentsEntry[], lastPageIndex: number): ChapterMarker[] | null {
  const markers: ChapterMarker[] = [];
  let cursorPage = lastPageIndex;
  let cursorLine = -1;
  for (const entry of entries) {
    const needle = matchKey(entry.title);
    if (!needle) continue;
    let headed: ChapterMarker | null = null;
    let loose: ChapterMarker | null = null;
    // A chapter heading starts its page. Keep scanning a bounded distance past
    // an in-prose mention of the same words to find that page-top line, so a
    // chapter named "Outworlder" is not cut where the word appears in dialogue.
    const limit = Math.min(pages.length - 1, cursorPage + 60);
    for (let pageIndex = cursorPage; pageIndex <= limit; pageIndex++) {
      const lines = linesOf(pages[pageIndex]!.text);
      for (let lineIndex = 0; lineIndex < lines.length; lineIndex++) {
        if (pageIndex === cursorPage && lineIndex <= cursorLine) continue;
        // The entries themselves are printed on these pages ("2. Looking
        // Forward"); matching one would start the chapter at the contents list
        // instead of at the chapter, shifting every chapter by one.
        if (/^\d{1,3}[.)]\s/.test(lines[lineIndex]!)) continue;
        const single = matchKey(lines[lineIndex]!);
        // A long title is often wrapped over two lines.
        const wrapped = matchKey(`${lines[lineIndex]} ${lines[lineIndex + 1] ?? ''}`);
        // Chapter openers in this book print the drop-cap initial and the number
        // as their own items above a letterspaced title, so the line can carry a
        // stray prefix ("J" + "1" + "A Q U E S T I O N …"). Accept a line that
        // ends with the entry's words.
        // Only a short prefix is tolerated (the drop-cap letter and the chapter
        // number). Allowing any prefix matched "CONTENTS 1. Strange Business"
        // and started the first chapter at the contents list itself.
        const matchesEntry = (key: string) =>
          key === needle || (needle.length > 8 && key.endsWith(needle) && key.length - needle.length <= 3);
        const endLine = matchesEntry(single) ? lineIndex : matchesEntry(wrapped) ? lineIndex + 1 : -1;
        if (endLine < 0) continue;
        const marker: ChapterMarker = { pageIndex, lineIndex: endLine, title: `${entry.number}. ${entry.title}` };
        if (lineIndex <= 1) {
          headed = marker;
          break;
        }
        loose ??= marker;
      }
      if (headed) break;
    }
    const marker = headed ?? loose;
    if (!marker) continue;
    markers.push(marker);
    cursorPage = marker.pageIndex;
    cursorLine = marker.lineIndex;
  }
  // A handful of titles can be missing from the body (cuts, unusual glyphs).
  // Those chapters fold into the one before them, which is better than throwing
  // the whole book back to the generic heading detector.
  return markers.length >= Math.ceil(entries.length * 0.8) ? markers : null;
}

function chapterMarkers(pages: PageText[]): ChapterMarker[] {
  // Headings that name themselves ("Chapter Two", "Prologue") are the better
  // source when a book has them: a numbered contents list alone would drop the
  // unnumbered prologue, interlude and epilogue that such books also contain.
  // The contents map is for books that head chapters with nothing but a title.
  const fromHeadings = headingMarkers(pages);
  const contents = contentsEntries(pages);
  const fromContents = contents ? contentsMarkers(pages, contents.entries, contents.lastPageIndex) : null;
  // A book's own contents list knows every chapter, while the generic detector
  // can end up with a single stray heading-shaped line from the advertising
  // pages at the back ("Epilogue Chapter 8" above "Thank you for reading"),
  // which used to swallow the entire novel into one chapter. Prefer whichever
  // map accounts for more chapters.
  if (fromContents?.length && fromContents.length > fromHeadings.length) return fromContents;
  if (fromHeadings.length) return fromHeadings;
  return fromContents ?? [];
}

function headingMarkers(pages: PageText[]): ChapterMarker[] {
  const markers: ChapterMarker[] = [];
  for (let pageIndex = 0; pageIndex < pages.length; pageIndex++) {
    const pageLines = linesOf(pages[pageIndex]!.text);
    const toc = looksLikeTocPage(pages[pageIndex]!.text);
    for (let lineIndex = 0; lineIndex < pageLines.length; lineIndex++) {
      const title = pageLines[lineIndex]!;
      if (!isChapterHeading(title) || FRONT_MATTER.test(title)) continue;
      if (toc) {
        const nextLine = pageLines[lineIndex + 1] ?? '';
        const looksLikeIndexEntry = /(?:\.{3,}\s*\d+|\s+page\s+\d+)$/i.test(title);
        const hasSubstantialBody = nextLine.length >= 40 && !isChapterHeading(nextLine);
        if (looksLikeIndexEntry || !hasSubstantialBody) continue;
      }
      // A chapter's title often sits directly under its heading, and some
      // titles are themselves heading-shaped ("Chapter Thirteen" followed by
      // "Introduction"). Two heading lines with no body between them are one
      // heading plus its title, so the second must not open a chapter of its
      // own — doing so discarded the real chapter and promoted its title.
      const previous = markers[markers.length - 1];
      if (previous && previous.pageIndex === pageIndex && previous.lineIndex === lineIndex - 1) continue;
      markers.push({ pageIndex, lineIndex, title });
    }
  }
  return markers;
}

function sliceMarkerRecords(pages: PageText[], marker: ChapterMarker, next: ChapterMarker | undefined): LineRecord[] {
  const records: LineRecord[] = [];
  for (let pageIndex = marker.pageIndex; pageIndex < pages.length; pageIndex++) {
    if (next && pageIndex > next.pageIndex) break;
    const pageRecords = pages[pageIndex]!.records;
    const start = pageIndex === marker.pageIndex ? marker.lineIndex + 1 : 0;
    const end = next && pageIndex === next.pageIndex ? next.lineIndex : pageRecords.length;
    records.push(...pageRecords.slice(start, end));
  }
  return records;
}

function sliceMarkerLines(pages: PageText[], marker: ChapterMarker, next: ChapterMarker | undefined): string[] {
  return sliceMarkerRecords(pages, marker, next).map((record) => record.text);
}

function substantialMarkers(pages: PageText[], candidates: ChapterMarker[]): ChapterMarker[] {
  return candidates.filter((marker, index) => {
    const body = sliceMarkerLines(pages, marker, candidates[index + 1]).join(' ');
    return body.replace(/\s+/g, ' ').trim().length >= 80;
  });
}

/**
 * Font + size that carries most of a run of lines (its body prose).
 *
 * Measured per chapter rather than per book: PDF producers embed a fresh font
 * subset for each chapter, so a book-wide winner (`g_d0_f72` here) made every
 * other chapter's ordinary prose look like a second typeface and pushed whole
 * chapters into the system voice — 17,620 of 18,176 sentences in one book.
 */
function bodyStyleOfRecords(records: LineRecord[]): { style: string; size: number } {
  const weights = new Map<string, number>();
  const sizes = new Map<string, number>();
  for (const record of records) {
    if (record.text.length < 12) continue;
    weights.set(record.style, (weights.get(record.style) ?? 0) + record.text.length);
    sizes.set(record.style, record.size);
  }
  const winner = [...weights.entries()].sort((a, b) => b[1] - a[1])[0];
  if (!winner) return { style: '', size: 0 };
  return { style: winner[0], size: sizes.get(winner[0]) ?? 0 };
}

function bodyStyleOf(pages: PageText[]): { style: string; size: number } {
  return bodyStyleOfRecords(pages.flatMap((page) => page.records));
}

/**
 * The typefaces that carry a real share of a chapter's words.
 *
 * A book prints its game/system interface in another face for whole paragraphs.
 * A stray italic or fallback run of two words ("Gabriel said.") is set in a
 * different face too, but it is not a voice of its own: treating every face as
 * one put ordinary prose into the system voice.
 */
function systemStylesOfRecords(records: LineRecord[], body: { style: string; size: number }): Set<string> {
  const styles = new Set<string>();
  if (!body.style) return styles;
  const weights = new Map<string, number>();
  let total = 0;
  for (const record of records) {
    total += record.text.length;
    weights.set(record.style, (weights.get(record.style) ?? 0) + record.text.length);
  }
  const minShare = Math.max(60, total * 0.01);
  for (const [style, chars] of weights) {
    if (style !== body.style && chars >= minShare) styles.add(style);
  }
  return styles;
}

/**
 * Books print their game/system interface in a different typeface at body size
 * ("New Quest: …", stat screens, blue boxes). Anything set in another font at a
 * size close to the prose is treated as that separate voice; headings (all
 * caps, much larger) and footnotes (much smaller) are not.
 */
function recordVoiceHint(record: LineRecord, body: { style: string; size: number }, systemStyles: Set<string>): string | null {
  if (!systemStyles.has(record.style)) return null;
  if (body.size > 0 && (record.size < body.size * 0.85 || record.size > body.size * 1.7)) return null;
  if (record.text.length < 3) return null;
  if (!/[a-z]{2}/.test(record.text)) return null;
  return SYSTEM_VOICE_KEY;
}

/**
 * Turn styled lines into paragraph blocks, carrying the voice hint along with
 * them. Paragraph breaks come from the page geometry (a baseline gap larger than
 * the leading, or an indented first line after a finished sentence) and from a
 * change of typeface. The hint comes from that typeface, or — for the books that
 * print their quest logs in the body face — from the box those lines sit in.
 */
function blocksFromRecords(records: LineRecord[], body: { style: string; size: number }, systemStyles: Set<string>): ContentBlock[] {
  const pageLeft = new Map<number, number>();
  for (const record of records) {
    pageLeft.set(record.pageNumber, Math.min(pageLeft.get(record.pageNumber) ?? record.x, record.x));
  }
  const blocks: ContentBlock[] = [];
  let current: { texts: string[]; hint: string | null; inset: boolean; maxSize: number } | null = null;
  let previous: LineRecord | null = null;
  const finish = () => {
    if (!current) return;
    const text = cleanLine(current.texts.join(' '));
    if (text) {
      const block: ContentBlock = { kind: 'paragraph', text, emphasis: false };
      // Quest logs and stat screens are printed inside an inset box. When a book
      // sets them in the body typeface there is no font signal left, and the box
      // is what remains: every line starts past the paragraph indent, whereas
      // prose starts at the margin and indents only its first line. Headings and
      // footnotes are a different size, so they are excluded here.
      const sizeOk = body.size <= 0 || (current.maxSize <= body.size * 1.35 && current.maxSize >= body.size * 0.8);
      const boxedVoice = current.inset && sizeOk && text.length >= 8 && /[a-z]{2}/.test(text);
      const hint = current.hint ?? (boxedVoice ? SYSTEM_VOICE_KEY : null);
      if (hint) block.voiceHint = hint;
      blocks.push(block);
    }
    current = null;
  };
  for (const record of records) {
    const hint = recordVoiceHint(record, body, systemStyles);
    const left = pageLeft.get(record.pageNumber) ?? record.x;
    const indented = record.x - left > record.h * 0.6;
    const insetLine = record.x - left >= record.h * 1.6;
    const sentenceEnded = Boolean(previous && /[.!?\u2026"'\u201d\u2019)]$/.test(previous.text));
    const samePage = Boolean(previous && previous.pageNumber === record.pageNumber);
    const paragraphGap = Boolean(previous && samePage && previous.y - record.y > record.h * 1.55);
    const continuesAcrossPage = Boolean(previous && !samePage && !sentenceEnded);
    const startsParagraph =
      !current ||
      current.hint !== hint ||
      paragraphGap ||
      (indented && sentenceEnded) ||
      (Boolean(previous) && !samePage && sentenceEnded);
    if (startsParagraph && !continuesAcrossPage) finish();
    if (!current) current = { texts: [], hint, inset: true, maxSize: 0 };
    current.inset = current.inset && insetLine;
    current.maxSize = Math.max(current.maxSize, record.h);
    current.texts.push(record.text);
    previous = record;
  }
  finish();
  return blocks;
}

/** Keys a heading reduces to, with or without the chapter number in front. */
function headingKeys(title: string | undefined, into: Set<string>): void {
  if (!title) return;
  const text = cleanLine(title);
  for (const candidate of [text, text.replace(/^\s*\d{1,3}[.)]?\s+/, ''), text.replace(/^\s*\d{1,3}\s+/, '')]) {
    const key = matchKey(candidate);
    if (key) into.add(key);
  }
}

/**
 * Drop a second printing of a chapter heading from the chapter text.
 *
 * These books set the heading in letterspaced capitals, and when the heading
 * sits above the line the contents map picked, it stays in the chapter before
 * and is read aloud as "T H R E E D E V E…". It is a duplicate of a title the
 * reader already has, so it can go.
 */
function dropRepeatedHeadings(records: LineRecord[], titles: (string | undefined)[]): LineRecord[] {
  const keys = new Set<string>();
  for (const title of titles) headingKeys(title, keys);
  if (!keys.size) return records;
  const titleKeys = [...keys];
  return records.filter((record) => {
    const candidates = [record.text, record.text.replace(/^\s*\d{1,3}[.)]?\s+/, ''), record.text.replace(/^\s*\d{1,3}\s+/, '')]
      .map(matchKey)
      .filter(Boolean);
    if (candidates.some((candidate) => candidate.length > 90)) return true;
    // The printed heading is often only the first part of the title (the rest
    // wraps onto the next line), so a whole-key match is not enough.
    return !candidates.some((candidate) => titleKeys.some((titleKey) => titleKey === candidate
      || (candidate.length >= 8 && (titleKey.startsWith(candidate) || candidate.startsWith(titleKey)))));
  });
}

function pdfChapterUrl(bookId: string, filename: string, index: number): string {
  return `pdf://${encodeURIComponent(bookId)}/${encodeURIComponent(filename || 'book.pdf')}#chapter-${index + 1}`;
}

export interface PdfBookResult {
  chapter: Awaited<ReturnType<typeof processChapter>>;
  chapters: Awaited<ReturnType<typeof processChapter>>[];
  pageCount: number;
  firstChapter: string;
}

/** Extract the complete readable book, starting after the first real heading. */
export async function extractPdfBook(bytes: Uint8Array, filename: string, settings: ReaderSettings): Promise<PdfBookResult> {
  if (!bytes.length) throw new Error('The uploaded PDF is empty.');
  const id = stablePdfId(bytes);
  const loadingTask = getDocument({ data: new Uint8Array(bytes), useSystemFonts: true });
  const pdf = await loadingTask.promise;
  try {
    if (pdf.numPages > MAX_PDF_PAGES) throw new Error(`This PDF has too many pages (${pdf.numPages}). Choose a book under ${MAX_PDF_PAGES} pages.`);
    const rawPages: PageText[] = [];
    let extractedChars = 0;
    for (let pageNumber = 1; pageNumber <= pdf.numPages; pageNumber++) {
      const page = await pdf.getPage(pageNumber);
      const content = await page.getTextContent();
      const extracted = pageFromItems(content.items as unknown[], pageNumber);
      page.cleanup();
      extractedChars += extracted.text.length;
      if (extractedChars > MAX_EXTRACTED_TEXT) throw new Error('This PDF contains more than 8 MB of text. Choose a shorter book or split the file first.');
      rawPages.push(extracted);
    }

    const pages = removeLikelyHeadersAndFooters(rawPages);
    const body = bodyStyleOf(pages);
    const candidates = chapterMarkers(pages);
    const markers = substantialMarkers(pages, candidates);
    if (!markers.length) {
      if (process.env.VOICE_READER_PDF_DEBUG) {
        console.error('[pdf-debug]', JSON.stringify({
          body,
          candidates,
          pages: pages.map((page) => ({ records: page.records.length, lines: linesOf(page.text).length, text: page.text.slice(0, 400) })),
        }, null, 1));
      }
      throw new Error('No substantial chapter heading was found in this PDF. The file may be scanned images or use an unusual chapter format.');
    }

    const bookId = hashString(id);
    const safeName = filename || 'book.pdf';
    const chapters: PdfBookResult['chapters'] = [];
    for (let index = 0; index < markers.length; index++) {
      const marker = markers[index]!;
      const next = markers[index + 1];
      const records = dropRepeatedHeadings(sliceMarkerRecords(pages, marker, next), [
        markers[index - 1]?.title,
        marker.title,
        next?.title,
      ]);
      const chapterBody = bodyStyleOfRecords(records);
      const effectiveBody = chapterBody.style ? chapterBody : body;
      const blocks = blocksFromRecords(records, effectiveBody, systemStylesOfRecords(records, effectiveBody));
      const fullText = blocks.map((block) => block.text).join(' ').trim();
      if (fullText.length < 80) continue;
      const chapter: Chapter = {
        url: pdfChapterUrl(bookId, safeName, chapters.length),
        site: 'pdf',
        title: marker.title,
        storyTitle: safeName.replace(/\.pdf$/i, '') || 'Uploaded PDF',
        author: null,
        nextChapterUrl: null,
        fetchedAt: new Date().toISOString(),
        blocks: blocks.length ? blocks : [{ kind: 'paragraph', text: fullText, emphasis: false } satisfies ContentBlock],
        rawHtmlHash: hashString(`${id}:${chapters.length}:${marker.title}`),
      };
      chapters.push(await processChapter(chapter, { settings }));
    }
    if (!chapters.length) throw new Error('The PDF chapters did not contain enough readable text. This may be a scanned/image-only PDF.');
    for (let index = 0; index < chapters.length - 1; index++) {
      chapters[index] = { ...chapters[index]!, nextChapterUrl: chapters[index + 1]!.url };
    }
    return { chapter: chapters[0]!, chapters, pageCount: pdf.numPages, firstChapter: chapters[0]!.title };
  } finally {
    await pdf.destroy();
  }
}

/** Backwards-compatible single-chapter facade for existing integrations. */
export async function extractPdfChapter(bytes: Uint8Array, filename: string, settings: ReaderSettings) {
  return extractPdfBook(bytes, filename, settings);
}
