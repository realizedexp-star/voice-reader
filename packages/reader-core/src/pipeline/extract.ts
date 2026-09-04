/**
 * HTML -> structured content extraction shared by site adapters.
 *
 * Adapters declare a container marker (a class/id on the chapter body) and a
 * metadata extractor; this module walks the container and produces clean
 * `ContentBlock`s: paragraphs (with emphasis flags), headings, author's
 * notes, and scene breaks. Everything else (ads, nav, scripts, widgets) is
 * dropped without site-specific rules beyond the container marker.
 *
 * The module works in any runtime: it uses a real DOM when one is available
 * (browsers) and a small purpose-built regex DOM otherwise (Node, React
 * Native). Only the shapes real sites emit are supported — see tests.
 */

import type { ContentBlock } from '../types.js';

const BLOCK_TAGS = new Set(['p', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'blockquote']);
const SKIP_TAGS = new Set([
  'script', 'style', 'noscript', 'template', 'svg', 'iframe', 'form', 'nav',
  'button', 'input', 'select', 'textarea', 'canvas', 'audio', 'video', 'figure',
]);

// ---------------------------------------------------------------------------
// Minimal node model used by the regex fallback and shared by both paths.
// ---------------------------------------------------------------------------

interface VrNode {
  nodeType: number;
  textContent: string | null;
}

interface VrElement extends VrNode {
  tagName: string;
  attributes: Record<string, string>;
  children: VrNode[];
  getAttribute(name: string): string | null;
  childNodes: VrNode[];
}

interface VrParser {
  parseFromString(html: string, mime: string): { body: VrElement };
}

// ---------------------------------------------------------------------------
// Entity decoding
// ---------------------------------------------------------------------------

const NAMED_ENTITIES: Record<string, string> = {
  amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ',
  mdash: '\u2014', ndash: '\u2013', hellip: '\u2026', lsaquo: '\u2039',
  rsaquo: '\u203a', laquo: '\u00ab', raquo: '\u00bb', ldquo: '\u201c',
  rdquo: '\u201d', lsquo: '\u2018', rsquo: '\u2019', sbquo: '\u201a',
  bdquo: '\u201e', dagger: '\u2020', Dagger: '\u2021', bull: '\u2022',
  middot: '\u00b7', rarr: '\u2192', larr: '\u2190', darr: '\u2193',
  uarr: '\u2191', harr: '\u2194', trade: '\u2122', reg: '\u00ae',
  copy: '\u00a9', deg: '\u00b0', plusmn: '\u00b1', frac12: '\u00bd',
  frac13: '\u2153', frac23: '\u2154', frac14: '\u00bc', frac34: '\u00be',
  times: '\u00d7', divide: '\u00f7', infin: '\u221e', minus: '\u2212',
  radic: '\u221a', sdot: '\u22c5', asymp: '\u2248', ne: '\u2260',
  le: '\u2264', ge: '\u2265', empty: '\u2205', sum: '\u2211',
  prod: '\u220f', int: '\u222b', part: '\u2202', and: '\u2227', or: '\u2228',
  not: '\u00ac', there4: '\u2234', prime: '\u2032', Prime: '\u2033',
  check: '\u2713', cross: '\u2717', star: '\u2606', spades: '\u2660',
  clubs: '\u2663', hearts: '\u2665', diams: '\u2666', euro: '\u20ac',
  pound: '\u00a3', yen: '\u00a5', cent: '\u00a2',
};

export function decodeEntities(text: string): string {
  return text.replace(
    /&(#x?[0-9a-fA-F]+|[a-zA-Z][a-zA-Z0-9]*);/g,
    (m, code: string) => {
      if (code.startsWith('#x') || code.startsWith('#X')) {
        const n = Number.parseInt(code.slice(2), 16);
        return Number.isFinite(n) ? String.fromCodePoint(n) : m;
      }
      if (code.startsWith('#')) {
        const n = Number.parseInt(code.slice(1), 10);
        return Number.isFinite(n) ? String.fromCodePoint(n) : m;
      }
      return NAMED_ENTITIES[code] ?? m;
    }
  );
}

// ---------------------------------------------------------------------------
// Text helpers
// ---------------------------------------------------------------------------

export function elementText(el: VrElement): { text: string; hasEmphasis: boolean } {
  let text = '';
  let emphasis = false;
  const walk = (node: VrNode) => {
    if (node.nodeType === 3) {
      text += node.textContent ?? '';
      return;
    }
    const e = node as VrElement;
    const tag = e.tagName.toLowerCase();
    if (SKIP_TAGS.has(tag)) return;
    if (tag === 'br') {
      text += ' ';
      return;
    }
    if (['em', 'i', 'strong', 'b'].includes(tag)) emphasis = true;
    for (const child of e.childNodes) walk(child);
  };
  for (const child of el.childNodes) walk(child);
  return { text, hasEmphasis: emphasis };
}

export function normalizeWhitespace(text: string): string {
  return text.replace(/\u00a0/g, ' ').replace(/\s+/g, ' ').trim();
}

export function isSceneBreakText(text: string): boolean {
  const t = text.replace(/\s+/g, '');
  if (!t) return true;
  return /^[•~—\-_=·‒–*.\u2666]+$/.test(t) && t.length <= 24;
}

// ---------------------------------------------------------------------------
// Container walking
// ---------------------------------------------------------------------------

export interface ExtractOptions {
  /** class or id substring that identifies the chapter body container. */
  containerMarker: string;
  /** Class substrings that mark an author's note container. */
  authorNoteMarkers?: string[];
  /** Drop the first N paragraph blocks (some sites prepend boilerplate). */
  skipFirstBlocks?: number;
  /** Headings matching any of these patterns are dropped (site widgets like
   *  RoyalRoad's donation row rendered as <h5>). */
  dropHeadingPatterns?: RegExp[];
}

export function extractContentBlocks(html: string, opts: ExtractOptions): ContentBlock[] {
  const container = parseContainer(html, opts.containerMarker);
  if (!container) {
    throw new Error(`content container "${opts.containerMarker}" not found in page`);
  }

  const blocks: ContentBlock[] = [];
  const walk = (node: VrElement, brRun: number) => {
    let brCount = brRun;
    for (const child of node.childNodes) {
      if (child.nodeType !== 1) continue;
      const el = child as VrElement;
      const tag = el.tagName.toLowerCase();
      if (tag === 'br') {
        brCount += 1;
        continue;
      }
      if (brCount >= 2) {
        blocks.push({ kind: 'sceneBreak', text: '\u22EE', emphasis: false });
      }
      brCount = 0;
      if (SKIP_TAGS.has(tag)) continue;

      if (tag === 'p' || /^h[1-6]$/.test(tag)) {
        const { text, hasEmphasis } = elementText(el);
        const clean = normalizeWhitespace(decodeEntities(text));
        if (!clean) continue;
        const kind = /^h[1-6]$/.test(tag) ? 'heading' : 'paragraph';
        if (
          kind === 'heading' &&
          (opts.dropHeadingPatterns ?? []).some((re) => re.test(clean))
        ) {
          continue;
        }
        if (kind === 'paragraph' && isSceneBreakText(clean)) {
          blocks.push({ kind: 'sceneBreak', text: clean, emphasis: false });
        } else {
          blocks.push({ kind, text: clean, emphasis: hasEmphasis });
        }
        continue;
      }

      if (tag === 'div') {
        const cls = (el.getAttribute('class') ?? '').toLowerCase();
        const isAuthorNote = (opts.authorNoteMarkers ?? []).some((m) => cls.includes(m));
        if (isAuthorNote) {
          const { text } = elementText(el);
          const clean = normalizeWhitespace(decodeEntities(text));
          if (clean) {
            blocks.push({
              kind: 'authorNote',
              text: clean,
              emphasis: false,
              label: 'Author\u2019s note',
            });
          }
          continue;
        }
        // descend into wrappers (e.g. NovelPhoenix keeps <p>s inside a div)
        walk(el, 0);
        continue;
      }
      // any other element: descend
      walk(el, 0);
    }
  };

  walk(container, 0);
  if (opts.skipFirstBlocks && opts.skipFirstBlocks > 0) {
    blocks.splice(0, Math.min(opts.skipFirstBlocks, blocks.length));
  }
  return blocks;
}

// ---------------------------------------------------------------------------
// Parsing: real DOM when present, tiny regex DOM otherwise.
// ---------------------------------------------------------------------------

function getParser(): VrParser | null {
  const g = globalThis as { DOMParser?: VrParser };
  return g.DOMParser ?? null;
}

export function parseContainer(html: string, marker: string): VrElement | null {
  const parser = getParser();
  if (parser) {
    const doc = parser.parseFromString(html, 'text/html');
    return findContainerIn(doc.body, marker);
  }
  const root = regexDom(html);
  return findContainerIn(root, marker);
}

function findContainerIn(body: VrElement, marker: string): VrElement | null {
  const search = (el: VrElement): VrElement | null => {
    const cls = el.getAttribute('class') ?? '';
    const id = el.getAttribute('id') ?? '';
    if (cls.includes(marker) || id.includes(marker)) return el;
    for (const c of el.childNodes) {
      if (c.nodeType === 1) {
        const r = search(c as VrElement);
        if (r) return r;
      }
    }
    return null;
  };
  return search(body);
}

/**
 * Tiny HTML -> tree builder for our narrow needs: find a container by class
 * marker, walk paragraphs/headings/divs. Not a general parser; the tests pin
 * the shapes real sites emit. Handles comments, void tags, quotes in attrs.
 */
function regexDom(html: string): VrElement {
  const root: VrElement = {
    nodeType: 1,
    tagName: 'BODY',
    textContent: null,
    attributes: {},
    children: [],
    getAttribute: (n) => root.attributes[n] ?? null,
    childNodes: [],
  };
  root.childNodes = root.children;
  const stack: VrElement[] = [root];
  const voidTags = new Set(['br', 'hr', 'img', 'input', 'meta', 'link', 'source', 'area', 'base', 'col', 'embed', 'track', 'wbr']);
  // HTML implied-end-tag: an opening <p> closes any open <p> (real sites
  // ship unclosed tags, e.g. RoyalRoad). Same for other phrasing/row tags.
  const impliedClose = new Set(['p', 'li', 'td', 'tr', 'th', 'dt', 'dd', 'option']);
  const re = /<!--[\s\S]*?-->|<\s*(\/)?\s*([a-zA-Z][a-zA-Z0-9-]*)((?:[^>"']|"[^"]*"|'[^']*')*?)(\/)?\s*>|([^<]+)/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(html))) {
    if (m[0].startsWith('<!--')) continue; // comment — no groups set
    if (m[1]) {
      const tag = m[2]!.toLowerCase();
      for (let i = stack.length - 1; i >= 0; i--) {
        if (stack[i]!.tagName.toLowerCase() === tag) {
          stack.length = i; // pop the matching element off the stack
          break;
        }
      }
      continue;
    }
    if (m[5] !== undefined) {
      // text node (group 5)
      const parent = stack[stack.length - 1];
      if (parent && m[5]) {
        parent.children.push({ nodeType: 3, textContent: m[5] });
      }
      continue;
    }
    const tag = m[2]!.toLowerCase();
    if (SKIP_TAGS.has(tag)) {
      if (voidTags.has(tag)) continue;
      const close = new RegExp(`</${tag}\\s*>`, 'i');
      const slice = html.slice(re.lastIndex);
      const c = close.exec(slice);
      if (c) re.lastIndex += c.index + c[0].length;
      continue;
    }
    // implied-end-tag: close the most recent open element of this tag so the
    // new element becomes its sibling, not its child
    if (impliedClose.has(tag)) {
      for (let i = stack.length - 1; i >= 1; i--) {
        if (stack[i]!.tagName.toLowerCase() === tag) {
          stack.length = i;
          break;
        }
      }
    }
    const el: VrElement = {
      nodeType: 1,
      tagName: tag.toUpperCase(),
      textContent: null,
      attributes: parseAttrs(m[3] ?? ''),
      children: [],
      getAttribute: (n) => el.attributes[n] ?? null,
      childNodes: [],
    };
    el.childNodes = el.children;
    stack[stack.length - 1]!.children.push(el);
    if (!voidTags.has(tag) && !m[4]) stack.push(el);
  }
  return root;
}

function parseAttrs(raw: string): Record<string, string> {
  const attrs: Record<string, string> = {};
  const re = /([a-zA-Z_:][-a-zA-Z0-9_:.]*)(?:\s*=\s*("([^"]*)"|'([^']*)'|([^\s"'=<>`]+)))?/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(raw))) {
    attrs[m[1]!] = m[3] ?? m[4] ?? m[5] ?? '';
  }
  return attrs;
}

// ---------------------------------------------------------------------------
// Author's note classification (site-agnostic heuristic)
// ---------------------------------------------------------------------------

const NOTE_PREFIXES = [
  /^(author'?s? note|a\/n|translator'?s? note|t\/n|editor'?s? note|tl note|note)\s*[:—]/i,
  /^(translator(?:'?s?\s*notes?)?|editor(?:'?s?\s*notes?)?|proofreader(?:'?s?\s*notes?)?|quality checker|murim term consultant)\s*[:—]/i,
];

export function classifyAuthorNotes(blocks: ContentBlock[]): ContentBlock[] {
  return blocks.map((b) => {
    if (b.kind !== 'paragraph') return b;
    if (NOTE_PREFIXES.some((re) => re.test(b.text))) {
      const labelMatch = /^(author'?s? note|translator'?s? note|editor'?s? notes?|tl note|a\/n|t\/n)/i.exec(
        b.text
      );
      return { ...b, kind: 'authorNote', label: labelMatch?.[1] ?? 'Note' };
    }
    return b;
  });
}
