/**
 * Fish Audio provider.
 *
 * REST: POST https://api.fish.audio/v1/tts
 *  - header Authorization: Bearer {key}
 *  - header model: {model}   <- the model is a REQUEST HEADER, not a body field
 *  - body: { text, reference_id, format, mp3_bitrate }
 *  - response: raw audio bytes (not JSON with base64/URL)
 *
 * Fish Audio does not document SSML support, so clean text is sent here and the
 * annotator's prosody is applied by the providers that do understand SSML.
 * The voice id is passed as `reference_id`; Fish Audio model ids therefore
 * double as voice ids.
 *
 * Voices: a small set of public English narration voices plus anything listed
 * in FISH_AUDIO_VOICES (semicolon- or newline-separated `modelId=Name` pairs),
 * which is how you add the voices cloned in your own Fish Audio account.
 *
 * Credentials: FISH_AUDIO_API_KEY env var.
 * Model: FISH_AUDIO_MODEL (default `s2.1-pro`; use `s2.1-pro-free` for the
 *        free tier, `s2-pro` for the previous generation).
 *
 * Billing: Fish Audio charges per million *UTF-8 bytes* of input text rather
 * than per character, so the cost estimate below is byte-based.
 */

import type {
  TTSProvider,
  TTSSynthesisRequest,
  TTSSynthesisResult,
  VoiceSpec,
} from '../types.js';
import { env } from '../env.js';
import { estimateCostUsdForBytes, utf8ByteLength } from './cost.js';

/** Public English narration voices, verified against GET /model. */
const PUBLIC_VOICES: VoiceSpec[] = [
  {
    id: '8ec9973300874562962bbcb300f82213',
    name: 'Guyzo (narration, deep)',
    languageCode: 'en-US',
    providerId: 'fish',
  },
  {
    id: '933563129e564b19a115bedd57b7406a',
    name: 'Sarah (narration, soft)',
    languageCode: 'en-US',
    providerId: 'fish',
  },
  {
    id: 'bf322df2096a46f18c579d0baa36f41d',
    name: 'Adrian (narration, measured)',
    languageCode: 'en-US',
    providerId: 'fish',
  },
  {
    id: 'b347db033a6549378b48d00acb0d06cd',
    name: 'Selene (narration, calm)',
    languageCode: 'en-GB',
    providerId: 'fish',
  },
  {
    id: '536d3a5e000945adb7038665781a4aca',
    name: 'Ethan (narration, clear)',
    languageCode: 'en-US',
    providerId: 'fish',
  },
];

/**
 * Parse FISH_AUDIO_VOICES into voice specs. Entries are separated by `;` or
 * newlines, and each is either `modelId` or `modelId=Display Name`. Commas are
 * treated as part of a name so titles like "Selene, calm" survive intact.
 */
export function parseVoiceList(raw: string | null): VoiceSpec[] {
  if (!raw) return [];
  const out: VoiceSpec[] = [];
  for (const entry of raw.split(/[;\r\n]+/)) {
    const trimmed = entry.trim();
    if (!trimmed) continue;
    const eq = trimmed.indexOf('=');
    const id = (eq === -1 ? trimmed : trimmed.slice(0, eq)).trim();
    if (!id) continue;
    const name = (eq === -1 ? trimmed : trimmed.slice(eq + 1)).trim() || id;
    out.push({ id, name, languageCode: 'en-US', providerId: 'fish' });
  }
  return out;
}

export interface FishAudioOptions {
  apiKey?: string;
  /** Fish Audio model, sent as the `model` request header. */
  model?: string;
  /** Extra `modelId=Name` voice entries; defaults to FISH_AUDIO_VOICES. */
  voices?: string;
}

export class FishAudioProvider implements TTSProvider {
  readonly id = 'fish';
  readonly name = 'Fish Audio';
  readonly supportsSSML = false;
  readonly supportsEmphasis = false;
  readonly needsCredentials = true;
  private apiKey: string | null;
  private model: string;
  private customVoices: VoiceSpec[];

  constructor(opts: FishAudioOptions = {}) {
    this.apiKey = opts.apiKey ?? env('FISH_AUDIO_API_KEY');
    this.model = opts.model ?? env('FISH_AUDIO_MODEL') ?? 's2.1-pro';
    this.customVoices = parseVoiceList(opts.voices ?? env('FISH_AUDIO_VOICES'));
  }

  isAvailable(): boolean {
    return Boolean(this.apiKey);
  }

  listVoices(): VoiceSpec[] {
    const seen = new Set<string>();
    const out: VoiceSpec[] = [];
    for (const voice of [...this.customVoices, ...PUBLIC_VOICES]) {
      if (seen.has(voice.id)) continue;
      seen.add(voice.id);
      out.push(voice);
    }
    return out;
  }

  async synthesize(req: TTSSynthesisRequest): Promise<TTSSynthesisResult> {
    if (!this.apiKey) throw new Error('Fish Audio not configured (FISH_AUDIO_API_KEY)');
    const res = await fetch('https://api.fish.audio/v1/tts', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${this.apiKey}`,
        'Content-Type': 'application/json',
        Accept: 'audio/mpeg',
        model: this.model,
      },
      body: JSON.stringify({
        text: req.text,
        reference_id: req.voice.id,
        format: 'mp3',
        mp3_bitrate: 128,
      }),
    });
    if (!res.ok) {
      const detail = await errorDetail(res);
      throw new Error(`Fish Audio error ${res.status}: ${detail}`);
    }
    const bytes = new Uint8Array(await res.arrayBuffer());
    if (bytes.length === 0) throw new Error('Fish Audio returned empty audio');
    const byteLength = utf8ByteLength(req.text);
    return {
      audio: { bytes, contentType: 'audio/mpeg' },
      durationMs: 0,
      cost: {
        chars: req.text.length,
        usd: estimateCostUsdForBytes('fish', byteLength),
        note: `Fish Audio ≈ $15/1M UTF-8 bytes on ${this.model} — verify current pricing.`,
      },
      providerId: 'fish',
    };
  }
}

/** Prefer a JSON error's message; fall back to the raw body. */
async function errorDetail(res: Response): Promise<string> {
  const raw = (await res.text()).slice(0, 400);
  try {
    const parsed = JSON.parse(raw) as { message?: unknown; error?: unknown; detail?: unknown };
    for (const candidate of [parsed.message, parsed.error, parsed.detail]) {
      if (typeof candidate === 'string' && candidate.trim()) return candidate.trim();
    }
  } catch {
    // Not JSON — the raw body is the most useful thing we have.
  }
  return raw;
}
