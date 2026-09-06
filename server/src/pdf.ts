/**
 * PDF import for the third input mode.
 *
 * PDF files are treated as local user content: they are parsed in memory,
 * never fetched from a URL, and are only returned to the requesting browser.
 * The importer skips cover/front matter and table-of-contents pages, then
 * starts narration at the first word after the first substantial chapter
 * heading. It imports that first chapter only.
 */
import { getDocument } from 'pdfjs-dist/legacy/build/pdf.mjs';
import type { Chapter, ContentBlock, ReaderSettings } from '@voice-reader/core';
import { hashString, processChapter } from '@voice-reader/core';

const MAX_PDF_PAGES = 500;
const MAX_EXTRACTED_TEXT = 8 * 1024 * 1024;
const CHAPTER_HEADING = /^(?:(?:chapter|ch\.)\s+(?:[0-9]+|[ivxlcdm]+|one|two|three|four|five|six|seven|eight|nine|ten)(?:\s*[-:.–—]\s*.*)?|(?:prologue|epilogue|foreword|preface|introduction|part\s+(?:one|1|i))\b.*)$/i;
const TOC_MARKER = /\b(?:table\s+of\s+contents|contents|index)\b/i;
const FRONT_MATTER = /^(?:copyright|published|all rights reserved|dedication|acknowledg(?:e)?ments|also by|about the author|title page|isbn)\b/i;

interface PageText {
  pageNumber: number;
  text: string;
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
    const hasEol = Boolean(item && typeof item === 'object' && (item as { hasEOL?: unknown }).hasEOL);
    return { raw, x, y, index, hasEol };
  }).filter((item) => item.raw.trim());
  if (!positioned.length) return '';
  // Some producers omit coordinates but expose PDF.js's hasEOL marker. Keep
  // those logical lines instead of flattening a whole page into one sentence.
  if (new Set(positioned.map((item) => item.y)).size < 2) {
    return positioned.map((item) => item.raw.trim() + (item.hasEol ? '\n' : ' ')).join('').trim();
  }
  const rows = new Map<number, typeof positioned>();
  for (const item of positioned) {
    const key = Math.round(item.y * 10) / 10;
    const row = rows.get(key) ?? [];
    row.push(item);
    rows.set(key, row);
  }
  return [...rows.entries()]
    .sort(([a], [b]) => b - a)
    .map(([, row]) => row.sort((a, b) => a.x - b.x || a.index - b.index).map((item) => item.raw.trim()).join(' '))
    .join('\n')
    .replace(/\s+(?=(?:Chapter|Ch\.)\s+[0-9ivxlcdm]+\b)/gi, '\n');
}

function cleanLine(line: string): string {
  return line.replace(/\s+/g, ' ').trim();
}

function linesOf(text: string): string[] {
  return text.split(/\r?\n/).map(cleanLine).filter(Boolean);
}

function looksLikeTocPage(text: string): boolean {
  if (TOC_MARKER.test(text.slice(0, 800))) return true;
  const lines = linesOf(text);
  if (lines.length < 4) return false;
  const headingLines = lines.filter((line) => CHAPTER_HEADING.test(line));
  const leaderLines = lines.filter((line) => /\.{3,}\s*\d+\s*$/.test(line) || /\s\d{1,4}$/.test(line));
  return headingLines.length >= 3 || leaderLines.length >= 3;
}

function isChapterHeading(line: string): boolean {
  return CHAPTER_HEADING.test(cleanLine(line));
}

function chooseFirstChapter(pages: PageText[]): { pageIndex: number; lineIndex: number } | null {
  const candidates: Array<{ pageIndex: number; lineIndex: number; score: number }> = [];
  for (let pageIndex = 0; pageIndex < pages.length; pageIndex++) {
    const pageLines = linesOf(pages[pageIndex]!.text);
    const toc = looksLikeTocPage(pages[pageIndex]!.text);
    for (let lineIndex = 0; lineIndex < pageLines.length; lineIndex++) {
      const line = pageLines[lineIndex]!;
      if (!isChapterHeading(line) || FRONT_MATTER.test(line)) continue;
      if (toc && /\.{3,}\s*\d+\s*$/.test(line)) continue;
      const samePage = pageLines.slice(lineIndex + 1).join(' ');
      const following = pages.slice(pageIndex + 1, pageIndex + 3).map((p) => p.text).join(' ');
      const bodyChars = `${samePage} ${following}`.replace(/\b(?:chapter|part)\s+[^ ]+/gi, '').length;
      if (bodyChars < 80) continue;
      // Earliest non-TOC chapter wins; Chapter 1 is only a tie-breaker.
      const score = (toc ? -10000 : 0) - pageIndex * 10 - lineIndex * 0.01
        + (/(?:chapter|ch\.)\s*(?:1|i)\b/i.test(line) ? 1 : 0);
      candidates.push({ pageIndex, lineIndex, score });
    }
  }
  candidates.sort((a, b) => b.score - a.score);
  const best = candidates[0];
  return best ? { pageIndex: best.pageIndex, lineIndex: best.lineIndex } : null;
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

export async function extractPdfChapter(bytes: Uint8Array, filename: string, settings: ReaderSettings) {
  if (!bytes.length) throw new Error('The uploaded PDF is empty.');
  const id = stablePdfId(bytes);
  const parseBytes = new Uint8Array(bytes);
  const loadingTask = getDocument({ data: parseBytes, useSystemFonts: true });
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
    const marker = chooseFirstChapter(pages);
    if (!marker) {
      throw new Error('No substantial chapter heading was found in this PDF. The file may be scanned images or use an unusual chapter format.');
    }

    const firstPageLines = linesOf(pages[marker.pageIndex]!.text);
    const title = firstPageLines[marker.lineIndex] || 'First chapter';
    const contentLines: string[] = [];
    let finished = false;
    for (let pageIndex = marker.pageIndex; pageIndex < pages.length && !finished; pageIndex++) {
      const pageLines = linesOf(pages[pageIndex]!.text);
      const start = pageIndex === marker.pageIndex ? marker.lineIndex + 1 : 0;
      for (let lineIndex = start; lineIndex < pageLines.length; lineIndex++) {
        const line = pageLines[lineIndex]!;
        if (contentLines.length > 0 && isChapterHeading(line)) {
          finished = true;
          break;
        }
        contentLines.push(line);
      }
    }

    const fullText = contentLines.join(' ').replace(/\s+/g, ' ').trim();
    if (fullText.length < 80) {
      throw new Error('The first chapter did not contain enough readable text. This may be a scanned/image-only PDF.');
    }

      const chapter: Chapter = {
      url: `pdf://${hashString(id)}/${encodeURIComponent(filename || 'book.pdf')}`,
      site: 'pdf',
      title,
      storyTitle: filename.replace(/\.pdf$/i, '') || 'Uploaded PDF',
      author: null,
      nextChapterUrl: null,
      fetchedAt: new Date().toISOString(),
      blocks: [{ kind: 'paragraph', text: fullText, emphasis: false } satisfies ContentBlock],
      rawHtmlHash: hashString(id),
    };
    const annotated = await processChapter(chapter, { settings });
    return { chapter: annotated, pageCount: pdf.numPages, firstChapter: title };
  } finally {
    await pdf.destroy();
  }
}
