/**
 * PlayHT provider.
 *
 * REST: POST https://api.play.ht/api/v2/tts
 *  - header Authorization: Bearer {secret}
 *  - header X-User-ID: {userId}
 * PlayHT's streaming API currently accepts a plain-text `text` field and
 * provider-side voice controls; it does not document the SSML request shape
 * used by Azure/Google. We therefore pass clean text here and keep SSML
 * prosody for the providers that explicitly support it.
 *
 * Credentials: PLAYHT_API_KEY + PLAYHT_USER_ID env vars.
 */

import type {
  TTSProvider,
  TTSSynthesisRequest,
  TTSSynthesisResult,
  VoiceSpec,
} from '../types.js';
import { env } from '../env.js';
import { estimateCostUsd } from './cost.js';

const PLAYHT_VOICES: VoiceSpec[] = [
  { id: 's3://voice-cloning-zero-shot/d82d246c-148b-457f-9668-37b789520891/adolfosaad/manifest.json', name: 'Adolfo', languageCode: 'en-US', providerId: 'playht' },
  { id: 's3://voice-cloning-zero-shot/a59cb96d-bba8-4e24-81f2-e60b888a0275/charlottenarrativesaad/manifest.json', name: 'Charlotte (Narrative)', languageCode: 'en-CA', providerId: 'playht' },
  { id: 's3://voice-cloning-zero-shot/688d0200-7415-42b4-8726-e2f5693aaac8/williamnarrativesaad/manifest.json', name: 'William (Narrative)', languageCode: 'en-US', providerId: 'playht' },
  { id: 's3://voice-cloning-zero-shot/92519089-3c97-4f31-8743-ab4f06047b88/larrysaad/manifest.json', name: 'Larry (Narrative)', languageCode: 'en-US', providerId: 'playht' },
  { id: 's3://voice-cloning-zero-shot/a0fa25cc-5f42-4dd0-8a78-a950dd5297cd/original/manifest.json', name: 'Isabella', languageCode: 'en-GB', providerId: 'playht' },
];

export interface PlayHTOptions {
  apiKey?: string;
  userId?: string;
  voiceEngine?: string;
}

export class PlayHTProvider implements TTSProvider {
  readonly id = 'playht';
  readonly name = 'PlayHT';
  readonly supportsSSML = false;
  readonly supportsEmphasis = true;
  readonly needsCredentials = true;
  private apiKey: string | null;
  private userId: string | null;
  private voiceEngine: string;

  constructor(opts: PlayHTOptions = {}) {
    this.apiKey = opts.apiKey ?? env('PLAYHT_API_KEY');
    this.userId = opts.userId ?? env('PLAYHT_USER_ID');
    this.voiceEngine = opts.voiceEngine ?? env('PLAYHT_VOICE_ENGINE') ?? 'Play3.0';
  }

  isAvailable(): boolean {
    return Boolean(this.apiKey && this.userId);
  }

  listVoices(): VoiceSpec[] {
    return PLAYHT_VOICES;
  }

  async synthesize(req: TTSSynthesisRequest): Promise<TTSSynthesisResult> {
    if (!this.apiKey || !this.userId) {
      throw new Error('PlayHT not configured (PLAYHT_API_KEY / PLAYHT_USER_ID)');
    }
    const res = await fetch('https://api.play.ht/api/v2/tts/stream', {
      method: 'POST',
      headers: {
        AUTHORIZATION: this.apiKey,
        'X-USER-ID': this.userId,
        'Content-Type': 'application/json',
        Accept: 'audio/mpeg',
      },
      body: JSON.stringify({
        text: req.text,
        voice: req.voice.id,
        voice_engine: this.voiceEngine,
        output_format: 'mp3',
        sample_rate: 48000,
        speed: 1,
      }),
    });
    if (!res.ok) {
      const detail = (await res.text()).slice(0, 400);
      throw new Error(`PlayHT error ${res.status}: ${detail}`);
    }
    const json = (await res.json()) as { url?: string };
    if (!json.url) throw new Error('PlayHT: no audio url in response');
    const audioRes = await fetch(json.url);
    if (!audioRes.ok) throw new Error(`PlayHT: failed to download audio (${audioRes.status})`);
    const bytes = new Uint8Array(await audioRes.arrayBuffer());
    return {
      audio: { bytes, contentType: 'audio/mpeg' },
      durationMs: 0,
      cost: {
        chars: req.text.length,
        usd: estimateCostUsd('playht', req.text.length),
        note: 'PlayHT ≈ $0.25–0.30/1k chars (verify current pricing).',
      },
      providerId: 'playht',
    };
  }
}
