/**
 * PDF import for the third input mode.
 *
 * PDFs are parsed in memory and are never fetched from a URL. The importer
 * ignores front matter/table-of-contents material, finds every substantial
 * chapter heading, and returns a linked chapter list so the normal player can
 * move through the whole book.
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

interface PageText {
  pageNumber: number;
  text: string;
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

function pageTextFromItems(items: unknown[]): string {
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
    return { raw, x, y, h, index, hasEol, dropCap: false };
  }).filter((item) => item.raw.trim());
  if (!positioned.length) return '';
  if (new Set(positioned.map((item) => item.y)).size < 2) {
    return positioned.map((item) => item.raw.trim() + (item.hasEol ? '\n' : ' ')).join('').trim();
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
  return [...rows.entries()]
    .sort(([a], [b]) => b - a)
    .map(([, row]) => {
      const sorted = row.sort((a, b) => a.x - b.x || a.index - b.index);
      let line = '';
      sorted.forEach((item, index) => {
        const text = item.raw.trim();
        // A drop cap runs straight into the rest of its word: "T" + "he" = "The".
        line += index > 0 && !sorted[index - 1]!.dropCap ? ` ${text}` : text;
      });
      return line;
    })
    .join('\n')
    .replace(/\s+(?=(?:Chapter|Ch\.)\s+(?:[0-9ivxlcdm]+|[a-z]+(?:[- ]+[a-z]+)?)\b)/gi, '\n');
}

function cleanLine(line: string): string {
  return line.replace(/\s+/g, ' ').trim();
}

function linesOf(text: string): string[] {
  // PDF text items are sometimes returned as one long line even when the
  // source visibly has separate headings. Split before chapter headings so a
  // contents entry and the real heading can be evaluated independently.
  const headingBreak = new RegExp(`\\s+(?=(?:${CHAPTER_PREFIX})\\b)`, 'gi');
  const headingAndBodyBreak = new RegExp(`^(\\s*(?:${CHAPTER_PREFIX}))(\\s+[A-Z][a-z])`, 'gim');
  const withHeadingBreaks = text
    .replace(headingBreak, '\n')
    // Text-only PDFs often omit line endings after a heading. Preserve the
    // first body word instead of swallowing it into the heading title.
    .replace(headingAndBodyBreak, '$1\n$2');
  return withHeadingBreaks.split(/\r?\n/).map(cleanLine).filter(Boolean);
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

function isChapterHeading(line: string): boolean {
  return CHAPTER_HEADING.test(cleanLine(line));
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
  return pages.map((page) => ({
    ...page,
    text: page.text.split(/\r?\n/).map(cleanLine).filter((line) => line && !boilerplate.has(line)).join('\n'),
  }));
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
  let expected = 1;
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
        const single = matchKey(lines[lineIndex]!);
        // A long title is often wrapped over two lines.
        const wrapped = matchKey(`${lines[lineIndex]} ${lines[lineIndex + 1] ?? ''}`);
        const endLine = single === needle ? lineIndex : wrapped === needle ? lineIndex + 1 : -1;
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
  if (fromHeadings.length) return fromHeadings;
  const contents = contentsEntries(pages);
  if (contents) {
    const fromContents = contentsMarkers(pages, contents.entries, contents.lastPageIndex);
    if (fromContents?.length) return fromContents;
  }
  return [];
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

function sliceMarkerLines(pages: PageText[], marker: ChapterMarker, next: ChapterMarker | undefined): string[] {
  const lines: string[] = [];
  for (let pageIndex = marker.pageIndex; pageIndex < pages.length; pageIndex++) {
    if (next && pageIndex > next.pageIndex) break;
    const pageLines = linesOf(pages[pageIndex]!.text);
    const start = pageIndex === marker.pageIndex ? marker.lineIndex + 1 : 0;
    const end = next && pageIndex === next.pageIndex ? next.lineIndex : pageLines.length;
    lines.push(...pageLines.slice(start, end));
  }
  return lines;
}

function substantialMarkers(pages: PageText[], candidates: ChapterMarker[]): ChapterMarker[] {
  return candidates.filter((marker, index) => {
    const body = sliceMarkerLines(pages, marker, candidates[index + 1]).join(' ');
    return body.replace(/\s+/g, ' ').trim().length >= 80;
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
      const text = pageTextFromItems(content.items as unknown[]);
      page.cleanup();
      extractedChars += text.length;
      if (extractedChars > MAX_EXTRACTED_TEXT) throw new Error('This PDF contains more than 8 MB of text. Choose a shorter book or split the file first.');
      rawPages.push({ pageNumber, text });
    }

    const pages = removeLikelyHeadersAndFooters(rawPages);
    const candidates = chapterMarkers(pages);
    const markers = substantialMarkers(pages, candidates);
    if (!markers.length) {
      throw new Error('No substantial chapter heading was found in this PDF. The file may be scanned images or use an unusual chapter format.');
    }

    const bookId = hashString(id);
    const safeName = filename || 'book.pdf';
    const chapters: PdfBookResult['chapters'] = [];
    for (let index = 0; index < markers.length; index++) {
      const marker = markers[index]!;
      const next = markers[index + 1];
      const contentLines = sliceMarkerLines(pages, marker, next);
      const fullText = contentLines.join(' ').replace(/\s+/g, ' ').trim();
      if (fullText.length < 80) continue;
      const chapter: Chapter = {
        url: pdfChapterUrl(bookId, safeName, chapters.length),
        site: 'pdf',
        title: marker.title,
        storyTitle: safeName.replace(/\.pdf$/i, '') || 'Uploaded PDF',
        author: null,
        nextChapterUrl: null,
        fetchedAt: new Date().toISOString(),
        blocks: [{ kind: 'paragraph', text: fullText, emphasis: false } satisfies ContentBlock],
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
