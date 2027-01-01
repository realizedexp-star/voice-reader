/**
 * ReaderEngine — the public facade of the reading engine.
 *
 *   reader.loadChapter(url)   fetch -> robots check -> rate limit -> cache ->
 *                             adapter extract -> annotate (prosody + tone)
 *   reader.synthesizeSegment(i)  sentence -> SSML -> TTS provider -> cache
 *   reader.next()             adapter's "next chapter" -> loadChapter
 *   reader.savePosition() / loadPosition()  resume across sessions
 *
 * The engine is UI-free: it never touches audio output or screens. A host app
 * (web player, React Native shell, CLI) supplies a playback layer and calls
 * these methods. All I/O goes through injected interfaces so tests run
 * offline and the engine runs in Node, browsers, and RN.
 */

import type {
  AnnotatedChapter,
  AnnotatedSentence,
  AudioData,
  Cache,
  Chapter,
  ContentFilters,
  CostEstimate,
  EngineEvent,
  EngineListener,
  HttpClient,
  KeyValueStore,
  ReaderSettings,
  SavedPosition,
  SiteAdapter,
  SiteContentSignals,
  StoryInfo,
  ToneAnalyzer,
  TTSProvider,
  TTSSynthesisRequest,
  UsageTotals,
  VoiceSpec,
} from './types.js';
import { defaultSettings } from './types.js';
import { AdapterRegistry, createDefaultAdapters } from './adapters/registry.js';
import { TTSRegistry, createDefaultRegistry } from './tts/registry.js';
import { cacheKey } from './hash.js';
import { MemoryCache } from './cache.js';
import { MemoryStore, getJSON, setJSON } from './storage.js';
import { FetchHttpClient, isBrowserChallenge } from './http.js';
import { RateLimiter, type RateLimitConfig } from './ratelimit.js';
import { getRobots, isPathAllowed, ROBOTS_USER_AGENT } from './robots.js';
import { processChapter, heuristicToneAnalyzer } from './pipeline/index.js';
import { buildSentenceSSML, DEFAULT_CAPABILITIES } from './pipeline/ssml.js';
import { AutoNextController } from './progression.js';
import { estimateCostUsd } from './tts/cost.js';

export interface EngineOptions {
  adapters?: AdapterRegistry | SiteAdapter[];
  tts?: TTSRegistry | TTSProvider[];
  cache?: Cache;
  store?: KeyValueStore;
  http?: HttpClient;
  settings?: Partial<ReaderSettings>;
  toneAnalyzer?: ToneAnalyzer;
  rateLimits?: Record<string, RateLimitConfig>;
  logger?: (message: string) => void;
  htmlCacheTtlMs?: number;
  audioCacheTtlMs?: number;
}

export interface SegmentSynthesisResult {
  audio: AudioData;
  cache: 'hit' | 'miss';
  durationMs: number;
  cost: CostEstimate;
  providerId: string;
}

export class ReaderEngine {
  private adapters: AdapterRegistry;
  private tts: TTSRegistry;
  private cache: Cache;
  private store: KeyValueStore;
  private http: HttpClient;
  private settings: ReaderSettings;
  private toneAnalyzer: ToneAnalyzer;
  private limiter: RateLimiter;
  private logger: (message: string) => void;
  private htmlCacheTtlMs: number;
  private audioCacheTtlMs: number;

  private current: AnnotatedChapter | null = null;
  private listeners = new Set<EngineListener>();
  private usage: UsageTotals = {
    charsSynthesized: 0,
    cacheHits: 0,
    cacheMisses: 0,
    estimatedCostUsd: 0,
    requestsMade: 0,
  };
  private signalsCache = new Map<string, SiteContentSignals>();
  private autoNextController: AutoNextController | null = null;

  constructor(opts: EngineOptions = {}) {
    this.adapters = opts.adapters instanceof AdapterRegistry ? opts.adapters : new AdapterRegistry();
    if (!(opts.adapters instanceof AdapterRegistry)) {
      const list = (opts.adapters ?? createDefaultAdapters().all()) as SiteAdapter[];
      for (const a of list) this.adapters.register(a);
      if (list.length === 0) {
        const defaults = createDefaultAdapters();
        for (const a of defaults.all()) this.adapters.register(a);
      }
    }
    this.tts = opts.tts instanceof TTSRegistry ? opts.tts : new TTSRegistry();
    if (!(opts.tts instanceof TTSRegistry)) {
      const list = (opts.tts ?? createDefaultRegistry().all()) as TTSProvider[];
      for (const p of list) this.tts.register(p);
      if (list.length === 0) {
        const defaults = createDefaultRegistry();
        for (const p of defaults.all()) this.tts.register(p);
      }
    }
    this.cache = opts.cache ?? new MemoryCache();
    this.store = opts.store ?? new MemoryStore();
    this.http = opts.http ?? new FetchHttpClient();
    this.toneAnalyzer = opts.toneAnalyzer ?? heuristicToneAnalyzer;
    this.limiter = new RateLimiter(opts.rateLimits);
    this.logger = opts.logger ?? (() => {});
    this.htmlCacheTtlMs = opts.htmlCacheTtlMs ?? 24 * 60 * 60 * 1000;
    this.audioCacheTtlMs = opts.audioCacheTtlMs ?? 30 * 24 * 60 * 60 * 1000;
    this.settings = { ...defaultSettings, ...opts.settings };
    // The default provider id may not exist in a minimal registry (e.g. the
    // web UI's "browser-speech" renderer). Fall back to a registered one.
    if (!this.tts.has(this.settings.ttsProviderId)) {
      this.settings.ttsProviderId = this.tts.has('mock') ? 'mock' : (this.tts.all()[0]?.id ?? 'mock');
    }
  }

  // -------------------------------------------------------------------------
  // Events & usage
  // -------------------------------------------------------------------------

  on(listener: EngineListener): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  private emit(e: EngineEvent): void {
    for (const l of this.listeners) {
      try {
        l(e);
      } catch {
        /* ignore listener errors */
      }
    }
  }

  getUsage(): UsageTotals {
    return { ...this.usage };
  }

  get currentChapterMeta(): Chapter | null {
    return this.current;
  }

  // -------------------------------------------------------------------------
  // Chapter loading
  // -------------------------------------------------------------------------

  /** Site cookie and optional matching browser User-Agent for one adapter. */
  private siteHeaders(adapter: SiteAdapter): Record<string, string> {
    const headers: Record<string, string> = {};
    const cookie = this.settings.siteCookies[adapter.id];
    if (cookie) headers['Cookie'] = cookie;
    const userAgent = this.settings.siteUserAgents[adapter.id];
    if (userAgent) headers['User-Agent'] = userAgent;
    return headers;
  }

  adapterFor(url: string): SiteAdapter {
    const adapter = this.adapters.find(url);
    if (!adapter) {
      throw new Error(`Unsupported site: ${url}`);
    }
    return adapter;
  }

  async loadChapter(
    url: string,
    opts: { force?: boolean; allowLLMTone?: boolean } = {}
  ): Promise<AnnotatedChapter> {
    const adapter = this.adapterFor(url);
    const normalized = adapter.normalizeChapterUrl(url);
    const parsed = new URL(normalized);

    // robots.txt
    const robots = await getRobots(this.http, adapter.robotsHost);
    this.signalsCache.set(adapter.id, robots.contentSignals);
    if (!isPathAllowed(robots, parsed.pathname, ROBOTS_USER_AGENT)) {
      throw new Error(
        `robots.txt on ${adapter.robotsHost} disallows ${parsed.pathname} — the reader respects site crawling rules.`
      );
    }

    // rate limit per host
    const ok = await this.limiter.acquire(parsed.hostname);
    if (!ok) {
      throw new Error(
        `Rate limit for ${parsed.hostname} reached. Please wait a moment and retry.`
      );
    }
    this.usage.requestsMade += 1;

    // cache
    const htmlKey = cacheKey('html', adapter.id, normalized);
    const cached = opts.force ? null : await this.cache.get(htmlKey);
    let html: string;
    if (cached) {
      html = new TextDecoder().decode(cached);
    } else {
      const res = await this.http.fetch({ url: normalized, headers: this.siteHeaders(adapter) });
      if (isBrowserChallenge(res.status, res.text, res.headers)) {
        throw new Error(
          `${adapter.name} put a browser check in front of this chapter and the check did not pass. The site may show an image test that only you can solve. Open the page once in your own browser, solve the check, then add your site cookie and matching browser User-Agent in Settings → Site access.`
        );
      }
      if (res.status === 401 || res.status === 403) {
        throw new Error(
          `${adapter.name} requires login for this chapter. Add your own session cookie in Settings → Site access.`
        );
      }
      if (res.status === 404 || res.status === 410) {
        throw new Error(`Chapter not found (${res.status}) on ${adapter.name}.`);
      }
      if (res.status < 200 || res.status >= 300) {
        throw new Error(`Fetch failed (${res.status}) for ${normalized}.`);
      }
      html = res.text;
      await this.cache.set(htmlKey, new TextEncoder().encode(html), this.htmlCacheTtlMs);
      this.logger(`fetched ${normalized} (${(html.length / 1024).toFixed(0)} KiB)`);
    }

    const chapter = adapter.extractChapter(html, normalized);
    if (chapter.blocks.length === 0) {
      throw new Error(
        `No readable content found on ${adapter.name} (the page layout may have changed or the chapter may be paywalled).`
      );
    }

    // tone analysis with site-signal gating
    const signals = robots.contentSignals;
    let analyzer = this.toneAnalyzer;
    if (analyzer.needsUserOptInFor(signals) && !opts.allowLLMTone) {
      this.logger(
        `${adapter.name} content signals restrict off-device analysis (ai-train=${signals.aiTrain}); using local tone analysis.`
      );
      analyzer = heuristicToneAnalyzer;
    }

    const annotated = await processChapter(chapter, {
      settings: this.settings,
      toneAnalyzer: analyzer,
    });
    this.current = annotated;
    this.emit({
      type: 'chapter-loaded',
      chapter,
      sentences: annotated.sentences.length,
    });
    return annotated;
  }

  /**
   * Load a story's chapter listing (chapter picker). Accepts a story URL or a
   * chapter URL — chapter URLs are resolved to the story page. Honors robots,
   * rate limits, and the HTML cache, same as loadChapter.
   */
  async loadStory(url: string): Promise<StoryInfo> {
    const adapter = this.adapterFor(url);
    const listingUrl = adapter.chapterListUrl(url);
    const parsed = new URL(listingUrl);

    const robots = await getRobots(this.http, adapter.robotsHost);
    this.signalsCache.set(adapter.id, robots.contentSignals);
    if (!isPathAllowed(robots, parsed.pathname, ROBOTS_USER_AGENT)) {
      throw new Error(
        `robots.txt on ${adapter.robotsHost} disallows ${parsed.pathname} — the reader respects site crawling rules.`
      );
    }

    const ok = await this.limiter.acquire(parsed.hostname);
    if (!ok) {
      throw new Error(`Rate limit for ${parsed.hostname} reached. Please wait a moment and retry.`);
    }
    this.usage.requestsMade += 1;

    const htmlKey = cacheKey('story', adapter.id, listingUrl);
    const cached = await this.cache.get(htmlKey);
    let html: string;
    if (cached) {
      html = new TextDecoder().decode(cached);
    } else {
      const res = await this.http.fetch({ url: listingUrl, headers: this.siteHeaders(adapter) });
      if (isBrowserChallenge(res.status, res.text, res.headers)) {
        throw new Error(
          `${adapter.name} put a browser check in front of this story page and the check did not pass. The site may show an image test that only you can solve. Open the page once in your own browser, solve the check, then add your site cookie and matching browser User-Agent in Settings → Site access.`
        );
      }
      if (res.status === 401 || res.status === 403) {
        throw new Error(
          `${adapter.name} requires login to view this story's chapters. Add your own session cookie in Settings → Site access.`
        );
      }
      if (res.status === 404 || res.status === 410) {
        throw new Error(`Story not found (${res.status}) on ${adapter.name}.`);
      }
      if (res.status < 200 || res.status >= 300) {
        throw new Error(`Fetch failed (${res.status}) for ${listingUrl}.`);
      }
      html = res.text;
      await this.cache.set(htmlKey, new TextEncoder().encode(html), this.htmlCacheTtlMs);
      this.logger(`fetched story ${listingUrl} (${(html.length / 1024).toFixed(0)} KiB)`);
    }

    const page = Number(new URL(listingUrl).searchParams.get('page') ?? 1);
    const story = adapter.extractStory(html, listingUrl, { page });
    if (story.chapters.length === 0) {
      throw new Error(
        `No chapter list found on ${adapter.name} (the page layout may have changed or the story may require login).`
      );
    }
    return story;
  }

  get segments(): AnnotatedSentence[] {
    return this.current?.sentences ?? [];
  }

  get currentChapter(): AnnotatedChapter | null {
    return this.current;
  }

  // -------------------------------------------------------------------------
  // Synthesis (per segment, cached)
  // -------------------------------------------------------------------------

  /** Load the next chapter via the adapter's next-chapter link. */
  async next(opts?: { allowLLMTone?: boolean }): Promise<AnnotatedChapter | null> {
    if (!this.current?.nextChapterUrl) return null;
    return this.loadChapter(this.current.nextChapterUrl, opts);
  }

  private settingsHash(): string {
    const s = this.settings;
    return JSON.stringify([
      s.ttsProviderId,
      s.voice.id,
      s.baseRate,
      s.expressiveness,
      s.dialogueShift,
      s.dialogueVoicing,
      s.adaptiveReading,
      s.adaptiveIntensity,
      JSON.stringify(s.characterVoices),
      s.emphasisOn,
      s.filters.includeAuthorNotes,
    ]);
  }

  async synthesizeSegment(index: number): Promise<SegmentSynthesisResult> {
    const chapter = this.current;
    if (!chapter) throw new Error('No chapter loaded');
    const sentence = chapter.sentences[index];
    if (!sentence) throw new Error(`No sentence at index ${index}`);
    return this.synthesizeSentence(sentence, chapter.url, chapter.rawHtmlHash);
  }

  /** Synthesize arbitrary text (chapter announcements). */
  async synthesizeText(text: string): Promise<SegmentSynthesisResult> {
    const sentence: AnnotatedSentence = {
      index: -1,
      blockIndex: -1,
      text,
      kind: 'statement',
      dialogue: false,
      emphasis: false,
      emotion: null,
      prosody: {
        pitch: 0,
        rate: this.settings.baseRate,
        volume: 100,
        pauseBeforeMs: 0,
        pauseAfterMs: 0,
      },
    };
    return this.synthesizeSentence(sentence, 'announcement', text);
  }

  /** Synthesize a sentence supplied by a host playback layer. This is useful
   * for stateless HTTP hosts that annotate a chapter in one request and
   * synthesize individual sentences in later requests. */
  async synthesizeAnnotatedSentence(
    sentence: AnnotatedSentence,
    chapterUrl = 'request',
    chapterHash = sentence.text
  ): Promise<SegmentSynthesisResult> {
    return this.synthesizeSentence(sentence, chapterUrl, chapterHash);
  }

  private async synthesizeSentence(
    sentence: AnnotatedSentence,
    chapterUrl: string,
    chapterHash: string
  ): Promise<SegmentSynthesisResult> {
    const providerId = this.settings.ttsProviderId;
    const provider = this.tts.get(providerId);
    const mappedVoice = sentence.speakerId ? this.settings.characterVoices[sentence.speakerId] : null;
    const selectedVoice = mappedVoice && (!mappedVoice.providerId || mappedVoice.providerId === providerId)
      ? mappedVoice
      : this.settings.voice;
    const key = cacheKey(
      'audio',
      this.settingsHash(),
      chapterUrl,
      chapterHash,
      String(sentence.index),
      sentence.text
    );

    const hit = await this.cache.get(key);
    if (hit) {
      this.usage.cacheHits += 1;
      this.emit({ type: 'segment-synthesized', sentenceIndex: sentence.index, cache: 'hit', providerId });
      return {
        audio: { bytes: hit, contentType: contentTypeOf(providerId) },
        cache: 'hit',
        durationMs: estimateDuration(sentence.text, sentence.prosody.rate),
        cost: { chars: 0, usd: 0, note: 'Cache hit — no synthesis, no cost.' },
        providerId,
      };
    }

    this.usage.cacheMisses += 1;
    const caps = DEFAULT_CAPABILITIES[providerId] ?? { emphasis: false, break: true, prosody: true };
    let request: TTSSynthesisRequest;
    if (providerId === 'mock') {
      request = {
        ssml: '',
        text: sentence.text,
        voice: selectedVoice,
        providerId,
        options: {
          prosody: {
            pitch: sentence.prosody.pitch,
            rate: sentence.prosody.rate,
            volume: sentence.prosody.volume,
          },
          kind: sentence.kind,
          emphasis: sentence.emphasis,
          emotion: sentence.emotion,
          dialogue: sentence.dialogue,
        },
      };
    } else {
      const ssml = buildSentenceSSML(sentence, {
        capabilities: caps,
        voiceName: provider.supportsSSML && caps.prosody ? selectedVoice.id : null,
        languageCode: selectedVoice.languageCode,
      });
      request = {
        ssml,
        text: sentence.text,
        voice: selectedVoice,
        providerId,
        options: { caps },
      };
    }

    const result = await provider.synthesize(request);
    this.usage.charsSynthesized += result.cost.chars;
    this.usage.estimatedCostUsd += result.cost.usd;
    await this.cache.set(key, result.audio.bytes, this.audioCacheTtlMs);
    this.emit({ type: 'segment-synthesized', sentenceIndex: sentence.index, cache: 'miss', providerId });
    return {
      audio: result.audio,
      cache: 'miss',
      durationMs: result.durationMs || estimateDuration(sentence.text, sentence.prosody.rate),
      cost: result.cost,
      providerId,
    };
  }

  // -------------------------------------------------------------------------
  // Position persistence
  // -------------------------------------------------------------------------

  storyKeyFor(url: string): string {
    const adapter = this.adapterFor(url);
    if (adapter.storyKey) return adapter.storyKey(url);
    const u = new URL(adapter.normalizeChapterUrl(url));
    const parts = u.pathname.split('/').filter(Boolean);
    // royalroad: /fiction/{id}/{slug}/chapter/... -> fiction/{id}
    // novelphoenix: /novel/{slug}/chapter-N -> novel/{slug}
    const key = parts.slice(0, 2).join('/');
    return `${adapter.id}:${key || u.hostname}`;
  }

  async savePosition(sentenceIndex: number, offsetMs = 0): Promise<SavedPosition> {
    if (!this.current) throw new Error('No chapter loaded');
    const storyKey = this.storyKeyFor(this.current.url);
    const position: SavedPosition = {
      storyKey,
      chapterUrl: this.current.url,
      sentenceIndex,
      offsetMs,
      updatedAt: new Date().toISOString(),
    };
    await setJSON(this.store, `position:${storyKey}`, position);
    this.emit({ type: 'position-saved', position });
    return position;
  }

  async loadPosition(storyKey: string): Promise<SavedPosition | null> {
    return getJSON<SavedPosition | null>(this.store, `position:${storyKey}`, null);
  }

  // -------------------------------------------------------------------------
  // Settings
  // -------------------------------------------------------------------------

  async loadPersistedSettings(): Promise<void> {
    const saved = await getJSON<Partial<ReaderSettings> | null>(this.store, 'settings', null);
    if (saved) {
      this.settings = {
        ...defaultSettings,
        ...saved,
        filters: { ...defaultSettings.filters, ...(saved.filters ?? {}) },
        voice: { ...defaultSettings.voice, ...(saved.voice ?? {}) },
        characterVoices: { ...(saved.characterVoices ?? {}) },
        siteCookies: { ...(saved.siteCookies ?? {}) },
        siteUserAgents: { ...(saved.siteUserAgents ?? {}) },
      };
    }
  }

  getSettings(): ReaderSettings {
    return { ...this.settings, filters: { ...this.settings.filters }, voice: { ...this.settings.voice }, characterVoices: { ...this.settings.characterVoices }, siteCookies: { ...this.settings.siteCookies }, siteUserAgents: { ...this.settings.siteUserAgents } };
  }

  async updateSettings(partial: Partial<ReaderSettings>): Promise<ReaderSettings> {
    this.settings = {
      ...this.settings,
      ...partial,
      filters: { ...this.settings.filters, ...(partial.filters ?? {}) },
      voice: { ...this.settings.voice, ...(partial.voice ?? {}) },
      characterVoices: { ...this.settings.characterVoices, ...(partial.characterVoices ?? {}) },
      siteCookies: { ...this.settings.siteCookies, ...(partial.siteCookies ?? {}) },
      siteUserAgents: { ...this.settings.siteUserAgents, ...(partial.siteUserAgents ?? {}) },
    };
    await setJSON(this.store, 'settings', this.settings);
    this.autoNextController?.setSettings(this.getSettings());
    return this.getSettings();
  }

  getSiteSignals(site: string): SiteContentSignals | null {
    return this.signalsCache.get(site) ?? null;
  }

  /** Filterable content blocks of the current chapter (for UI previews). */
  contentFilters(): ContentFilters {
    return this.settings.filters;
  }

  // -------------------------------------------------------------------------
  // Auto-next
  // -------------------------------------------------------------------------

  createAutoNext(): AutoNextController {
    if (this.autoNextController) return this.autoNextController;
    this.autoNextController = new AutoNextController(
      {
        loadChapter: (url) => this.loadChapter(url),
        getSettings: () => this.getSettings(),
        labelFor: (url) => {
          try {
            return this.adapterFor(url).chapterLabel(url);
          } catch {
            return null;
          }
        },
      },
      this.getSettings()
    );
    return this.autoNextController;
  }

  // internals exposed for the server/UI
  ttsRegistry(): TTSRegistry {
    return this.tts;
  }

  providerVoiceList(providerId: string): VoiceSpec[] {
    try {
      return this.tts.get(providerId).listVoices();
    } catch {
      return [];
    }
  }
}

/** Rough duration estimate (seconds*1000) for providers that don't report it. */
export function estimateDuration(text: string, rate: number): number {
  const words = Math.max(1, text.split(/\s+/).length);
  return Math.round((words * 0.28 * 1000) / rate);
}

function contentTypeOf(pid: string): string {
  return pid === 'mock' ? 'audio/wav' : 'audio/mpeg';
}
