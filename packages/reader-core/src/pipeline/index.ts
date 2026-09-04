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

  const annotated: AnnotatedSentence[] = annotateSentences(sentences, settings, emotions);
  return { ...chapter, blocks, sentences: annotated };
}

export { annotateSentences, classifySentence, computeProsody, heuristicEmotion } from './annotate.js';
export type { ProsodyState } from './annotate.js';
export { splitSentences } from './sentences.js';
export { buildSentenceSSML, buildSpeakDocument, escapeXml } from './ssml.js';
export { extractContentBlocks, decodeEntities, classifyAuthorNotes, isSceneBreakText, normalizeWhitespace } from './extract.js';
