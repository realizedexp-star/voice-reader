import type { FetchOptions, HttpClient, HttpResponse } from './types.js';

/** True when the response is a Cloudflare-style browser check page, not content. */
export function isBrowserChallenge(status: number, text: string, headers?: Headers): boolean {
  if (status !== 403 && status !== 503 && status !== 429) return false;
  if (headers?.get('cf-mitigated') === 'challenge') return true;
  return /<title>\s*(?:Just a moment\.\.\.|Attention Required!|Checking your browser)/i.test(text)
    || /\/cdn-cgi\/challenge-platform\//.test(text);
}

export const DEFAULT_USER_AGENT =
  'VoiceReader/0.1 (+https://example.invalid/voice-reader; personal reading assistant)';

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Small jittered exponential-backoff retry for transient failures. */
async function retryWithBackoff(
  fn: () => Promise<HttpResponse>,
  attempts: number
): Promise<HttpResponse> {
  let last: HttpResponse | null = null;
  for (let i = 0; i < attempts; i++) {
    const res = await fn();
    last = res;
    // A browser check is not a transient outage. Retrying only adds delay and
    // the answer will be the same; let the browser fallback or error handle it.
    if (isBrowserChallenge(res.status, res.text, res.headers)) return res;
    const retryable = res.status === 429 || res.status >= 500;
    if (!retryable || i === attempts - 1) return res;
    let delayMs = 400 * 2 ** i + Math.random() * 250;
    const retryAfter = res.headers.get('retry-after');
    if (retryAfter && /^\d+$/.test(retryAfter)) {
      delayMs = Math.max(delayMs, Number(retryAfter) * 1000);
    }
    await sleep(Math.min(delayMs, 15_000));
  }
  return last!;
}

export class FetchHttpClient implements HttpClient {
  constructor(
    private readonly opts: {
      userAgent?: string;
      defaultTimeoutMs?: number;
      retries?: number;
    } = {}
  ) {}

  async fetch(opts: FetchOptions): Promise<HttpResponse> {
    const timeoutMs = opts.timeoutMs ?? this.opts.defaultTimeoutMs ?? 20_000;
    const headers = new Headers(opts.headers ?? {});
    if (!headers.has('user-agent')) {
      headers.set('user-agent', this.opts.userAgent ?? DEFAULT_USER_AGENT);
    }
    headers.set('accept', 'text/html,application/xhtml+xml,*/*;q=0.8');
    headers.set('accept-language', 'en-US,en;q=0.9');

    const attempts = opts.retry === false ? 1 : (this.opts.retries ?? 3);
    return retryWithBackoff(async () => {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), timeoutMs);
      try {
        const res = await fetch(opts.url, {
          headers,
          redirect: 'follow',
          signal: controller.signal,
        });
        const arrayBuffer = await res.arrayBuffer();
        // Decode with the response charset when provided, else utf-8.
        let text: string;
        try {
          text = new TextDecoder(charsetOf(res.headers.get('content-type'))).decode(arrayBuffer);
        } catch {
          text = new TextDecoder('utf-8').decode(arrayBuffer);
        }
        return {
          status: res.status,
          headers: res.headers,
          text,
          arrayBuffer,
        } satisfies HttpResponse;
      } finally {
        clearTimeout(timer);
      }
    }, attempts);
  }
}

function charsetOf(contentType: string | null): string {
  if (!contentType) return 'utf-8';
  const m = /charset=([\w-]+)/i.exec(contentType);
  return m?.[1] ?? 'utf-8';
}

export const sleepMs = sleep;
