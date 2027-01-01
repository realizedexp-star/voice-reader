'use strict';

/* ==========================================================================
   Voice Reader web player — vanilla JS, zero deps.
   Views: auth -> home (story + chapter picker) -> reader (expressive playback)
   Playback: Web Speech API (free, on-device) or server-side TTS providers.
   ========================================================================== */

// ---------------------------------------------------------------------------
// Tiny DOM helpers
// ---------------------------------------------------------------------------

const $ = (sel, root = document) => root.querySelector(sel);
const $$ = (sel, root = document) => [...root.querySelectorAll(sel)];
const el = (html) => {
  const t = document.createElement('template');
  t.innerHTML = html.trim();
  return t.content.firstElementChild;
};
const esc = (s) =>
  String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ---------------------------------------------------------------------------
// State
// ---------------------------------------------------------------------------

const state = {
  token: localStorage.getItem('vr_token') || null,
  user: null,
  settings: null,          // ReaderSettings (merged)
  providers: [],           // from GET /api/voices
  browserVoices: [],
  story: null,             // StoryInfo
  storyUrl: null,
  pdfChapters: {},         // imported PDF chapter URL -> annotated chapter
  books: [],               // imported books kept on this device (IndexedDB)
  chapter: null,           // annotated chapter
  chapterUrl: null,
  positions: {},           // storyKey -> SavedPosition
  view: 'boot',
  errors: [],              // error log
  // playback
  playing: false,
  paused: false,
  userPaused: false,
  currentIndex: 0,
  speed: 1,
  stopped: true,
  speakToken: 0,
  serverAudio: null,
  serverAudioUrl: null,
  previewAudio: null,
  previewAudioUrl: null,
  playbackWatchdog: null,
  resumeOffsetMs: 0,
  resumeOffsetIndex: null,
  audioOffsetMs: 0,
  browserOffsetMs: 0,
  browserBoundaryIndex: 0,
  pendingSpeech: false,
  pendingAdvance: false,
  pendingServerAudio: false,
  chapterTransitionTimer: null,
  chapterTransitionToken: 0,
  pendingChapterAdvance: false,
  pendingChapterFinish: null,
  wakeLock: null,
  wakeLockRetryTimer: null,
  audioContextHintShown: false,
  mediaSessionReady: false,
  audioElement: null,
  audioRecoveryTimer: null,
  audioRecoveryAttempts: 0,
  audioSessionPrimed: false,
  sourceMode: 'royalroad',
  lastPlayToggleAt: 0,
};

const SAMPLE_TEXT =
  'The cold wind carried a whisper through the pines. Was someone calling her name?';

const DEFAULT_SETTINGS = {
  ttsProviderId: 'browser-speech',
  voice: { id: 'default', name: 'Default', languageCode: 'en-US' },
  baseRate: 1,
  expressiveness: 0.7,
  dialogueShift: 2,
  dialogueVoicing: true,
  adaptiveReading: true,
  adaptiveIntensity: 0.7,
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
// API client + error system
// ---------------------------------------------------------------------------

class ApiError extends Error {
  constructor(status, code, message, retryable = false) {
    super(message);
    this.status = status;
    this.code = code;
    this.retryable = retryable;
  }
}

const LOCAL_DB_NAME = 'voice-reader-cache-v2';
const LOCAL_DB_VERSION = 2; // v2 adds the imported-book store
const CHAPTER_CACHE_MAX_AGE = 7 * 24 * 60 * 60 * 1000;
let localDbPromise = null;

function openLocalDb(attempt = 0) {
  if (!('indexedDB' in window)) return Promise.resolve(null);
  if (localDbPromise) return localDbPromise;
  localDbPromise = new Promise((resolve) => {
    try {
      const request = indexedDB.open(LOCAL_DB_NAME, LOCAL_DB_VERSION);
      request.onupgradeneeded = () => {
        const db = request.result;
        if (!db.objectStoreNames.contains('chapters')) db.createObjectStore('chapters', { keyPath: 'key' });
        if (!db.objectStoreNames.contains('audio')) db.createObjectStore('audio', { keyPath: 'key' });
        if (!db.objectStoreNames.contains('books')) db.createObjectStore('books', { keyPath: 'key' });
      };
      request.onsuccess = () => {
        const db = request.result;
        // Another tab opening a newer schema must not stay blocked behind this
        // connection, and this page must reopen instead of using a stale handle.
        db.onversionchange = () => { db.close(); localDbPromise = null; };
        resolve(db);
      };
      request.onerror = () => { localDbPromise = null; resolve(null); };
      request.onblocked = () => {
        // An older tab is still holding the previous schema. That resolves by
        // itself once it reloads, so retry instead of disabling local storage
        // (saved books and positions) for the rest of the session.
        localDbPromise = null;
        if (attempt >= 3) return resolve(null);
        setTimeout(() => resolve(openLocalDb(attempt + 1)), 600);
      };
    } catch {
      localDbPromise = null;
      resolve(null);
    }
  });
  return localDbPromise;
}

function localFingerprint(value) {
  const text = typeof value === 'string' ? value : JSON.stringify(value);
  let hash = 2166136261;
  for (let i = 0; i < text.length; i++) {
    hash ^= text.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  return (hash >>> 0).toString(16);
}

async function localCacheGet(storeName, key, maxAgeMs = 0) {
  const db = await openLocalDb();
  if (!db) return null;
  return new Promise((resolve) => {
    try {
      const tx = db.transaction(storeName, 'readonly');
      const request = tx.objectStore(storeName).get(key);
      request.onsuccess = () => {
        const entry = request.result;
        if (!entry) return resolve(null);
        if (maxAgeMs > 0 && Date.now() - entry.createdAt > maxAgeMs) {
          void localCacheDelete(storeName, key);
          return resolve(null);
        }
        resolve(entry.value);
      };
      request.onerror = () => resolve(null);
    } catch {
      resolve(null);
    }
  });
}

async function localCacheDelete(storeName, key) {
  const db = await openLocalDb();
  if (!db) return;
  try {
    const tx = db.transaction(storeName, 'readwrite');
    tx.objectStore(storeName).delete(key);
  } catch { /* private browsing or quota errors are non-fatal */ }
}

async function localCachePut(storeName, key, value, maxEntries) {
  const db = await openLocalDb();
  if (!db) return;
  try {
    await new Promise((resolve) => {
      const tx = db.transaction(storeName, 'readwrite');
      tx.objectStore(storeName).put({ key, value, createdAt: Date.now(), lastUsedAt: Date.now() });
      tx.oncomplete = resolve;
      tx.onerror = resolve;
      tx.onabort = resolve;
    });
    const entries = await new Promise((resolve) => {
      try {
        const tx = db.transaction(storeName, 'readonly');
        const req = tx.objectStore(storeName).getAll();
        req.onsuccess = () => resolve(req.result || []);
        req.onerror = () => resolve([]);
      } catch { resolve([]); }
    });
    if (entries.length <= maxEntries) return;
    entries.sort((a, b) => (a.lastUsedAt || a.createdAt) - (b.lastUsedAt || b.createdAt));
    const trim = entries.slice(0, entries.length - maxEntries);
    const tx = db.transaction(storeName, 'readwrite');
    for (const entry of trim) tx.objectStore(storeName).delete(entry.key);
  } catch { /* storage limits must never stop reading */ }
}

async function api(path, opts = {}) {
  const headers = { ...(opts.headers || {}) };
  if (state.token) headers['Authorization'] = `Bearer ${state.token}`;
  if (opts.body !== undefined) headers['Content-Type'] = 'application/json';
  let res;
  try {
    res = await fetch(path, {
      method: opts.method || 'GET',
      headers,
      credentials: 'same-origin',
      body: opts.body !== undefined ? JSON.stringify(opts.body) : undefined,
    });
  } catch (err) {
    throw new ApiError(0, 'network', `Could not reach the server (${err.message || 'network error'}).`, true);
  }
  const ct = res.headers.get('content-type') || '';
  const data = ct.includes('application/json') ? await res.json().catch(() => null) : null;
  if (!res.ok) {
    const e = data?.error || {};
    throw new ApiError(res.status, e.code || 'http_' + res.status, e.message || `Request failed (${res.status}).`, !!e.retryable);
  }
  return data;
}

function chapterCacheKey(url) {
  return localFingerprint([
    'chapter-v2',
    url,
    state.settings?.filters?.includeAuthorNotes,
    state.settings?.filters?.includeComments,
    state.settings?.baseRate,
    state.settings?.expressiveness,
    state.settings?.dialogueShift,
    state.settings?.dialogueVoicing,
    state.settings?.adaptiveReading,
    state.settings?.adaptiveIntensity,
    state.settings?.characterVoices,
    state.settings?.emphasisOn,
  ]);
}

function audioCacheKey(sentence) {
  return localFingerprint([
    'audio-v2',
    state.chapter?.url,
    state.chapter?.rawHtmlHash || state.chapter?.fetchedAt,
    sentence.index,
    sentence.text,
    state.settings.ttsProviderId,
    state.settings.voice?.id,
    state.settings.baseRate,
    state.settings.expressiveness,
    state.settings.dialogueShift,
    state.settings.dialogueVoicing,
    state.settings.adaptiveReading,
    state.settings.adaptiveIntensity,
    state.settings.characterVoices,
    state.speed,
  ]);
}

async function fetchChapterData(url) {
  const cacheKey = chapterCacheKey(url);
  let data = await localCacheGet('chapters', cacheKey, CHAPTER_CACHE_MAX_AGE);
  if (data) {
    announce(`Loaded ${chapterLabel(url)} from this device.`);
    return data;
  }
  data = await api('/api/chapter', { method: 'POST', body: { url, settings: state.settings } });
  void localCachePut('chapters', cacheKey, data, 30);
  return data;
}

function formatTime(seconds) {
  if (!Number.isFinite(seconds) || seconds < 0) return '--:--';
  const total = Math.floor(seconds);
  const mins = Math.floor(total / 60);
  const secs = String(total % 60).padStart(2, '0');
  return `${mins}:${secs}`;
}

function updateSeekUi(current = 0, duration = 0) {
  const ratio = duration > 0 ? clamp(current / duration, 0, 1) : 0;
  const value = String(Math.round(ratio * 1000));
  const ariaValue = `${formatTime(current)} of ${formatTime(duration)}`;
  ['#seekbar', '#mini-seekbar'].forEach((selector) => {
    const bar = $(selector);
    if (!bar) return;
    bar.value = value;
    bar.setAttribute('aria-valuetext', ariaValue);
  });
  ['#seek-current', '#mini-current'].forEach((selector) => {
    const node = $(selector);
    if (node) node.textContent = formatTime(current);
  });
  ['#seek-duration', '#mini-duration'].forEach((selector) => {
    const node = $(selector);
    if (node) node.textContent = formatTime(duration);
  });
}

function updateMediaSession() {
  if (!('mediaSession' in navigator)) return;
  try {
    if ('MediaMetadata' in window && state.chapter) {
      navigator.mediaSession.metadata = new MediaMetadata({
        title: state.chapter.title || chapterLabel(state.chapter.url),
        artist: state.chapter.author || 'Voice Reader',
        album: state.chapter.storyTitle || 'Web fiction',
      });
    }
    navigator.mediaSession.playbackState = state.playing && !state.paused ? 'playing' : 'paused';
    const audio = state.serverAudio;
    if (audio && Number.isFinite(audio.duration) && audio.duration > 0 && 'setPositionState' in navigator.mediaSession) {
      navigator.mediaSession.setPositionState({
        duration: audio.duration,
        playbackRate: audio.playbackRate || 1,
        position: clamp(audio.currentTime, 0, audio.duration),
      });
    }
    state.mediaSessionReady = true;
  } catch { /* Media Session is optional */ }
}

function setupMediaSession() {
  if (!('mediaSession' in navigator) || state.mediaSessionReady) return;
  const actions = {
    play: () => state.paused ? resumePlayback() : startPlayback(state.currentIndex),
    pause: () => pausePlayback(),
    stop: () => stopPlayback(),
    seekbackward: (details) => seekRelative(-(details.seekOffset || 10)),
    seekforward: (details) => seekRelative(details.seekOffset || 10),
    previoustrack: () => { stopPlayback(); goTo(state.currentIndex - 1); },
    nexttrack: () => { stopPlayback(); goTo(state.currentIndex + 1); },
    seekto: (details) => {
      if (state.serverAudio && Number.isFinite(details.seekTime)) {
        state.serverAudio.currentTime = details.seekTime;
        state.audioOffsetMs = details.seekTime * 1000;
        updateSeekUi(details.seekTime, state.serverAudio.duration);
        savePositionDebounced();
      } else if (Number.isFinite(details.seekTime)) {
        seekPlayback(details.seekTime / Math.max(1, estimateChapterDuration()));
      }
    },
  };
  for (const [name, handler] of Object.entries(actions)) {
    try { navigator.mediaSession.setActionHandler(name, handler); } catch { /* optional action */ }
  }
  state.mediaSessionReady = true;
}

function seekRelative(seconds) {
  if (state.serverAudio && Number.isFinite(state.serverAudio.duration)) {
    seekPlayback(clamp((state.serverAudio.currentTime + seconds) / state.serverAudio.duration, 0, 1));
    return;
  }
  const step = seconds < 0 ? -1 : 1;
  stopPlayback();
  goTo(state.currentIndex + step);
}

function estimateChapterDuration() {
  const sentences = state.chapter?.sentences || [];
  return sentences.reduce((sum, sentence) => sum + estimateSpeakMs(sentence.text, state.settings.baseRate * state.speed) / 1000, 0);
}

function reportError(context, err) {
  const entry = {
    time: new Date(),
    context,
    message: err instanceof Error ? err.message : String(err),
    code: err instanceof ApiError ? err.code : 'error',
    retryable: err instanceof ApiError ? err.retryable : false,
  };
  state.errors.unshift(entry);
  if (state.errors.length > 60) state.errors.length = 60;
  renderErrorBadge();
  // toast: the newest error, with a hint that the log holds everything
  toast(entry.message, entry.code === 'error' && !entry.retryable ? 'err' : 'warn', `${context} · ${entry.code}`);
}

function cookieSiteForUrl(url) {
  try {
    const h = new URL(url).hostname.toLowerCase();
    if (h.includes('royalroad')) return 'royalroad';
    if (h.includes('novelphoenix')) return 'novelphoenix';
    if (h.includes('ranobes')) return 'ranobes';
  } catch {
    // not a URL we can parse
  }
  return null;
}

// Step-by-step help shown when Royal Road or Ranobes blocks a page with a
// browser check or asks for a login. Values must come from the same browser.
function siteAccessTutorial(site) {
  const label = site === 'royalroad' ? 'Royal Road' : site === 'novelphoenix' ? 'Novel Phoenix' : site === 'ranobes' ? 'Ranobes' : 'the site';
  const cookieField = site === 'royalroad' ? 'Royal Road session cookie' : site === 'novelphoenix' ? 'Novel Phoenix session cookie' : 'Ranobes session cookie';
  const uaField = site === 'royalroad' ? 'Royal Road browser User-Agent' : site === 'novelphoenix' ? 'Novel Phoenix browser User-Agent' : 'Ranobes browser User-Agent';
  return `<details class="site-help">
    <summary>How to get your cookie and User-Agent for ${label}</summary>
    <ol>
      <li>Open ${label} in Chrome or Edge and go to the story or chapter page. If a browser check appears, wait for it to pass. If it asks you to click an image or prove you are human, solve it yourself.</li>
      <li>Press <kbd>F12</kbd> to open the developer tools and click the <strong>Network</strong> tab.</li>
      <li>Reload the page with <kbd>F5</kbd>. Click the first request in the list (the page itself).</li>
      <li>Open <strong>Headers</strong> and find <strong>Request Headers</strong>. Copy the whole value of <code>Cookie</code> and the whole value of <code>User-Agent</code>.</li>
      <li>Go to <strong>Settings → Site access</strong>. Paste the cookie into “${cookieField}” and the User-Agent into “${uaField}”. Keep both from the same browser window.</li>
    </ol>
    <p class="hint">The cookie expires after some time, and the browser check can come back. If loading fails again, repeat these steps and paste the new values. Never share your cookie with anyone.</p>
  </details>`;
}

function accessHelpFor(url, err) {
  const code = err instanceof ApiError ? err.code : '';
  if (code !== 'browser_check' && code !== 'login_required') return '';
  const site = cookieSiteForUrl(url);
  return site ? siteAccessTutorial(site) : '';
}

function announce(message) {
  const node = $('#sr-status');
  if (node) node.textContent = message;
}

function toast(message, kind = 'err', detail = '') {
  announce(message);
  const host = $('#toasts');
  const t = el(`
    <div class="toast ${kind}">
      <span class="t-ico">${kind === 'ok' ? '✓' : kind === 'warn' ? '⚠' : '✕'}</span>
      <div class="t-body">
        <div class="t-msg">${esc(message)}</div>
        ${detail ? `<div class="t-sub">${esc(detail)}</div>` : ''}
      </div>
      <button class="t-x" aria-label="Dismiss">✕</button>
    </div>`);
  const kill = () => t.remove();
  $('.t-x', t).addEventListener('click', kill);
  host.appendChild(t);
  setTimeout(kill, 6500);
}

function toastOk(message) {
  toast(message, 'ok');
}

// ---------------------------------------------------------------------------
// Top bar + view router
// ---------------------------------------------------------------------------

function renderTopbar(extra = '') {
  if (state.view !== 'reader') removeMiniPlayer();
  const user = state.user;
  const errCount = state.errors.length;
  const chip = user
    ? `<span class="user-chip"><span class="dot"></span>${esc(user.username)}</span>
       <button class="btn btn-ghost btn-sm" id="btn-logout">Sign out</button>`
    : `<span class="user-chip"><span class="dot" style="background:var(--blue-500);box-shadow:0 0 0 3px var(--blue-100)"></span>Guest</span>
       <button class="btn btn-ghost btn-sm" id="btn-login">Log in / Register</button>`;
  const app = $('#app');
  const bar = el(`
    <header class="topbar">
      <a class="brand" href="#" id="brand-link"><span class="brand-mark">🎧</span><span>Voice<em>Reader</em></span></a>
      <div class="topbar-spacer"></div>
      <button class="icon-btn" id="btn-errors" title="Error log (${errCount})" style="position:relative">
        ⚠<span id="err-badge" style="position:absolute;top:2px;right:2px;background:var(--danger);color:#fff;font-size:10px;font-weight:800;border-radius:999px;min-width:15px;height:15px;display:${errCount ? 'grid' : 'none'};place-items:center;padding:0 3px">${Math.min(errCount, 99)}</span>
      </button>
      <button class="icon-btn" id="btn-settings" title="Settings & voices">⚙</button>
      ${chip}
      ${extra}
    </header>`);
  app.replaceChildren(bar);
  $('#brand-link').addEventListener('click', (e) => {
    e.preventDefault();
    if (state.view === 'reader') stopPlayback();
    showHome();
  });
  $('#btn-settings').addEventListener('click', () => openSettings());
  $('#btn-errors').addEventListener('click', () => openErrors());
  const bLogout = $('#btn-logout');
  if (bLogout) bLogout.addEventListener('click', () => logout());
  const bLogin = $('#btn-login');
  if (bLogin) bLogin.addEventListener('click', () => showAuth());
}

function renderErrorBadge() {
  const badge = $('#err-badge');
  if (!badge) return;
  const n = state.errors.length;
  badge.textContent = Math.min(n, 99);
  badge.style.display = n ? 'grid' : 'none';
}

function render() {
  if (state.view === 'auth') return renderAuth();
  if (state.view === 'home') return renderHome();
  if (state.view === 'reader') return renderReader();
  renderTopbar();
  $('#app').appendChild(el(`<div class="boot"><div class="boot-mark">🎧</div><p>Warming up…</p></div>`));
}

// ---------------------------------------------------------------------------
// Boot
// ---------------------------------------------------------------------------

async function boot() {
  // Installability gives mobile browsers a dedicated media-capable shell and
  // keeps the reader UI available offline; playback itself still uses the
  // browser audio session / Media Session APIs.
  if ('serviceWorker' in navigator) navigator.serviceWorker.register('/sw.js').catch(() => {});

  window.addEventListener('error', (e) => {
    if (e.message) reportError('page', e.error || new Error(e.message));
  });
  window.addEventListener('unhandledrejection', (e) => {
    reportError('async', e.reason instanceof Error ? e.reason : new Error(String(e.reason)));
  });

  setupMediaSession();
  window.addEventListener('pagehide', () => { void savePositionNow(); });
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'hidden') void savePositionNow();
    handleVisibilityChange();
  });
  // pageshow/focus are important on iOS and Android: returning from the lock
  // screen does not always emit a normal visibility transition.
  window.addEventListener('pageshow', handleVisibilityChange);
  window.addEventListener('focus', handleVisibilityChange);

  // Load local settings before the account check so a temporary network
  // failure never leaves the UI without a usable reader configuration.
  state.settings = mergeSettings(loadLocalSettings());
  await loadVoices();
  loadBrowserVoices();

  let tokenOk = false;
  // The HttpOnly cookie is checked on every boot. The bearer token remains a
  // compatibility path for older sessions and native hosts.
  try {
    const me = await api('/api/auth/me');
    if (me.user) {
      state.user = me.user;
      tokenOk = true;
      if (me.settings) {
        state.settings = mergeSettings(me.settings);
        persistSettings();
      }
      await loadSavedPositions();
    } else if (state.token) {
      state.token = null;
      localStorage.removeItem('vr_token');
      localStorage.removeItem('vr_user');
    }
  } catch (err) {
    // A temporary network outage must not turn a valid saved account into a
    // guest session. Keep the token and cached identity until the server is
    // reachable again.
    if (err instanceof ApiError && err.status === 0) {
      try { state.user = JSON.parse(localStorage.getItem('vr_user') || 'null'); } catch { state.user = null; }
      tokenOk = Boolean(state.user);
    } else {
      reportError('auth check', err);
    }
  }
  if (!tokenOk && !state.user) state.user = null;

  loadLocalPositions();
  await loadSavedBooks();
  state.view = 'home';
  render();
}

// ---------------------------------------------------------------------------
// Voices
// ---------------------------------------------------------------------------

async function loadVoices() {
  try {
    const data = await api('/api/voices');
    state.providers = data.providers || [];
    // Do not silently change the user's selected voice while the provider list
    // loads. Silent provider changes were the source of apparent random voice
    // swaps. The settings drawer lets the user opt into a cloud audio provider
    // when dependable lock-screen playback is needed.
  } catch (err) {
    reportError('loading voices', err);
    state.providers = [{ id: 'browser-speech', name: 'Browser voice', clientSide: true, available: true, needsCredentials: false, voices: [] }];
  }
}

function loadBrowserVoices() {
  if (!('speechSynthesis' in window)) return;
  const refresh = () => {
    const vs = speechSynthesis.getVoices()
      .filter((voice) => /^en(?:-|$)/i.test(voice.lang || ''))
      .sort((a, b) => `${a.name}|${a.lang}`.localeCompare(`${b.name}|${b.lang}`));
    if (vs.length) {
      state.browserVoices = vs;
      if (state.chapter) {
        const changed = ensureCharacterVoiceAssignments();
        if (changed && state.view === 'reader') renderReader();
      }
    }
  };
  refresh();
  speechSynthesis.addEventListener?.('voiceschanged', refresh);
}

function providerById(id) {
  return state.providers.find((p) => p.id === id);
}

function voicesFor(provider) {
  if (provider.id === 'browser-speech') {
    return state.browserVoices.filter((v) => /^en(?:-|$)/i.test(v.lang || ''))
      .map((v) => ({
        id: v.name,
        name: `${v.name}${v.lang ? ` · ${v.lang}` : ''}`,
        languageCode: v.lang || 'en-US',
        providerId: 'browser-speech',
      }));
  }
  return (provider.voices || []).filter((voice) => /^en(?:-|$)/i.test(voice.languageCode || 'en-US'));
}

// ---------------------------------------------------------------------------
// Settings helpers
// ---------------------------------------------------------------------------

function mergeSettings(s) {
  const base = JSON.parse(JSON.stringify(DEFAULT_SETTINGS));
  const src = s && typeof s === 'object' ? s : {};
  const out = {
    ...base,
    ...src,
    voice: { ...base.voice, ...(src.voice || {}) },
    filters: { ...base.filters, ...(src.filters || {}) },
    characterVoices: { ...(src.characterVoices || {}) },
    siteCookies: { ...((src.siteCookies || {})) },
    siteUserAgents: { ...(src.siteUserAgents || {}) },
  };
  if (!/^en(?:-|$)/i.test(out.voice.languageCode || '')) out.voice = { ...base.voice };
  out.characterVoices = Object.fromEntries(Object.entries(out.characterVoices).filter(([, voice]) => /^en(?:-|$)/i.test(voice?.languageCode || '')));
  out.adaptiveIntensity = Math.max(0, Math.min(1, Number(out.adaptiveIntensity) || 0));
  out.adaptiveReading = out.adaptiveReading !== false;
  return out;
}

function loadLocalSettings() {
  try {
    return JSON.parse(localStorage.getItem('vr_settings') || 'null');
  } catch {
    return null;
  }
}

function persistSettings() {
  localStorage.setItem('vr_settings', JSON.stringify(state.settings));
}

async function saveSettings() {
  persistSettings();
  if (state.user) {
    try {
      const data = await api('/api/settings', { method: 'PUT', body: { settings: state.settings } });
      state.settings = mergeSettings(data.settings);
      persistSettings();
    } catch (err) {
      reportError('saving settings', err);
      throw err;
    }
  }
}

// ---------------------------------------------------------------------------
// Auth
// ---------------------------------------------------------------------------

function renderAuth() {
  renderTopbar();
  const app = $('#app');
  app.appendChild(el(`
    <div class="auth-wrap">
      <div class="auth-card card">
        <div class="auth-brand">🎧</div>
        <h1>Voice<em>Reader</em></h1>
        <p class="tagline">Turn serialized web fiction into expressive audiobooks.</p>
        <div class="tabs">
          <button data-tab="login" class="active">Log in</button>
          <button data-tab="register">Create account</button>
        </div>
        <div class="form-err" id="auth-err" hidden></div>
        <form id="auth-form">
          <div class="field">
            <label for="auth-username">Username</label>
            <input id="auth-username" type="text" autocomplete="username" placeholder="3–24 letters, numbers, _"
                   minlength="3" maxlength="24" required />
          </div>
          <div class="field" id="pw-field">
            <label for="auth-password">Password</label>
            <input id="auth-password" type="password" autocomplete="current-password" minlength="6" required />
          </div>
          <button class="btn btn-primary" type="submit" id="auth-submit" style="width:100%;justify-content:center">Log in</button>
        </form>
        <div class="auth-guest"><button id="btn-guest">Continue as guest →</button></div>
      </div>
    </div>`));

  let mode = 'login';
  const tabs = $$('.tabs button', app);
  const errBox = $('#auth-err', app);
  const submitBtn = $('#auth-submit', app);
  const pwField = $('#pw-field', app);

  const setMode = (m) => {
    mode = m;
    tabs.forEach((t) => t.classList.toggle('active', t.dataset.tab === m));
    $('#auth-password', app).autocomplete = m === 'register' ? 'new-password' : 'current-password';
    submitBtn.textContent = m === 'register' ? 'Create account' : 'Log in';
  };
  tabs.forEach((t) => t.addEventListener('click', () => { setMode(t.dataset.tab); errBox.hidden = true; }));

  $('#auth-form', app).addEventListener('submit', async (e) => {
    e.preventDefault();
    const username = $('#auth-username', app).value.trim();
    const password = $('#auth-password', app).value;
    if (!username || !password) return;
    errBox.hidden = true;
    submitBtn.disabled = true;
    try {
      const data = await api(`/api/auth/${mode}`, { method: 'POST', body: { username, password } });
      state.token = data.token;
      state.user = data.user;
      localStorage.setItem('vr_token', data.token);
      localStorage.setItem('vr_user', JSON.stringify(data.user));
      try {
        const me = await api('/api/auth/me');
        if (me.settings) state.settings = mergeSettings(me.settings);
      } catch { /* keep local settings */ }
      persistSettings();
      toastOk(mode === 'register' ? `Welcome, ${username}! Account created.` : `Welcome back, ${username}!`);
      showHome();
    } catch (err) {
      reportError(mode === 'register' ? 'register' : 'login', err);
      errBox.textContent = err.message;
      errBox.hidden = false;
    } finally {
      submitBtn.disabled = false;
    }
  });

  $('#btn-guest', app).addEventListener('click', () => {
    state.user = null;
    state.token = null;
    localStorage.removeItem('vr_token');
    localStorage.removeItem('vr_user');
    showHome();
  });
}

async function logout() {
  try {
    if (state.token) await api('/api/auth/logout', { method: 'POST' });
  } catch { /* ignore */ }
  state.token = null;
  state.user = null;
  localStorage.removeItem('vr_token');
  localStorage.removeItem('vr_user');
  stopPlayback();
  toastOk('Signed out. Your local settings are kept.');
  showAuth();
}

function showAuth() {
  state.view = 'auth';
  render();
  window.scrollTo(0, 0);
}

// ---------------------------------------------------------------------------
// Home: story URL -> chapter picker
// ---------------------------------------------------------------------------

function showHome() {
  stopPlayback();
  state.view = 'home';
  render();
  window.scrollTo(0, 0);
}

function renderHome() {
  renderTopbar();
  const app = $('#app');
  // Switching source tabs re-renders the home page. Remove only the previous
  // page so the sticky top bar and its handlers remain intact.
  app.querySelector('.page')?.remove();
  const story = state.story;
  const page = el(`
    <main class="page">
      <section class="hero">
        <h1>Turn web fiction into <em>expressive audiobooks</em></h1>
        <p>Paste a Royal Road, Novel Phoenix or Ranobes link. Pick a chapter (or two), and listen — questions rise, dialogue shifts, whispers trail off.</p>
      </section>
      <div class="card url-card">
        <div class="source-tabs" role="tablist" aria-label="Choose a source">
          <button class="source-tab ${state.sourceMode === 'royalroad' ? 'active' : ''}" data-source-mode="royalroad" role="tab" aria-selected="${state.sourceMode === 'royalroad'}">📘 Royal Road</button>
          <button class="source-tab ${state.sourceMode === 'novelphoenix' ? 'active' : ''}" data-source-mode="novelphoenix" role="tab" aria-selected="${state.sourceMode === 'novelphoenix'}">📗 Novel Phoenix</button>
          <button class="source-tab ${state.sourceMode === 'ranobes' ? 'active' : ''}" data-source-mode="ranobes" role="tab" aria-selected="${state.sourceMode === 'ranobes'}">📕 Ranobes</button>
          <button class="source-tab ${state.sourceMode === 'pdf' ? 'active' : ''}" data-source-mode="pdf" role="tab" aria-selected="${state.sourceMode === 'pdf'}">📄 Upload PDF</button>
        </div>
        ${state.sourceMode !== 'pdf' ? `
          <div class="url-row">
            <input id="url-input" type="text" spellcheck="false"
                   placeholder="${state.sourceMode === 'royalroad' ? 'https://www.royalroad.com/fiction/…' : state.sourceMode === 'ranobes' ? 'https://ranobes.net/novels/…' : 'https://novelphoenix.com/novel/…'}"
                   value="${esc(state.storyUrl || '')}" />
            <button class="btn btn-primary" id="btn-find">Find chapters</button>
          </div>
          <div class="samples">
            ${state.sourceMode === 'royalroad' ? '<button class="sample-chip" data-url="https://www.royalroad.com/fiction/106438/magical-girl-mechanical-heart">Royal Road · Magical Girl Mechanical Heart</button>' : ''}
            ${state.sourceMode === 'novelphoenix' ? '<button class="sample-chip" data-url="https://novelphoenix.com/novel/absolute-regression">Novel Phoenix · Absolute Regression</button>' : ''}
            ${state.sourceMode === 'ranobes' ? '<button class="sample-chip" data-url="https://ranobes.net/novels/1205249-shadow-slave-v741610.html">Ranobes · Shadow Slave</button>' : ''}
          </div>` : `
          <div class="pdf-upload-panel">
            <label class="upload-drop" for="pdf-input">
              <span class="upload-icon">📚</span>
              <strong>Choose a book PDF</strong>
              <span id="pdf-file-name">The reader skips the cover, contents, and front matter automatically.</span>
            </label>
            <input id="pdf-input" type="file" accept="application/pdf,.pdf" hidden />
            <div class="pdf-actions">
              <button class="btn btn-green" id="btn-import-pdf" disabled>Import book</button>
              <span class="hint">You get the full chapter list · text PDFs up to 16 MB · scanned PDFs need OCR first</span>
            </div>
          </div>`}
        ${savedBooksSection()}
        <div id="story-area"></div>
      </div>
    </main>`);

  app.appendChild(page);

  $$('[data-source-mode]', app).forEach((tab) => tab.addEventListener('click', () => {
    state.sourceMode = tab.dataset.sourceMode;
    state.story = null;
    state.storyUrl = null;
    renderHome();
  }));
  const findButton = $('#btn-find', app);
  const urlInput = $('#url-input', app);
  if (findButton && urlInput) findButton.addEventListener('click', () => findStory(urlInput.value.trim()));
  if (urlInput) urlInput.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') findStory(e.target.value.trim());
  });
  $$('.sample-chip', app).forEach((c) => c.addEventListener('click', () => findStory(c.dataset.url)));

  const pdfInput = $('#pdf-input', app);
  const pdfButton = $('#btn-import-pdf', app);
  const pdfName = $('#pdf-file-name', app);
  if (pdfInput && pdfButton) {
    pdfInput.addEventListener('change', () => {
      const file = pdfInput.files?.[0];
      pdfButton.disabled = !file;
      if (pdfName) pdfName.textContent = file ? `${file.name} · ${(file.size / 1024 / 1024).toFixed(1)} MB` : 'The reader skips the cover, contents, and front matter automatically.';
    });
    pdfButton.addEventListener('click', () => {
      const file = pdfInput.files?.[0];
      if (file) void importPdf(file, pdfButton);
    });
  }

  $$('[data-saved-book]', app).forEach((node) => node.addEventListener('click', () => { void openSavedBook(node.dataset.savedBook); }));
  const forgetBtn = $('#btn-forget-books', app);
  if (forgetBtn) forgetBtn.addEventListener('click', () => { void forgetSavedBooks(); });

  if (story) renderStoryArea($('#story-area', app));
}

// ---------------------------------------------------------------------------
// Imported books kept on this device (no account, no server storage)
// ---------------------------------------------------------------------------

const SAVED_BOOK_INDEX = '__index__';
const SAVED_BOOK_LIMIT = 6;

function savedBooksSection() {
  const books = Array.isArray(state.books) ? state.books : [];
  if (!books.length) return '';
  const rows = books.map((book) => {
    const position = state.positions[book.key];
    const where = position?.chapterUrl
      ? ` · continue at ${chapterLabel(position.chapterUrl).toLowerCase()}, sentence ${position.sentenceIndex + 1}`
      : '';
    return `<button class="chapter-item" data-saved-book="${esc(book.key)}">
      <span class="num">📖</span>
      <span class="ttl">
        <span class="line1">${esc(book.title || 'Imported book')}</span>
        <span class="line2">${book.chapterCount} chapters${esc(where)}</span>
      </span>
      <span class="play-ico">▶</span>
    </button>`;
  }).join('');
  return `<section class="saved-books" aria-label="Books saved on this device">
    <div class="saved-books-head"><strong>Saved on this device</strong><span>No account needed — this browser keeps the book and your place.</span></div>
    <div class="chapter-list">${rows}</div>
    <button class="btn btn-ghost btn-sm" id="btn-forget-books">Forget saved books</button>
  </section>`;
}

async function saveImportedBook(chapters, story) {
  const key = storyKeyFor(story.url);
  const savedAt = Date.now();
  await localCachePut('books', `book:${key}`, { story, chapters, savedAt }, SAVED_BOOK_LIMIT);
  const index = (await localCacheGet('books', SAVED_BOOK_INDEX)) || [];
  const summary = { key, title: story.title || 'Imported book', chapterCount: chapters.length, savedAt };
  state.books = [summary, ...index.filter((book) => book.key !== key)].slice(0, SAVED_BOOK_LIMIT);
  await localCachePut('books', SAVED_BOOK_INDEX, state.books, SAVED_BOOK_LIMIT + 1);
}

async function loadSavedBooks() {
  const index = await localCacheGet('books', SAVED_BOOK_INDEX);
  state.books = Array.isArray(index) ? index : [];
}

async function openSavedBook(key) {
  const record = await localCacheGet('books', `book:${key}`);
  if (!record?.chapters?.length || !record.story) {
    toast('That saved book is no longer in this browser. Import the PDF again.', 'err');
    return;
  }
  stopPlayback();
  state.sourceMode = 'pdf';
  state.storyUrl = null;
  state.pdfChapters = Object.fromEntries(record.chapters.map((item) => [item.url, item]));
  state.story = record.story;
  state.chapter = null;
  state.chapterUrl = null;
  state._resumeHandled = false;
  showHome();
}

async function forgetSavedBooks() {
  const books = Array.isArray(state.books) ? state.books : [];
  if (!books.length) return;
  if (!window.confirm(`Remove the ${books.length === 1 ? 'saved book' : `${books.length} saved books`} from this browser? Your reading position stays, but you will need the PDF again.`)) return;
  for (const book of books) await localCacheDelete('books', `book:${book.key}`);
  await localCacheDelete('books', SAVED_BOOK_INDEX);
  state.books = [];
  renderHome();
  toastOk('Saved books removed from this browser.');
}

async function findStory(url) {
  if (!url) {
    reportError('story link', new ApiError(400, 'missing_url', 'Paste a Royal Road, Novel Phoenix or Ranobes link first.'));
    return;
  }
  if (!/^https?:\/\//i.test(url)) {
    reportError('story link', new ApiError(400, 'bad_url', 'That does not look like a link. Try https://www.royalroad.com/…'));
    return;
  }
  state.storyUrl = url;
  state.story = null;
  state.pendingChapterUrl = null;
  const area = $('#story-area');
  if (!area) return;
  area.innerHTML = `<div class="story-loading"><div class="spinner"></div><p>Finding chapters for that story…</p></div>`;
  try {
    const story = await api('/api/story?url=' + encodeURIComponent(url));
    state.story = story;
    // see if the pasted URL was itself a chapter — offer to jump straight in
    state.pendingChapterUrl = isChapterLike(url) ? url : null;
    renderStoryArea(area);
    if (state.pendingChapterUrl) {
      toastOk('That link is a chapter — I found its story too. Click any chapter to listen.');
    }
  } catch (err) {
    reportError('loading story', err);
    area.innerHTML = `<div class="empty-state">
      <div class="big">🕸</div>
      <p><strong>Couldn’t load that story.</strong></p>
      <p class="muted">${esc(err.message)}</p>
      <p class="hint">Only public, robots-allowed pages are fetched. Early-access chapters need your own session cookie in Settings → Site access.</p>
      ${accessHelpFor(url, err)}
    </div>`;
  }
}

function isChapterLike(url) {
  return /\/chapter\/\d+/.test(url) || /\/chapter-\d+/.test(url) || /\/[^/]+\/\d+(?:,\d+)?\.html$/.test(url);
}

// Bump this whenever the importer changes shape (blocks, styling, chapters).
// Without it, re-importing the same file reused the previous parse from
// IndexedDB and kept showing the old, broken chapter structure.
const PDF_PARSER_VERSION = 'pdf-v9-compact';

function pdfCacheKey(file) {
  return localFingerprint([
    PDF_PARSER_VERSION, file.name, file.size, file.lastModified,
    state.settings?.baseRate, state.settings?.expressiveness,
    state.settings?.dialogueShift, state.settings?.dialogueVoicing,
    state.settings?.emphasisOn, JSON.stringify(state.settings?.characterVoices || {}),
  ]);
}

async function importPdf(file, button) {
  if (file.type && file.type !== 'application/pdf' && !/\.pdf$/i.test(file.name)) {
    reportError('PDF import', new ApiError(400, 'bad_pdf', 'Please choose a PDF file.', false));
    return;
  }
  if (file.size > 16 * 1024 * 1024) {
    reportError('PDF import', new ApiError(413, 'payload_too_large', 'That PDF is larger than 16 MB. Choose a smaller text PDF.', false));
    return;
  }
  button.disabled = true;
  button.setAttribute('aria-busy', 'true');
  button.textContent = 'Reading the PDF and its chapter list…';
  const key = pdfCacheKey(file);
  try {
    let result = await localCacheGet('chapters', key, 0);
    if (!result) {      const dataUrl = await new Promise((resolve, reject) => {
        const reader = new FileReader();
        reader.onload = () => resolve(String(reader.result || ''));
        reader.onerror = () => reject(new Error('The PDF could not be read from this device.'));
        reader.readAsDataURL(file);
      });
      const encoded = String(dataUrl).split(',')[1] || '';
      result = await api('/api/pdf', { method: 'POST', body: { filename: file.name, pdfBase64: encoded, settings: state.settings } });
      void localCachePut('chapters', key, result, 10);
    } else {
      announce('Loaded the imported PDF from this device.');
    }
    const chapter = result.chapter;
    const importedChapters = Array.isArray(result.chapters) && result.chapters.length ? result.chapters : [chapter];
    if (!chapter?.sentences?.length || !importedChapters.every((item) => item?.sentences?.length)) {
      throw new ApiError(422, 'empty_content', 'No readable chapter text was found in that PDF.', false);
    }
    stopPlayback();
    state.sourceMode = 'pdf';
    state.storyUrl = null;
    state.pdfChapters = Object.fromEntries(importedChapters.map((item) => [item.url, item]));
    state.story = {
      url: chapter.url,
      site: 'pdf',
      title: chapter.storyTitle,
      author: chapter.author,
      chapters: importedChapters.map((item, index) => ({
        url: item.url,
        label: item.title || `Chapter ${index + 1}`,
        title: item.title || `Chapter ${index + 1}`,
        number: index + 1,
      })),
      totalChapters: importedChapters.length,
      page: 1,
      hasMore: false,
      nextPageUrl: null,
    };
    // Keep the imported book on this device. Free hosting wipes the server's
    // filesystem on every restart and the reader may never sign in, so the
    // book, its chapter list and the reading position have to live here.
    await saveImportedBook(importedChapters, state.story);
    // Land on the chapter list, not inside chapter one. A book with a hundred
    // chapters is unusable if the only way in is "next chapter" from the start,
    // and the list marks the chapter the reader left off in.
    state.chapter = null;
    state.chapterUrl = null;
    state.currentIndex = 0;
    state.resumeOffsetMs = 0;
    state.resumeOffsetIndex = null;
    state._resumeHandled = false;
    showHome();
    const card = $('#story-area .story-card');
    if (card) card.scrollIntoView({ block: 'start', behavior: 'smooth' });
    const firstLabel = result.firstChapter ? ` It starts at “${result.firstChapter}”.` : '';
    toastOk(`Imported ${importedChapters.length} chapters — pick one to start.${firstLabel}`);
  } catch (err) {
    reportError('PDF import', err);
  } finally {
    button.disabled = false;
    button.removeAttribute('aria-busy');
    button.textContent = 'Import book';
  }
}

function storyKeyFor(url) {
  try {
    const u = new URL(url);
    if (u.protocol === 'pdf:') return `pdf:${u.hostname}`;
    if (u.hostname.includes('royalroad')) {
      const m = /\/fiction\/(\d+)/.exec(u.pathname);
      return m ? `royalroad:fiction/${m[1]}` : `royalroad:${u.hostname}`;
    }
    if (u.hostname.includes('novelphoenix')) {
      const m = /\/novel\/([^/]+)/.exec(u.pathname);
      return m ? `novelphoenix:novel/${m[1]}` : `novelphoenix:${u.hostname}`;
    }
    if (u.hostname.includes('ranobes')) {
      const m = /^\/chapters\/(\d+)/.exec(u.pathname) || /^\/novels\/(\d+)-/.exec(u.pathname) || /^\/(?:[^/]+-)?(\d+)\/\d+(?:,\d+)?\.html$/.exec(u.pathname);
      return m ? `ranobes:${m[1]}` : `ranobes:${u.hostname}`;
    }
    return u.hostname;
  } catch {
    return url;
  }
}

function chapterLabel(url) {
  const m1 = /\/chapter\/(\d+)\/(\d+)-/.exec(url);
  if (m1) return `Chapter ${m1[2]}`;
  const m2 = /chapter-(\d+)/.exec(url);
  if (m2) return `Chapter ${m2[1]}`;
  const m3 = /#chapter-(\d+)/i.exec(url);
  if (m3) return `Chapter ${m3[1]}`;
  return 'Next chapter';
}

function renderStoryArea(area) {
  const story = state.story;
  if (!story) return;
  const key = storyKeyFor(story.url);
  const resumed = state.positions[key];
  // Where the reader left off, so a long imported book offers a way straight
  // back into it instead of "start at chapter one and click forward".
  const resumedChapter = resumed ? story.chapters.find((c) => c.url === resumed.chapterUrl) : null;

  const list = story.chapters
    .map((c) => {
      const isResumed = resumed && resumed.chapterUrl === c.url;
      const title = c.title || c.label;
      // The number badge already shows the chapter number, so drop a leading
      // "12. " from the title rather than printing it twice.
      const heading = c.number != null ? title.replace(new RegExp(`^${c.number}[.)]\\s*`), '') : title;
      // A second line that repeats the title is noise (PDF chapters are titled
      // "1. Strange Business" for both). Only show a subtitle when it differs.
      const subtitle = isResumed ? `resume from sentence ${resumed.sentenceIndex + 1}` : (c.label && c.label !== title ? c.label : '');
      return `
        <button class="chapter-item${isResumed ? ' resumed' : ''}" data-url="${esc(c.url)}" data-label="${esc(c.label)}">
          <span class="num">${c.number != null ? c.number : '▶'}</span>
          <span class="ttl">
            <span class="line1">${esc(heading)}</span>
            ${subtitle ? `<span class="line2">${esc(subtitle)}</span>` : ''}
          </span>
          <span class="play-ico">▶</span>
        </button>`;
    })
    .join('');

  area.innerHTML = `
    <div class="story-card card" style="margin-top:20px">
      <div class="story-head">
        <div class="story-cover">📖</div>
        <div class="story-meta">
          <h2>${esc(story.title || 'Story')}</h2>
          ${story.author ? `<div class="sub">by ${esc(story.author)}</div>` : ''}
          <div class="story-badges">
            <span class="badge green">${story.site === 'royalroad' ? 'Royal Road' : story.site === 'novelphoenix' ? 'Novel Phoenix' : story.site === 'ranobes' ? 'Ranobes' : story.site === 'pdf' ? 'Uploaded PDF' : esc(story.site || 'Story')}</span>
            <span class="badge">${story.totalChapters != null ? story.totalChapters + ' chapters' : story.chapters.length + ' chapters shown'}</span>
            ${resumed ? `<span class="badge green">● resumed</span>` : ''}
          </div>
        </div>
        <div class="row">
          ${resumedChapter ? `<button class="btn btn-green" id="btn-resume-chapter">▶ Continue · ${esc(resumedChapter.number != null ? `Chapter ${resumedChapter.number}` : resumedChapter.label)}</button>` : ''}
          ${state.pendingChapterUrl ? `<button class="btn btn-green" id="btn-play-now">▶ Play the pasted chapter</button>` : ''}
        </div>
      </div>
      <div class="chapter-search"><input id="chapter-search" type="text" placeholder="Search chapters… (e.g. “42” or a keyword)" /></div>
      <div class="chapter-list" id="chapter-list">${list}</div>
      ${story.hasMore ? `
        <div class="chapter-load-more">
          <button class="btn btn-ghost btn-sm" id="btn-more">Load more chapters (page ${story.page + 1})${story.nextPageUrl ? '' : ''}</button>
        </div>` : ''}
    </div>`;

  const search = $('#chapter-search', area);
  search.addEventListener('input', () => {
    const q = search.value.trim().toLowerCase();
    $$('.chapter-item', area).forEach((item) => {
      item.style.display = item.textContent.toLowerCase().includes(q) ? '' : 'none';
    });
  });

  const listEl = $('#chapter-list', area);
  $$('.chapter-item', listEl).forEach((item) =>
    item.addEventListener('click', () => openChapter(item.dataset.url, { fromIndex: resumed && resumed.chapterUrl === item.dataset.url ? resumed.sentenceIndex : 0 }))
  );

  const moreBtn = $('#btn-more', area);
  if (moreBtn) {
    moreBtn.addEventListener('click', async () => {
      moreBtn.disabled = true;
      moreBtn.textContent = 'Loading…';
      try {
        const next = await api('/api/story/chapters', { method: 'POST', body: { url: story.nextPageUrl } });
        const prev = state.story;
        state.story = { ...next, chapters: [...prev.chapters, ...next.chapters] };
        renderStoryArea(area);
      } catch (err) {
        reportError('loading more chapters', err);
        moreBtn.disabled = false;
        moreBtn.textContent = 'Load more chapters — try again';
      }
    });
  }

  const playNow = $('#btn-play-now', area);
  if (playNow) {
    playNow.addEventListener('click', () => {
      const url = state.pendingChapterUrl;
      state.pendingChapterUrl = null;
      openChapter(url, {});
    });
  }

  const resumeBtn = $('#btn-resume-chapter', area);
  if (resumeBtn) {
    resumeBtn.addEventListener('click', () =>
      openChapter(resumed.chapterUrl, { fromIndex: resumed.sentenceIndex }));
  }

  // Open the list scrolled to the chapter the reader left off in, so resuming a
  // hundred-chapter book does not start with a hunt through the list.
  if (resumed) {
    const active = $('.chapter-item.resumed', listEl);
    if (active) {
      // Measure against the list itself: the row's offsetParent is the page, not
      // the scrolling list, so offsetTop alone lands in the wrong place.
      const rowTop = active.getBoundingClientRect().top - listEl.getBoundingClientRect().top + listEl.scrollTop;
      listEl.scrollTop = Math.max(0, rowTop - listEl.clientHeight / 2);
    }
  }
}

// ---------------------------------------------------------------------------
// Reader
// ---------------------------------------------------------------------------

async function openChapter(url, opts = {}) {
  stopPlayback();
  state.view = 'reader';
  state.chapter = null;
  state.chapterUrl = url;
  render();
  window.scrollTo(0, 0);
  const holder = $('#reader-holder');
  if (holder) holder.innerHTML = `<div class="story-loading"><div class="spinner"></div><p>Fetching ${esc(chapterLabel(url))}…</p></div>`;
  try {
    const data = String(url).startsWith('pdf://')
      ? { chapter: state.pdfChapters[url] }
      : await fetchChapterData(url);
    if (!data.chapter) throw new ApiError(404, 'pdf_chapter_missing', 'This imported PDF chapter is no longer available. Import the PDF again.', false);
    state.chapter = data.chapter;
    state.chapterUrl = data.chapter.url;
    ensureCharacterVoiceAssignments();
    if (!state.story) {
      state.story = { url: storyKeyFor(data.chapter.url), title: data.chapter.storyTitle, site: data.chapter.site, chapters: [] };
    }
      const sentenceCount = data.chapter.sentences?.length || 0;
    if (!sentenceCount) throw new ApiError(422, 'empty_content', 'This chapter has no readable text.', false);      const explicitIndex = typeof opts.fromIndex === 'number';
    state.currentIndex = explicitIndex ? Math.max(0, Math.min(opts.fromIndex, sentenceCount - 1)) : 0;
    state.resumeOffsetMs = 0;
    state.resumeOffsetIndex = null;
    state._resumeHandled = explicitIndex;
    renderReader();
    window.scrollTo(0, 0);
    highlightSentence(state.currentIndex, true);
  } catch (err) {
    reportError('loading chapter', err);
    if (holder) {
      holder.innerHTML = `<div class="empty-state">
        <div class="big">📭</div>
        <p><strong>Couldn’t load that chapter.</strong></p>
        <p class="muted">${esc(err.message)}</p>
        <p class="hint">If it’s an early-access chapter, add your own session cookie under Settings → Site access. We never bypass paywalls or logins.</p>
        ${accessHelpFor(url, err)}
        <button class="btn btn-ghost" id="btn-back-story">← Back to chapters</button>
      </div>`;
      $('#btn-back-story', holder).addEventListener('click', () => showHome());
    }
  }
}

function renderReader() {
  renderTopbar();
  const app = $('#app');
  const ch = state.chapter;
  const holder = el(`<main class="page" id="reader-holder"></main>`);
  app.appendChild(holder);
  if (!ch) {
    holder.innerHTML = `<div class="story-loading"><div class="spinner"></div><p>Loading…</p></div>`;
    return;
  }

  const sentences = ch.sentences || [];
  const total = sentences.length;
  const key = storyKeyFor(ch.url);
  const pos = state.positions[key];
  const speakers = [...new Set(sentences.map((s) => s.speakerId).filter(Boolean))];

  // Chapter navigation is derived from the story's own chapter list, so an
  // imported PDF (whose links are pdf:// URLs) navigates exactly like a web
  // story — a stored "previous" link would have to exist per site.
  const storyChapters = state.story?.chapters ?? [];
  const chapterIndex = storyChapters.findIndex((c) => c.url === ch.url);
  const prevChapterUrl = chapterIndex > 0 ? storyChapters[chapterIndex - 1].url : null;
  // A web story's list can be a single page of a much longer book, so only
  // claim a position when the list is the whole story.
  const showPosition = chapterIndex >= 0 && storyChapters.length > 0 && !state.story?.hasMore;

  // group sentences by block
  const blocksByIndex = new Map();
  ch.blocks.forEach((b, i) => blocksByIndex.set(i, b));
  const byBlock = new Map();
  sentences.forEach((s) => {
    if (!byBlock.has(s.blockIndex)) byBlock.set(s.blockIndex, []);
    byBlock.get(s.blockIndex).push(s);
  });

  const body = [];
  for (const [blockIndex, sents] of byBlock) {
    const block = blocksByIndex.get(blockIndex);
    if (!block) continue;
    if (block.kind === 'sceneBreak') continue;
    if (block.kind === 'heading') {
      body.push(`<div class="heading-block">${sents.map((s) => sentenceSpan(s)).join(' ')}</div>`);
      continue;
    }
    if (block.kind === 'authorNote') {
      body.push(`<div class="author-note-block"><div class="note-label">${esc(block.label || 'Author’s note')}</div>${sents.map((s) => sentenceSpan(s)).join(' ')}</div>`);
      continue;
    }
    body.push(`<p class="para">${sents.map((s) => sentenceSpan(s)).join(' ')}</p>`);
  }

  holder.innerHTML = `
    <div class="reader-top">
      <button class="btn btn-ghost btn-sm" id="btn-back">← Chapters</button>
      <span class="story-name">${esc(ch.storyTitle || '')}</span>
      ${showPosition ? `<span class="chapter-position">Chapter ${chapterIndex + 1} of ${storyChapters.length}</span>` : ''}
      <span class="flex-1"></span>
      ${prevChapterUrl ? `<button class="tool-btn" id="btn-prev-ch">← Previous chapter</button>` : ''}
      ${ch.nextChapterUrl ? `<button class="tool-btn" id="btn-next-ch">Next chapter →</button>` : ''}
    </div>
    <h1 class="reader-chapter-title">${esc(ch.title || 'Untitled chapter')}</h1>
    <div class="reader-toolbar card">
      <button class="play-btn" id="btn-play" aria-label="Play reading" aria-pressed="false" aria-describedby="play-help">▶</button>
      <span id="play-help" class="sr-only">Reading controls. Use the sentence buttons to move through the chapter.</span>
      <button class="tool-btn" id="btn-prev">⏮ Sentence</button>
      <button class="tool-btn" id="btn-next">Sentence ⏭</button>
      <span class="divider"></span>
      <span class="rate-pill">
        <button id="rate-down" aria-label="Slower">−</button>
        <span class="val" id="rate-val">${state.speed.toFixed(1)}×</span>
        <button id="rate-up" aria-label="Faster">+</button>
      </span>
      <span class="divider"></span>
      <button class="tool-btn" id="btn-voice">🎙 Voice: ${esc(currentVoiceName())}</button>
      <button class="tool-btn ${state.settings.autoNext ? 'on' : ''}" id="btn-autonext" title="Auto-advance to the next chapter" aria-pressed="${state.settings.autoNext}">⏭ Auto</button>
    </div>
    <div class="progress-line">
      <span id="pos-label">1 / ${total}</span>
      <div class="progress-track"><div class="progress-fill" id="progress-fill"></div></div>
      <span id="ch-label">${esc(ch.storyTitle ? chapterLabel(ch.url) : '')}</span>
    </div>
    <div class="audio-seek" aria-label="Reading position">
      <span class="seek-time" id="seek-current">0:00</span>
      <input id="seekbar" type="range" min="0" max="1000" value="0" step="1" aria-label="Seek through the reading" aria-valuetext="0:00 of --:--">
      <span class="seek-time" id="seek-duration">--:--</span>
    </div>
    <div class="sentence-block">${body.join('\n')}</div>
    ${prevChapterUrl || ch.nextChapterUrl ? `<div class="next-chapter-bottom">
      ${prevChapterUrl ? `<button class="btn btn-ghost" id="btn-prev-bottom">← Previous chapter</button>` : ''}
      ${ch.nextChapterUrl ? `<button class="btn btn-green" id="btn-next-bottom">Next chapter <span aria-hidden="true">→</span></button>` : ''}
    </div>` : ''}
    ${speakers.length ? `<section class="character-voices card" aria-label="Character voice assignments">
      <div class="character-voices-head"><strong>Character voices</strong><span>Assignments stay fixed for this story.</span></div>
      <div class="character-voice-list">${speakers.map((id) => characterVoiceRow(id)).join('')}</div>
    </section>` : ''}
    ${pos ? `<div class="chapter-divider">🎧 You were here before — jumped back to sentence ${pos.sentenceIndex + 1}.</div>` : ''}
  `;

  $('#btn-back', holder).addEventListener('click', () => showHome());
  const bNext = $('#btn-next-ch', holder);
  if (bNext) bNext.addEventListener('click', () => openChapter(ch.nextChapterUrl, {}));
  const bNextBottom = $('#btn-next-bottom', holder);
  if (bNextBottom) bNextBottom.addEventListener('click', () => openChapter(ch.nextChapterUrl, {}));
  const bPrev = $('#btn-prev-ch', holder);
  const bPrevBottom = $('#btn-prev-bottom', holder);
  const goPrevious = () => openChapter(prevChapterUrl, {});
  if (bPrev) bPrev.addEventListener('click', goPrevious);
  if (bPrevBottom) bPrevBottom.addEventListener('click', goPrevious);
  $('#btn-play', holder).addEventListener('click', togglePlay);
  $$('.character-voice-select', holder).forEach((sel) => sel.addEventListener('change', () => {
    assignCharacterVoice(sel.dataset.speaker, sel.value);
  }));
  $('#btn-prev', holder).addEventListener('click', () => { stopPlayback(); goTo(state.currentIndex - 1); });
  $('#btn-next', holder).addEventListener('click', () => { stopPlayback(); goTo(state.currentIndex + 1); });
  $('#rate-down', holder).addEventListener('click', () => setSpeed(state.speed - 0.1));
  $('#rate-up', holder).addEventListener('click', () => setSpeed(state.speed + 0.1));
  $('#btn-voice', holder).addEventListener('click', () => openSettings());
  $('#seekbar', holder).addEventListener('input', (e) => seekPlayback(Number(e.target.value) / 1000));
  $('#btn-autonext', holder).addEventListener('click', () => {
    state.settings.autoNext = !state.settings.autoNext;
    $('#btn-autonext', holder).classList.toggle('on', state.settings.autoNext);
    $('#btn-autonext', holder).setAttribute('aria-pressed', String(state.settings.autoNext));
    announce(state.settings.autoNext ? 'Auto advance enabled.' : 'Auto advance disabled.');
    saveSettings().catch(() => {});
  });

  $$('.sentence', holder).forEach((n) => {
    const choose = () => {
      stopPlayback();
      goTo(Number(n.dataset.i));
    };
    n.addEventListener('click', choose);
    n.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' || e.key === ' ') {
        e.preventDefault();
        choose();
      }
    });
  });

  // resume to saved position if the caller didn't override
  if (pos && !state._resumeHandled) {
    state._resumeHandled = true;
    state.currentIndex = Math.min(pos.sentenceIndex, total - 1);
    state.resumeOffsetMs = Math.max(0, Number(pos.offsetMs) || 0);
    state.resumeOffsetIndex = state.currentIndex;
    highlightSentence(state.currentIndex, true);
  } else {
    state._resumeHandled = true;
  }
  updateProgress();
  updateMediaSession();
  renderMiniPlayer();
}

function renderMiniPlayer() {
  document.querySelector('#mini-player')?.remove();
  const ch = state.chapter;
  if (!ch) return;

  const mini = el(`
    <aside class="mini-player" id="mini-player" aria-label="Now playing">
      <button class="mini-play" id="mini-play" aria-label="Play reading" aria-pressed="false">▶</button>
      <div class="mini-copy">
        <strong id="mini-title">${esc(ch.title || 'Untitled chapter')}</strong>
        <span><span id="mini-position">${state.currentIndex + 1} / ${ch.sentences?.length || 0}</span> · <span id="mini-status">Ready to listen</span></span>
      </div>
      <div class="mini-speed" aria-label="Playback speed">
        <button id="mini-rate-down" aria-label="Slower">−</button>
        <span id="mini-rate-val">${state.speed.toFixed(1)}×</span>
        <button id="mini-rate-up" aria-label="Faster">+</button>
      </div>
      <div class="mini-timeline">
        <span class="seek-time" id="mini-current">0:00</span>
        <input id="mini-seekbar" type="range" min="0" max="1000" value="0" step="1" aria-label="Seek through the reading" aria-valuetext="0:00 of --:--">
        <span class="seek-time" id="mini-duration">--:--</span>
      </div>
    </aside>`);
  document.body.appendChild(mini);

  $('#mini-play', mini).addEventListener('click', togglePlay);
  $('#mini-rate-down', mini).addEventListener('click', () => setSpeed(state.speed - 0.1));
  $('#mini-rate-up', mini).addEventListener('click', () => setSpeed(state.speed + 0.1));
  $('#mini-seekbar', mini).addEventListener('input', (e) => seekPlayback(Number(e.target.value) / 1000));
  updatePlayBtn();
  updateSeekUi(state.serverAudio?.currentTime || 0, state.serverAudio?.duration || 0);
}

function removeMiniPlayer() {
  document.querySelector('#mini-player')?.remove();
}

function sentenceSpan(s) {
  return `<span class="sentence ${s.dialogue ? 'dlg' : ''}${s.emphasis ? ' emph' : ''}" data-i="${s.index}" role="button" tabindex="0" aria-label="Sentence ${s.index + 1}: ${esc(s.text)}">${esc(s.text)}</span>`;
}

function characterVoiceRow(speakerId) {
  const voices = voicesFor(providerById(state.settings.ttsProviderId) || { id: state.settings.ttsProviderId, voices: [] });
  const mapped = state.settings.characterVoices?.[speakerId];
  const assigned = mapped && (!mapped.providerId || mapped.providerId === state.settings.ttsProviderId)
    ? mapped.id
    : (voices.some((v) => v.id === state.settings.voice.id) ? state.settings.voice.id : voices[0]?.id);
  const options = voices.length
    ? voices.map((v) => `<option value="${esc(v.id)}" ${v.id === assigned ? 'selected' : ''}>${esc(v.name)}</option>`).join('')
    : `<option value="${esc(assigned)}" selected>${esc(state.settings.voice.name || 'Current voice')}</option>`;
  return `<label class="character-voice-row"><span>${esc(speakerLabel(speakerId))}</span><select class="character-voice-select" data-speaker="${esc(speakerId)}" aria-label="Voice for ${esc(speakerLabel(speakerId))}">${options}</select></label>`;
}

function assignCharacterVoice(speakerId, voiceId) {
  const provider = providerById(state.settings.ttsProviderId);
  const voice = voicesFor(provider || { id: state.settings.ttsProviderId, voices: [] }).find((v) => v.id === voiceId);
  if (!voice) return;
  state.settings.characterVoices[speakerId] = { ...voice };
  persistSettings();
  if (state.user) saveSettings().catch(() => {});
  // New mapping must take effect on the next sentence; invalidate no data by
  // key because the mapping is already part of the audio cache fingerprint.
  announce(`${speakerLabel(speakerId)} will use ${voice.name}.`);
}

function voiceForSentence(sentence) {
  const mapped = sentence?.speakerId ? state.settings.characterVoices?.[sentence.speakerId] : null;
  if (mapped && (!mapped.providerId || mapped.providerId === state.settings.ttsProviderId)) return mapped;
  return state.settings.voice;
}

function browserVoiceForSentence(sentence) {
  const selected = voiceForSentence(sentence);
  const exact = state.browserVoices.find((voice) => voice.name === selected.id);
  if (exact) return exact;
  // Browser voice lists can arrive asynchronously or change after an OS
  // update. A deterministic language fallback is safer than letting the
  // platform choose a different default on every sentence.
  const language = selected.languageCode || 'en-US';
  return state.browserVoices.find((voice) => voice.lang === language)
    || state.browserVoices.find((voice) => voice.lang?.split('-')[0] === language.split('-')[0])
    || state.browserVoices[0]
    || null;
}

function acquireWakeLock() {
  if (!('wakeLock' in navigator) || state.wakeLock || !state.playing || state.paused) return;
  navigator.wakeLock.request('screen').then((lock) => {
    state.wakeLock = lock;
    lock.addEventListener('release', () => {
      if (state.wakeLock === lock) state.wakeLock = null;
      // Android can release a lock during an audio-route change without a
      // visibility event. Retry only while the page is visible and playback
      // is still intentional; never create a background wake-lock loop.
      if (state.playing && !state.paused && document.visibilityState === 'visible' && !state.wakeLockRetryTimer) {
        state.wakeLockRetryTimer = setTimeout(() => {
          state.wakeLockRetryTimer = null;
          acquireWakeLock();
        }, 700);
      }
    });
  }).catch(() => {
    // Wake Lock is optional; real audio should still continue in the background.
  });
}

function releaseWakeLock() {
  if (state.wakeLockRetryTimer) {
    clearTimeout(state.wakeLockRetryTimer);
    state.wakeLockRetryTimer = null;
  }
  const lock = state.wakeLock;
  state.wakeLock = null;
  if (lock) void lock.release().catch(() => {});
}

async function reacquireWakeLock() {
  if (document.visibilityState === 'visible' && state.playing && !state.paused) acquireWakeLock();
}

function handleVisibilityChange() {
  if (document.visibilityState === 'visible') {
    void reacquireWakeLock();
    // Some mobile speech engines silently pause after tab suspension. Never
    // override an explicit user pause, but repair an accidental interruption.
    if (state.playing && !state.paused && state.settings.ttsProviderId === 'browser-speech' && 'speechSynthesis' in window) {
      if (!speechSynthesis.speaking && !state.pendingAdvance) {
        // Mobile Web Speech implementations can be canceled while hidden.
        // Resume from the last boundary instead of replaying the whole line.
        state.pendingSpeech = false;
        state.resumeOffsetMs = state.browserOffsetMs || 0;
        state.resumeOffsetIndex = state.currentIndex;
        speakSentence(state.currentIndex);
      } else if (speechSynthesis.paused) speechSynthesis.resume();
    }
  }
}

function currentVoiceName() {
  const p = providerById(state.settings.ttsProviderId);
  const v = state.settings.voice;
  if (v && v.name && v.name !== 'Default') return v.name.split(' · ')[0];
  return p ? p.name.split('(')[0].trim() : 'Browser voice';
}

function detectedSpeakers() {
  const seen = new Set();
  return (state.chapter?.sentences || [])
    .map((s) => s.speakerId)
    .filter((id) => id && !String(id).startsWith('dialogue-block-') && !seen.has(id) && seen.add(id));
}

function stableVoiceIndex(key, length) {
  let hash = 2166136261;
  for (const ch of String(key)) {
    hash ^= ch.charCodeAt(0);
    hash = Math.imul(hash, 16777619);
  }
  return length ? (hash >>> 0) % length : 0;
}

function ensureCharacterVoiceAssignments() {
  const provider = providerById(state.settings.ttsProviderId);
  const voices = voicesFor(provider || { id: state.settings.ttsProviderId, voices: [] })
    .slice().sort((a, b) => a.id.localeCompare(b.id));
  if (!voices.length) return false;
  let changed = false;
  // Persist an assignment the first time a speaker is recognized. Sorting the
  // list before hashing means OS/browser voice enumeration order can never
  // make a character jump to a different voice between sessions.
  const used = new Set();
  const orderedSpeakers = detectedSpeakers().slice().sort((a, b) => String(a).localeCompare(String(b)));
  for (const speakerId of orderedSpeakers) {
    const mapped = state.settings.characterVoices?.[speakerId];
    if (mapped && mapped.providerId === state.settings.ttsProviderId && voices.some((voice) => voice.id === mapped.id) && !used.has(mapped.id)) {
      used.add(mapped.id);
      continue;
    }
    const start = stableVoiceIndex(speakerId, voices.length);
    let voice = null;
    for (let offset = 0; offset < voices.length; offset++) {
      const candidate = voices[(start + offset) % voices.length];
      if (!used.has(candidate.id) || used.size >= voices.length) {
        voice = candidate;
        break;
      }
    }
    if (voice) {
      state.settings.characterVoices[speakerId] = { ...voice };
      used.add(voice.id);
      changed = true;
    }
  }
  if (changed) {
    persistSettings();
    if (state.user) void saveSettings().catch(() => {});
  }
  return changed;
}

function speakerLabel(id) {
  return String(id).replace(/^dialogue-block-/, 'Unattributed dialogue · ').replace(/-/g, ' ')
    .replace(/\b\w/g, (c) => c.toUpperCase());
}

function highlightSentence(i, scroll = false) {
  $$('.sentence').forEach((n) => n.classList.toggle('active', Number(n.dataset.i) === i));
  const elNode = $(`.sentence[data-i="${i}"]`);
  if (elNode && scroll) {
    elNode.scrollIntoView({ block: 'center', behavior: 'smooth' });
  }
  ['#pos-label', '#mini-position'].forEach((selector) => {
    const node = $(selector);
    if (node) node.textContent = `${i + 1} / ${state.chapter?.sentences?.length || 0}`;
  });
  updateProgress();
  savePositionDebounced();
}

function updateProgress() {
  const total = state.chapter?.sentences?.length || 0;
  const fill = $('#progress-fill');
  if (fill && total) fill.style.width = `${((state.currentIndex + 1) / total) * 100}%`;
}

function goTo(i) {
  const total = state.chapter?.sentences?.length || 0;
  const next = Math.max(0, Math.min(i, total - 1));
  if (next !== state.currentIndex) {
    state.resumeOffsetMs = 0;
    state.resumeOffsetIndex = null;
    state.browserOffsetMs = 0;
    state.audioOffsetMs = 0;
  }
  state.currentIndex = next;
  highlightSentence(state.currentIndex, true);
}

function setSpeed(v) {
  state.speed = Math.max(0.5, Math.min(2, Math.round(v * 10) / 10));
  ['#rate-val', '#mini-rate-val'].forEach((selector) => {
    const val = $(selector);
    if (val) val.textContent = state.speed.toFixed(1) + '×';
  });
  if (state.playing && !state.paused) {
    if (state.settings.ttsProviderId === 'browser-speech') {
      // restart current sentence at the new speed
      const idx = state.currentIndex;
      stopPlayback();
      state.playing = true;
      state.stopped = false;
      state.paused = false;
      acquireWakeLock();
      updatePlayBtn();
      updateMediaSession();
      speakSentence(idx);
    } else if (state.serverAudio) {
      state.serverAudio.playbackRate = state.speed;
      updateMediaSession();
    }
  }
}

// ---------------------------------------------------------------------------
// Playback
// ---------------------------------------------------------------------------

function togglePlay() {
  // Mobile browsers can deliver a second click after a touchend. Ignore only
  // that immediate duplicate; real later taps still work normally.
  const now = Date.now();
  if (now - state.lastPlayToggleAt < 280) return;
  state.lastPlayToggleAt = now;
  const btn = $('#btn-play');
  if (state.playing && !state.paused) {
    pausePlayback();
    return;
  }
  if (state.paused) {
    resumePlayback();
    return;
  }
  startPlayback(state.currentIndex);
}

function startPlayback(fromIndex = state.currentIndex) {
  if (!state.chapter?.sentences?.length) {
    toast('Nothing to play yet — open a chapter first.', 'warn');
    return;
  }
  state.stopped = false;
  state.paused = false;
  state.userPaused = false;
  state.playing = true;
  state.pendingServerAudio = false;
  state.pendingChapterAdvance = false;
  state.currentIndex = fromIndex;
  state.audioOffsetMs = state.resumeOffsetIndex === fromIndex ? state.resumeOffsetMs : 0;
  if (state.settings.ttsProviderId !== 'browser-speech') primeAudioSession();
  updatePlayBtn();
  updateMediaSession();
  acquireWakeLock();
  speakSentence(fromIndex);
}

function updatePlayBtn() {
  const active = state.playing && !state.paused;
  const label = active ? 'Pause reading' : state.paused ? 'Resume reading' : 'Play reading';
  ['#btn-play', '#mini-play'].forEach((selector) => {
    const btn = $(selector);
    if (!btn) return;
    btn.textContent = active ? '❚❚' : '▶';
    btn.setAttribute('aria-label', label);
    btn.setAttribute('aria-pressed', String(active));
  });
  const status = $('#mini-status');
  if (status) status.textContent = active ? 'Playing' : state.paused ? 'Paused' : 'Ready to listen';
}

function pausePlayback() {
  if (state.playbackWatchdog) { clearTimeout(state.playbackWatchdog); state.playbackWatchdog = null; }
  // Pause is an intent, not merely an audio-element event. This matters while
  // a sentence is being fetched/synthesized and prevents a late play() call.
  state.paused = true;
  state.userPaused = true;
  if (state.settings.ttsProviderId === 'browser-speech') {
    if (!('speechSynthesis' in window)) {
      reportError('playback', new Error('Speech is not supported in this browser. Choose a server voice or use the text view.'));
      return;
    }
    // Cancel and replay from the last boundary on resume. Mobile Web Speech
    // implementations often lose a paused utterance when the screen locks;
    // cancellation avoids a stuck queue and preserves the exact offset.
    state.resumeOffsetMs = state.browserOffsetMs || state.resumeOffsetMs || 0;
    state.resumeOffsetIndex = state.currentIndex;
    // Invalidate delayed gaps and callbacks from the canceled utterance. This
    // prevents a pause followed quickly by resume from starting two voices.
    state.speakToken++;
    speechSynthesis.cancel();
    state.pendingSpeech = true;
    updatePlayBtn();
    updateMediaSession();
    savePositionNow();
    return;
  }
  if (state.serverAudio) {
    state.serverAudio.pause();
    updatePlayBtn();
    updateMediaSession();
    savePositionNow();
  } else if (state.playing) {
    // Synthesis is asynchronous. Remember an immediate pause so the audio
    // does not start unexpectedly after the user taps pause while it loads.
    state.paused = true;
    updatePlayBtn();
    updateMediaSession();
    savePositionNow();
  }
}

function resumePlayback() {
  state.userPaused = false;
  // A chapter transition is one operation, regardless of provider. Resuming
  // here continues the pending fetch/announcement rather than restarting the
  // end-of-chapter flow and potentially loading the next chapter twice.
  if (state.pendingChapterAdvance && state.pendingChapterFinish) {
    const finish = state.pendingChapterFinish;
    state.pendingChapterAdvance = false;
    state.pendingChapterFinish = null;
    state.paused = false;
    updatePlayBtn();
    updateMediaSession();
    void finish();
    return;
  }
  if (state.settings.ttsProviderId === 'browser-speech') {
    if (!('speechSynthesis' in window)) return;
    state.paused = false;
    updatePlayBtn();
    updateMediaSession();
    if (state.pendingAdvance) {
      state.pendingAdvance = false;
      nextSentenceAuto();
    } else if (state.pendingSpeech || !speechSynthesis.speaking) {
      state.pendingSpeech = false;
      speakSentence(state.currentIndex);
    } else {
      speechSynthesis.resume();
    }
    announce('Reading resumed.');
    return;
  }
  if (state.serverAudio) {
    state.serverAudio.play().then(() => {
      state.paused = false;
      updatePlayBtn();
      updateMediaSession();
      announce('Reading resumed.');
    }).catch((err) => {
      state.paused = true;
      updatePlayBtn();
      reportError('audio playback', new Error(`Audio could not resume. Tap play again or choose the browser voice. ${err.message || ''}`.trim()));
    });
  } else if (state.pendingServerAudio) {
    // The original request is still in flight. Let it finish and start the
    // audio once; restarting here used to create duplicate TTS requests and
    // made the player appear to pause or jump on slower phones.
    state.paused = false;
    updatePlayBtn();
    updateMediaSession();
    announce('Resuming when this sentence is ready.');
  } else if (state.pendingChapterAdvance) {
    state.pendingChapterAdvance = false;
    state.paused = false;
    updatePlayBtn();
    void handleChapterEnd();
  }
}

function stopPlayback() {
  state.stopped = true;
  if (state.playbackWatchdog) { clearTimeout(state.playbackWatchdog); state.playbackWatchdog = null; }
  state.paused = false;
  state.userPaused = false;
  state.playing = false;
  state.pendingSpeech = false;
  state.pendingAdvance = false;
  state.pendingServerAudio = false;
  state.pendingChapterAdvance = false;
  state.pendingChapterFinish = null;
  state.chapterTransitionToken++;
  if (state.chapterTransitionTimer) {
    clearTimeout(state.chapterTransitionTimer);
    state.chapterTransitionTimer = null;
  }
  state.speakToken++;
  if ('speechSynthesis' in window) speechSynthesis.cancel();
  disposeServerAudio();
  state.audioOffsetMs = 0;
  state.browserOffsetMs = 0;
  releaseWakeLock();
  updatePlayBtn();
  updateMediaSession();
}

function nextSentenceAuto() {
  const total = state.chapter?.sentences?.length || 0;
  if (state.currentIndex + 1 < total) {
    state.currentIndex += 1;
    speakSentence(state.currentIndex);
    return;
  }
  // chapter finished
  handleChapterEnd();
}

function speakSentence(i) {
  const ch = state.chapter;
  if (!ch) return;
  const s = ch.sentences[i];
  if (!s) return;
  state.currentIndex = i;
  state.audioOffsetMs = state.resumeOffsetIndex === i ? state.resumeOffsetMs : 0;
  if (state.resumeOffsetIndex !== i) state.resumeOffsetMs = 0;
  highlightSentence(i, true);

  if (state.settings.ttsProviderId === 'browser-speech') {
    speakBrowser(s);
  } else {
    speakServerAudio(s);
  }
}

// --- browser Web Speech engine --------------------------------------------

function speakBrowser(s) {
  const token = ++state.speakToken;
  const tts = state.settings;
  if (!('speechSynthesis' in window)) {
    reportError('playback', new Error('This browser has no speech synthesis. Pick another voice provider in Settings.'));
    stopPlayback();
    return;
  }
  const gap = s.prosody.pauseBeforeMs || 0;
  const go = () => {
    if (state.stopped || token !== state.speakToken) return;
    if (state.paused) {
      state.pendingSpeech = true;
      return;
    }
      const speechRate = clamp(tts.baseRate * state.speed * s.prosody.rate, 0.5, 2);
    const resumeRatio = state.resumeOffsetIndex === s.index && state.resumeOffsetMs > 0
      ? clamp(state.resumeOffsetMs / Math.max(1, estimateSpeakMs(s.text, speechRate)), 0, 0.95)
      : 0;
    const speechText = resumeRatio > 0 ? s.text.slice(Math.floor(s.text.length * resumeRatio)) : s.text;
    const u = new SpeechSynthesisUtterance(speechText);
    u.onstart = () => announce(`Reading sentence ${s.index + 1}.`);
    u.onboundary = (event) => {
      if (typeof event.charIndex !== 'number') return;
      const ratio = s.text.length ? clamp(event.charIndex / s.text.length, 0, 1) : 0;
      state.browserOffsetMs = estimateSpeakMs(s.text, u.rate) * ratio;
      state.audioOffsetMs = state.browserOffsetMs;
      updateSeekUi(ratio, 1);
      savePositionDebounced();
    };
    const selectedVoice = voiceForSentence(s);
    const voice = browserVoiceForSentence(s);
    if (voice) u.voice = voice;
    u.lang = (voice?.lang || selectedVoice.languageCode || 'en-US');
    u.rate = speechRate;
    if (resumeRatio > 0) {
      state.resumeOffsetMs = 0;
      state.resumeOffsetIndex = null;
      state.browserOffsetMs = 0;
    }
    u.pitch = clamp(1 + (s.prosody.pitch / 12) * 0.8, 0.4, 1.8);
    u.volume = clamp((s.prosody.volume / 100), 0, 1);
    let settled = false;
    const settle = () => {
      if (settled || state.stopped || token !== state.speakToken) return;
      settled = true;
      if (state.playbackWatchdog) {
        clearTimeout(state.playbackWatchdog);
        state.playbackWatchdog = null;
      }
      const after = s.prosody.pauseAfterMs || 0;
      if (after > 0) {
        // Mark the intentional inter-sentence gap immediately. If the page
        // returns from the background during this gap, recovery must continue
        // forward rather than replaying the sentence that already ended.
        state.pendingAdvance = true;
        setTimeout(() => {
          if (state.stopped || token !== state.speakToken) return;
          if (state.paused) return;
          state.pendingAdvance = false;
          nextSentenceAuto();
        }, after);
      } else {
        state.pendingAdvance = false;
        nextSentenceAuto();
      }
    };
    u.onend = settle;
    u.onerror = (e) => {
      if (state.stopped || token !== state.speakToken) return;
      if (e.error === 'interrupted' || e.error === 'canceled') return; // a newer speak() superseded us
      reportError('speech synthesis', new Error(`Speech failed (${e.error || 'unknown'}).`));
      // A failed utterance must not silently skip ahead or leave a stuck queue.
      settled = true;
      if (state.playbackWatchdog) {
        clearTimeout(state.playbackWatchdog);
        state.playbackWatchdog = null;
      }
      stopPlayback();
    };
    speechSynthesis.speak(u);
    acquireWakeLock();

    // Watchdog: if the engine never reports an end (external cancel, dead
    // audio backend, silent drop), make sure playback still advances instead
    // of freezing on one sentence forever.
    const expectedMs = estimateSpeakMs(s.text, u.rate);
    state.playbackWatchdog = setTimeout(() => {
      if (state.stopped || token !== state.speakToken || state.paused) return;
      if (speechSynthesis.speaking && !speechSynthesis.paused) return;
      settle();
    }, expectedMs + 5000);
  };
  if (gap > 0) {
    setTimeout(go, Math.min(gap, 2500));
  } else {
    go();
  }
}

function estimateSpeakMs(text, rate) {
  const words = Math.max(1, text.split(/\s+/).length);
  return Math.round((words * 0.32 * 1000) / Math.max(0.5, rate));
}

// --- server TTS audio engine ----------------------------------------------

function primeAudioSession() {
  if (state.audioSessionPrimed || state.settings.ttsProviderId === 'browser-speech') return;
  const audio = getPersistentAudio();
  // A play call made directly inside the user's tap unlocks the media session
  // on iOS/Android. The later network/TTS response can then replace the source
  // without being rejected as an autoplay attempt.
  audio.muted = true;
  const playPromise = audio.play();
  if (playPromise && typeof playPromise.then === 'function') {
    playPromise.then(() => {
      // The TTS request may finish before this unlock promise. Never pause the
      // real narration that has since claimed this element.
      if (state.serverAudio !== audio) {
        audio.pause();
        audio.currentTime = 0;
      }
      audio.muted = false;
      state.audioSessionPrimed = true;
    }).catch(() => {
      audio.muted = false;
    });
  }
}

function getPersistentAudio() {
  if (state.audioElement && document.body.contains(state.audioElement)) return state.audioElement;
  const audio = document.createElement('audio');
  audio.preload = 'auto';
  audio.setAttribute('playsinline', '');
  audio.setAttribute('controlslist', 'nodownload noplaybackrate');
  audio.setAttribute('aria-hidden', 'true');
  audio.style.position = 'fixed';
  audio.style.width = '1px';
  audio.style.height = '1px';
  audio.style.opacity = '0.01';
  audio.style.pointerEvents = 'none';
  document.body.appendChild(audio);
  state.audioElement = audio;
  return audio;
}

function disposeServerAudio() {
  if (state.audioRecoveryTimer) {
    clearTimeout(state.audioRecoveryTimer);
    state.audioRecoveryTimer = null;
  }
  state.audioRecoveryAttempts = 0;
  const audio = state.serverAudio;
  if (audio) {
    audio.onloadedmetadata = null;
    audio.ontimeupdate = null;
    audio.onplay = null;
    audio.onpause = null;
    audio.onended = null;
    audio.onerror = null;
    audio.onstalled = null;
    audio.onwaiting = null;
    audio.onabort = null;
    audio.pause();
    audio.removeAttribute('src');
    audio.load();
    state.serverAudio = null;
  }
  if (state.serverAudioUrl) {
    URL.revokeObjectURL(state.serverAudioUrl);
    state.serverAudioUrl = null;
  }
}

async function speakServerAudio(s) {
  const token = ++state.speakToken;
  state.pendingServerAudio = true;
  disposeServerAudio();
  try {
    const key = audioCacheKey(s);
    let blob = await localCacheGet('audio', key);
    if (!(blob instanceof Blob)) {
      const res = await fetch('/api/synthesize', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          ...(state.token ? { Authorization: `Bearer ${state.token}` } : {}),
        },
        credentials: 'same-origin',
        body: JSON.stringify({
          sentence: s,
          chapterUrl: state.chapter?.url,
          chapterHash: state.chapter?.rawHtmlHash || state.chapter?.url,
          settings: state.settings,
        }),
      });
      if (!res.ok) {
        const data = await res.json().catch(() => null);
        throw new ApiError(res.status, data?.error?.code || 'synthesize', data?.error?.message || `Synthesis failed (${res.status}).`, data?.error?.retryable);
      }
      blob = await res.blob();
      void localCachePut('audio', key, blob, 120);
      announce('Audio generated and cached on this device.');
    } else {
      announce('Playing cached audio.');
    }
    if (state.stopped || token !== state.speakToken) return;
    state.pendingServerAudio = false;
    const url = URL.createObjectURL(blob);
    // Keep one real audio element mounted in the document. Reusing it is more
    // reliable on iOS/Android background audio sessions than creating a new
    // detached element for every sentence.
    const audio = getPersistentAudio();
    audio.src = url;
    audio.playbackRate = state.speed;
    state.serverAudio = audio;
    state.serverAudioUrl = url;
    const restoreOffset = state.audioOffsetMs || 0;
    audio.onloadedmetadata = () => {
      if (restoreOffset > 0 && state.resumeOffsetIndex === s.index) {
        audio.currentTime = Math.min(restoreOffset / 1000, Math.max(0, audio.duration - 0.05));
      }
      updateSeekUi(audio.currentTime, audio.duration);
      updateMediaSession();
    };
    audio.ontimeupdate = () => {
      state.audioOffsetMs = audio.currentTime * 1000;
      updateSeekUi(audio.currentTime, audio.duration);
      savePositionDebounced();
      updateMediaSession();
    };
    audio.onplay = () => {
      state.audioRecoveryAttempts = 0;
      if (state.audioRecoveryTimer) {
        clearTimeout(state.audioRecoveryTimer);
        state.audioRecoveryTimer = null;
      }
      state.paused = false;
      state.pendingServerAudio = false;
      acquireWakeLock();
      updatePlayBtn();
      updateMediaSession();
    };
    audio.onpause = () => {
      if (state.stopped || audio.ended || state.userPaused || state.serverAudio !== audio) return;
      // A phone call, Bluetooth route change, or another app can interrupt
      // media without being a user pause. Recover a few times, then show a
      // truthful paused state instead of creating an endless play/pause loop.
      updatePlayBtn();
      updateMediaSession();
      if (state.audioRecoveryAttempts >= 3) {
        state.paused = true;
        updatePlayBtn();
        announce('Playback was interrupted. Tap Play to continue.');
        return;
      }
      const delay = 350 * (state.audioRecoveryAttempts + 1);
      state.audioRecoveryAttempts += 1;
      state.audioRecoveryTimer = setTimeout(() => {
        state.audioRecoveryTimer = null;
        if (state.stopped || state.userPaused || state.serverAudio !== audio || audio.ended) return;
        audio.play().then(() => {
          state.audioRecoveryAttempts = 0;
          state.paused = false;
          updatePlayBtn();
          updateMediaSession();
        }).catch(() => {
          if (state.audioRecoveryAttempts >= 3) {
            state.paused = true;
            updatePlayBtn();
            updateMediaSession();
          }
        });
      }, delay);
    };
    audio.onended = () => {
      if (state.stopped || token !== state.speakToken || state.serverAudio !== audio) return;
      state.audioOffsetMs = 0;
      // Release the completed node before starting the next sentence.
      disposeServerAudio();
      releaseWakeLock();
      nextSentenceAuto();
    };
    const recoverAudio = () => {
      if (state.stopped || state.userPaused || state.serverAudio !== audio || audio.ended) return;
      if (state.audioRecoveryTimer) return;
      if (state.audioRecoveryAttempts >= 3) {
        state.paused = true;
        updatePlayBtn();
        updateMediaSession();
        announce('Playback was interrupted. Tap Play to continue.');
        return;
      }
      state.audioRecoveryAttempts += 1;
      state.audioRecoveryTimer = setTimeout(() => {
        state.audioRecoveryTimer = null;
        if (state.stopped || state.userPaused || state.serverAudio !== audio || audio.ended) return;
        audio.play().then(() => {
          state.paused = false;
          state.audioRecoveryAttempts = 0;
          updatePlayBtn();
          updateMediaSession();
        }).catch(() => recoverAudio());
      }, 500 * state.audioRecoveryAttempts);
    };
    audio.onstalled = recoverAudio;
    audio.onwaiting = recoverAudio;
    audio.onabort = recoverAudio;
    audio.onerror = () => {
      if (state.stopped || token !== state.speakToken || state.serverAudio !== audio) return;
      recoverAudio();
      if (state.audioRecoveryAttempts >= 3) {
        reportError('audio playback', new Error('Could not play the synthesized audio. Try the browser voice or retry this sentence.'));
      }
    };
    if (state.paused || state.userPaused) {
      // Keep this flag until the user resumes. The audio element already
      // exists, so resumePlayback can call play() without another TTS request.
      state.pendingServerAudio = true;
      updatePlayBtn();
      updateMediaSession();
      return;
    }
    await audio.play();
    state.paused = false;
    state.pendingServerAudio = false;
    updatePlayBtn();
    updateMediaSession();
  } catch (err) {
    if (state.stopped || token !== state.speakToken) return;
    reportError('synthesizing audio', err);
    // Do not leave the player looking active after a provider/autoplay failure.
    state.pendingServerAudio = false;
    stopPlayback();
    toast('Audio could not start. Tap Play again or choose Browser voice in Settings.', 'warn');
  }
}

function seekPlayback(ratio) {
  const clamped = clamp(ratio, 0, 1);
  if (state.serverAudio && Number.isFinite(state.serverAudio.duration) && state.serverAudio.duration > 0) {
    state.serverAudio.currentTime = clamped * state.serverAudio.duration;
    state.audioOffsetMs = state.serverAudio.currentTime * 1000;
    updateSeekUi(state.serverAudio.currentTime, state.serverAudio.duration);
    savePositionDebounced();
    return;
  }
  // Web Speech has no portable timeline. Map the seek gesture to a sentence.
  const total = state.chapter?.sentences?.length || 0;
  if (!total) return;
  const wasPlaying = state.playing && !state.paused;
  stopPlayback();
  goTo(Math.min(total - 1, Math.floor(clamped * total)));
  if (wasPlaying) startPlayback(state.currentIndex);
}

// --- chapter progression ---------------------------------------------------

async function handleChapterEnd() {
  const ch = state.chapter;
  const tts = state.settings;
  highlightSentence(state.currentIndex, false);

  if (!ch.nextChapterUrl) {
    stopPlayback();
    toastOk('🎉 You finished the story! That was the last chapter.');
    return;
  }
  if (!tts.autoNext) {
    stopPlayback();
    toast('End of chapter. Auto-next is off — hit play for the next one.', 'ok');
    return;
  }

  const announce = tts.announceNextChapter ? chapterLabel(ch.nextChapterUrl) : null;
  const pauseMs = tts.interChapterPauseMs;
  const transitionToken = ++state.chapterTransitionToken;
  // Treat the whole chapter boundary (announcement + pause + fetch) as one
  // resumable operation. Cancelling Web Speech on a phone lock must not replay
  // the last sentence or silently skip the next chapter.
  state.pendingChapterAdvance = true;

  const finish = async () => {
    if (state.stopped || state.paused || !state.playing || transitionToken !== state.chapterTransitionToken) {
      state.pendingChapterAdvance = true;
      return;
    }
    state.pendingChapterAdvance = false;
    try {
      const data = String(ch.nextChapterUrl).startsWith('pdf://')
        ? { chapter: state.pdfChapters[ch.nextChapterUrl] }
        : await fetchChapterData(ch.nextChapterUrl);
      if (!data.chapter) throw new ApiError(404, 'pdf_chapter_missing', 'The next imported PDF chapter is unavailable. Import the PDF again.', false);
      if (state.stopped) return;
      state.chapter = data.chapter;
      state.chapterUrl = data.chapter.url;
      state.currentIndex = 0;
      renderReader();
      window.scrollTo(0, 0);
      toastOk(`Now playing ${chapterLabel(ch.nextChapterUrl)}`);
      startPlayback(0);
    } catch (err) {
      reportError('auto-next chapter', err);
      stopPlayback();
      toast(`Auto-next failed: ${err.message}`, 'warn');
    }
  };
  state.pendingChapterFinish = finish;

  if (announce && state.settings.ttsProviderId === 'browser-speech' && 'speechSynthesis' in window) {
    const u = new SpeechSynthesisUtterance(announce);
    u.rate = state.speed * 0.9;
    const voice = browserVoiceForSentence({ speakerId: null });
    if (voice) u.voice = voice;
    u.lang = voice?.lang || state.settings.voice.languageCode || 'en-US';
    u.onend = () => {
      state.chapterTransitionTimer = setTimeout(() => {
        state.chapterTransitionTimer = null;
        void finish();
      }, pauseMs);
    };
    speechSynthesis.speak(u);
  } else {
    state.chapterTransitionTimer = setTimeout(() => {
      state.chapterTransitionTimer = null;
      void finish();
    }, pauseMs);
  }
}

// ---------------------------------------------------------------------------
// Position persistence
// ---------------------------------------------------------------------------

let positionTimer = null;

function savePositionDebounced() {
  if (positionTimer) return;
  positionTimer = setTimeout(() => {
    positionTimer = null;
    savePositionNow();
  }, 1200);
}

async function savePositionNow() {
  const ch = state.chapter;
  if (!ch) return;
  const key = storyKeyFor(ch.url);
  const position = {
    storyKey: key,
    chapterUrl: ch.url,
    sentenceIndex: state.currentIndex,
    offsetMs: state.serverAudio && Number.isFinite(state.serverAudio.currentTime)
      ? Math.round(state.serverAudio.currentTime * 1000)
      : Math.round(state.browserOffsetMs || 0),
    updatedAt: new Date().toISOString(),
  };
  state.positions[key] = position;
  try {
    localStorage.setItem('vr_positions', JSON.stringify(state.positions));
  } catch { /* ignore */ }
  try {
    await api('/api/position', { method: 'PUT', body: { storyKey: key, position } });
  } catch { /* positions are best-effort */ }
}

function loadLocalPositions() {
  try {
    const raw = localStorage.getItem('vr_positions');
    if (raw) state.positions = JSON.parse(raw) || {};
  } catch {
    state.positions = {};
  }
}

async function loadSavedPositions() {
  try {
    const data = await api('/api/positions');
    const remote = data?.positions && typeof data.positions === 'object' ? data.positions : {};
    state.positions = { ...state.positions, ...remote };
    localStorage.setItem('vr_positions', JSON.stringify(state.positions));
  } catch (err) {
    // Local positions remain usable when the account service is unavailable.
    reportError('loading saved positions', err);
  }
}

// ---------------------------------------------------------------------------
// Settings drawer
// ---------------------------------------------------------------------------

let settingsDrawerEl = null;
let settingsBackdropEl = null;

function openSettings() {
  const tpl = $('#tpl-settings-drawer');
  const frag = tpl.content.cloneNode(true);
  const drawer = frag.querySelector('.drawer');
  const backdrop = frag.querySelector('.drawer-backdrop');
  const body = $('#settings-body', drawer);
  document.body.appendChild(frag);
  settingsDrawerEl = drawer;
  settingsBackdropEl = backdrop;
  buildSettingsBody(body);

  $$('[data-close]', drawer).forEach((n) => n.addEventListener('click', closeSettings));
  $('#settings-save', drawer).addEventListener('click', async () => {
    const btn = $('#settings-save', drawer);
    btn.disabled = true;
    btn.textContent = 'Saving…';
    try {
      await saveSettings();
      toastOk('Settings saved.');
      // re-render the voice button label in the reader
      const vBtn = $('#btn-voice');
      if (vBtn) vBtn.textContent = `🎙 Voice: ${currentVoiceName()}`;
      closeSettings();
    } catch (err) {
      btn.disabled = false;
      btn.textContent = 'Save settings';
      toast(err.message, 'err');
    }
  });
  $('#settings-reset', drawer).addEventListener('click', () => {
    state.settings = mergeSettings(null);
    buildSettingsBody(body);
    toast('Settings reset to defaults (not saved yet).', 'ok');
  });

  if (settingsBackdropEl) settingsBackdropEl.addEventListener('click', closeSettings);
}

function closeSettings() {
  settingsDrawerEl?.remove();
  settingsBackdropEl?.remove();
  settingsBackdropEl = null;
  settingsDrawerEl = null;
}

function buildSettingsBody(body) {
  const tts = state.settings;
  const provider = providerById(tts.ttsProviderId);

  const providerCards = state.providers
    .map((p) => {
      const selected = p.id === tts.ttsProviderId;
      const badge = p.clientSide
        ? '<span class="p-badge demo">free · on-device</span>'
        : p.available            ? '<span class="p-badge ok">credentials set · test</span>'
          : p.needsCredentials
            ? '<span class="p-badge off">needs API key</span>'
            : '<span class="p-badge ok">ready</span>';
      const unavailable = p.needsCredentials && !p.available;
      const voices = voicesFor(p);
      const voiceOpts = voices.length
        ? voices
            .map((v) => `<option value="${esc(v.id)}" ${selected && v.id === tts.voice.id ? 'selected' : ''}>${esc(v.name)}</option>`)
            .join('')
        : '<option value="" disabled>No voices available</option>';
      return `
        <div class="provider-card ${selected ? 'selected' : ''}${p.needsCredentials && !p.available ? ' unavailable' : ''}" data-provider="${p.id}" role="radio" aria-checked="${selected}" tabindex="0">
          <div class="p-row">
            <span class="p-radio" aria-hidden="true"></span>
            <span class="p-name">${esc(p.name)}</span>
            ${badge}
          </div>
          <div class="p-voices">
            <div class="voice-row">
              <select data-voice-select data-provider="${p.id}" aria-label="${esc(p.name)} voice" ${unavailable ? 'disabled' : ''}>${voiceOpts}</select>
              <button class="preview-btn" data-preview data-provider="${p.id}" title="Play a real voice preview" aria-label="Play a real preview of ${esc(p.name)} voice" ${p.needsCredentials && !p.available ? 'disabled' : ''}>▶</button>
              ${!p.clientSide ? `<button class="verify-btn" data-verify data-provider="${p.id}" title="Test this provider" aria-label="Test ${esc(p.name)} provider" ${p.needsCredentials && !p.available ? 'disabled' : ''}>Test</button>` : ''}
            </div>
            ${p.needsCredentials && !p.available ? `<p class="hint">Set ${esc(p.credentialHint || 'the provider credentials')} in Render’s Environment settings to unlock ${esc(p.name)} voices.</p>` : p.needsCredentials ? '<p class="hint">Credentials are present. Use Preview or Test to make a live provider request.</p>' : p.clientSide ? '<p class="hint">Works without a key. Some phones may pause on lock screen; use a cloud voice for dependable background playback.</p>' : ''}
          </div>
        </div>`;
    })
    .join('');

  body.innerHTML = `
    <div class="setting-group">
      <h4>Voice</h4>
      <div class="provider-list" role="radiogroup" aria-label="Voice provider">
        ${providerCards}
      </div>
      <div class="field" style="margin-top:12px">
        <label for="preview-text">Voice preview text</label>
        <textarea id="preview-text" maxlength="240">${esc(SAMPLE_TEXT)}</textarea>
      </div>
    </div>

    <div class="setting-group">
      <h4>Delivery</h4>
      <div class="slider-row">
        <label for="set-rate">Speech rate</label>
        <input type="range" id="set-rate" min="0.5" max="2" step="0.05" value="${tts.baseRate}">
        <output>${tts.baseRate.toFixed(2)}×</output>
      </div>
      <div class="slider-row">
        <label for="set-expr">Expressiveness</label>
        <input type="range" id="set-expr" min="0" max="1" step="0.05" value="${tts.expressiveness}">
        <output>${Math.round(tts.expressiveness * 100)}%</output>
      </div>
      <div class="slider-row">
        <label for="set-adapt">Adaptive reading</label>
        <input type="range" id="set-adapt" min="0" max="1" step="0.05" value="${tts.adaptiveIntensity}">
        <output>${Math.round(tts.adaptiveIntensity * 100)}%</output>
      </div>
      <div class="toggle-row">
        <label for="set-adaptive-on">Adapt pacing to sentence length, dialogue, and emotion</label>
        <span class="switch"><input type="checkbox" id="set-adaptive-on" ${tts.adaptiveReading ? 'checked' : ''}><span class="sl"></span></span>
      </div>
      <div class="toggle-row">
        <label for="set-dlgv">Tint dialogue voices differently</label>
        <span class="switch"><input type="checkbox" id="set-dlgv" ${tts.dialogueVoicing ? 'checked' : ''}><span class="sl"></span></span>
      </div>
      <div class="toggle-row">
        <label for="set-emph">Emphasize <em>italicized</em> &amp; <strong>bold</strong> text</label>
        <span class="switch"><input type="checkbox" id="set-emph" ${tts.emphasisOn ? 'checked' : ''}><span class="sl"></span></span>
      </div>
    </div>

    <div class="setting-group">
      <h4>Chapters</h4>
      <div class="toggle-row">
        <label for="set-auto">Auto-advance to the next chapter</label>
        <span class="switch"><input type="checkbox" id="set-auto" ${tts.autoNext ? 'checked' : ''}><span class="sl"></span></span>
      </div>
      <div class="toggle-row">
        <label for="set-announce">Announce the next chapter (“Chapter 42”)</label>
        <span class="switch"><input type="checkbox" id="set-announce" ${tts.announceNextChapter ? 'checked' : ''}><span class="sl"></span></span>
      </div>
      <div class="slider-row">
        <label for="set-pause">Gap between chapters</label>
        <input type="range" id="set-pause" min="0" max="6000" step="200" value="${tts.interChapterPauseMs}">
        <output>${(tts.interChapterPauseMs / 1000).toFixed(1)}s</output>
      </div>
    </div>

    <div class="setting-group">
      <h4>Content</h4>
      <div class="toggle-row">
        <label for="set-notes">Read author’s / translator’s notes</label>
        <span class="switch"><input type="checkbox" id="set-notes" ${tts.filters.includeAuthorNotes ? 'checked' : ''}><span class="sl"></span></span>
      </div>
    </div>

    <div class="setting-group">
      <h4>Site access</h4>
      <p class="hint">For chapters your own account is entitled to see: paste your session cookie for the site. Stored only on this device/server — never logged, never shared.</p>
      <div class="field">
        <label for="cookie-rr">Royal Road session cookie</label>
        <input type="text" id="cookie-rr" placeholder="session=…" value="${esc(tts.siteCookies.royalroad || '')}" spellcheck="false">
      </div>
      <div class="field">
        <label for="ua-rr">Royal Road browser User-Agent</label>
        <input type="text" id="ua-rr" placeholder="Mozilla/5.0 … (the User-Agent of that same browser)" value="${esc(tts.siteUserAgents.royalroad || '')}" spellcheck="false">
      </div>
      <div class="field">
        <label for="cookie-nf">Novel Phoenix session cookie</label>
        <input type="text" id="cookie-nf" placeholder="PHPSESSID=…" value="${esc(tts.siteCookies.novelphoenix || '')}" spellcheck="false">
      </div>
      <div class="field">
        <label for="ua-nf">Novel Phoenix browser User-Agent</label>
        <input type="text" id="ua-nf" placeholder="Mozilla/5.0 … (the User-Agent of that same browser)" value="${esc(tts.siteUserAgents.novelphoenix || '')}" spellcheck="false">
      </div>
      <div class="field">
        <label for="cookie-rn">Ranobes session cookie</label>
        <input type="text" id="cookie-rn" placeholder="cf_clearance=…; session=…" value="${esc(tts.siteCookies.ranobes || '')}" spellcheck="false">
      </div>
      <div class="field">
        <label for="ua-rn">Ranobes browser User-Agent</label>
        <input type="text" id="ua-rn" placeholder="Mozilla/5.0 … (the User-Agent of that same browser)" value="${esc(tts.siteUserAgents.ranobes || '')}" spellcheck="false">
      </div>
      <p class="hint">Royal Road and Ranobes put a browser check in front of their pages. When this computer has Chrome or Edge, the server opens the page there once to clear the check. A cf_clearance cookie from your own browser only works together with that browser's User-Agent. We never bypass paywalls, CAPTCHAs, or logins — only content your cookie already unlocks.</p>
      ${siteAccessTutorial('royalroad')}
      ${siteAccessTutorial('novelphoenix')}
      ${siteAccessTutorial('ranobes')}
    </div>
  `;

  // provider selection
  const selectProvider = (card) => {
    const p = providerById(card.dataset.provider);
    if (!p || (p.needsCredentials && !p.available)) return;
    $$('.provider-card', body).forEach((c) => {
      const on = c === card;
      c.classList.toggle('selected', on);
      c.setAttribute('aria-checked', String(on));
    });
    tts.ttsProviderId = p.id;
    // pick the first voice of that provider
    const vSel = $(`[data-voice-select][data-provider="${p.id}"]`, body);
    const vs = voicesFor(p);
    tts.voice = vs[0] ? { ...vs[0] } : DEFAULT_SETTINGS.voice;
    if (vSel && vs[0]) vSel.value = vs[0].id;
  };

  $$('.provider-card', body).forEach((card) => {
    card.addEventListener('click', (e) => {
      if (e.target.closest('[data-preview]') || e.target.closest('select')) return;
      selectProvider(card);
    });
    card.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' || e.key === ' ') {
        e.preventDefault();
        selectProvider(card);
      }
    });
  });

  // voice select
  $$('[data-voice-select]', body).forEach((sel) => {
    sel.addEventListener('change', () => {
      const p = providerById(sel.dataset.provider);
      const vs = voicesFor(p);
      const v = vs.find((x) => x.id === sel.value);
      if (v) {
        tts.ttsProviderId = p.id;
        tts.voice = { ...v };
        $$('.provider-card', body).forEach((c) => {
          const on = c.dataset.provider === p.id;
          c.classList.toggle('selected', on);
          c.setAttribute('aria-checked', String(on));
        });
      }
    });
  });

  // preview buttons
  $$('[data-preview]', body).forEach((btn) => {
    btn.addEventListener('click', async () => {
      const p = providerById(btn.dataset.provider);
      const text = ($('#preview-text', body)?.value || SAMPLE_TEXT).trim() || SAMPLE_TEXT;
      stopVoicePreview();
      if (p.id === 'browser-speech') {
        if (!('speechSynthesis' in window)) {
          reportError('voice preview', new Error('This browser has no speech synthesis.'));
          return;
        }
        const voice = browserVoiceForSentence({ speakerId: null });
        speechSynthesis.cancel();
        const u = new SpeechSynthesisUtterance(text);
        if (voice) u.voice = voice;
        u.rate = state.settings.baseRate;
        speechSynthesis.speak(u);
        flashPreview(btn);
        return;
      }
      try {
        const res = await fetch('/api/voices/preview', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ providerId: p.id, voiceId: $('[data-voice-select][data-provider="' + p.id + '"]', body)?.value, text }),
        });
        if (!res.ok) {
          const data = await res.json().catch(() => null);
          throw new ApiError(res.status, data?.error?.code || 'preview', data?.error?.message || 'Preview failed.');
        }
        const blob = await res.blob();
        const url = URL.createObjectURL(blob);
        const audio = new Audio(url);
        state.previewAudio = audio;
        state.previewAudioUrl = url;
        const release = () => {
          if (state.previewAudio === audio) {
            state.previewAudio = null;
            state.previewAudioUrl = null;
          }
          URL.revokeObjectURL(url);
        };
        audio.onended = release;
        audio.onerror = release;
        await audio.play();
        flashPreview(btn);
      } catch (err) {
        reportError('voice preview', err);
      }
    });
  });

  // Test buttons make a short live request and report provider readiness without
  // exposing credentials or forcing the user to listen to the result.
  $$('[data-verify]', body).forEach((btn) => {
    btn.addEventListener('click', async () => {
      const p = providerById(btn.dataset.provider);
      const voiceId = $(`[data-voice-select][data-provider="${p.id}"]`, body)?.value;
      const text = ($('#preview-text', body)?.value || SAMPLE_TEXT).trim() || SAMPLE_TEXT;
      btn.disabled = true;
      const oldText = btn.textContent;
      btn.textContent = 'Testing…';
      try {
        const result = await api('/api/voices/verify', {
          method: 'POST',
          body: { providerId: p.id, voiceId, text },
        });
        toastOk(`${p.name} is responding. ${result.elapsedMs} ms · ${result.audioBytes} bytes.`);
      } catch (err) {
        reportError('voice provider test', err);
      } finally {
        btn.disabled = false;
        btn.textContent = oldText;
      }
    });
  });

  // sliders + toggles
  wireSlider(body, 'set-rate', (v) => { tts.baseRate = v; });
  wireSlider(body, 'set-expr', (v) => { tts.expressiveness = v; });
  wireSlider(body, 'set-dlg', (v) => { tts.dialogueShift = v; });
  wireSlider(body, 'set-adapt', (v) => { tts.adaptiveIntensity = v; });
  wireSlider(body, 'set-pause', (v) => { tts.interChapterPauseMs = v; });
  wireToggle(body, 'set-adaptive-on', (v) => { tts.adaptiveReading = v; });
  wireToggle(body, 'set-dlgv', (v) => { tts.dialogueVoicing = v; });
  wireToggle(body, 'set-emph', (v) => { tts.emphasisOn = v; });
  wireToggle(body, 'set-auto', (v) => { tts.autoNext = v; });
  wireToggle(body, 'set-announce', (v) => { tts.announceNextChapter = v; });
  wireToggle(body, 'set-notes', (v) => { tts.filters.includeAuthorNotes = v; });

  const wireSiteField = (id, apply) => {
    const input = $('#' + id, body);
    if (input) input.addEventListener('input', () => apply(input.value.trim()));
  };
  wireSiteField('cookie-rr', (v) => { tts.siteCookies.royalroad = v; });
  wireSiteField('ua-rr', (v) => { tts.siteUserAgents.royalroad = v; });
  wireSiteField('cookie-nf', (v) => { tts.siteCookies.novelphoenix = v; });
  wireSiteField('ua-nf', (v) => { tts.siteUserAgents.novelphoenix = v; });
  wireSiteField('cookie-rn', (v) => { tts.siteCookies.ranobes = v; });
  wireSiteField('ua-rn', (v) => { tts.siteUserAgents.ranobes = v; });
}

function wireSlider(root, id, apply) {
  const input = $('#' + id, root);
  if (!input) return;
  const out = input.parentElement.querySelector('output');
  const fmt = id === 'set-rate' ? (v) => v.toFixed(2) + '×'
    : id === 'set-expr' ? (v) => Math.round(v * 100) + '%'
    : id === 'set-dlg' ? (v) => '+' + v + ' st'
    : id === 'set-pause' ? (v) => (v / 1000).toFixed(1) + 's'
    : (v) => v;
  input.addEventListener('input', () => {
    const v = Number(input.value);
    apply(v);
    if (out) out.textContent = fmt(v);
  });
}

function wireToggle(root, id, apply) {
  const input = $('#' + id, root);
  if (!input) return;
  input.addEventListener('change', () => apply(input.checked));
}

function stopVoicePreview() {
  if (state.previewAudio) {
    state.previewAudio.pause();
    state.previewAudio.removeAttribute('src');
    state.previewAudio = null;
  }
  if (state.previewAudioUrl) {
    URL.revokeObjectURL(state.previewAudioUrl);
    state.previewAudioUrl = null;
  }
}

function flashPreview(btn) {
  btn.classList.add('playing');
  btn.textContent = '◼';
  setTimeout(() => {
    btn.classList.remove('playing');
    btn.textContent = '▶';
  }, 1600);
}

// ---------------------------------------------------------------------------
// Error drawer
// ---------------------------------------------------------------------------

function openErrors() {
  const tpl = $('#tpl-errors-drawer');
  const frag = tpl.content.cloneNode(true);
  const drawer = frag.querySelector('.drawer');
  const backdrop = frag.querySelector('.drawer-backdrop');
  const list = $('#error-log', drawer);
  document.body.appendChild(frag);
  const closeNodes = () => {
    drawer?.remove();
    backdrop?.remove();
  };

  const renderList = () => {
    list.innerHTML = state.errors.length
      ? state.errors
          .map((e, i) => `
            <li>
              <div class="e-time">${e.time.toLocaleTimeString()} · ${esc(e.context)}</div>
              <div class="e-msg">${esc(e.message)}</div>
              <span class="e-code">${esc(e.code)}${e.retryable ? ' · retryable' : ''}</span>
              ${e.retryable ? `<button class="e-retry" data-i="${i}">Retry</button>` : ''}
            </li>`)
          .join('')
      : '<p class="hint">No errors recorded. 🎉</p>';
    $$('.e-retry', list).forEach((b) =>
      b.addEventListener('click', () => {
        const entry = state.errors[Number(b.dataset.i)];
        if (!entry) return;
        if (entry.context === 'loading story' || entry.context === 'loading more chapters') {
          closeErrors();
          findStory(state.storyUrl || '');
        } else if (entry.context === 'loading chapter') {
          closeErrors();
          openChapter(state.chapterUrl, {});
        }
      })
    );
  };

  $$('[data-close]', drawer).forEach((n) => n.addEventListener('click', closeNodes));
  if (backdrop) backdrop.addEventListener('click', closeNodes);
  renderList();
}

// ---------------------------------------------------------------------------
// Boot
// ---------------------------------------------------------------------------

function clamp(v, lo, hi) {
  return Math.max(lo, Math.min(hi, v));
}

boot();
