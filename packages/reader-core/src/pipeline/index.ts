/**
 * Pipeline orchestration: Chapter.blocks -> AnnotatedChapter.
 *
 *  1. apply content filters (author's notes etc.)
 *  2. split blocks into sentences (block-aware: paragraph breaks become
 *     longer pauses)
 *  3. classify sentence types + dialogue
 *  4. run the tone analyzer (heuristic by default; LLM swappable)
 *  5. compute prosody per sentence
 */

import type {
  AnnotatedChapter,
  AnnotatedSentence,
  Chapter,
  ContentBlock,
  EmotionTag,
  ReaderSettings,
  Sentence,
  ToneAnalyzer,
} from '../types.js';
import { annotateSentences, classifySentence, heuristicEmotion } from './annotate.js';
import { splitSentences } from './sentences.js';

/** Fallback analyzer used when the configured one declines (e.g. site
 *  signals forbid sending text off-device): pure local heuristics. */
export const heuristicToneAnalyzer: ToneAnalyzer = {
  id: 'heuristic',
  analyze: async (sentences: Sentence[]) => sentences.map((s) => heuristicEmotion(s.text)),
  needsUserOptInFor: () => false,
};

export function filterBlocks(blocks: ContentBlock[], settings: ReaderSettings): ContentBlock[] {
  return blocks.filter((b) => {
    if (b.kind === 'authorNote') return settings.filters.includeAuthorNotes;
    return true;
  });
}

const SPEAKER_VERBS = '(?:said|asked|replied|answered|whispered|shouted|yelled|muttered|called|insisted|wondered|exclaimed|continued|added|cried|snapped|growled|murmured|breathed)';
const SPEAKER_NAME = "([A-Z][A-Za-z'’-]*(?:\\s+[A-Z][A-Za-z'’-]*){0,2})";

/**
 * Best-effort local attribution. It deliberately only accepts capitalized
 * names next to a dialogue verb; uncertain text gets a deterministic paragraph
 * stable attribution instead of changing voices between sentences.
 */
export function inferSpeakerId(text: string, dialogue: boolean, fallback: string | null = null): string | null {
  if (!dialogue) return null;
  const patterns = [
    new RegExp(`${SPEAKER_VERBS}\\s+(?:the\\s+)?${SPEAKER_NAME}\\b`),
    new RegExp(`${SPEAKER_NAME}\\s+${SPEAKER_VERBS}\\b`),
  ];
  for (const pattern of patterns) {
    const match = pattern.exec(text);
    if (match?.[1]) {
      return match[1].trim().toLocaleLowerCase().replace(/\\s+/g, '-');
    }
  }
  return fallback;
}

/** Exported helper used by hosts that want to show/confirm detected speakers. */
export function normalizeSpeakerId(value: string): string {
  return value.trim().toLocaleLowerCase().replace(/\s+/g, '-');
}

function assignSpeakerIds(sentences: Sentence[]): Sentence[] {
  let activeSpeaker: string | null = null;
  return sentences.map((sentence) => {
    // Keep the last explicitly recognized speaker across paragraph boundaries.
    // This is intentionally conservative about changing identity: a speaker
    // stays assigned until another explicit dialogue tag names someone else.
    if (!sentence.dialogue) return { ...sentence, speakerId: null };
    const explicit = inferSpeakerId(sentence.text, true);
    if (explicit) activeSpeaker = explicit;
    return {
      ...sentence,
      // Once a speaker is recognized, subsequent unattributed dialogue keeps
      // that identity until another explicit speaker tag is found. This makes
      // the character-to-voice assignment persistent instead of random.
      speakerId: explicit || activeSpeaker || null,
    };
  });
}

function assignBlockSpeakerHints(sentences: Sentence[], blocks: ContentBlock[]): Sentence[] {
  return sentences.map((sentence) => {
    if (!sentence.dialogue || sentence.speakerId) return sentence;
    const blockText = blocks[sentence.blockIndex]?.text ?? '';
    const attributed = inferSpeakerId(blockText, true);
    return attributed ? { ...sentence, speakerId: attributed } : sentence;
  });
}

export interface ProcessOptions {
  settings: ReaderSettings;
  toneAnalyzer?: ToneAnalyzer;
  /** Skip the tone analyzer entirely (pure local). */
  skipToneAnalysis?: boolean;
}

export async function processChapter(
  chapter: Chapter,
  opts: ProcessOptions
): Promise<AnnotatedChapter> {
  const settings = opts.settings;
  const blocks = filterBlocks(chapter.blocks, settings);

  const sentences: Sentence[] = [];
  let idx = 0;
  blocks.forEach((b, blockIndex) => {
    if (b.kind === 'sceneBreak') return; // pauses, not speech
    const { sentences: parts, dialogue } = splitSentences(b.text);
    for (let i = 0; i < parts.length; i++) {
      const text = parts[i]!;
      sentences.push({
        index: idx++,
        blockIndex,
        text,
        kind: classifySentence(text),
        dialogue: dialogue[i]!,
        emphasis: b.emphasis,
        emotion: null,
      });
    }
  });

  let emotions: (EmotionTag | null)[] = sentences.map(() => null);
  if (!opts.skipToneAnalysis) {
    const analyzer = opts.toneAnalyzer ?? heuristicToneAnalyzer;
    try {
      emotions = await analyzer.analyze(sentences);
      if (emotions.length !== sentences.length) {
        emotions = sentences.map(() => null);
      }
    } catch (err) {
      emotions = sentences.map(() => null);
    }
  }

  const attributed = assignBlockSpeakerHints(assignSpeakerIds(sentences), blocks);
  const annotated: AnnotatedSentence[] = annotateSentences(attributed, settings, emotions);
  return { ...chapter, blocks, sentences: annotated };
}

export { annotateSentences, classifySentence, computeProsody, heuristicEmotion } from './annotate.js';
export type { ProsodyState } from './annotate.js';
export { splitSentences } from './sentences.js';
export { buildSentenceSSML, buildSpeakDocument, escapeXml } from './ssml.js';
export { extractContentBlocks, decodeEntities, classifyAuthorNotes, isSceneBreakText, normalizeWhitespace } from './extract.js';
