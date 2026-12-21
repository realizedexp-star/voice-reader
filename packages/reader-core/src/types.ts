/**
 * Core domain types for the expressive voice reader engine.
 * Everything here is platform-agnostic (no DOM, no Node specifics) so the
 * engine can be embedded in a web player, a React Native app, or a CLI.
 */

// ---------------------------------------------------------------------------
// Chapters & content
// ---------------------------------------------------------------------------

export interface ChapterMeta {
  /** Canonical chapter URL (normalized). */
  url: string;
  /** Adapter id that produced this chapter, e.g. 'royalroad'. */
  site: string;
  title: string;
  storyTitle: string | null;
  author: string | null;
  /** Absolute URL of the next chapter, or null if this is the last one. */
  nextChapterUrl: string | null;
}

export type ContentBlockKind = 'paragraph' | 'heading' | 'authorNote' | 'sceneBreak';

export interface ContentBlock {
  kind: ContentBlockKind;
  /** Plain text (entities decoded, tags stripped, whitespace collapsed). */
  text: string;
  /** True when the source HTML marked this block with <em>/<i>/<strong>/<b>. */
  emphasis: boolean;
  /** Voice key for a block printed as a separate voice, e.g. a PDF's system
   *  interface font. Sentences inherit it as their speaker id. */
  voiceHint?: string | null;
  /** e.g. for authorNote: 'Translator note'. */
  label?: string;
}

export interface Chapter extends ChapterMeta {
  fetchedAt: string;
  blocks: ContentBlock[];
  /** sha256 of the raw HTML, used to invalidate caches. */
  rawHtmlHash: string;
}

// ---------------------------------------------------------------------------
// Story / chapter listings (chapter picker)
// ---------------------------------------------------------------------------

export interface ChapterListItem {
  /** Absolute chapter URL. */
  url: string;
  /** Human label, e.g. "Chapter 12". */
  label: string;
  /** Listing title, e.g. "12. The Long Night" (may include the number). */
  title: string;
  /** Numeric chapter order when the listing provides one (for sorting). */
  number: number | null;
}

export interface StoryInfo {
  /** Canonical story/listing URL. */
  url: string;
  site: string;
  title: string | null;
  author: string | null;
  chapters: ChapterListItem[];
  /** Total chapter count when the listing states it (may be null). */
  totalChapters: number | null;
  /** 1-based page of the listing that produced `chapters`. */
  page: number;
  hasMore: boolean;
  /** Absolute URL of the next listing page, when one exists. */
  nextPageUrl: string | null;
}

// ---------------------------------------------------------------------------
// Sentences & prosody
// ---------------------------------------------------------------------------

export type SentenceKind = 'statement' | 'question' | 'exclamation' | 'trailing';

/** Emotional tags produced by the (swappable) tone analyzer. */
export type EmotionTag =
  | 'neutral'
  | 'tense'
  | 'sad'
  | 'triumphant'
  | 'joyful'
  | 'angry'
  | 'sarcastic'
  | 'whisper'
  | 'urgent';

export interface Sentence {
  /** Global index within the chapter. */
  index: number;
  /** Index into Chapter.blocks. */
  blockIndex: number;
  text: string;
  kind: SentenceKind;
  /** True when the sentence is inside quotation marks (spoken dialogue). */
  dialogue: boolean;
  /** Stable, normalized speaker key when dialogue attribution identifies one. */
  speakerId?: string | null;
  emphasis: boolean;
  emotion: EmotionTag | null;
}

/**
 * Expressive prosody for one sentence. All values are in SSML-friendly units:
 * pitch in semitones (+/-), rate as a multiplier, volume 0..100.
 */
export interface Prosody {
  pitch: number;
  rate: number;
  volume: number;
  pauseBeforeMs: number;
  pauseAfterMs: number;
}

export interface AnnotatedSentence extends Sentence {
  prosody: Prosody;
}

export interface AnnotatedChapter extends Chapter {
  sentences: AnnotatedSentence[];
}

// ---------------------------------------------------------------------------
// Settings
// ---------------------------------------------------------------------------

export interface VoiceSpec {
  id: string;
  name: string;
  languageCode: string;
  /** Provider the voice belongs to (azure | google | elevenlabs | playht | fish | mock). */
  providerId?: string;
}

export interface ContentFilters {
  includeAuthorNotes: boolean;
  includeComments: boolean;
}

export interface ReaderSettings {
  ttsProviderId: string;
  voice: VoiceSpec;
  /** Base speech rate multiplier (0.5..2). */
  baseRate: number;
  /** Expressiveness intensity 0..1 — scales pitch/volume contrast. */
  expressiveness: number;
  /** Expressive performance follows sentence length, dialogue, punctuation, and tone. */
  adaptiveReading: boolean;
  /** Strength of adaptive pacing, 0..1. */
  adaptiveIntensity: number;
  /** Magnitude (semitones) of the pitch shift used for dialogue lines. */
  dialogueShift: number;
  /** Whether dialogue gets a distinct voice tint at all. */
  dialogueVoicing: boolean;
  /** Explicit character-to-voice assignments, stable across chapters/sessions. */
  characterVoices: Record<string, VoiceSpec>;
  /** Read italicized/bold text with extra emphasis. */
  emphasisOn: boolean;
  autoNext: boolean;
  /** Gap before the next chapter starts, in ms. */
  interChapterPauseMs: number;
  /** Speak an announcement like "Chapter 42" between chapters. */
  announceNextChapter: boolean;
  filters: ContentFilters;
  /** Optional per-site session cookies, e.g. for early-access chapters the
   *  user is already entitled to see. Never logged, never sent to us. */
  siteCookies: Record<string, string>;
  /** Browser User-Agent to send with that cookie. Cloudflare clearance
   *  cookies are tied to the User-Agent of the browser that got them. */
  siteUserAgents: Record<string, string>;
}

export const defaultSettings: ReaderSettings = {
  ttsProviderId: 'browser-speech',
  voice: { id: 'default', name: 'Default', languageCode: 'en-US' },
  baseRate: 1.0,
  expressiveness: 0.7,
  adaptiveReading: true,
  adaptiveIntensity: 0.7,
  dialogueShift: 2,
  dialogueVoicing: true,
  characterVoices: {},
  emphasisOn: true,
  autoNext: true,
  interChapterPauseMs: 1200,
  announceNextChapter: true,
  filters: { includeAuthorNotes: false, includeComments: false },
  siteCookies: {},
  siteUserAgents: {},
};

// ---------------------------------------------------------------------------
// TTS
// ---------------------------------------------------------------------------

export interface TTSSynthesisRequest {
  /** Full <speak> document (or plain text for providers without SSML). */
  ssml: string;
  text: string;
  voice: VoiceSpec;
  providerId: string;
  /** Provider-specific knobs (model id, stability, etc.). */
  options?: Record<string, unknown>;
}

export interface AudioData {
  bytes: Uint8Array;
  contentType: string; // e.g. 'audio/wav', 'audio/mpeg'
}

export interface CostEstimate {
  /** Characters sent to the TTS engine. */
  chars: number;
  /** Estimated USD cost of this request under the provider's list price. */
  usd: number;
  /** Pricing source / caveat. */
  note: string;
}

export interface TTSSynthesisResult {
  audio: AudioData;
  durationMs: number;
  cost: CostEstimate;
  providerId: string;
}

export interface TTSProvider {
  readonly id: string;
  readonly name: string;
  /** True when this provider understands SSML (prosody/break/emphasis). */
  readonly supportsSSML: boolean;
  /** Whether the provider honors <emphasis>. */
  readonly supportsEmphasis: boolean;
  /** Whether the provider needs network/API keys; false for local/mock. */
  readonly needsCredentials: boolean;
  /** True if the provider is usable right now (keys present, etc.). */
  isAvailable(): boolean;
  /** List voices for UI pickers. */
  listVoices(): VoiceSpec[];
  synthesize(req: TTSSynthesisRequest): Promise<TTSSynthesisResult>;
}

// ---------------------------------------------------------------------------
// Caching & storage
// ---------------------------------------------------------------------------

export interface Cache {
  get(key: string): Promise<Uint8Array | null>;
  /** ttlMs is a hint; implementations may ignore it. */
  set(key: string, value: Uint8Array, ttlMs?: number): Promise<void>;
  /** Byte-ish metrics for the UI. */
  stats(): Promise<{ entries: number; bytes: number }>;
}

export interface KeyValueStore {
  get(key: string): Promise<string | null>;
  set(key: string, value: string): Promise<void>;
}

// ---------------------------------------------------------------------------
// Position persistence
// ---------------------------------------------------------------------------

export interface SavedPosition {
  storyKey: string;
  chapterUrl: string;
  sentenceIndex: number;
  /** ms within the current sentence, best effort. */
  offsetMs: number;
  updatedAt: string;
}

// ---------------------------------------------------------------------------
// HTTP / fetch layer
// ---------------------------------------------------------------------------

export interface FetchOptions {
  url: string;
  headers?: Record<string, string>;
  timeoutMs?: number;
  /** Retry on 429/5xx with backoff (default true). */
  retry?: boolean;
}

export interface HttpResponse {
  status: number;
  headers: Headers;
  text: string;
  arrayBuffer: ArrayBuffer;
}

export interface HttpClient {
  fetch(opts: FetchOptions): Promise<HttpResponse>;
}

// ---------------------------------------------------------------------------
// Site adapters
// ---------------------------------------------------------------------------

export interface SiteAdapter {
  readonly id: string;
  readonly name: string;
  readonly hostPatterns: string[];
  canHandle(url: string): boolean;
  /** True if this URL looks like a chapter (vs. a fiction landing page). */
  isChapterUrl(url: string): boolean;
  /** True if this URL is a story/listing page. */
  isStoryUrl(url: string): boolean;
  /** Resolve a story URL (or a chapter URL) to the canonical story page. */
  normalizeStoryUrl(url: string): string;
  /** URL of the chapter listing page for a story URL. */
  chapterListUrl(url: string): string;
  /** Extract story info + chapter list from listing HTML. Pure — no network. */
  extractStory(html: string, url: string, opts?: { page?: number }): StoryInfo;
  normalizeChapterUrl(url: string): string;
  /**
   * Extract a chapter from raw HTML. Pure function — no network — so it can
   * be unit-tested against fixtures and reused by the server.
   */
  extractChapter(html: string, url: string): Chapter;
  /** Resolve the next chapter URL from raw HTML (or null at the end). */
  extractNextChapterUrl(html: string, url: string): string | null;
  /** Human label for the chapter at a URL ("Chapter 42"), used for the
   *  inter-chapter announcement. Null when undeterminable. */
  chapterLabel(url: string): string | null;
  /** Stable reading-position key for a story/chapter URL. Sites whose
   *  chapter URLs do not start with the story path override this. */
  storyKey?(url: string): string;
  /** Robots policy for this site (parsed & cached by the engine). */
  readonly robotsHost: string;
  /** Default filters for this site. */
  readonly defaultFilters: ContentFilters;
}

// ---------------------------------------------------------------------------
// Tone analysis (heuristic now, LLM-swappable later)
// ---------------------------------------------------------------------------

export interface ToneAnalyzer {
  readonly id: string;
  analyze(sentences: Sentence[]): Promise<(EmotionTag | null)[]>;
  /**
   * Sites with restrictive content signals (e.g. NovelPhoenix's
   * `ai-train=no`) must opt in before their text leaves the device/service.
   */
  needsUserOptInFor(siteSignals: SiteContentSignals): boolean;
}

export interface SiteContentSignals {
  /** e.g. NovelPhoenix Content-Signal header values. */
  aiTrain: boolean | null;
  use: 'full' | 'reference' | 'none' | null;
}

// ---------------------------------------------------------------------------
// Progression
// ---------------------------------------------------------------------------

export type ProgressionEvent =
  | { type: 'chapter-ended' }
  | { type: 'announce'; text: string }
  | { type: 'fetching-next' }
  | { type: 'chapter-ready'; chapter: ChapterMeta }
  | { type: 'next-unavailable' }
  | { type: 'error'; message: string };

export interface ProgressionListener {
  (event: ProgressionEvent): void;
}

// ---------------------------------------------------------------------------
// Engine events & usage
// ---------------------------------------------------------------------------

export type EngineEvent =
  | { type: 'chapter-loaded'; chapter: ChapterMeta; sentences: number }
  | { type: 'segment-synthesized'; sentenceIndex: number; cache: 'hit' | 'miss'; providerId: string }
  | { type: 'position-saved'; position: SavedPosition }
  | { type: 'error'; message: string };

export interface EngineListener {
  (event: EngineEvent): void;
}

export interface UsageTotals {
  charsSynthesized: number;
  cacheHits: number;
  cacheMisses: number;
  estimatedCostUsd: number;
  requestsMade: number;
}

// ---------------------------------------------------------------------------
// SSML capabilities
// ---------------------------------------------------------------------------

export interface SSMLCapabilities {
  emphasis: boolean;
  break: boolean;
  prosody: boolean;
}
