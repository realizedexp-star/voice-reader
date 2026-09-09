/**
 * Sentence splitter for prose.
 *
 * Splits on `.`, `!`, `?`, `...`/`…` while:
 *  - protecting common abbreviations (Mr. Dr. e.g. etc. — a known list plus
 *    a short-word heuristic),
 *  - not splitting inside decimal numbers (3.14) or ordinals ("Chapter 1."),
 *  - keeping closing quotes attached to the sentence they close,
 *  - detecting when a sentence is spoken dialogue (starts inside quotes —
 *    including sentences like "…"There's more than one?" that open mid-flow),
 *  - leaving em-dashes and commas inside the sentence (they become prosody
 *    features, not boundaries).
 */

const ABBREVIATIONS = new Set([
  'mr', 'mrs', 'ms', 'dr', 'prof', 'st', 'sr', 'jr', 'rev', 'gen', 'capt',
  'lt', 'sgt', 'col', 'maj', 'cmdr', 'adm', 'sen', 'rep', 'gov', 'pres',
  'hon', 'sir', 'madam', 'av', 'blvd', 'rd', 'mt', 'ft', 'dept', 'est',
  'min', 'max', 'vs', 'approx', 'assoc', 'misc', 'nr', 'oz', 'sq', 'tel',
  'univ', 'phd', 'md', 'esq', 'mme', 'mlle', 'corp', 'ltd', 'inc', 'co',
  'etc', 'e.g', 'eg', 'i.e', 'ie', 'al', 'jr', 'sr', 'no', 'nos',
]);

/** Abbreviations that only count when followed by a numeral ("No. 5", "vol. 3"). */
const NUMERAL_ONLY = new Set(['no', 'nos', 'vol', 'ch', 'pp', 'fig', 'p', 'num']);

const OPEN_QUOTES = new Set(['"', '\u201c', '\u00ab', '\u2018']);
const CLOSE_QUOTES = new Set(['"', '\u201d', '\u00bb', '\u2019']);

export interface SplitResult {
  sentences: string[];
  /** For each sentence: true when it begins inside dialogue quotation marks. */
  dialogue: boolean[];
}

/** Does this (trimmed) sentence begin with an opening quote, even through a
 *  leading ellipsis like `…"Yes."` or `"...Yes."`? */
function startsDialogueQuote(s: string): boolean {
  if (!s) return false;
  if (OPEN_QUOTES.has(s[0]!)) return true;
  let i = 0;
  while (i < s.length && /[.\u2026]/.test(s[i]!)) i++;
  return i < s.length && OPEN_QUOTES.has(s[i]!);
}

function isDialogueSentence(s: string): boolean {
  if (startsDialogueQuote(s)) return true;
  // Attribution-first dialogue such as `George said, "Wait."` does not start
  // with a quote, but it must still use the dialogue pipeline and George's
  // fixed voice. Require both quotation marks and a speech verb to avoid
  // treating quoted book titles as character dialogue.
  return /["\u201c\u201d\u00ab\u00bb]/.test(s)
    && /\b(?:said|asked|replied|answered|whispered|shouted|yelled|muttered|called|insisted|exclaimed|cried|snapped|growled|murmured)\b/i.test(s);
}

export function splitSentences(text: string): SplitResult {
  const sentences: string[] = [];
  const dialogueFlags: boolean[] = [];

  let start = 0;
  let i = 0;
  let inQuote = false;
  const n = text.length;

  const push = (end: number) => {
    const s = text.slice(start, end).trim();
    if (s) {
      sentences.push(s);
      dialogueFlags.push(isDialogueSentence(s));
    }
    start = end;
  };

  const inQuoteOpen = new Set(['"', '\u201c', '\u00ab']);
  const inQuoteClose = new Set(['"', '\u201d', '\u00bb']);

  while (i < n) {
    const ch = text[i]!;

    if (inQuoteOpen.has(ch)) inQuote = true;
    else if (inQuoteClose.has(ch) && inQuote) inQuote = false;

    if (ch === '.' || ch === '!' || ch === '?' || ch === '\u2026') {
      // consume runs like "?!", "...", "!!!", "…."
      let j = i;
      while (j < n && /[.!?\u2026]/.test(text[j]!)) j++;

      const isEllipsis = ch === '\u2026' || text.slice(i, i + 3) === '...';
      if (ch === '.') {
        // spaced ellipsis ". . ."
        if (j - i === 1 && text[i + 1] === ' ' && text[i + 2] === '.' && text[i + 3] === ' ') {
          let k = i + 3;
          while (k < n && text[k] === '.') k++;
          j = k;
        }
        const prevWord = wordBefore(text, i);
        if (isAbbreviation(text, i, prevWord)) {
          i = j;
          continue;
        }
        const before = text[i - 1] ?? '';
        if (/[0-9]/.test(before)) {
          const after = text[j] ?? '';
          if (/[0-9]/.test(after)) {
            i = j; // decimal "3.14"
            continue;
          }
          if (after === ' ' && /[a-z]/.test(text[j + 1] ?? '')) {
            i = j; // ordinal-ish "Chapter 1. begins" — avoid false split
            continue;
          }
        }
        // single-letter initials: "J. K. Rowling", "A. said" — treat as an
        // initial (non-boundary) when a letter follows; only a terminal
        // position ends the sentence.
        if (/^[A-Z]$/.test(before)) {
          const after = text[j] ?? '';
          if (/[a-zA-Z0-9]/.test(after) || (after === ' ' && /[a-zA-Z0-9]/.test(text[j + 1] ?? ''))) {
            i = j;
            continue;
          }
        }
      }

      // A terminator ends a sentence when followed by optional closing
      // quotes and then whitespace or end-of-text.
      let k = j;
      while (k < n && CLOSE_QUOTES.has(text[k]!)) k++;
      if (k === n || /\s/.test(text[k]!)) {
        // Inside an open quote, an ellipsis followed by lowercase is a pause
        // mid-dialogue ("It's… this is a big one."), not a boundary.
        if (
          isEllipsis &&
          inQuote &&
          k < n &&
          /[a-z]/.test(text[k + 1] ?? '')
        ) {
          i = j;
          continue;
        }
        push(k);
        i = k;
        while (i < n && /\s/.test(text[i]!)) i++;
        start = i;
        continue;
      }
      i = j;
      continue;
    }
    i++;
  }

  const tail = text.slice(start).trim();
  if (tail) {
    sentences.push(tail);
    dialogueFlags.push(startsDialogueQuote(tail));
  }
  return { sentences, dialogue: dialogueFlags };
}

function wordBefore(text: string, dotIndex: number): string {
  let i = dotIndex - 1;
  // scan back over word chars AND inner dots so "e.g." yields "e.g"
  while (i >= 0 && /[A-Za-z0-9.]/.test(text[i]!)) i--;
  const raw = text.slice(i + 1, dotIndex);
  return raw.replace(/\./g, '');
}

function isAbbreviation(text: string, dotIndex: number, prevWord: string): boolean {
  if (!prevWord) return false;
  const lower = prevWord.toLowerCase();
  if (ABBREVIATIONS.has(lower) || ABBREVIATIONS.has(lower.replace(/\./g, ''))) {
    if (NUMERAL_ONLY.has(lower)) {
      // "No. 5" / "vol. 3" — the numeral may follow after a space
      let k = dotIndex + 1;
      while (k < text.length && /\s/.test(text[k]!)) k++;
      return /[0-9]/.test(text[k] ?? '');
    }
    return true;
  }
  // short all-caps or no-vowel words: "Inc.", "vs.", "Corp.", "GmbH."
  if (prevWord.length <= 5 && prevWord === prevWord.toUpperCase() && prevWord.length > 1) return true;
  if (prevWord.length === 1 && /[A-Z]/.test(prevWord)) {
    const after = text[dotIndex + 1] ?? '';
    const after2 = text[dotIndex + 2] ?? '';
    return after === ' ' && /[a-z]/.test(after2);
  }
  return false;
}
