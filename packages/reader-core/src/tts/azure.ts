/**
 * Azure Neural TTS provider.
 *
 * REST: POST https://{region}.tts.speech.microsoft.com/cognitiveservices/v1
 *  - header Ocp-Apim-Subscription-Key
 *  - header X-Microsoft-OutputFormat: audio-24khz-48kbitrate-mono-mp3
 *  - body: SSML <speak> document (voice set via <voice name="...">)
 *
 * Credentials: AZURE_SPEECH_KEY + AZURE_SPEECH_REGION env vars (or pass in
 * constructor). Neural voices support <prosody>, <break>, <emphasis>.
 */

import type {
  TTSProvider,
  TTSSynthesisRequest,
  TTSSynthesisResult,
  VoiceSpec,
} from '../types.js';
import { env } from '../env.js';
import { estimateCostUsd } from './cost.js';

const AZURE_VOICES: VoiceSpec[] = [
  { id: 'en-US-AvaMultilingualNeural', name: 'Ava (EN, multilingual)', languageCode: 'en-US', providerId: 'azure' },
  { id: 'en-US-AndrewMultilingualNeural', name: 'Andrew (EN, multilingual)', languageCode: 'en-US', providerId: 'azure' },
  { id: 'en-US-JennyNeural', name: 'Jenny (EN-US)', languageCode: 'en-US', providerId: 'azure' },
  { id: 'en-US-ChristopherNeural', name: 'Christopher (EN-US)', languageCode: 'en-US', providerId: 'azure' },
  { id: 'en-US-MichelleNeural', name: 'Michelle (EN-US)', languageCode: 'en-US', providerId: 'azure' },
  { id: 'en-GB-SoniaNeural', name: 'Sonia (EN-GB)', languageCode: 'en-GB', providerId: 'azure' },
  { id: 'en-GB-RyanNeural', name: 'Ryan (EN-GB)', languageCode: 'en-GB', providerId: 'azure' },
];

export interface AzureOptions {
  key?: string;
  region?: string;
}

export class AzureTTSProvider implements TTSProvider {
  readonly id = 'azure';
  readonly name = 'Azure Neural TTS';
  readonly supportsSSML = true;
  readonly supportsEmphasis = true;
  readonly needsCredentials = true;
  private key: string | null;
  private region: string | null;

  constructor(opts: AzureOptions = {}) {
    this.key = opts.key ?? env('AZURE_SPEECH_KEY');
    this.region = opts.region ?? env('AZURE_SPEECH_REGION');
  }

  isAvailable(): boolean {
    return Boolean(this.key && this.region);
  }

  listVoices(): VoiceSpec[] {
    return AZURE_VOICES;
  }

  async synthesize(req: TTSSynthesisRequest): Promise<TTSSynthesisResult> {
    if (!this.key || !this.region) {
      throw new Error('Azure TTS not configured (AZURE_SPEECH_KEY / AZURE_SPEECH_REGION)');
    }
    const url = `https://${this.region}.tts.speech.microsoft.com/cognitiveservices/v1`;
    const res = await fetch(url, {
      method: 'POST',
      headers: {
        'Ocp-Apim-Subscription-Key': this.key,
        'Content-Type': 'application/ssml+xml',
        'X-Microsoft-OutputFormat': 'audio-24khz-48kbitrate-mono-mp3',
        'User-Agent': 'VoiceReader/0.1',
      },
      body: req.ssml,
    });
    if (!res.ok) {
      const detail = (await res.text()).slice(0, 400);
      throw new Error(`Azure TTS error ${res.status}: ${detail}`);
    }
    const bytes = new Uint8Array(await res.arrayBuffer());
    return {
      audio: { bytes, contentType: 'audio/mpeg' },
      durationMs: 0, // unknown for mp3 without decode; player estimates
      cost: {
        chars: req.text.length,
        usd: estimateCostUsd('azure', req.text.length),
        note: 'Azure neural voices, est. $16/1M chars (free tier 0.5M/mo).',
      },
      providerId: 'azure',
    };
  }
}
