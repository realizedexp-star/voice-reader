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
const NON_SPEAKER_NAMES = new Set([
  'i', 'me', 'my', 'mine', 'we', 'us', 'our', 'ours', 'you', 'your', 'yours',
  'he', 'him', 'his', 'she', 'her', 'hers', 'they', 'them', 'their', 'theirs',
  'it', 'its', 'someone', 'somebody', 'everyone', 'everybody', 'nobody', 'no-one',
  'the-man', 'the-woman', 'the-boy', 'the-girl', 'the-voice',
]);

/**
 * Words that open sentences far more often than they name a character. Without
 * this list, "The system said…" or "Winter said…" were read as a character
 * called "The system", and that invented speaker took over the voice of the
 * next paragraph's dialogue.
 */
const NON_NAME_STARTERS = new Set([
  'the', 'a', 'an', 'this', 'that', 'these', 'those', 'there', 'here', 'it',
  'he', 'she', 'they', 'we', 'you', 'i', 'but', 'and', 'so', 'then', 'now',
  'when', 'where', 'why', 'how', 'what', 'who', 'if', 'as', 'at', 'in', 'on',
  'for', 'with', 'not', 'no', 'yes', 'all', 'one', 'some', 'any', 'every',
  'just', 'even', 'still', 'only', 'maybe', 'perhaps', 'please', 'okay', 'oh',
  'well', 'hey', 'wait', 'look', 'come', 'let', 'do', 'did', 'was', 'were',
  'is', 'are', 'his', 'her', 'their', 'my', 'your', 'our', 'after', 'before',
  'once', 'again', 'soon', 'later', 'suddenly', 'finally', 'instead', 'outside',
  'like', 'remember', 'looked', 'turned', 'walked', 'ran', 'stood', 'sat', 'nodded',
]);

/** Contractions a speech-verb pattern can mistake for a name ("I'd said"). */
const CONTRACTIONS = new Set([
  "i'm", "i'd", "i've", "i'll", "we're", "we've", "we'd", "they're", "they've",
  "he's", "he'd", "she's", "she'd", "it's", "that's", "there's", "what's", "who's",
  "let's", "you're", "you've", "isn't", "wasn't", "don't", "can't",
]);

/**
 * Best-effort local attribution. It deliberately only accepts capitalized
 * names next to a dialogue verb; uncertain text gets a deterministic paragraph
 * stable attribution instead of changing voices between sentences.
 */
function explicitSpeakerMention(text: string): string | null | undefined {
  const patterns = [
    // “said George”, “asked George”, and “said George Smith”
    new RegExp(`${SPEAKER_VERBS}\\s+(?:the\\s+)?${SPEAKER_NAME}\\b`),
    // “George said” and “George asked”
    new RegExp(`${SPEAKER_NAME}\\s+${SPEAKER_VERBS}\\b`),
  ];
  for (const pattern of patterns) {
    const match = pattern.exec(text);
    if (!match?.[1]) continue;
    const candidate = normalizeSpeakerId(match[1]);
    // undefined means no attribution was found; null means an attribution
    // was found but it was a pronoun (“I said”, “me”, etc.). That distinction
    // prevents a first-person line from inheriting the previous character.
    if (!candidate) return null;
    if (NON_SPEAKER_NAMES.has(candidate)) return null;
    if (CONTRACTIONS.has(candidate)) return undefined;
    const [firstWord = ''] = candidate.split('-');
    // A single letter is never a name ("S said" came from a sentence break).
    if (firstWord.length < 2) return undefined;
    if (NON_NAME_STARTERS.has(firstWord)) return undefined;
    return candidate;
  }
  return undefined;
}

export function inferSpeakerId(text: string, dialogue: boolean, fallback: string | null = null): string | null {
  if (!dialogue) return null;
  const mentioned = explicitSpeakerMention(text);
  return mentioned === undefined || mentioned === null ? (mentioned === null ? null : fallback) : mentioned;
}

/** Exported helper used by hosts that want to show/confirm detected speakers. */
export function normalizeSpeakerId(value: string): string {
  return value
    .trim()
    .replace(/[’']/g, "'")
    // George and George's are the same character reference, while George and
    // Georges remain different exact names rather than being fuzzy-merged.
    .replace(/'s$/i, '')
    .replace(/[^A-Za-z0-9' -]+/g, ' ')
    .replace(/\s+/g, '-')
    .toLocaleLowerCase();
}

/**
 * Attribute dialogue to speakers, scoped to the paragraph it is printed in.
 *
 * A speaker never survives into another paragraph: carrying one across the
 * whole chapter (or, for an imported PDF, across the whole book) is what gave
 * one character's voice to somebody else's line. Inside a paragraph an
 * unattributed line continues the speaker already established there, and a
 * narration paragraph that names somebody can hand that name to the dialogue
 * of the paragraph directly after it, which is how printed fiction tags a
 * speaker ("Ari looked at her." / "Fine," she said.).
 */
function assignSpeakerIds(sentences: Sentence[]): Sentence[] {
  const result: Sentence[] = sentences.map((sentence) => ({ ...sentence, speakerId: null }));
  let pending: { id: string; blockIndex: number } | null = null;
  let previousBlockIndex: number | null = null;
  let start = 0;
  while (start < sentences.length) {
    const blockIndex = sentences[start]!.blockIndex;
    let end = start;
    while (end < sentences.length && sentences[end]!.blockIndex === blockIndex) end++;
    const run = sentences.slice(start, end);
    // undefined = nobody named this line, null = tagged with a pronoun.
    const resolved = run.map((sentence) => explicitSpeakerMention(sentence.text));

    // A quote can be tagged by the narration that follows it ("No," Bram said.).
    // The splitter keeps that narration as its own line, so look one line ahead.
    run.forEach((sentence, index) => {
      if (!sentence.dialogue || resolved[index] !== undefined) return;
      const next = run[index + 1];
      if (!next || next.dialogue) return;
      const mentioned = explicitSpeakerMention(next.text);
      if (mentioned) resolved[index] = mentioned;
    });

    const nearbySpeaker = (from: number, step: 1 | -1): string | null => {
      for (let index = from; index >= 0 && index < run.length; index += step) {
        if (!run[index]!.dialogue) continue;
        const value = resolved[index];
        if (value !== undefined) return value;
      }
      return null;
    };

    // Untagged dialogue continues the speaker of this paragraph only.
    run.forEach((sentence, index) => {
      if (!sentence.dialogue || resolved[index] !== undefined) return;
      resolved[index] = nearbySpeaker(index - 1, -1) ?? nearbySpeaker(index + 1, 1);
    });
    run.forEach((sentence, index) => {
      if (!sentence.dialogue || resolved[index]) return;
      resolved[index] = pending && pending.blockIndex === previousBlockIndex ? pending.id : null;
    });

    run.forEach((sentence, index) => {
      result[start + index] = { ...sentence, speakerId: sentence.dialogue ? resolved[index] ?? null : null };
    });

    // A narration paragraph naming somebody introduces the speaker of the very
    // next paragraph ("Ari said nothing." / "Are you coming?"). A paragraph
    // that also contains dialogue tags only speaks for itself.
    const hasDialogue = run.some((sentence) => sentence.dialogue);
    const narratorMention = hasDialogue
      ? undefined
      : [...run]
        .reverse()
        .map((sentence) => explicitSpeakerMention(sentence.text))
        .find((value) => value !== undefined);
    pending = narratorMention ? { id: narratorMention, blockIndex } : null;

    previousBlockIndex = blockIndex;
    start = end;
  }
  return result;
}

/** Give blocks printed as a separate voice (a PDF's system font) that voice. */
function applyBlockVoiceHints(sentences: Sentence[], blocks: ContentBlock[]): Sentence[] {
  return sentences.map((sentence) => {
    const hint = blocks[sentence.blockIndex]?.voiceHint;
    return hint ? { ...sentence, speakerId: hint } : sentence;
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

  const attributed = applyBlockVoiceHints(assignSpeakerIds(sentences), blocks);
  const annotated: AnnotatedSentence[] = annotateSentences(attributed, settings, emotions);
  return { ...chapter, blocks, sentences: annotated };
}

export { annotateSentences, classifySentence, computeProsody, heuristicEmotion } from './annotate.js';
export type { ProsodyState } from './annotate.js';
export { splitSentences } from './sentences.js';
export { buildSentenceSSML, buildSpeakDocument, escapeXml } from './ssml.js';
export { extractContentBlocks, decodeEntities, classifyAuthorNotes, isSceneBreakText, normalizeWhitespace } from './extract.js';
