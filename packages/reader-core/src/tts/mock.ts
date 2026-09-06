/**
 * Mock TTS provider — no network, no keys. Synthesizes a short WAV whose
 * pitch, rate, volume, and contour are driven by the sentence's prosody, so
 * the whole fetch -> annotate -> SSML -> audio pipeline is demonstrable and
 * testable offline. Not a real voice; it exists to prove the pipeline and to
 * let the UI work without cloud credentials. "browser-speech" is the
 * real-voice demo option in the web player.
 */

import type {
  AnnotatedSentence,
  TTSProvider,
  TTSSynthesisRequest,
  TTSSynthesisResult,
  VoiceSpec,
} from '../types.js';
import { estimateCostUsd } from './cost.js';

const SAMPLE_RATE = 16000;

const MOCK_VOICES: VoiceSpec[] = [
  { id: 'mock-tone', name: 'Mock tone (offline)', languageCode: 'en-US', providerId: 'mock' },
  { id: 'mock-bass', name: 'Mock tone, low', languageCode: 'en-US', providerId: 'mock' },
  { id: 'mock-high', name: 'Mock tone, high', languageCode: 'en-US', providerId: 'mock' },
];

function voiceBaseFreq(id: string): number {
  switch (id) {
    case 'mock-bass':
      return 110;
    case 'mock-high':
      return 210;
    default:
      return 160;
  }
}

/** Deterministic pseudo-random so identical sentences sound identical. */
function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export interface MockSentenceParams {
  text: string;
  pitch: number; // semitones
  rate: number; // multiplier
  volume: number; // 0..100
  kind: string;
  emphasis: boolean;
  emotion: string | null;
  dialogue: boolean;
  voiceId?: string;
}

export function synthesizeMockWav(params: MockSentenceParams): Uint8Array {
  const { text } = params;
  const wordCount = Math.max(1, text.split(/\s+/).length);
  const baseFreq = voiceBaseFreq(params.voiceId || 'mock-tone');
  const freq = baseFreq * Math.pow(2, params.pitch / 12);
  const durSec = Math.min(14, Math.max(0.55, (wordCount * 0.26) / params.rate));
  const n = Math.floor(durSec * SAMPLE_RATE);
  const samples = new Float32Array(n);
  const rng = mulberry32(hashCode(text) ^ 0x9e3779b9);
  const amp = 0.32 * Math.min(1, params.volume / 100);

  const attack = Math.floor(SAMPLE_RATE * 0.035);
  const release = Math.floor(SAMPLE_RATE * 0.12);

  for (let i = 0; i < n; i++) {
    const t = i / SAMPLE_RATE;
    const progress = i / n;

    let f = freq;
    // contour by sentence kind
    if (params.kind === 'question') {
      // rising terminal — glide up over the last third
      if (progress > 0.6) f *= 1 + 0.22 * ((progress - 0.6) / 0.4);
    } else if (params.kind === 'exclamation') {
      f *= 1 + 0.08 * progress;
    } else if (params.kind === 'trailing') {
      f *= 1 - 0.25 * Math.max(0, progress - 0.35) / 0.65;
    }
    // emphasis vibrato
    if (params.emphasis) f *= 1 + 0.025 * Math.sin(2 * Math.PI * 5.5 * t);
    if (params.emotion === 'sad') f *= 1 - 0.04 * progress;
    if (params.emotion === 'whisper') f *= 1.4;

    // harmonics with gentle decay
    const env = envelope(i, attack, release, n);
    let s: number;
    if (params.emotion === 'whisper') {
      s = (rng() * 2 - 1) * env * 0.4;
    } else {
      const h1 = Math.sin(2 * Math.PI * f * t);
      const h2 = 0.35 * Math.sin(2 * Math.PI * f * 2 * t);
      const h3 = 0.12 * Math.sin(2 * Math.PI * f * 3 * t);
      s = (h1 + h2 + h3) * env;
      // soft amplitude modulation for a more "voiced" feel
      s *= 0.85 + 0.15 * Math.sin(2 * Math.PI * 4.2 * t + 0.7);
    }
    samples[i] = s * amp;
  }
  return wavFromSamples(samples, SAMPLE_RATE);
}

function envelope(i: number, attack: number, release: number, n: number): number {
  if (i < attack) return i / attack;
  if (i > n - release) return Math.max(0, (n - i) / release);
  return 1;
}

function hashCode(s: string): number {
  let h = 0;
  for (let i = 0; i < s.length; i++) h = (Math.imul(31, h) + s.charCodeAt(i)) | 0;
  return h;
}

function wavFromSamples(samples: Float32Array, sampleRate: number): Uint8Array {
  const dataSize = samples.length * 2;
  const buf = new ArrayBuffer(44 + dataSize);
  const view = new DataView(buf);
  const writeStr = (offset: number, s: string) => {
    for (let i = 0; i < s.length; i++) view.setUint8(offset + i, s.charCodeAt(i));
  };
  writeStr(0, 'RIFF');
  view.setUint32(4, 36 + dataSize, true);
  writeStr(8, 'WAVE');
  writeStr(12, 'fmt ');
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true); // PCM
  view.setUint16(22, 1, true); // mono
  view.setUint32(24, sampleRate, true);
  view.setUint32(28, sampleRate * 2, true);
  view.setUint16(32, 2, true);
  view.setUint16(34, 16, true);
  writeStr(36, 'data');
  view.setUint32(40, dataSize, true);
  for (let i = 0; i < samples.length; i++) {
    const v = Math.max(-1, Math.min(1, samples[i]!));
    view.setInt16(44 + i * 2, Math.round(v * 32767), true);
  }
  return new Uint8Array(buf);
}

/** Parse the per-sentence params out of a request (mock consumes the
 *  annotation directly rather than SSML). */
export function paramsFromRequest(req: TTSSynthesisRequest): MockSentenceParams {
  const opts = (req.options ?? {}) as {
    prosody?: { pitch: number; rate: number; volume: number };
    kind?: string;
    emphasis?: boolean;
    emotion?: string | null;
    dialogue?: boolean;
  };
  const p = opts.prosody ?? { pitch: 0, rate: 1, volume: 100 };
  return {
    text: req.text,
    pitch: p.pitch,
    rate: p.rate,
    volume: p.volume,
    kind: opts.kind ?? 'statement',
    emphasis: opts.emphasis ?? false,
    emotion: opts.emotion ?? null,
    dialogue: opts.dialogue ?? false,
    voiceId: req.voice.id,
  };
}

export class MockTTSProvider implements TTSProvider {
  readonly id = 'mock';
  readonly name = 'Mock tone synth (offline)';
  readonly supportsSSML = false;
  readonly supportsEmphasis = false;
  readonly needsCredentials = false;

  isAvailable(): boolean {
    return true;
  }

  listVoices(): VoiceSpec[] {
    return MOCK_VOICES;
  }

  async synthesize(req: TTSSynthesisRequest): Promise<TTSSynthesisResult> {
    const params = paramsFromRequest(req);
    const audio = synthesizeMockWav(params);
    return {
      audio: { bytes: audio, contentType: 'audio/wav' },
      durationMs: Math.round((audio.length / 2 / SAMPLE_RATE) * 1000),
      cost: {
        chars: req.text.length,
        usd: estimateCostUsd('mock', req.text.length),
        note: 'No cost (offline synth).',
      },
      providerId: 'mock',
    };
  }
}

/** Shared helper so other code can synthesize one annotated sentence. */
export function mockParamsFor(s: AnnotatedSentence): MockSentenceParams {
  return {
    text: s.text,
    pitch: s.prosody.pitch,
    rate: s.prosody.rate,
    volume: s.prosody.volume,
    kind: s.kind,
    emphasis: s.emphasis,
    emotion: s.emotion,
    dialogue: s.dialogue,
  };
}
