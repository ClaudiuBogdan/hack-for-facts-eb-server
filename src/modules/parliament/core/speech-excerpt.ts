import { actTextRanges, replaceRanges } from '@/common/privacy/act-text.js';

import { MARK_END, MARK_START } from './speech-search-query.js';

/** The index's rule, character for character: the index hashes and searches the text after it. */
export const blankSpeechText = (text: string): string =>
  text.replace(/(?<!\p{Nd})\p{Nd}{13}(?!\p{Nd})/gu, '#############');

export interface SpeechExcerpt {
  readonly text: string;
  readonly matches: readonly { start: number; end: number }[];
}

/** Above the size asked of the engine, with room for its word boundaries. */
const EXCERPT_MAX = 1_000;

/** True when a cut at `at` would split a run of digits. */
const splitsDigits = (text: string, at: number): boolean =>
  /\p{Nd}$/u.test(text.slice(Math.max(at - 2, 0), at)) && /^\p{Nd}/u.test(text.slice(at, at + 2));

/**
 * The engine's fragment only finds the place: the excerpt is cut from the table's own text,
 * blanked as a whole first, and never inside a number. An identity card is replaced in the whole
 * text too, at the same length: the words that name it can stand outside the excerpt. Null when the
 * place is not found.
 */
export const speechExcerpt = (text: string, fragment: string): SpeechExcerpt | null => {
  const matches: { start: number; end: number }[] = [];
  let plain = '';
  let start: number | undefined;
  for (const char of fragment) {
    if (char === MARK_START) {
      if (start !== undefined) return null;
      start = plain.length;
    } else if (char === MARK_END) {
      if (start === undefined || start === plain.length) return null;
      matches.push({ start, end: plain.length });
      start = undefined;
    } else plain += char;
  }
  if (start !== undefined || matches.length === 0 || plain.length > EXCERPT_MAX) return null;
  const blanked = blankSpeechText(text);
  const from = blanked.indexOf(plain);
  const to = from + plain.length;
  if (from < 0 || splitsDigits(blanked, from) || splitsDigits(blanked, to)) return null;
  const served = replaceRanges(blanked, actTextRanges(blanked, { cardsOnly: true }));
  return { text: served.slice(from, to), matches };
};
