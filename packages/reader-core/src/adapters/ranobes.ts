/**
 * Ranobes adapter (ranobes.net).
 *
 * Page structure (from WebToEpub's RanobesNetParser and the site's own links):
 *  - story page:    /novels/{id}-{slug}.html  (title h1.title, author span[itemprop=creator] a)
 *  - chapter list:  /chapters/{id}/  with the ordered list in a `window.__DATA__ = {...}`
 *                   script ({ chapters: [{ title, link }], pages_count }) — older
 *                   themes also render the links as plain anchors
 *  - chapter page:  /{slug}-v{rev}-{novelId}/{chapterId}.html
 *  - chapter body:  <div id="arrticle"> with <p> paragraphs
 *  - chapter title: <h1 class="title">
 *  - navigation:    "Back" / "Chapters list" / "Next" links
 *  - multi-page chapters add ",2", ",3" ... to the chapter id
 *
 * The site sits behind a Cloudflare browser check. Plain requests get the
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

/** Read the chapter rows and page count from the `window.__DATA__` script. */
function readData(html: string): { chapters: ChapterRow[]; pagesCount: number } | null {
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
          const parsed = JSON.parse(html.slice(start, i + 1)) as {
            chapters?: { title?: unknown; link?: unknown }[];
            pages_count?: unknown;
          };
          const chapters = (parsed.chapters ?? [])
            .filter((c) => typeof c.link === 'string' && typeof c.title === 'string')
            .map((c) => ({ title: String(c.title), link: String(c.link) }));
          const pagesCount = Number(parsed.pages_count ?? 0);
          return { chapters, pagesCount: Number.isFinite(pagesCount) ? pagesCount : 0 };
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

  /** The chapters page for a story, chapters, or chapter URL; keeps a page number. */
  chapterListUrl(url: string): string {
    const page = /^\/chapters\/\d+\/page\/(\d+)/.exec(parseUrl(url).pathname)?.[1];
    const novelId = parseUrl(url).novelId;
    if (!novelId) return url.replace(/\/+$/, '');
    return `https://${HOST}/chapters/${novelId}/${page ? `page/${page}/` : ''}`;
  }

  extractStory(html: string, url: string, opts: { page?: number } = {}): StoryInfo {
    const listingUrl = this.chapterListUrl(url);
    const parts = parseUrl(listingUrl);
    const data = readData(html);
    let rows = data?.chapters ?? readAnchorRows(html, parts.novelId);
    let pagesCount = data?.pagesCount ?? 0;
    if (!pagesCount && rows.length) {
      // Older markup keeps the numeric pager as links to ?page=N or page/N.
      const max = Math.max(0, ...[...html.matchAll(/\/(?:chapters\/\d+)\/page\/(\d+)\//g)].map((m) => Number(m[1])));
      pagesCount = max;
    }
    const chapters = toChapterItems(rows);
    const pageMatch = /\/page\/(\d+)/.exec(parts.pathname);
    const page = opts.page ?? (pageMatch ? Number(pageMatch[1]) : 1);
    const hasMore = pagesCount > page;
    const base = `https://${HOST}/chapters/${parts.novelId}/`;

    const titleTag = /<title>([\s\S]*?)<\/title>/i.exec(html)?.[1] ?? '';
    const title =
      stripTags(titleTag)
        .replace(/\s*\|\s*Chapters\s*-\s*RANOBES.*$/i, '')
        .replace(/\s*[-|]\s*RANOBES.*$/i, '')
        .trim() || null;
    const author = stripTags(/<span[^>]*itemprop=["']creator["'][^>]*>([\s\S]*?)<\/span>/i.exec(html)?.[1] ?? '') || null;

    return {
      url: listingUrl,
      site: this.id,
      title: title || null,
      author,
      chapters,
      totalChapters: pagesCount && parts.novelId ? null : chapters.length,
      page: Number.isFinite(page) ? page : 1,
      hasMore,
      nextPageUrl: hasMore ? `${base}page/${page + 1}/` : null,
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
    const metaTitle = /<meta[^>]*property="og:title"[^>]*content="([^"]*)"/i.exec(html)?.[1];
    const titleTag = /<title>([\s\S]*?)<\/title>/i.exec(html)?.[1] ?? '';
    const title =
      stripTags(h1) ||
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
