/**
 * Voice Reader HTTP service.
 *
 * Routes (all /api/* return JSON; the web player is served from /):
 *   auth      POST /api/auth/register | login | logout   GET /api/auth/me
 *   voices    GET  /api/voices        POST /api/voices/preview
 *   story     GET  /api/story?url=    POST /api/story/chapters
 *   chapter   POST /api/chapter
 *   synth     POST /api/synthesize
 *   per-user  GET/PUT /api/settings   GET /api/positions   PUT /api/position
 *   health    GET  /api/health
 *
 * Design notes:
 *  - zero runtime dependencies (node:http + the reader engine)
 *  - outbound fetches go through the engine's robots/rate-limit/cache layer
 *  - local accounts: scrypt + server-side session tokens (see auth.ts)
 *  - anonymous "guest" usage works without an account
 */

import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { readFile } from 'node:fs/promises';
import { join, extname, resolve, dirname, normalize } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  createDefaultAdapters,
  createDefaultRegistry,
  FetchHttpClient,
  FileCache,
  FileStore,
  ReaderEngine,
  defaultSettings,
  getJSON,
  setJSON,
  type HttpClient,
  type ReaderSettings,
} from '@voice-reader/core';
import { AuthStore } from './auth.js';
import { extractPdfBook } from './pdf.js';
import { BrowserFallbackHttpClient } from './browser.js';

// ---------------------------------------------------------------------------
// Errors
// ---------------------------------------------------------------------------

export class ApiError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
    readonly retryable = false
  ) {
    super(message);
  }
}

// ---------------------------------------------------------------------------
// HTTP plumbing
// ---------------------------------------------------------------------------

const MAX_BODY = 2 * 1024 * 1024;
const MAX_PDF_FILE = 16 * 1024 * 1024;
// Base64 adds roughly one third, plus a small JSON envelope.
const MAX_PDF_BODY = Math.ceil(MAX_PDF_FILE * 4 / 3) + 64 * 1024;

function isEnglishVoice(languageCode: unknown): boolean {
  return /^en(?:-|$)/i.test(String(languageCode || 'en-US'));
}

function englishVoiceOrDefault(voice: ReaderSettings['voice']): ReaderSettings['voice'] {
  return isEnglishVoice(voice.languageCode) ? voice : defaultSettings.voice;
}

function mergeReaderSettings(incoming: Partial<ReaderSettings> = {}): ReaderSettings {
  const voices = Object.fromEntries(
    Object.entries(incoming.characterVoices ?? {}).filter(([, voice]) => isEnglishVoice(voice?.languageCode))
  );
  return {
    ...defaultSettings,
    ...incoming,
    filters: { ...defaultSettings.filters, ...(incoming.filters ?? {}) },
    voice: englishVoiceOrDefault({ ...defaultSettings.voice, ...(incoming.voice ?? {}) }),
    characterVoices: voices,
    siteCookies: { ...defaultSettings.siteCookies, ...(incoming.siteCookies ?? {}) },
    siteUserAgents: { ...defaultSettings.siteUserAgents, ...(incoming.siteUserAgents ?? {}) },
    adaptiveReading: incoming.adaptiveReading !== false,
    adaptiveIntensity: Math.max(0, Math.min(1, Number(incoming.adaptiveIntensity ?? defaultSettings.adaptiveIntensity))),
  };
}


function readRawBody(req: IncomingMessage, maxBytes = MAX_BODY): Promise<Buffer> {
  return new Promise((resolveBody, reject) => {
    let size = 0;
    const chunks: Buffer[] = [];
    let rejected = false;
    req.on('data', (c: Buffer) => {
      if (rejected) return;
      size += c.length;
      if (size > maxBytes) {
        rejected = true;
        reject(new ApiError(413, 'payload_too_large', `Upload is too large. The limit is ${Math.round(maxBytes / 1024 / 1024)} MB.`));
        req.destroy();
        return;
      }
      chunks.push(c);
    });
    req.on('end', () => { if (!rejected) resolveBody(Buffer.concat(chunks)); });
    req.on('error', (err) => { if (!rejected) reject(err); });
  });
}

function readBody(req: IncomingMessage): Promise<Record<string, unknown>> {
  return new Promise((resolveBody, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    let rejected = false;
    req.on('data', (c: Buffer) => {
      if (rejected) return;
      size += c.length;
      if (size > MAX_BODY) {
        rejected = true;
        reject(new ApiError(413, 'payload_too_large', 'Request body too large.'));
        req.destroy();
        return;
      }
      chunks.push(c);
    });
    req.on('end', () => {
      if (rejected) return;
      const raw = Buffer.concat(chunks).toString('utf8');
      if (!raw.trim()) {
        resolveBody({});
        return;
      }
      try {
        resolveBody(JSON.parse(raw) as Record<string, unknown>);
      } catch {
        reject(new ApiError(400, 'bad_json', 'Request body is not valid JSON.'));
      }
    });
    req.on('error', (err) => { if (!rejected) reject(err); });
  });
}

function json(res: ServerResponse, status: number, body: unknown, extraHeaders: Record<string, string | string[]> = {}): void {
  const data = JSON.stringify(body);
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff',
    ...extraHeaders,
  });
  res.end(data);
}

const SESSION_COOKIE = 'vr_session';
const SESSION_MAX_AGE = 30 * 24 * 60 * 60;

function sessionCookie(token: string): string {
  return `${SESSION_COOKIE}=${encodeURIComponent(token)}; Max-Age=${SESSION_MAX_AGE}; Path=/; HttpOnly; SameSite=Lax`;
}

function clearedSessionCookie(): string {
  return `${SESSION_COOKIE}=; Max-Age=0; Path=/; HttpOnly; SameSite=Lax`;
}

function error(res: ServerResponse, err: unknown): void {
  const mapped = mapEngineError(err);
  if (mapped) {
    json(res, mapped.status, {
      error: { code: mapped.code, message: mapped.message, retryable: mapped.retryable },
    });
    return;
  }
  if (err instanceof ApiError) {
    json(res, err.status, {
      error: { code: err.code, message: err.message, retryable: err.retryable },
    });
    return;
  }
  console.error('[server] unhandled error:', err instanceof Error ? err.stack ?? err.message : err);
  json(res, 500, {
    error: { code: 'internal', message: 'Unexpected server error. Please try again.', retryable: true },
  });
}

/** Map the engine's friendly Error messages to structured API errors so the
 *  web player can show the right code/status instead of a generic 500. */
function mapEngineError(err: unknown): { status: number; code: string; message: string; retryable: boolean } | null {
  if (!(err instanceof Error)) return null;
  const m = err.message;
  if (/robots\.txt/.test(m)) return { status: 403, code: 'robots_disallowed', message: m, retryable: false };
  if (/browser check/i.test(m)) return { status: 403, code: 'browser_check', message: m, retryable: true };
  if (/requires login|session cookie/i.test(m)) return { status: 401, code: 'login_required', message: m, retryable: false };
  if (/not found \(40[134]\)|Chapter not found|Story not found/.test(m)) return { status: 404, code: 'not_found', message: m, retryable: false };
  if (/Rate limit/.test(m)) return { status: 429, code: 'rate_limited', message: m, retryable: true };
  if (/Fetch failed \(429\)/.test(m)) {
    return {
      status: 429,
      code: 'rate_limited',
      message: 'The site is limiting requests right now. Wait a minute and try again.',
      retryable: true,
    };
  }
  if (/Fetch failed \(5\d\d\)/.test(m)) {
    return {
      status: 502,
      code: 'site_unavailable',
      message: 'The site did not answer correctly. Try again in a moment.',
      retryable: true,
    };
  }
  if (/not configured|needs an API key/i.test(m)) return { status: 400, code: 'provider_not_configured', message: m, retryable: false };
  if (/TTS (?:error|failed)|ElevenLabs error|PlayHT error|Google TTS error|Azure TTS error/i.test(m)) {
    const retryable = /(?:429|500|502|503|504|timeout|network)/i.test(m);
    return { status: retryable ? 503 : 502, code: retryable ? 'tts_unavailable' : 'tts_failed', message: 'The selected voice provider could not synthesize this sentence. Try again or choose another voice.', retryable };
  }
  if (/Unsupported site/.test(m)) return { status: 400, code: 'unsupported_site', message: m, retryable: false };
  if (/No readable content|No chapter list|content container|No substantial chapter|first chapter did not|scanned image|Invalid XRef|Invalid PDF|PDF (?:file|upload|is|contains)|uploaded PDF/i.test(m)) {
    return { status: 422, code: 'no_content', message: m, retryable: false };
  }
  if (/Username must be|Password must be/.test(m)) return { status: 400, code: 'invalid_input', message: m, retryable: false };
  if (/already taken/.test(m)) return { status: 409, code: 'username_taken', message: m, retryable: false };
  return null;
}

function clientIp(req: IncomingMessage): string {
  return req.socket.remoteAddress ?? 'unknown';
}

// ---------------------------------------------------------------------------
// Server context
// ---------------------------------------------------------------------------

export interface ServerOptions {
  dataDir: string;
  webRoot?: string;
  logger?: (msg: string) => void;
  /** Inject a fake HTTP client for offline tests. */
  httpClient?: HttpClient;
}

const CONTENT_TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.webmanifest': 'application/manifest+json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.woff2': 'font/woff2',
  '.txt': 'text/plain; charset=utf-8',
};

export class VoiceReaderServer {
  private readonly adapters = createDefaultAdapters();
  private readonly tts = createDefaultRegistry();
  private readonly cache: FileCache;
  private readonly stores = new Map<string, FileStore>();
  private readonly auth: AuthStore;
  private readonly authAttempts = new Map<string, number[]>();
  private readonly webRoot: string;
  private readonly logger: (msg: string) => void;
  private browserHttp: HttpClient | null = null;

  constructor(private readonly opts: ServerOptions) {
    this.cache = new FileCache(join(opts.dataDir, 'cache'));
    this.stores.set('guest', new FileStore(join(opts.dataDir, 'users', 'guest', 'store.json')));
    this.auth = new AuthStore(this.storeFor('guest'));
    this.webRoot = opts.webRoot ?? resolve(dirname(fileURLToPath(import.meta.url)), '../../web/public');
    this.logger = opts.logger ?? ((m) => console.log('[server]', m));
  }

  private storeFor(user: string): FileStore {
    let s = this.stores.get(user);
    if (!s) {
      s = new FileStore(join(this.opts.dataDir, 'users', user, 'store.json'));
      this.stores.set(user, s);
    }
    return s;
  }

  private makeEngine(user: string, settings: Partial<ReaderSettings>): ReaderEngine {
    return new ReaderEngine({
      adapters: this.adapters,
      tts: this.tts,
      cache: this.cache,
      store: this.storeFor(user),
      settings: mergeReaderSettings(settings),
      rateLimits: {
        default: { capacity: 2, refillPerSec: 1 / 3 }, // 1 req / 3s, burst 2
        'www.royalroad.com': { capacity: 4, refillPerSec: 0.5 },
        'royalroad.com': { capacity: 4, refillPerSec: 0.5 },
        'novelphoenix.com': { capacity: 4, refillPerSec: 0.5 },
        'ranobes.net': { capacity: 2, refillPerSec: 1 / 8 },
      },
      http: this.httpClient(),
      logger: this.logger,
    });
  }

  /** Plain fetch first; the local browser is only used when a site answers
   *  with a browser check page. Tests inject their own client. */
  private httpClient(): HttpClient {
    if (this.opts.httpClient) return this.opts.httpClient;
    this.browserHttp ??= new BrowserFallbackHttpClient(new FetchHttpClient(), this.logger);
    return this.browserHttp;
  }

  private engineFor(user: string, body: { settings?: Partial<ReaderSettings> } = {}): ReaderEngine {
    return this.makeEngine(user, body.settings ?? {});
  }

  // -- auth rate limiting ---------------------------------------------------

  private tooManyAuthAttempts(ip: string): boolean {
    const now = Date.now();
    const recent = (this.authAttempts.get(ip) ?? []).filter((t) => now - t < 10 * 60_000);
    if (recent.length >= 10) return true;
    recent.push(now);
    this.authAttempts.set(ip, recent);
    return false;
  }

  // -- request handler ------------------------------------------------------

  handle = async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    try {
      const url = new URL(req.url ?? '/', 'http://localhost');
      const path = url.pathname;
      const method = req.method ?? 'GET';

      if (path.startsWith('/api/')) {
        await this.routeApi(method, path, url, req, res);
        return;
      }
      if (method === 'GET' || method === 'HEAD') {
        await this.serveStatic(path, res);
        return;
      }
      json(res, 405, { error: { code: 'method_not_allowed', message: 'Method not allowed.' } });
    } catch (err) {
      error(res, err);
    }
  };

  private async routeApi(
    method: string,
    path: string,
    url: URL,
    req: IncomingMessage,
    res: ServerResponse
  ): Promise<void> {
    // ---- auth ----
    if (path === '/api/auth/register' && method === 'POST') {
      const ip = clientIp(req);
      if (this.tooManyAuthAttempts(ip)) {
        throw new ApiError(429, 'rate_limited', 'Too many attempts. Wait a few minutes and try again.', true);
      }
      const { username, password } = await readBody(req);
      const user = await this.auth.register(String(username ?? ''), String(password ?? ''));
      const token = await this.auth.createSession(user.username);
      this.logger(`registered ${user.username}`);
      json(res, 201, { user: { username: user.username }, token }, { 'set-cookie': sessionCookie(token) });
      return;
    }

    if (path === '/api/auth/login' && method === 'POST') {
      const ip = clientIp(req);
      if (this.tooManyAuthAttempts(ip)) {
        throw new ApiError(429, 'rate_limited', 'Too many attempts. Wait a few minutes and try again.', true);
      }
      const { username, password } = await readBody(req);
      const user = await this.auth.verify(String(username ?? ''), String(password ?? ''));
      if (!user) {
        throw new ApiError(401, 'invalid_credentials', 'Incorrect username or password.');
      }
      const token = await this.auth.createSession(user.username);
      json(res, 200, { user: { username: user.username }, token }, { 'set-cookie': sessionCookie(token) });
      return;
    }

    if (path === '/api/auth/logout' && method === 'POST') {
      for (const token of authTokens(req)) await this.auth.destroySession(token);
      json(res, 200, { ok: true }, { 'set-cookie': clearedSessionCookie() });
      return;
    }

    if (path === '/api/auth/me' && method === 'GET') {
      const user = await this.currentUser(req);
      if (!user) {
        json(res, 200, { user: null });
        return;
      }
      const settings = await getJSON<ReaderSettings | null>(this.storeFor(user), 'settings', null);
      json(res, 200, { user: { username: user }, settings });
      return;
    }

    // ---- voices ----
    if (path === '/api/voices' && method === 'GET') {
      type ProviderInfo = {
        id: string;
        name: string;
        supportsSSML?: boolean;
        supportsEmphasis?: boolean;
        clientSide?: boolean;
        needsCredentials: boolean;
        available: boolean;
        status: 'local' | 'configured' | 'needs_credentials';
        credentialHint?: string;
        voices: unknown[];
      };
      const credentialHints: Record<string, string> = {
        azure: 'AZURE_SPEECH_KEY + AZURE_SPEECH_REGION',
        google: 'GOOGLE_TTS_KEY',
        elevenlabs: 'ELEVENLABS_API_KEY',
        playht: 'PLAYHT_API_KEY + PLAYHT_USER_ID',
        fish: 'FISH_AUDIO_API_KEY',
      };
      const providers: ProviderInfo[] = this.tts.all().map((p) => ({
        id: p.id,
        name: p.name,
        supportsSSML: p.supportsSSML,
        supportsEmphasis: p.supportsEmphasis,
        needsCredentials: p.needsCredentials,
        available: p.isAvailable(),
        status: p.needsCredentials ? (p.isAvailable() ? 'configured' : 'needs_credentials') : 'local',
        credentialHint: p.needsCredentials ? credentialHints[p.id] : undefined,
        voices: p.listVoices().filter((voice) => isEnglishVoice(voice.languageCode)),
      }));
      providers.push({
        id: 'browser-speech',
        name: 'Browser voice (free, on-device)',
        clientSide: true,
        needsCredentials: false,
        available: true,
        status: 'local',
        voices: [],
      });
      json(res, 200, { providers });
      return;
    }

    if (path === '/api/voices/preview' && method === 'POST') {
      const { providerId, voiceId, text } = await readBody(req);
      const sample =
        typeof text === 'string' && text.trim().length > 0
          ? String(text)
          : 'The cold wind carried a whisper through the pines. Was someone calling her name?';
      let provider;
      try {
        provider = this.tts.get(String(providerId));
      } catch {
        throw new ApiError(404, 'unknown_provider', 'Unknown TTS provider.');
      }
      if (!provider.isAvailable()) {
        throw new ApiError(
          400,
          'provider_not_configured',
          `${provider.name} needs an API key. Set it in the server environment (see README) to preview its voices.`,
          false
        );
      }
      const voice = provider.listVoices().find((v) => v.id === voiceId) ?? provider.listVoices()[0]!;
      const engine = this.makeEngine('guest', { ttsProviderId: provider.id, voice });
      const result = await engine.synthesizeText(sample);
      res.writeHead(200, {
        'content-type': result.audio.contentType,
        'cache-control': 'no-store',
        'content-length': result.audio.bytes.byteLength,
      });
      res.end(Buffer.from(result.audio.bytes));
      return;
    }

    if (path === '/api/voices/verify' && method === 'POST') {
      const { providerId, voiceId, text } = await readBody(req);
      const id = String(providerId ?? '');
      if (id === 'browser-speech') {
        throw new ApiError(400, 'client_side_provider', 'Browser speech runs on your device and does not need a server connection test. Use its Preview button.', false);
      }
      let provider;
      try {
        provider = this.tts.get(id);
      } catch {
        throw new ApiError(404, 'unknown_provider', 'Unknown TTS provider.');
      }
      if (!provider.isAvailable()) {
        throw new ApiError(400, 'provider_not_configured', `${provider.name} is not configured. Add the required credentials in Render environment variables.`, false);
      }
      const sample = typeof text === 'string' && text.trim() ? text.slice(0, 240) : 'A small test of expressive narration. Is the voice ready?';
      const voice = provider.listVoices().find((v) => v.id === voiceId) ?? provider.listVoices()[0]!;
      const startedAt = Date.now();
      const result = await this.makeEngine('guest', { ttsProviderId: provider.id, voice }).synthesizeText(sample);
      json(res, 200, {
        ok: true,
        providerId: provider.id,
        voiceId: voice.id,
        contentType: result.audio.contentType,
        audioBytes: result.audio.bytes.byteLength,
        elapsedMs: Date.now() - startedAt,
        estimatedCostUsd: result.cost.usd,
      });
      return;
    }

    // ---- local PDF import -------------------------------------------------------
    if (path === '/api/pdf' && method === 'POST') {
      const body = await readRawBody(req, MAX_PDF_BODY);
      let payload: { filename?: unknown; pdfBase64?: unknown; settings?: Partial<ReaderSettings> };
      try {
        payload = JSON.parse(body.toString('utf8')) as { filename?: unknown; pdfBase64?: unknown; settings?: Partial<ReaderSettings> };
      } catch {
        throw new ApiError(400, 'bad_json', 'The PDF upload could not be read. Please choose the file again.');
      }
      const encoded = typeof payload.pdfBase64 === 'string' ? payload.pdfBase64 : '';
      if (!encoded) throw new ApiError(400, 'missing_pdf', 'Choose a PDF file before importing.');
      if (encoded.length > Math.ceil((MAX_PDF_FILE * 4) / 3) || !/^[A-Za-z0-9+/]*={0,2}$/.test(encoded)) {
        throw new ApiError(413, 'payload_too_large', 'That PDF is too large or is not a valid base64 upload. Choose a file under 16 MB.');
      }
      let bytes: Uint8Array;
      try {
        bytes = new Uint8Array(Buffer.from(encoded, 'base64'));
      } catch {
        throw new ApiError(400, 'bad_pdf', 'That file is not a valid PDF upload.');
      }
      if (bytes.length > MAX_PDF_FILE) {
        throw new ApiError(413, 'payload_too_large', 'That PDF is larger than 16 MB. Choose a smaller file.');
      }
      if (!(bytes[0] === 0x25 && bytes[1] === 0x50 && bytes[2] === 0x44 && bytes[3] === 0x46 && bytes[4] === 0x2d)) {
        throw new ApiError(400, 'bad_pdf', 'That file does not look like a PDF.');
      }
      const mergedSettings = mergeReaderSettings(payload.settings ?? {});
      try {
        const result = await extractPdfBook(bytes, String(payload.filename ?? 'Uploaded book.pdf'), mergedSettings);
        json(res, 200, result);
      } catch (err) {
        error(res, err);
      }
      return;
    }

    // ---- story / chapter picker ----
    if (path === '/api/story' && method === 'GET') {
      const rawUrl = url.searchParams.get('url') ?? '';
      if (!rawUrl) throw new ApiError(400, 'missing_url', 'Pass ?url= with a story or chapter link.');
      const engine = this.engineFor(await this.currentUser(req) ?? 'guest');
      try {
        const story = await engine.loadStory(rawUrl);
        json(res, 200, story);
      } catch (err) {
        error(res, err);
      }
      return;
    }

    if (path === '/api/story/chapters' && method === 'POST') {
      const { url: rawUrl } = await readBody(req);
      if (!rawUrl) throw new ApiError(400, 'missing_url', 'Pass { url } of the story listing page.');
      const engine = this.engineFor(await this.currentUser(req) ?? 'guest');
      try {
        const story = await engine.loadStory(String(rawUrl));
        json(res, 200, story);
      } catch (err) {
        error(res, err);
      }
      return;
    }

    // ---- chapter ----
    if (path === '/api/chapter' && method === 'POST') {
      const body = await readBody(req);
      const rawUrl = body.url;
      if (!rawUrl) throw new ApiError(400, 'missing_url', 'Pass { url } of the chapter.');
      const user = (await this.currentUser(req)) ?? 'guest';
      const engine = this.engineFor(user, body);
      let chapter;
      try {
        chapter = await engine.loadChapter(String(rawUrl));
      } catch (err) {
        error(res, err);
        return;
      }
      json(res, 200, {
        chapter: {
          url: chapter.url,
          site: chapter.site,
          title: chapter.title,
          storyTitle: chapter.storyTitle,
          author: chapter.author,
          nextChapterUrl: chapter.nextChapterUrl,
          fetchedAt: chapter.fetchedAt,
          rawHtmlHash: chapter.rawHtmlHash,
          blocks: chapter.blocks,
          sentences: chapter.sentences,
        },
      });
      return;
    }

    // ---- synthesis (server-side providers: mock + cloud) ----
    if (path === '/api/synthesize' && method === 'POST') {
      const body = await readBody(req);
      const user = (await this.currentUser(req)) ?? 'guest';
      const engine = this.engineFor(user, body);
      let result;
      if (typeof body.text === 'string') {
        result = await engine.synthesizeText(body.text);
      } else if (body.sentence && typeof body.sentence === 'object') {
        const sentence = body.sentence as Parameters<ReaderEngine['synthesizeAnnotatedSentence']>[0];
        if (typeof sentence.text !== 'string' || !sentence.prosody) {
          throw new ApiError(400, 'bad_request', 'The sentence payload is incomplete.');
        }
        result = await engine.synthesizeAnnotatedSentence(sentence, String(body.chapterUrl ?? 'request'), String(body.chapterHash ?? sentence.text));
      } else if (typeof body.sentenceIndex === 'number') {
        throw new ApiError(400, 'chapter_required', 'Send the sentence payload from the loaded chapter.');
      } else {
        throw new ApiError(400, 'bad_request', 'Pass { text } or { sentence } to synthesize.');
      }
      res.writeHead(200, {
        'content-type': result.audio.contentType,
        'cache-control': 'no-store',
        'content-length': result.audio.bytes.byteLength,
      });
      res.end(Buffer.from(result.audio.bytes));
      return;
    }

    // ---- per-user settings / positions ----
    if (path === '/api/settings' && method === 'GET') {
      const user = (await this.currentUser(req)) ?? 'guest';
      const settings = await getJSON<ReaderSettings | null>(this.storeFor(user), 'settings', null);
      json(res, 200, { settings: settings ?? defaultSettings });
      return;
    }

    if (path === '/api/settings' && method === 'PUT') {
      const user = (await this.currentUser(req)) ?? 'guest';
      const { settings } = await readBody(req);
      const incoming = settings as Partial<ReaderSettings>;
      const merged = mergeReaderSettings(incoming);
      await setJSON(this.storeFor(user), 'settings', merged);
      json(res, 200, { settings: merged });
      return;
    }

    if (path === '/api/positions' && method === 'GET') {
      const user = (await this.currentUser(req)) ?? 'guest';
      const store = this.storeFor(user);
      const keys = await getJSON<string[]>(store, 'index:positions', []);
      const positions: Record<string, unknown> = {};
      for (const k of keys) {
        positions[k] = await getJSON(store, `position:${k}`, null);
      }
      json(res, 200, { positions });
      return;
    }

    if (path === '/api/position' && method === 'PUT') {
      const user = (await this.currentUser(req)) ?? 'guest';
      const { storyKey, position } = await readBody(req);
      if (!storyKey || !position) {
        throw new ApiError(400, 'bad_request', 'Pass { storyKey, position } to save a position.');
      }
      const store = this.storeFor(user);
      const key = String(storyKey);
      await setJSON(store, `position:${key}`, position);
      const index = await getJSON<string[]>(store, 'index:positions', []);
      if (!index.includes(key)) {
        index.push(key);
        await setJSON(store, 'index:positions', index);
      }
      json(res, 200, { ok: true });
      return;
    }

    if (path === '/api/health' && method === 'GET') {
      const stats = await this.cache.stats();
      json(res, 200, { ok: true, cache: stats, version: '0.1.0' });
      return;
    }

    throw new ApiError(404, 'not_found', `No API route ${method} ${path}.`);
  }

  private async currentUser(req: IncomingMessage): Promise<string | null> {
    // Try both credentials so an expired cookie cannot mask a still-valid
    // compatibility bearer token, and an old localStorage token cannot break a
    // newer cookie session.
    for (const token of authTokens(req)) {
      const username = await this.auth.usernameForToken(token);
      if (username) return username;
    }
    return null;
  }

  private async serveStatic(path: string, res: ServerResponse): Promise<void> {
    let rel = path === '/' ? 'index.html' : path.replace(/^\/+/, '');
    const target = normalize(join(this.webRoot, rel));
    if (!target.startsWith(normalize(this.webRoot))) {
      throw new ApiError(403, 'forbidden', 'Forbidden.');
    }
    try {
      const body = await readFile(target);
      const type = CONTENT_TYPES[extname(target).toLowerCase()] ?? 'application/octet-stream';
      res.writeHead(200, {
        'content-type': type,
        'cache-control': 'no-cache',
        'x-content-type-options': 'nosniff',
      });
      res.end(body);
    } catch {
      if (extname(target)) throw new ApiError(404, 'not_found', 'Not found.');
      // SPA fallback
      const body = await readFile(join(this.webRoot, 'index.html'));
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-cache' });
      res.end(body);
    }
  }

  start(port: number, host = '0.0.0.0'): void {
    const server = createServer(this.handle);
    server.listen(port, host, () => this.logger(`Voice Reader listening on http://${host === '0.0.0.0' ? '0.0.0.0' : host}:${port}`));
    server.on('error', (err) => {
      console.error('[server] failed to start:', err.message);
      process.exit(1);
    });
  }
}

function authTokens(req: IncomingMessage): string[] {
  const tokens: string[] = [];
  // Cookie first for browser sessions, then bearer for native/legacy clients.
  for (const pair of req.headers.cookie?.split(';') ?? []) {
    const [name, ...parts] = pair.trim().split('=');
    if (name !== SESSION_COOKIE) continue;
    const value = parts.join('=').trim();
    try {
      const token = decodeURIComponent(value);
      if (token) tokens.push(token);
    } catch {
      if (value) tokens.push(value);
    }
  }
  const h = req.headers.authorization;
  const m = h ? /^Bearer\s+(.+)$/i.exec(h) : null;
  if (m?.[1]?.trim() && !tokens.includes(m[1].trim())) tokens.push(m[1].trim());
  return tokens;
}

function bearer(req: IncomingMessage): string | null {
  return authTokens(req)[0] ?? null;
}
