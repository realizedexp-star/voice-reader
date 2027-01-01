/**
 * Local browser fallback for pages behind a Cloudflare-style browser check.
 *
 * Royal Road and Ranobes answer a plain HTTP request with a "Just a moment..."
 * challenge page. A real browser on this machine clears that check by itself
 * when it loads the page, so when a plain fetch comes back as a challenge the
 * server opens the same URL in the user's installed Chrome/Edge (a separate
 * window, kept off-screen, in a temporary profile), waits for the real page
 * and returns its HTML. If no browser is installed, the challenge response is
 * passed on unchanged so the engine can explain what happened.
 */
import { spawn } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { FetchHttpClient, isBrowserChallenge, type HttpClient, type HttpResponse } from '@voice-reader/core';

const CHALLENGE_TITLE = /just a moment|attention required|checking your browser/i;
// Some sites add an image or "verify you are human" test that a person must
// answer. The reader never solves those, so stop at once and let the user
// clear it in their own browser.
const INTERACTIVE_CHECK = /click on the similar image|if you are human|verify you are human|solve the captcha|enter the characters|hcaptcha|turnstile/i;
const DEFAULT_TIMEOUT_MS = 25_000;

function candidates(): string[] {
  const env = process.env.VOICE_READER_BROWSER;
  if (env) return env === 'off' ? [] : [env];
  const list: string[] = [];
  if (process.platform === 'win32') {
    const roots = [
      process.env['PROGRAMFILES'],
      process.env['PROGRAMFILES(X86)'],
      process.env['LOCALAPPDATA'],
    ].filter(Boolean) as string[];
    for (const root of roots) {
      list.push(path.join(root, 'Google', 'Chrome', 'Application', 'chrome.exe'));
      list.push(path.join(root, 'Microsoft', 'Edge', 'Application', 'msedge.exe'));
    }
  } else if (process.platform === 'darwin') {
    list.push(
      '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
      '/Applications/Chromium.app/Contents/MacOS/Chromium',
      '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
    );
  } else {
    list.push(
      '/usr/bin/google-chrome',
      '/usr/bin/chromium',
      '/usr/bin/chromium-browser',
      '/usr/bin/microsoft-edge',
    );
  }
  return list;
}

let cachedBrowser: string | null | undefined;

export function findBrowser(): string | null {
  if (cachedBrowser !== undefined) return cachedBrowser;
  cachedBrowser = candidates().find((file) => existsSync(file)) ?? null;
  return cachedBrowser;
}

interface CdpMessage {
  id?: number;
  result?: Record<string, unknown>;
}

interface SocketLike {
  close(): void;
  send(data: string): void;
  onmessage: ((event: { data: string }) => void) | null;
  onopen: (() => void) | null;
  onerror: (() => void) | null;
}

/** Load one URL in a real Chrome/Edge page and return its HTML. */
export async function fetchWithBrowser(
  url: string,
  opts: { cookie?: string; userAgent?: string; timeoutMs?: number } = {},
): Promise<string | null> {
  const browser = findBrowser();
  if (!browser) return null;
  const timeoutMs = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const profile = mkdtempSync(path.join(os.tmpdir(), 'voice-reader-browser-'));
  const child = spawn(
    browser,
    [
      '--window-position=-32000,-32000',
      '--window-size=1280,900',
      '--no-first-run',
      '--no-default-browser-check',
      '--disable-gpu',
      '--disable-extensions',
      '--disable-background-networking',
      '--mute-audio',
      `--user-data-dir=${profile}`,
      '--remote-debugging-port=0',
      'about:blank',
    ],
    { stdio: 'ignore' },
  );
  let ws: SocketLike | null = null;
  try {
    const portFile = path.join(profile, 'DevToolsActivePort');
    for (let i = 0; i < 150 && !existsSync(portFile); i++) await sleep(100);
    if (!existsSync(portFile)) return null;
    const [port, wsPath] = readFileSync(portFile, 'utf8').trim().split('\n');
    if (!port || !wsPath) return null;
    const WebSocketCtor = (globalThis as unknown as { WebSocket?: new (u: string) => SocketLike }).WebSocket;
    if (!WebSocketCtor) return null;
    const socket: SocketLike = new WebSocketCtor(`ws://127.0.0.1:${port}${wsPath}`);
    ws = socket;
    await new Promise<void>((resolve, reject) => {
      socket.onopen = () => resolve();
      socket.onerror = () => reject(new Error('browser websocket failed'));
    });
    let nextId = 0;
    const pending = new Map<number, (msg: CdpMessage) => void>();
    socket.onmessage = (event) => {
      const msg = JSON.parse(event.data) as CdpMessage;
      if (msg.id != null && pending.has(msg.id)) {
        pending.get(msg.id)!(msg);
        pending.delete(msg.id);
      }
    };
    const send = (method: string, params: Record<string, unknown> = {}, sessionId?: string) =>
      new Promise<CdpMessage>((resolve) => {
        const id = ++nextId;
        pending.set(id, resolve);
        socket.send(JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) }));
      });
    const target = await send('Target.createTarget', { url: 'about:blank' });
    const targetId = (target.result as { targetId?: string } | undefined)?.targetId;
    if (!targetId) return null;
    const attached = await send('Target.attachToTarget', { targetId, flatten: true });
    const sessionId = (attached.result as { sessionId?: string } | undefined)?.sessionId;
    if (!sessionId) return null;
    await send('Page.enable', {}, sessionId);
    await send('Network.enable', {}, sessionId);
    if (opts.cookie) await send('Network.setExtraHTTPHeaders', { headers: { Cookie: opts.cookie } }, sessionId);
    if (opts.userAgent) await send('Network.setUserAgentOverride', { userAgent: opts.userAgent }, sessionId);
    await send('Page.navigate', { url }, sessionId);
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      await sleep(500);
      const probe = await send(
        'Runtime.evaluate',
        {
          expression: 'JSON.stringify({ title: document.title, ready: document.readyState, href: location.href, text: document.body ? document.body.innerText.slice(0, 500) : "" })',
          returnByValue: true,
        },
        sessionId,
      );
      const raw = (probe.result as { result?: { value?: string } } | undefined)?.result?.value;
      if (!raw) continue;
      let state: { title?: string; ready?: string; href?: string; text?: string };
      try {
        state = JSON.parse(raw) as { title?: string; ready?: string; href?: string; text?: string };
      } catch {
        continue;
      }
      if (state.ready === 'complete' && state.text && INTERACTIVE_CHECK.test(state.text)) return null;
      if (state.ready !== 'complete' || !state.title || CHALLENGE_TITLE.test(state.title)) continue;
      if (!/^https?:/i.test(state.href ?? '')) continue;
      // Ask the page itself for its raw server HTML: the DOM has already been
      // rebuilt by the site's scripts (Royal Road's chapter table, for one,
      // keeps only the first page of rows in the DOM).
      const source = await send(
        'Runtime.evaluate',
        {
          expression: "fetch(location.href, { credentials: 'include', cache: 'no-store' }).then((r) => r.text())",
          awaitPromise: true,
          returnByValue: true,
        },
        sessionId,
      );
      const sourceHtml = (source.result as { result?: { value?: string } } | undefined)?.result?.value;
      if (sourceHtml && sourceHtml.length > 0 && !CHALLENGE_TITLE.test(sourceHtml.slice(0, 3000))) return sourceHtml;
      const page = await send(
        'Runtime.evaluate',
        { expression: 'document.documentElement.outerHTML', returnByValue: true },
        sessionId,
      );
      const html = (page.result as { result?: { value?: string } } | undefined)?.result?.value;
      if (html && !CHALLENGE_TITLE.test(html.slice(0, 3000))) return html;
    }
    return null;
  } catch {
    return null;
  } finally {
    try {
      ws?.close();
    } catch {
      /* ignore */
    }
    try {
      child.kill();
    } catch {
      /* ignore */
    }
    await sleep(200);
    try {
      rmSync(profile, { recursive: true, force: true });
    } catch {
      /* a browser child may still hold the folder; the OS temp cleaner removes it */
    }
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function headerOf(headers: Record<string, string> | undefined, name: string): string | undefined {
  if (!headers) return undefined;
  const found = Object.entries(headers).find(([key]) => key.toLowerCase() === name);
  return found?.[1];
}

/**
 * HttpClient that tries a plain fetch first and retries through the local
 * browser only when the response is a browser check page.
 */
export class BrowserFallbackHttpClient implements HttpClient {
  private readonly inner: HttpClient;

  constructor(
    inner: HttpClient = new FetchHttpClient(),
    private readonly log: (message: string) => void = () => {},
  ) {
    this.inner = inner;
  }

  async fetch(opts: Parameters<HttpClient['fetch']>[0]): Promise<HttpResponse> {
    const res = await this.inner.fetch(opts);
    if (!isBrowserChallenge(res.status, res.text, res.headers)) return res;
    if (!findBrowser()) return res;
    this.log(`browser check on ${opts.url}; loading it in the local browser`);
    const html = await fetchWithBrowser(opts.url, {
      cookie: headerOf(opts.headers, 'cookie'),
      userAgent: headerOf(opts.headers, 'user-agent'),
    });
    if (!html) return res;
    const bytes = new TextEncoder().encode(html);
    return {
      status: 200,
      headers: new Headers({ 'content-type': 'text/html; charset=utf-8' }),
      text: html,
      arrayBuffer: bytes.buffer as ArrayBuffer,
    };
  }
}
