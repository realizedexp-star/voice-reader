/**
 * ElevenLabs provider.
 *
 * REST: POST https://api.elevenlabs.io/v1/text-to-speech/{voice_id}
 *  - header xi-api-key
 *  - body: { text, model_id, voice_settings }
 *
 * ElevenLabs models support a limited SSML subset (prosody/break on newer
 * multilingual models). We default to SSML off and pass plain text with
 * voice_settings, which keeps quality predictable; set `ssml: true` in the
 * constructor to try SSML on models that support it. Emphasis is emulated by
 * the annotator through prosody either way.
 *
 * Credentials: ELEVENLABS_API_KEY env var.
 */

import type {
  TTSProvider,
  TTSSynthesisRequest,
  TTSSynthesisResult,
  VoiceSpec,
} from '../types.js';
import { env } from '../env.js';
import { estimateCostUsd } from './cost.js';

const PUBLIC_VOICES: VoiceSpec[] = [
  { id: '21m00Tcm4TlvDq8ikWAM', name: 'Rachel', languageCode: 'en-US', providerId: 'elevenlabs' },
  { id: 'pNInz6obpgDQGcFmaJgB', name: 'Adam', languageCode: 'en-US', providerId: 'elevenlabs' },
  { id: 'EXAVITQu4vr4xnSDxMaL', name: 'Sarah', languageCode: 'en-US', providerId: 'elevenlabs' },
  { id: 'onwK4e9ZLuTAKqWW03F9', name: 'Domi', languageCode: 'en-US', providerId: 'elevenlabs' },
  { id: 'jBpfuIE2acCO8z3wKNLl', name: 'Gigi', languageCode: 'en-US', providerId: 'elevenlabs' },
];

export interface ElevenLabsOptions {
  apiKey?: string;
  modelId?: string;
  /** Try SSML on models that support a subset (prosody/break). */
  ssml?: boolean;
  stability?: number;
  similarityBoost?: number;
}

export class ElevenLabsProvider implements TTSProvider {
  readonly id = 'elevenlabs';
  readonly name = 'ElevenLabs';
  readonly supportsSSML: boolean;
  readonly supportsEmphasis = false;
  readonly needsCredentials = true;
  private apiKey: string | null;
  private modelId: string;
  private stability: number;
  private similarityBoost: number;

  constructor(opts: ElevenLabsOptions = {}) {
    this.apiKey = opts.apiKey ?? env('ELEVENLABS_API_KEY');
    this.supportsSSML = opts.ssml ?? false;
    this.modelId = opts.modelId ?? 'eleven_multilingual_v2';
    this.stability = opts.stability ?? 0.45;
    this.similarityBoost = opts.similarityBoost ?? 0.75;
  }

  isAvailable(): boolean {
    return Boolean(this.apiKey);
  }

  listVoices(): VoiceSpec[] {
    return PUBLIC_VOICES;
  }

  async synthesize(req: TTSSynthesisRequest): Promise<TTSSynthesisResult> {
    if (!this.apiKey) throw new Error('ElevenLabs not configured (ELEVENLABS_API_KEY)');
    const url = `https://api.elevenlabs.io/v1/text-to-speech/${encodeURIComponent(req.voice.id)}`;
    const body: Record<string, unknown> = {
      text: this.supportsSSML ? req.ssml : req.text,
      model_id: this.modelId,
      voice_settings: {
        stability: this.stability,
        similarity_boost: this.similarityBoost,
        style: 0.6,
        use_speaker_boost: true,
      },
    };
    const res = await fetch(url, {
      method: 'POST',
      headers: {
        'xi-api-key': this.apiKey,
        'Content-Type': 'application/json',
        Accept: 'audio/mpeg',
      },
      body: JSON.stringify(body),
    });
    if (!res.ok) {
      const detail = (await res.text()).slice(0, 400);
      throw new Error(`ElevenLabs error ${res.status}: ${detail}`);
    }
    const bytes = new Uint8Array(await res.arrayBuffer());
    return {
      audio: { bytes, contentType: 'audio/mpeg' },
      durationMs: 0,
      cost: {
        chars: req.text.length,
        usd: estimateCostUsd('elevenlabs', req.text.length),
        note: 'ElevenLabs ≈ $0.18/1k chars on Creator (credit-based) — verify current pricing.',
      },
      providerId: 'elevenlabs',
    };
  }
}
