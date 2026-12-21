/**
 * Ranobes adapter (ranobes.net).
 *
 * Page structure (from the site's own links and HTML):
 *  - story page:    /novels/{id}-{slug}.html  (title, author span[itemprop=creator])
 *  - chapter list:  /chapters/{id}/  with the rows in
 *                   <script type="application/json" id="chapters-data"> (older pages:
 *                   `window.__DATA__ = {...}` or plain anchors). It prints only the
 *                   newest chapters, newest first, and count_all holds the total.
 *                   robots.txt disallows the page-number listing pages, so the reader never
 *                   fetches later listing pages. Reading forward uses each
 *                   chapter's "Next" link; the list offers the newest chapters
 *                   and a "first" entry that redirects to chapter 1.
 *  - chapter page:  /{slug}-v{rev}-{novelId}/{chapterId}.html
 *  - first chapter: /chapters/{id}/first redirects to chapter 1
 *  - chapter body:  <div id="arrticle"> with <p> paragraphs
 *  - chapter title: <h1 class="title">; the story link sits in a nested div
 *  - navigation:    "Back" / "Chapters list" / "Next" (rel=next) links
 *  - multi-page chapters add ",2", ",3" ... to the chapter id
 *
 * The site sits behind a Cloudflare browser check. Plain requests can get the
 * challenge page; the server's browser fallback (or the user's own cookie and
 * User-Agent in Settings → Site access) is what gets the real page.
 */

import type { Chapter, ChapterListItem, ContentBlock, SiteAdapter, StoryInfo } from '../types.js';
import { hashString } from '../hash.js';
import {
  classifyAuthorNotes,
  decodeEntities,
  extractContentBlocks,
  normalizeWhitespace,
} from '../pipeline/extract.js';

const HOST = 'ranobes.net';
const CHAPTER_PATH = /^\/([^/]+)\/(\d+)(?:,(\d+))?\.html$/;

function parseUrl(url: string): { novelId: string | null; chapterId: string | null; pathname: string; host: string } {
  let u: URL;
  try {
    u = new URL(url, `https://${HOST}/`);
  } catch {
    return { novelId: null, chapterId: null, pathname: url, host: HOST };
  }
  const pathname = u.pathname;
  const novel = /^\/novels\/(\d+)-[^/]+\.html$/.exec(pathname);
  const chapters = /^\/chapters\/(\d+)(?:\/|$)/.exec(pathname);
  const chapter = CHAPTER_PATH.exec(pathname);
  let novelId = novel?.[1] ?? chapters?.[1] ?? null;
  if (!novelId && chapter) {
    // /{slug}-v{rev}-{novelId}/{chapterId}.html — the novel id ends the slug
    novelId = /-(\d+)$/.exec(chapter[1]!)?.[1] ?? null;
  }
  return { novelId, chapterId: chapter?.[2] ?? null, pathname, host: u.hostname.toLowerCase() };
}

function stripTags(html: string): string {
  return normalizeWhitespace(decodeEntities(html.replace(/<[^>]+>/g, ' ')));
}

interface ChapterRow {
  title: string;
  link: string;
}

interface StoryData {
  chapters: ChapterRow[];
  totalChapters: number | null;
  title: string | null;
}

function parseData(parsed: unknown): StoryData | null {
  if (!parsed || typeof parsed !== 'object') return null;
  const obj = parsed as { chapters?: unknown; count_all?: unknown; book_title?: unknown };
  if (!Array.isArray(obj.chapters)) return null;
  const chapters = obj.chapters
    .filter((c): c is { title: string; link: string } =>
      !!c && typeof c === 'object' && typeof (c as ChapterRow).link === 'string' && typeof (c as ChapterRow).title === 'string')
    .map((c) => ({ title: String(c.title), link: String(c.link) }));
  const total = Number(obj.count_all ?? 0);
  const title = typeof obj.book_title === 'string' ? stripTags(obj.book_title) : '';
  return {
    chapters,
    totalChapters: Number.isFinite(total) && total > 0 ? total : null,
    title: title || null,
  };
}

/** Read the chapter rows from the `chapters-data` JSON script or `window.__DATA__`. */
function readData(html: string): StoryData | null {
  const tag = /<script[^>]*\bid=["']chapters-data["'][^>]*>([\s\S]*?)<\/script>/i.exec(html);
  if (tag) {
    try {
      const parsed = parseData(JSON.parse(tag[1]!.trim()));
      if (parsed) return parsed;
    } catch {
      /* fall through to the older inline form */
    }
  }
  const marker = 'window.__DATA__';
  const at = html.indexOf(marker);
  if (at < 0) return null;
  const eq = html.indexOf('=', at + marker.length);
  const start = eq < 0 ? -1 : html.indexOf('{', eq);
  if (start < 0) return null;
  let depth = 0;
  let inString = false;
  let quote = '';
  let escaped = false;
  for (let i = start; i < html.length; i++) {
    const ch = html[i]!;
    if (inString) {
      if (escaped) escaped = false;
      else if (ch === '\\') escaped = true;
      else if (ch === quote) inString = false;
      continue;
    }
    if (ch === '"' || ch === "'") {
      inString = true;
      quote = ch;
      continue;
    }
    if (ch === '{') depth++;
    else if (ch === '}') {
      depth--;
      if (depth === 0) {
        try {
          return parseData(JSON.parse(html.slice(start, i + 1)));
        } catch {
          return null;
        }
      }
    }
  }
  return null;
}

/** Plain anchor scan for themes that render the list on the page itself. */
function readAnchorRows(html: string, novelId: string | null): ChapterRow[] {
  const rows: ChapterRow[] = [];
  const re = /<a[^>]*href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(html))) {
    let path: string;
    try {
      path = new URL(m[1]!, `https://${HOST}/`).pathname;
    } catch {
      continue;
    }
    const chapter = CHAPTER_PATH.exec(path);
    if (!chapter) continue;
    if (novelId && !chapter[1]!.endsWith(`-${novelId}`)) continue;
    const title = stripTags(m[2] ?? '');
    if (!title) continue;
    rows.push({ title, link: `https://${HOST}${path}` });
  }
  return rows;
}

function chapterNumber(title: string): number | null {
  const m = /^(?:chapter|ch\.?)\s*(\d+(?:\.\d+)?)/i.exec(title);
  if (!m) return null;
  const n = Number(m[1]);
  return Number.isFinite(n) ? n : null;
}

function toChapterItems(rows: ChapterRow[]): ChapterListItem[] {
  const items = rows.map((row) => {
    const title = row.title.replace(/^\d+\.\s*/, '').trim() || 'Chapter';
    const number = chapterNumber(title);
    return {
      url: row.link,
      label: number != null ? `Chapter ${number}` : title,
      title,
      number,
    };
  });
  // The chapter list is printed newest first. Put it back in reading order
  // (oldest first) when the numbering shows it is reversed.
  const first = items[0]?.number;
  const last = items[items.length - 1]?.number;
  if (first != null && last != null && first > last) items.reverse();
  return items;
}

export class RanobesAdapter implements SiteAdapter {
  readonly id = 'ranobes';
  readonly name = 'Ranobes';
  readonly hostPatterns = [HOST, 'www.ranobes.net'];
  readonly robotsHost = HOST;
  readonly defaultFilters = { includeAuthorNotes: false, includeComments: false };

  canHandle(url: string): boolean {
    try {
      const h = new URL(url).hostname.toLowerCase();
      return h === HOST || h.endsWith(`.${HOST}`);
    } catch {
      return false;
    }
  }

  private isChapterPath(pathname: string): boolean {
    return CHAPTER_PATH.test(pathname);
  }

  isChapterUrl(url: string): boolean {
    try {
      return this.isChapterPath(new URL(url).pathname);
    } catch {
      return false;
    }
  }

  isStoryUrl(url: string): boolean {
    try {
      const p = new URL(url).pathname;
      return /^\/novels\/\d+-[^/]+\.html$/.test(p) || /^\/chapters\/\d+\/?$/.test(p);
    } catch {
      return false;
    }
  }

  normalizeStoryUrl(url: string): string {
    return this.chapterListUrl(url);
  }

  /** The chapters page for a story, chapters, or chapter URL. Later pages are
   *  robots-disallowed, so a page number is dropped and page one is used. */
  chapterListUrl(url: string): string {
    const novelId = parseUrl(url).novelId;
    if (!novelId) return url.replace(/\/+$/, '');
    return `https://${HOST}/chapters/${novelId}/`;
  }

  extractStory(html: string, url: string): StoryInfo {
    const listingUrl = this.chapterListUrl(url);
    const parts = parseUrl(listingUrl);
    const data = readData(html);
    const rows = data?.chapters ?? readAnchorRows(html, parts.novelId);
    const chapters = toChapterItems(rows);
    // Only the newest chapters are listed, and robots.txt disallows the later
    // listing pages. Offer the first chapter as a redirect entry so reading can
    // start at chapter 1 and continue through each chapter's "Next" link.
    if (parts.novelId && chapters[0]?.number !== 1) {
      chapters.unshift({
        url: `https://${HOST}/chapters/${parts.novelId}/first`,
        label: 'Start from Chapter 1',
        title: 'Chapter 1',
        number: 1,
      });
    }

    const titleTag = /<title>([\s\S]*?)<\/title>/i.exec(html)?.[1] ?? '';
    const title =
      data?.title ||
      stripTags(titleTag)
        .replace(/\s*\|\s*Chapters\b.*$/i, '')
        .replace(/\s*[-|]\s*RANOBES.*$/i, '')
        .trim() || null;
    const author = stripTags(/<span[^>]*itemprop=["']creator["'][^>]*>([\s\S]*?)<\/span>/i.exec(html)?.[1] ?? '') || null;

    return {
      url: listingUrl,
      site: this.id,
      title: title || null,
      author,
      chapters,
      totalChapters: data?.totalChapters ?? chapters.length,
      page: 1,
      hasMore: false,
      nextPageUrl: null,
    };
  }

  normalizeChapterUrl(url: string): string {
    const u = new URL(url);
    u.search = '';
    u.hash = '';
    u.hostname = HOST;
    return u.toString().replace(/\/$/, '');
  }

  chapterLabel(): string | null {
    // Chapter numbers are only printed in the page title, not in the URL.
    return null;
  }

  storyKey(url: string): string {
    const novelId = parseUrl(this.normalizeChapterUrl(url)).novelId;
    return `ranobes:${novelId ?? HOST}`;
  }

  extractChapter(html: string, url: string): Chapter {
    const h1 = /<h1[^>]*class="[^"]*title[^"]*"[^>]*>([\s\S]*?)<\/h1>/i.exec(html)?.[1]
      ?? /<h1[^>]*>([\s\S]*?)<\/h1>/i.exec(html)?.[1]
      ?? '';
    // The h1 holds the title, then a hidden separator and the story link (div).
    const h1Title = stripTags(h1.replace(/<div[\s\S]*$/i, '').replace(/<span[^>]*hidden[^>]*>[\s\S]*$/i, '')).replace(/\s*[|\-]\s*$/, '');
    const metaTitle = /<meta[^>]*property="og:title"[^>]*content="([^"]*)"/i.exec(html)?.[1];
    const titleTag = /<title>([\s\S]*?)<\/title>/i.exec(html)?.[1] ?? '';
    const title =
      h1Title ||
      stripTags(metaTitle ?? '') ||
      stripTags(titleTag).replace(/\s*\|\s*RANOBES.*$/i, '').trim();

    const storyAnchor = /<a[^>]*href="[^"]*\/novels\/\d+-[^"]*"[^>]*>([\s\S]*?)<\/a>/i.exec(html)?.[1];
    const storyTitle = stripTags(storyAnchor ?? '') || null;

    let blocks: ContentBlock[] = [];
    try {
      blocks = extractContentBlocks(html, {
        containerMarker: 'arrticle',
        authorNoteMarkers: ['author-note'],
      });
    } catch {
      blocks = [];
    }
    blocks = classifyAuthorNotes(blocks);

    return {
      url: this.normalizeChapterUrl(url),
      site: this.id,
      title,
      storyTitle,
      author: null,
      nextChapterUrl: this.extractNextChapterUrl(html, url),
      fetchedAt: new Date().toISOString(),
      blocks,
      rawHtmlHash: hashString(html),
    };
  }

  extractNextChapterUrl(html: string, url: string): string | null {
    const current = parseUrl(url);
    const relNext = /<a[^>]*rel="next"[^>]*href="([^"]+)"[^>]*>/i.exec(html)?.[1]
      ?? /<a[^>]*href="([^"]+)"[^>]*rel="next"[^>]*>/i.exec(html)?.[1];
    const anchorNext = /<a[^>]*href="([^"]+)"[^>]*>\s*Next\s*<\/a>/i.exec(html)?.[1];
    const href = relNext ?? anchorNext;
    if (href) {
      let next: URL;
      try {
        next = new URL(href, url);
      } catch {
        return null;
      }
      const parts = parseUrl(next.toString());
      if (!parts.chapterId) return null;
      // ",2.html" continues the same chapter; it is not the next chapter.
      if (current.chapterId && parts.chapterId === current.chapterId) return null;
      return `https://${HOST}${next.pathname}`;
    }
    return null;
  }
}
