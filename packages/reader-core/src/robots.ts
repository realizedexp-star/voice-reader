import type { HttpClient, SiteContentSignals } from './types.js';

/**
 * Minimal robots.txt parser with:
 *  - per-rule user-agent matching (we check `*` and our UA name)
 *  - `Crawl-delay` extraction
 *  - NovelPhoenix-style `Content-Signal` lines (ai-train / use)
 *
 * Robots data is fetched once per host and cached by the caller (see
 * RobotsService). A fetch failure never blocks reading — robots.txt is a
 * courtesy, and this reader only ever fetches pages a human could open in a
 * browser.
 */
export interface RobotsRule {
  userAgents: string[];
  disallow: string[];
  allow: string[];
}

export interface ParsedRobots {
  host: string;
  rules: RobotsRule[];
  crawlDelaySec: number | null;
  contentSignals: SiteContentSignals;
}

export const ROBOTS_USER_AGENT = 'VoiceReaderApp';

export function parseRobotsTxt(raw: string, host: string): ParsedRobots {
  const rules: RobotsRule[] = [];
  let crawlDelaySec: number | null = null;
  const contentSignals: SiteContentSignals = { aiTrain: null, use: null };

  let current: RobotsRule | null = null;
  for (const rawLine of raw.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    const idx = line.indexOf(':');
    if (idx < 0) continue;
    const field = line.slice(0, idx).trim().toLowerCase();
    const value = line.slice(idx + 1).trim();

    switch (field) {
      case 'user-agent': {
        if (current && current.disallow.length === 0 && current.allow.length === 0) {
          // consecutive UA lines belong to the same rule group
          current.userAgents.push(value.toLowerCase());
        } else {
          current = { userAgents: [value.toLowerCase()], disallow: [], allow: [] };
          rules.push(current);
        }
        break;
      }
      case 'disallow':
        // empty value means "no constraint" (RFC 9309), not "block all"
        if (current && value !== '') current.disallow.push(value);
        break;
      case 'allow':
        if (current) current.allow.push(value);
        break;
      case 'crawl-delay':
        if (crawlDelaySec === null && value) {
          const n = Number(value);
          if (Number.isFinite(n)) crawlDelaySec = n;
        }
        break;
      case 'content-signal': {
        // NovelPhoenix: "search=yes,ai-train=no,use=reference"
        for (const part of value.split(',')) {
          const [k, v] = part.trim().split('=');
          if (k === 'ai-train') contentSignals.aiTrain = v === 'yes';
          if (k === 'use') {
            contentSignals.use = v === 'full' || v === 'reference' || v === 'none' ? v : null;
          }
        }
        break;
      }
    }
  }
  return { host, rules, crawlDelaySec, contentSignals };
}

/** Longest-match robots rule evaluation, per the RFC 9309 algorithm, with
 *  `*` wildcard support (matches any run of characters except `/`). */
export function isPathAllowed(parsed: ParsedRobots, path: string, userAgent: string): boolean {
  const ua = userAgent.toLowerCase();
  let group: RobotsRule | null = null;
  for (const rule of parsed.rules) {
    if (rule.userAgents.includes('*') || rule.userAgents.includes(ua)) {
      // pick the most specific UA match
      if (!group || (rule.userAgents.includes(ua) && !group.userAgents.includes(ua))) {
        group = rule;
      }
    }
  }
  if (!group) return true;
  if (group.allow.length === 0 && group.disallow.length === 0) return true;

  const pathDecoded = decodeURIComponent(path);
  const allowMatch = longestMatch(group.allow, pathDecoded, 'allow');
  const disallowMatch = longestMatch(group.disallow, pathDecoded, 'disallow');
  const longest =
    disallowMatch && (!allowMatch || disallowMatch.length > allowMatch.length)
      ? disallowMatch
      : allowMatch;
  return longest?.kind !== 'disallow';
}

function longestMatch(
  patterns: string[],
  path: string,
  kind: 'allow' | 'disallow'
): { kind: 'allow' | 'disallow'; length: number } | null {
  let best: { kind: 'allow' | 'disallow'; length: number } | null = null;
  for (const p of patterns) {
    if (p === '') continue; // empty rule = no constraint
    const len = patternMatchLength(p, path);
    if (len >= 0 && (!best || len > best.length)) {
      best = { kind, length: len };
    }
  }
  return best;
}

/** Returns the pattern length when the pattern matches a prefix of the path
 *  (with `*` matching any characters), else -1. Longest pattern wins. */
function patternMatchLength(pattern: string, path: string): number {
  const re = new RegExp('^' + pattern.split('*').map(escapeRegExp).join('.*'));
  return re.test(path) ? pattern.length : -1;
}

function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

const robotsCache = new Map<string, { parsed: ParsedRobots; fetchedAt: number }>();
const ROBOTS_TTL_MS = 24 * 60 * 60 * 1000;

/** Clear the in-process robots cache (used by tests). */
export function resetRobotsCache(): void {
  robotsCache.clear();
}

/** Fetch + cache robots.txt for a host (with graceful degradation). */
export async function getRobots(
  http: HttpClient,
  host: string,
  opts: { ttlMs?: number; userAgent?: string } = {}
): Promise<ParsedRobots> {
  const ttl = opts.ttlMs ?? ROBOTS_TTL_MS;
  const cached = robotsCache.get(host);
  if (cached && Date.now() - cached.fetchedAt < ttl) return cached.parsed;

  try {
    const res = await http.fetch({
      url: `https://${host}/robots.txt`,
      timeoutMs: 8_000,
      retry: true,
    });
    let parsed: ParsedRobots;
    if (res.status === 200) {
      parsed = parseRobotsTxt(res.text, host);
    } else {
      parsed = { host, rules: [], crawlDelaySec: null, contentSignals: { aiTrain: null, use: null } };
    }
    robotsCache.set(host, { parsed, fetchedAt: Date.now() });
    return parsed;
  } catch {
    const fallback: ParsedRobots = {
      host,
      rules: [],
      crawlDelaySec: null,
      contentSignals: { aiTrain: null, use: null },
    };
    robotsCache.set(host, { parsed: fallback, fetchedAt: Date.now() });
    return fallback;
  }
}
