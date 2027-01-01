/**
 * Novel Phoenix adapter.
 *
 * Real page structure (verified Aug 2026):
 *  - chapter body:  <div class="d-chapter-content font_default"> with <p>s
 *    (often wrapped in an inner <div class="clearfix font_default">)
 *  - chapter title: <span class="chapter-title">Chapter N : Subtitle</span>
 *  - story title:   the <a> right before the chapter-title span; also the
 *    <title> is "Story - Chapter N : Sub - Novel Phoenix"
 *  - next chapter:  <a rel="next" href="/novel/{slug}/chapter-{n+1}"> (fallback:
 *    numeric scan)
 *  - translator/editor notes appear as plain <p>s prefixed "Translator:" etc.
 *    -> classified as authorNote (filterable via settings)
 *  - robots.txt carries Content-Signals: ai-train=no, use=reference — the
 *    engine honors these (no off-device LLM tone analysis without opt-in)
 */

import type { Chapter, ChapterListItem, ContentBlock, SiteAdapter, StoryInfo } from '../types.js';
import { hashString } from '../hash.js';
import {
  classifyAuthorNotes,
  decodeEntities,
  extractContentBlocks,
  normalizeWhitespace,
} from '../pipeline/extract.js';

const HOST = 'novelphoenix.com';

export class NovelPhoenixAdapter implements SiteAdapter {
  readonly id = 'novelphoenix';
  readonly name = 'Novel Phoenix';
  readonly hostPatterns = ['novelphoenix.com'];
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
    return /\/novel\/[^/]+\/chapter-\d+/.test(new URL(url).pathname);
  }

  isStoryUrl(url: string): boolean {
    return /\/novel\/[^/]+$/.test(new URL(url).pathname);
  }

  normalizeStoryUrl(url: string): string {
    const u = new URL(url);
    u.search = '';
    u.hash = '';
    const m = /\/novel\/([^/]+)/.exec(u.pathname);
    return m ? `https://${HOST}/novel/${m[1]}` : u.toString().replace(/\/+$/, '');
  }

  chapterListUrl(url: string): string {
    const story = this.normalizeStoryUrl(url);
    const page = new URL(url).searchParams.get('page');
    return page ? `${story}/chapters?page=${page}` : `${story}/chapters`;
  }

  extractStory(html: string, url: string, opts: { page?: number } = {}): StoryInfo {
    const requestedPage = opts.page ?? Number(new URL(url).searchParams.get('page') ?? 1);
    const page = Number.isFinite(requestedPage) && requestedPage > 0 ? requestedPage : 1;
    const listingUrl = this.chapterListUrl(url);
    const chapters: ChapterListItem[] = [];
    // List items carry an optional title attribute; the live layout omits it and
    // puts the chapter name only in <strong class="chapter-title">.
    const rowRe = /<li><a href="([^"]*chapter-(\d+)[^"]*)"(?:[^>]*?\stitle="([^"]*)")?[^>]*>([\s\S]*?)<\/a><\/li>/g;
    let m: RegExpExecArray | null;
    while ((m = rowRe.exec(html))) {
      const href = m[1]!;
      const number = Number(m[2]);
      const attrTitle = normalizeWhitespace(decodeEntities(m[3] ?? ''));
      const strong = /<strong class="chapter-title">([\s\S]*?)<\/strong>/.exec(m[4] ?? '');
      const title =
        normalizeWhitespace(decodeEntities((strong?.[1] ?? '').replace(/<[^>]+>/g, ' '))) || attrTitle;
      chapters.push({
        url: href.startsWith('http') ? href : `https://${HOST}${href}`,
        label: `Chapter ${number}`,
        title: title || `Chapter ${number}`,
        number,
      });
    }

    const totalMatch = /max="(\d+)"[\s\S]{0,80}placeholder="Enter Chapter No"/.exec(html);
    const totalChapters = totalMatch ? Number(totalMatch[1]) : null;

    const titleMatch = /<title>([^<]*?)<\/title>/i.exec(html);
    let title: string | null = normalizeWhitespace(
      decodeEntities(titleMatch?.[1] ?? '')
        .replace(/\s*Novel Chapters\s*-\s*Novel Phoenix\s*$/i, '')
        .replace(/\s*-\s*Novel Phoenix\s*$/i, '')
    );
    if (!title) title = null;
    const authorMatch = /<span itemprop="author">([^<]*)<\/span>/i.exec(html);
    const author = authorMatch?.[1]?.trim() || null;

    // The pager lists every page link (?page=1 … page=N). Use the highest one so
    // the last, shorter page does not claim another empty page follows.
    const pageNums: number[] = [];
    for (const pm of html.matchAll(/[?&]page=(\d+)/g)) pageNums.push(Number(pm[1]));
    const lastPage = pageNums.length ? Math.max(...pageNums) : null;
    const hasMore =
      lastPage != null
        ? page < lastPage
        : totalChapters != null
          ? page * Math.max(1, chapters.length) < totalChapters
          : false;
    const nextPageUrl = hasMore ? `${listingUrl.split('?')[0]}?page=${page + 1}` : null;

    return {
      url: listingUrl,
      site: this.id,
      title,
      author,
      chapters,
      totalChapters: totalChapters != null && Number.isFinite(totalChapters) ? totalChapters : null,
      page,
      hasMore,
      nextPageUrl,
    };
  }

  normalizeChapterUrl(url: string): string {
    const u = new URL(url);
    u.search = '';
    u.hash = '';
    return u.toString().replace(/\/+$/, '');
  }

  chapterLabel(url: string): string | null {
    const m = /chapter-(\d+)/.exec(new URL(url).pathname);
    return m ? `Chapter ${m[1]}` : null;
  }

  extractChapter(html: string, url: string): Chapter {
    const titleTag = /<title>([\s\S]*?)<\/title>/.exec(html)?.[1] ?? '';
    const span = /<span class="chapter-title">([\s\S]*?)<\/span>/.exec(html)?.[1];
    const title = normalizeWhitespace(decodeEntities(span ?? '')) || titleTag.trim();

    // Story title: the booktitle link, then <title> in either of its formats
    // ("Story - Chapter N : Sub - Novel Phoenix" or, live now,
    // "Chapter N - Story - Novel Phoenix"), then the anchor before the title span.
    let storyTitle: string | null = null;
    const book = /<a[^>]*class="[^"]*\bbooktitle\b[^"]*"[^>]*>([\s\S]*?)<\/a>/.exec(html);
    if (book) {
      const text = normalizeWhitespace(decodeEntities(book[1]!.replace(/<[^>]+>/g, ' ')));
      if (text) storyTitle = text;
    }
    if (!storyTitle) {
      const titleMatch = titleTag.match(/^(.+?)\s*-\s*Chapter\s/i);
      if (titleMatch) storyTitle = titleMatch[1]!.trim();
    }
    if (!storyTitle) {
      const lead = titleTag.match(/^Chapter\s+\d+\s+-\s+(.+?)\s+-\s+Novel Phoenix\s*$/i);
      if (lead) storyTitle = lead[1]!.trim();
    }
    if (!storyTitle) {
      const anchor = /<a[^>]*>([\s\S]*?)<\/a>\s*<span class="chapter-title">/.exec(html);
      if (anchor) storyTitle = normalizeWhitespace(decodeEntities(anchor[1]!));
    }

    let blocks: ContentBlock[] = [];
    try {
      blocks = extractContentBlocks(html, {
        containerMarker: 'd-chapter-content',
        authorNoteMarkers: [],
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
    // Prefer rel="next"
    const rel = /<a[^>]*rel="next"[^>]*href="([^"]+)"/i.exec(html);
    if (rel) return new URL(rel[1]!, url).toString();

    // Fallback: numeric scan of /novel/{slug}/chapter-{n}
    const path = new URL(url).pathname;
    const slugMatch = /\/novel\/([^/]+)\/chapter-(\d+)/.exec(path);
    if (!slugMatch) return null;
    const slug = slugMatch[1]!;
    const current = Number(slugMatch[2]!);
    const re = new RegExp(`href="(/novel/${escapeRegExp(slug)}/chapter-(\\d+))"`, 'g');
    let m: RegExpExecArray | null;
    let best: string | null = null;
    let bestN = Infinity;
    while ((m = re.exec(html))) {
      const n = Number(m[2]);
      if (Number.isFinite(n) && n > current && n < bestN) {
        bestN = n;
        best = m[1]!;
      }
    }
    return best ? `https://${HOST}${best}` : null;
  }
}

function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}
