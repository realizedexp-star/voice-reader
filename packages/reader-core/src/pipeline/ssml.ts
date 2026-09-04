/**
 * SSML builder. Emits a <speak> document that encodes the annotation pass:
 * per-sentence <prosody> (pitch/rate/volume), <break> pauses, and
 * <emphasis> for italic/bold passages. Provider capabilities gate which tags
 * appear, so a provider that lacks <emphasis> still gets emphasis via prosody
 * (the annotator folds emphasis into volume/pitch already).
 */

import type { AnnotatedSentence, SSMLCapabilities, VoiceSpec } from '../types.js';

export function escapeXml(s: string): string {
  return s
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

function fmtPitch(semitones: number): string {
  const v = Math.round(semitones * 100) / 100;
  return `${v >= 0 ? '+' : ''}${v}%`;
}

function fmtRate(rate: number): string {
  const v = Math.round(rate * 100) / 100;
  return `${v}`;
}

function fmtVolume(volume: number): string {
  const v = Math.round((volume - 100) * 100) / 100;
  return v === 0 ? '0%' : `${v >= 0 ? '+' : ''}${v}%`;
}

export interface BuildContext {
  capabilities: SSMLCapabilities;
  /** Voice element name (Azure/Google style) or null for providers that set
   *  the voice via API parameters (ElevenLabs, PlayHT, mock). */
  voiceName: string | null;
  languageCode: string;
}

export function buildSentenceSSML(s: AnnotatedSentence, ctx: BuildContext): string {
  const p = s.prosody;
  const inner = ctx.capabilities.prosody
    ? `<prosody pitch="${fmtPitch(p.pitch)}" rate="${fmtRate(p.rate)}" volume="${fmtVolume(p.volume)}">${escapeXml(s.text)}</prosody>`
    : escapeXml(s.text);

  const emphasized = ctx.capabilities.emphasis && s.emphasis
    ? `<emphasis level="moderate">${inner}</emphasis>`
    : inner;

  const sTag = `<s>${emphasized}</s>`;
  const breakTag =
    ctx.capabilities.break && p.pauseAfterMs >= 120
      ? `<break time="${Math.round(p.pauseAfterMs)}ms"/>`
      : '';
  return `${sTag}${breakTag}`;
}

export function buildSpeakDocument(
  sentences: AnnotatedSentence[],
  voice: VoiceSpec,
  ctx: BuildContext
): string {
  const body = sentences.map((s) => buildSentenceSSML(s, ctx)).join('\n');
  const voiceOpen =
    ctx.voiceName && ctx.capabilities.prosody
      ? `\n  <voice name="${escapeXml(ctx.voiceName)}">`
      : '';
  const voiceClose = voiceOpen ? '\n  </voice>' : '';
  return [
    `<speak version="1.0" xmlns="http://www.w3.org/2001/10/synthesis" xml:lang="${escapeXml(voice.languageCode)}">`,
    `${voiceOpen}`,
    ...sentences.map((s) => `  ${buildSentenceSSML(s, ctx)}`),
    `${voiceClose}`,
    `</speak>`,
  ].join('\n');
}

/** Default capabilities per provider id (overridable by the provider impl). */
export const DEFAULT_CAPABILITIES: Record<string, SSMLCapabilities> = {
  azure: { emphasis: true, break: true, prosody: true },
  google: { emphasis: true, break: true, prosody: true },
  elevenlabs: { emphasis: false, break: true, prosody: true },
  playht: { emphasis: true, break: true, prosody: true },
  mock: { emphasis: false, break: false, prosody: false },
};
