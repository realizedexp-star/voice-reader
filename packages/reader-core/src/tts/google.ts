/**
 * Google Cloud Text-to-Speech provider.
 *
 * REST: POST https://texttospeech.googleapis.com/v1/text:synthesize?key=KEY
 *  - input: { ssml }
 *  - voice: { name, languageCode }
 *  - audioConfig: { audioEncoding: 'MP3' }
 *
 * Credentials: GOOGLE_TTS_KEY env var (API key with TTS enabled). Neural2 and
 * Studio voices; Studio voices cost ~$30/1M chars (see docs/TTS_PROVIDERS.md).
 */

import type {
  TTSProvider,
  TTSSynthesisRequest,
  TTSSynthesisResult,
  VoiceSpec,
} from '../types.js';
import { base64ToBytes, env } from '../env.js';
import { estimateCostUsd } from './cost.js';

const GOOGLE_VOICES: VoiceSpec[] = [
  { id: 'en-US-Neural2-C', name: 'Neural2 C (EN-US)', languageCode: 'en-US', providerId: 'google' },
  { id: 'en-US-Neural2-D', name: 'Neural2 D (EN-US)', languageCode: 'en-US', providerId: 'google' },
  { id: 'en-US-Neural2-F', name: 'Neural2 F (EN-US)', languageCode: 'en-US', providerId: 'google' },
  { id: 'en-US-Neural2-J', name: 'Neural2 J (EN-US)', languageCode: 'en-US', providerId: 'google' },
  { id: 'en-US-Studio-M', name: 'Studio M (EN-US)', languageCode: 'en-US', providerId: 'google' },
  { id: 'en-US-Studio-Q', name: 'Studio Q (EN-US)', languageCode: 'en-US', providerId: 'google' },
  { id: 'en-GB-Neural2-A', name: 'Neural2 A (EN-GB)', languageCode: 'en-GB', providerId: 'google' },
  { id: 'en-GB-Neural2-B', name: 'Neural2 B (EN-GB)', languageCode: 'en-GB', providerId: 'google' },
];

export interface GoogleOptions {
  apiKey?: string;
}

export class GoogleTTSProvider implements TTSProvider {
  readonly id = 'google';
  readonly name = 'Google Cloud TTS';
  readonly supportsSSML = true;
  readonly supportsEmphasis = true;
  readonly needsCredentials = true;
  private apiKey: string | null;

  constructor(opts: GoogleOptions = {}) {
    this.apiKey = opts.apiKey ?? env('GOOGLE_TTS_KEY');
  }

  isAvailable(): boolean {
    return Boolean(this.apiKey);
  }

  listVoices(): VoiceSpec[] {
    return GOOGLE_VOICES;
  }

  async synthesize(req: TTSSynthesisRequest): Promise<TTSSynthesisResult> {
    if (!this.apiKey) throw new Error('Google TTS not configured (GOOGLE_TTS_KEY)');
    const url = `https://texttospeech.googleapis.com/v1/text:synthesize?key=${encodeURIComponent(this.apiKey)}`;
    const res = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        input: { ssml: req.ssml },
        voice: { name: req.voice.id, languageCode: req.voice.languageCode },
        audioConfig: { audioEncoding: 'MP3' },
      }),
    });
    if (!res.ok) {
      const detail = (await res.text()).slice(0, 400);
      throw new Error(`Google TTS error ${res.status}: ${detail}`);
    }
    const json = (await res.json()) as { audioContent?: string };
    if (!json.audioContent) throw new Error('Google TTS: empty audio response');
    const bytes = base64ToBytes(json.audioContent);
    return {
      audio: { bytes, contentType: 'audio/mpeg' },
      durationMs: 0,
      cost: {
        chars: req.text.length,
        usd: estimateCostUsd('google', req.text.length),
        note: 'Google Neural2 est. $16/1M chars (Studio ~$30/1M).',
      },
      providerId: 'google',
    };
  }
}
