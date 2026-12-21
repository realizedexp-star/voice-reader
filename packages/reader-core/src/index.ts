/**
 * @voice-reader/core — public API.
 *
 * The engine is platform-agnostic (no DOM/Node requirements) and can be
 * embedded in any UI: web player, React Native shell, CLI, or server.
 */

// Engine
export { ReaderEngine, estimateDuration } from './engine.js';
export type { EngineOptions, SegmentSynthesisResult } from './engine.js';

// Types
export type {
  AnnotatedChapter,
  AnnotatedSentence,
  AudioData,
  Cache,
  Chapter,
  ChapterListItem,
  ChapterMeta,
  ContentBlock,
  ContentBlockKind,
  ContentFilters,
  CostEstimate,
  EmotionTag,
  EngineEvent,
  EngineListener,
  FetchOptions,
  HttpClient,
  HttpResponse,
  KeyValueStore,
  ProgressionEvent,
  ProgressionListener,
  Prosody,
  ReaderSettings,
  SavedPosition,
  Sentence,
  SentenceKind,
  SiteAdapter,
  SiteContentSignals,
  SSMLCapabilities,
  StoryInfo,
  ToneAnalyzer,
  TTSProvider,
  TTSSynthesisRequest,
  TTSSynthesisResult,
  UsageTotals,
  VoiceSpec,
} from './types.js';
export { defaultSettings } from './types.js';

// Adapters
export { AdapterRegistry, createDefaultAdapters } from './adapters/registry.js';
export { RoyalRoadAdapter } from './adapters/royalroad.js';
export { NovelPhoenixAdapter } from './adapters/novelphoenix.js';
export { RanobesAdapter } from './adapters/ranobes.js';

// Pipeline
export {
  annotateSentences,
  buildSentenceSSML,
  buildSpeakDocument,
  classifyAuthorNotes,
  classifySentence,
  computeProsody,
  decodeEntities,
  escapeXml,
  extractContentBlocks,
  heuristicEmotion,
  isSceneBreakText,
  normalizeWhitespace,
  processChapter,
  splitSentences,
  inferSpeakerId,
  normalizeSpeakerId,
} from './pipeline/index.js';
export type { ProsodyState } from './pipeline/annotate.js';

// TTS
export { TTSRegistry, createDefaultRegistry, hasCloudCredentials } from './tts/registry.js';
export { AzureTTSProvider } from './tts/azure.js';
export { GoogleTTSProvider } from './tts/google.js';
export { ElevenLabsProvider } from './tts/elevenlabs.js';
export { PlayHTProvider } from './tts/playht.js';
export { FishAudioProvider, parseVoiceList } from './tts/fish.js';
export { MockTTSProvider, synthesizeMockWav } from './tts/mock.js';
export type { MockSentenceParams } from './tts/mock.js';
export {
  COST_PER_1M_CHARS,
  COST_PER_1M_BYTES,
  costFor,
  estimateCostUsd,
  estimateCostUsdForBytes,
  utf8ByteLength,
} from './tts/cost.js';

// Tone analysis
export { LLMToneAnalyzer } from './tone.js';
export { heuristicToneAnalyzer } from './pipeline/index.js';

// Infra
export { MemoryCache } from './cache.js';
export { FileCache } from './cache-file.js';
export { MemoryStore } from './storage.js';
export { FileStore } from './storage-file.js';
export { getJSON, setJSON } from './storage.js';
export { FetchHttpClient, isBrowserChallenge } from './http.js';
export { RateLimiter } from './ratelimit.js';
export type { RateLimitConfig } from './ratelimit.js';
export { getRobots, isPathAllowed, parseRobotsTxt, resetRobotsCache } from './robots.js';
export type { ParsedRobots, RobotsRule } from './robots.js';
export { cacheKey, fnv1a, hashString } from './hash.js';
export { env, base64ToBytes, bytesToBase64 } from './env.js';
export { AutoNextController } from './progression.js';
export type { AutoNextDeps } from './progression.js';
