/**
 * The expressive-annotation pass: takes plain sentences and decides HOW they
 * should sound. This is the layer that turns "flat TTS" into something that
 * reads like fiction:
 *
 *  - sentence-type detection (question / exclamation / trailing / statement)
 *    -> pitch contour & rate adjustments
 *  - dialogue detection (quotation marks) -> a consistent dialogue tint;
 *    identified speakers are assigned by the player and never randomly swapped
 *  - punctuation-aware pausing (em-dashes, paragraph/scene breaks)
 *  - emphasis from italicized/bold HTML -> louder, slower, brighter
 *  - emotional tone tagging (heuristic now; LLM-swappable via ToneAnalyzer)
 *    -> additional prosody deltas
 *
 * All outputs are in SSML-friendly units (semitones, rate multiplier, 0-100
 * volume, milliseconds) so the SSML builder needs no knowledge of prose.
 */

import type {
  AnnotatedSentence,
  EmotionTag,
  Prosody,
  ReaderSettings,
  Sentence,
  SentenceKind,
} from '../types.js';

export interface ProsodyState {
  /** Kept for host compatibility; no random alternation is used. */
  dialogueToggle: boolean;
}

export function classifySentence(text: string): SentenceKind {
  const t = text.trim();
  const end = t[t.length - 1] ?? '';
  if (end === '?') return 'question';
  if (end === '!') return 'exclamation';
  if (end === '\u2026' || t.endsWith('...')) return 'trailing';
  return 'statement';
}

// ---------------------------------------------------------------------------
// Emotional tone tagging (heuristic). The interface lives in types.ts so a
// later LLM-backed implementation can be swapped in without touching the rest
// of the pipeline.
// ---------------------------------------------------------------------------

const EMOTION_LEXICON: Record<Exclude<EmotionTag, 'neutral'>, RegExp> = {
  tense: /(shiver|trembl|heart\s*pound|sweat|dread|fear|scared|frighten|panic|anxious|nervous|clench|bated\s*breath|cold\s*sweat|stomach\s*drop|gulp)/i,
  sad: /(tear|weep|grief|grieve|mourn|lonely|heartbreak|despair|hopeless|sorrow|sob|aching|regret|bittersweet)/i,
  triumphant: /(victory|triumph|finally|at\s*last|prevail|conquer|emerged\s*victorious|cheer|celebrat|glorious)/i,
  joyful: /(laugh|giggl|smil|grin|happy|delight|glee|beam(ed)?|warmth|brighten|excit|love|adore|giddy)/i,
  angry: /(fur(y|ious)|rage|angry|snarl|growl|hiss(ed)?|seeth|fume|irate|furious|slam(med)?|stormed|scowl)/i,
  sarcastic: /(oh,?\s*(great|wonderful|lovely|just\s*what)|as\s*if|sure,?\s*(thing|why\s*not)|really\?\s*no,?\s*really|how\s*(fun|nice)|delightful)/i,
  whisper: /(whisper|murmur|mutter(ed)?|softly|hushed|breathed?\s*out|said\s*under\s*(her|his|their)\s*breath)/i,
  urgent: /(hurry|quick!|now!|run!|immediately|right\s*now|no\s*time|hastily|rushed|dash(ed)?|sprint(ed)?|emergency)/i,
};

export function heuristicEmotion(text: string): EmotionTag | null {
  const t = text.toLowerCase();
  for (const [tag, re] of Object.entries(EMOTION_LEXICON)) {
    if (re.test(t)) return tag as Exclude<EmotionTag, 'neutral'>;
  }
  return null;
}

// ---------------------------------------------------------------------------
// Prosody computation
// ---------------------------------------------------------------------------

interface EmotionProsody {
  pitch: number;
  rate: number;
  volume: number;
}

const EMOTION_PRODOSY: Record<EmotionTag, EmotionProsody> = {
  neutral: { pitch: 0, rate: 0, volume: 0 },
  tense: { pitch: 1.2, rate: -0.06, volume: -2 },
  sad: { pitch: -1.8, rate: -0.1, volume: -6 },
  triumphant: { pitch: 2.5, rate: 0.06, volume: 4 },
  joyful: { pitch: 2.0, rate: 0.05, volume: 2 },
  angry: { pitch: 1.0, rate: 0.1, volume: 8 },
  sarcastic: { pitch: -1.5, rate: -0.08, volume: -2 },
  whisper: { pitch: -2.0, rate: -0.12, volume: -18 },
  urgent: { pitch: 2.0, rate: 0.14, volume: 6 },
};

const KIND_BASE: Record<SentenceKind, { pitch: number; rate: number; volume: number }> = {
  statement: { pitch: 0, rate: 0, volume: 0 },
  question: { pitch: 1.6, rate: -0.02, volume: 0 },
  exclamation: { pitch: 3.2, rate: 0.05, volume: 7 },
  trailing: { pitch: -1.6, rate: -0.12, volume: -8 },
};

export interface AnnotateOptions {
  settings: ReaderSettings;
  state?: ProsodyState;
}

/** Compute prosody for one sentence. Pure given the (mutable) dialogue state. */
export function computeProsody(s: Sentence, settings: ReaderSettings, state: ProsodyState): Prosody {
  const e = 0.4 + 0.6 * settings.expressiveness; // expressiveness scalar
  const adaptive = settings.adaptiveReading ? Math.min(1, Math.max(0, settings.adaptiveIntensity)) : 0;
  const kind = KIND_BASE[s.kind];

  // Kind-level contrast scales with expressiveness: at 0 the reader is flat,
  // at 1 questions/exclamations/trailing get full contour.
  let pitch = kind.pitch * e;
  let rate = kind.rate * (0.3 + 0.7 * e);
  let volume = kind.volume * e;

  // Dialogue gets a stable tint. Identified speakers keep a deterministic
  // per-speaker contour; unattributed dialogue uses one fixed tint so it never
  // appears to jump between random character voices.
  if (settings.dialogueVoicing && s.dialogue) {
    const shift = s.speakerId ? stableSpeakerShift(s.speakerId, settings.dialogueShift) : settings.dialogueShift;
    pitch += shift * e;
  }

  // Emphasis (italic/bold) — louder, slightly brighter, a touch slower.
  if (settings.emphasisOn && s.emphasis) {
    pitch += 0.8 * e;
    volume += 6 * e;
    rate -= 0.02;
  }

  // Emotional tone.
  if (s.emotion && s.emotion !== 'neutral') {
    const emo = EMOTION_PRODOSY[s.emotion];
    pitch += emo.pitch * e;
    rate += emo.rate * (0.3 + 0.7 * e);
    volume += emo.volume * e;
  }

  // Punctuation-aware micro-adjustments.
  const hasDash = /—|–/.test(s.text);
  const hasComma = /,/.test(s.text);
  if (hasDash) rate -= 0.02;

  // Pauses.
  let pauseAfter = 160;
  if (s.kind === 'question' || s.kind === 'exclamation') pauseAfter = 210;
  if (s.dialogue) pauseAfter = 240;
  if (s.kind === 'trailing') pauseAfter = 340;
  if (hasComma) pauseAfter += 15;
  if (hasDash) pauseAfter += 25;

  // Adaptive reading adds a small, bounded performance adjustment based on
  // sentence shape. It remains predictable and never changes a character's voice.
  if (adaptive > 0) {
    const words = s.text.trim().split(/\s+/).filter(Boolean).length;
    if (words >= 24) rate -= 0.07 * adaptive;
    else if (words <= 6) rate += 0.035 * adaptive;
    if (s.dialogue) rate -= 0.015 * adaptive;
    if (s.kind === 'question' || s.kind === 'trailing') rate -= 0.02 * adaptive;
    if (s.kind === 'exclamation') rate += 0.025 * adaptive;
  }

  const rateFinal = Math.min(2, Math.max(0.5, (1 + rate) * settings.baseRate));

  return {
    pitch: clamp(pitch, -12, 12),
    rate: rateFinal,
    volume: clamp(100 + volume, 55, 130),
    pauseBeforeMs: 0,
    pauseAfterMs: pauseAfter,
  };
}

function stableSpeakerShift(speakerId: string, magnitude: number): number {
  let hash = 2166136261;
  for (let i = 0; i < speakerId.length; i++) {
    hash ^= speakerId.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  // Keep the configured magnitude while making the sign stable.
  return (hash >>> 0) % 2 === 0 ? magnitude : -magnitude;
}

function clamp(v: number, lo: number, hi: number): number {
  return Math.min(hi, Math.max(lo, v));
}

/** Annotate an array of (already split) sentences with prosody + emotion. */
export function annotateSentences(
  sentences: Sentence[],
  settings: ReaderSettings,
  emotions: (EmotionTag | null)[]
): AnnotatedSentence[] {
  const state: ProsodyState = { dialogueToggle: false };
  let lastBlock = -1;
  return sentences.map((s, i) => {
    if (s.blockIndex !== lastBlock) {
      lastBlock = s.blockIndex;
      state.dialogueToggle = false;
    }
    const prosody = computeProsody(s, settings, state);
    return { ...s, emotion: emotions[i] ?? null, prosody };
  });
}
