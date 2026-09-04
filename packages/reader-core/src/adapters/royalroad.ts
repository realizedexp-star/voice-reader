/**
 * Royal Road adapter.
 *
 * Real page structure (verified Aug 2026):
 *  - chapter body:  <div class="chapter-inner chapter-content"> with <p> blocks
 *  - ads / Patreon rows inside the container are <div>s — dropped by the
 *    generic extractor (only <p>/<h1..6>/author-note blocks are kept)
 *  - chapter title: <h1 class="font-white break-word">
 *  - story title:   <h2 class="font-white inline-block">
 *  - next chapter:  <a class="btn btn-primary col-xs-12" href="/fiction/{id}/{slug}/chapter/{cid}/{n}-{slug}">
 *  - og:title is "ChapterTitle - StoryTitle"
 *  - robots.txt allows chapter pages (Disallow only vote/review/report paths)
 */

import type { Chapter, ChapterListItem, ContentBlock, SiteAdapter, StoryInfo } from '../types.js';
import { hashString } from '../hash.js';
import {
  classifyAuthorNotes,
  decodeEntities,
  extractContentBlocks,
  normalizeWhitespace,
} from '../pipeline/extract.js';

const HOST = 'www.royalroad.com';

interface UrlParts {
  fictionId: string | null;
  chapterId: string | null;
  pathname: string;
}

function parseUrl(url: string): UrlParts {
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    return { fictionId: null, chapterId: null, pathname: url };
  }
  const m = u.pathname.match(/^\/fiction\/(\d+)\/([^/]+)\/chapter\/(\d+)\/([^/]+)$/);
  return {
    fictionId: m?.[1] ?? null,
    chapterId: m?.[3] ?? null,
    pathname: u.pathname,
  };
}

export class RoyalRoadAdapter implements SiteAdapter {
  readonly id = 'royalroad';
  readonly name = 'Royal Road';
  readonly hostPatterns = ['royalroad.com', 'royalroadl.com'];
  readonly robotsHost = HOST;
  readonly defaultFilters = { includeAuthorNotes: false, includeComments: false };

  canHandle(url: string): boolean {
    try {
      const h = new URL(url).hostname.toLowerCase();
      return this.hostPatterns.some((p) => h === p || h.endsWith('.' + p));
    } catch {
      return false;
    }
  }

  isChapterUrl(url: string): boolean {
    return parseUrl(url).chapterId !== null;
  }

  isStoryUrl(url: string): boolean {
    try {
      return /^\/fiction\/\d+\/[^/]+\/?$/.test(new URL(url).pathname);
    } catch {
      return false;
    }
  }

  normalizeStoryUrl(url: string): string {
    const u = new URL(url);
    u.search = '';
    u.hash = '';
    u.hostname = HOST;
    const p = parseUrl(u.toString());
    if (!p.fictionId) return u.toString().replace(/\/$/, '');
    // /fiction/{id}/{slug}/... -> /fiction/{id}/{slug}
    const parts = u.pathname.split('/').filter(Boolean);
    return `https://${HOST}/fiction/${p.fictionId}/${parts[2] ?? ''}`.replace(/\/$/, '');
  }

  chapterListUrl(url: string): string {
    return this.normalizeStoryUrl(url);
  }

  extractStory(html: string, url: string): StoryInfo {
    const listingUrl = this.chapterListUrl(url);
    const chapters: ChapterListItem[] = [];
    const rowRe =
      /<tr[^>]*data-url="([^"]+)"[^>]*class="chapter-row"[\s\S]*?<td>\s*<a[^>]*href="[^"]*"[^>]*>([\s\S]*?)<\/a>/g;
    let m: RegExpExecArray | null;
    while ((m = rowRe.exec(html))) {
      const href = m[1]!;
      let title = normalizeWhitespace(decodeEntities((m[2] ?? '').replace(/<[^>]+>/g, ' ')));
      // "1. Beautiful Little Weapon" -> number 1, title without the numeral
      const numMatch = /^(\d+)\.?\s*/.exec(title);
      const number = numMatch ? Number(numMatch[1]) : null;
      if (numMatch) title = title.slice(numMatch[0].length).trim();
      if (!title) title = `Chapter ${number ?? ''}`.trim();
      chapters.push({
        url: href.startsWith('http') ? href : `https://${HOST}${href}`,
        label: number != null ? `Chapter ${number}` : title,
        title,
        number,
      });
    }

    const totalMatch = /data-chapters="(\d+)"/.exec(html);
    const totalChapters = totalMatch ? Number(totalMatch[1]) : chapters.length;
    const titleMatch = /<title>([^<]*?)<\/title>/i.exec(html);
    let title: string | null = normalizeWhitespace((titleMatch?.[1] ?? '').replace(/\s*\|\s*Royal Road\s*$/i, '')) || null;
    if (!title) title = null;
    const authorMatch = /<meta property="books:author" content="([^"]*)"/i.exec(html);
    const author = authorMatch?.[1]?.trim() || null;

    return {
      url: listingUrl,
      site: this.id,
      title,
      author,
      chapters,
      totalChapters: Number.isFinite(totalChapters) ? totalChapters : null,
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

  chapterLabel(url: string): string | null {
    const m = parseUrl(url);
    if (!m.chapterId) return null;
    // chapter number is the leading number of the slug segment "12-title"
    const seg = (url.split('/chapter/')[1] ?? '').split('/')[1] ?? '';
    const num = /^(\d+)/.exec(seg)?.[1] ?? '';
    return num ? `Chapter ${num}` : null;
  }

  extractChapter(html: string, url: string): Chapter {
    const og = /<meta property="og:title" content="([^"]*)"/.exec(html);
    const h1 = /<h1[^>]*class="[^"]*font-white[^"]*break-word[^"]*"[^>]*>([\s\S]*?)<\/h1>/.exec(html);
    const h2 = /<h2[^>]*class="[^"]*font-white[^"]*inline-block[^"]*"[^>]*>([\s\S]*?)<\/h2>/.exec(html);

    const strip = (s: string | undefined): string =>
      normalizeWhitespace((s ?? '').replace(/<[^>]+>/g, ' ')).replace(/&[a-zA-Z#0-9]+;/g, ' ');

    let title = '';
    let storyTitle: string | null = null;
    if (og) {
      const [t, s] = og[1]!.split(' - ');
      title = (t ?? '').trim();
      storyTitle = (s ?? null)?.trim() ?? null;
    }
    if (!title && h1) title = strip(h1[1]);
    if (!storyTitle && h2) storyTitle = strip(h2[1]);

    let blocks: ContentBlock[] = [];
    try {
      blocks = extractContentBlocks(html, {
        containerMarker: 'chapter-content',
        authorNoteMarkers: ['author-note'],
        // donation / nav widgets are rendered inside the container as headings
        dropHeadingPatterns: [
          /^support\s+["\u201c]/i,
          /^(previous chapter|next chapter|fiction index)/i,
        ],
      });
    } catch {
      // container missing -> empty chapter (caller reports a nicer error)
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
    const parts = parseUrl(url);
    if (!parts.fictionId || !parts.chapterId) return null;
    const current = Number(parts.chapterId);
    const re = /href="(\/fiction\/\d+\/[^"]+\/chapter\/(\d+)\/[^"]+)"/g;
    let m: RegExpExecArray | null;
    let best: string | null = null;
    let bestId = Infinity;
    while ((m = re.exec(html))) {
      const href = m[1]!;
      const hrefParts = parseUrl(`https://${HOST}${href}`);
      if (hrefParts.fictionId !== parts.fictionId) continue;
      const id = Number(hrefParts.chapterId);
      if (Number.isFinite(id) && id > current && id < bestId) {
        bestId = id;
        best = href;
      }
    }
    return best ? `https://${HOST}${best}` : null;
  }
}
