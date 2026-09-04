import { readFileSync } from 'node:fs';
import type {
  HttpClient,
  HttpResponse,
  TTSProvider,
  TTSSynthesisRequest,
  TTSSynthesisResult,
  VoiceSpec,
} from '@voice-reader/core';

export function fixturePath(name: string): string {
  return new URL(`../test/fixtures/${name}`, import.meta.url).pathname;
}

export function readFixture(name: string): string {
  return readFileSync(new URL(`../test/fixtures/${name}`, import.meta.url), 'utf8');
}

/**
 * Fake HTTP client: serves fixture HTML for chapter URLs and an empty
 * (allow-all) robots.txt. Records every requested URL.
 */
export class FakeHttpClient implements HttpClient {
  requested: string[] = [];
  private routes: { match: RegExp | string; status: number; body: string; contentType?: string }[];

  constructor(fixtures: { [url: string]: string }) {
    this.routes = Object.entries(fixtures).map(([url, body]) => ({
      match: url,
      status: 200,
      body,
      contentType: 'text/html; charset=utf-8',
    }));
  }

  addRobots(host: string, body = 'User-agent: *\nDisallow:\n'): this {
    this.routes.push({
      match: `https://${host}/robots.txt`,
      status: 200,
      body,
      contentType: 'text/plain',
    });
    return this;
  }

  addRoute(match: RegExp | string, status: number, body: string): this {
    this.routes.push({ match, status, body });
    return this;
  }

  async fetch(opts: { url: string }): Promise<HttpResponse> {
    this.requested.push(opts.url);
    for (const r of this.routes) {
      const hit =
        typeof r.match === 'string' ? opts.url === r.match : r.match.test(opts.url);
      if (hit) {
        return {
          status: r.status,
          headers: new Headers({ 'content-type': r.contentType ?? 'text/html; charset=utf-8' }),
          text: r.body,
          arrayBuffer: new TextEncoder().encode(r.body).buffer,
        };
      }
    }
    return {
      status: 404,
      headers: new Headers(),
      text: 'not found',
      arrayBuffer: new ArrayBuffer(0),
    };
  }
}

/** Counting TTS provider for cache/progression tests. */
export class CountingTTS implements TTSProvider {
  readonly id = 'counting';
  readonly name = 'Counting';
  readonly supportsSSML = false;
  readonly supportsEmphasis = false;
  readonly needsCredentials = false;
  synthesizeCalls = 0;

  isAvailable(): boolean {
    return true;
  }
  listVoices(): VoiceSpec[] {
    return [{ id: 'c1', name: 'C1', languageCode: 'en-US', providerId: 'counting' }];
  }
  async synthesize(req: TTSSynthesisRequest): Promise<TTSSynthesisResult> {
    this.synthesizeCalls += 1;
    const bytes = new TextEncoder().encode(`audio-for:${req.text.slice(0, 20)}`);
    return {
      audio: { bytes, contentType: 'audio/wav' },
      durationMs: 1000,
      cost: { chars: req.text.length, usd: 0, note: 'test' },
      providerId: 'counting',
    };
  }
}
