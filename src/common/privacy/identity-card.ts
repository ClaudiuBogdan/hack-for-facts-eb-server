/**
 * The number of an identity card in a text, with its series: "seria" or "serie", the series, exactly
 * six digits that touch each other.
 *
 * Only when the text says that it is a card: a card word stands before it (CI, BI, carte or act de
 * identitate, buletin), a holder ("legitimat cu", "identificat cu", "posesor al"), or the issuer
 * behind it ("eliberat de" and the police or a population register). The series of a contract, a
 * certificate or an invoice stays, and so does any other number after a card word.
 *
 * A text that arrives already cut (an excerpt, a summary) can have lost those words, or the end of
 * the number: near its two ends the form alone is enough.
 *
 * Pure: no I/O, no throws.
 */

interface Range {
  readonly start: number;
  readonly end: number;
}

const SERIA = /(?<![\p{L}\p{Nd}*])seri[ae](?!\p{L})/giu;

/**
 * Perhaps "seria" (1), perhaps the series (2) and "nr." (3), then the number. Any signs may stand
 * between the parts, a line break included: a table has them in neighbouring cells.
 */
const CARD =
  /(?<![\p{L}\p{Nd}*])(seri[ae](?!\p{L})[^\p{L}\p{Nd}*]*)?(?:(?!nr(?!\p{L}))(\p{L}{1,3})(?![\p{L}*])[^\p{L}\p{Nd}*]*)?((?:nr|num(?:ă|a\u0306?)r(?:ul)?)(?!\p{L})[^\p{L}\p{Nd}*]*)?[0-9]{6}(?!\p{Nd})/giu;
/** "seria" and the first letter of a series written "G.H." or "G H". */
const FIRST_LETTER = /^seri[ae][^\p{L}\p{Nd}*]*\p{L}[\s.]{1,2}$/iu;
const NUMBER_LENGTH = 6;
/** How far after "seria" its number is looked for. */
const LOOK_AHEAD = 200;

/** "ci" and "bi" are also words: in small letters they count only right before "seria". */
const CARD_WORDS: readonly RegExp[] = [
  /(?<!\p{L})(?<!\p{L}\.)(?:[CB](?:\.?\s?I|\.\])(?:\.(?!\p{L}(?!\p{L}))|(?![\p{L}.]))|[CBcb]\.?\s?[Ii]\.?(?=[^\p{L}\p{Nd}]*[sS][eE][rR][iI][aAeE](?!\p{L})))/gu,
  /(?<!\p{L})(?:(?:c(?:ă|a\u0306?)r(?:[țţ]|t[\u0326\u0327]?)(?:ea?|ii?)(?:\s+electronic(?:ă|a\u0306?|e))?|act(?:ul(?:ui)?|e(?:le)?)?)\s+(?:de\s+)?identitate|buletin(?:ul(?:ui)?|e(?:le)?)?)(?!\p{L})/giu,
];
const HOLDER_WORDS: readonly RegExp[] = [
  /(?<!\p{L})(?:(?:legitimat|identificat)(?:ă|a\u0306?)?\s+(?:cu|prin)|poses(?:or|oare)\s+al?)(?!\p{L})/giu,
];
/** Room before "seria" for such a word and the gap. */
const LOOK_BACK = 400;
/** Fewer than 40 characters; the dots of a form line do not count. */
const NEAR = /^(?:[._\u2026]*[^._\u2026]){0,39}[._\u2026]*$/u;

const ISSUER =
  /^\P{L}*eliberat(?:ă|a\u0306?)?(?!\p{L}).{0,40}?(?:spclep|s\.p\.c\.l\.e\.p|poli[tțţ]|eviden[tțţ])/isu;
const ISSUER_WITHIN = 80;

/** At the end of a cut text: the first digits of a number. */
const CUT_NUMBER =
  /(?<![\p{L}\p{Nd}*])seri[ae](?!\p{L})[^\p{L}\p{Nd}*]*((?!nr(?!\p{L}))\p{L}{2}(?!\p{L})[^\p{L}\p{Nd}*]*(?:(?:nr|num(?:ă|a\u0306?)r(?:ul)?)(?!\p{L})[^\p{L}\p{Nd}*]*)?[0-9]{1,5})[\s.\u2026]*$/iu;
/** The shortest placeholder is `[CI*]`. */
const PLACEHOLDER_MIN = 5;

/** A card already replaced. Its own letters are no card word, and no word reaches over it. */
const REPLACED = /\[CI\*+\]/u;

/** Whether one of `words` ends before `seria` and near `at`. */
const wordBefore = (
  text: string,
  words: readonly RegExp[],
  from: number,
  seria: number,
  at: number
): boolean => {
  const first = Math.max(from, seria - LOOK_BACK);
  const pieces = text.slice(first, seria + 'seria'.length).split(REPLACED);
  const piece = pieces[pieces.length - 1] ?? '';
  const offset = seria + 'seria'.length - piece.length;
  return words.some((word) =>
    [...piece.matchAll(word)].some((match) => {
      const end = offset + match.index + match[0].length;
      return end <= seria && NEAR.test(text.slice(end, at));
    })
  );
};

/**
 * What to replace, in order: from the first letter of the series to the last digit, or the number
 * alone when the series is written in another way ("G.H.", "KX și numărul"). `excerpt` says that the
 * text arrived cut.
 */
export const cardRanges = (text: string, excerpt = false): Range[] => {
  const out: Range[] = [];
  // A card word names the first number after it, not the next one.
  let from = 0;
  for (const { index: seria } of text.matchAll(SERIA)) {
    if (seria < from) continue;
    const near = text.slice(seria, seria + LOOK_AHEAD).split(REPLACED, 1)[0] ?? '';
    for (const match of near.matchAll(CARD)) {
      const [all, word, series, numberWord] = match;
      const at = seria + match.index;
      const end = at + all.length;
      const spelled = series?.length === 1 && FIRST_LETTER.test(near.slice(0, match.index));
      const direct = spelled || (word !== undefined && series !== undefined);
      const named = word !== undefined || /^\p{Lu}{2}$/u.test(series ?? '');
      const cutOff =
        excerpt &&
        direct &&
        (spelled || series.length === 2) &&
        (NEAR.test(text.slice(0, at)) || text.length - end <= ISSUER_WITHIN);
      const isCard =
        cutOff ||
        ((direct || named || numberWord !== undefined) &&
          wordBefore(text, CARD_WORDS, from, seria, at)) ||
        (direct &&
          (wordBefore(text, HOLDER_WORDS, from, seria, at) ||
            ISSUER.test(text.slice(end, end + ISSUER_WITHIN))));
      if (!isCard) continue;
      const start = named && series !== undefined ? at + (word?.length ?? 0) : end - NUMBER_LENGTH;
      out.push({ start, end });
      from = end;
      break;
    }
  }
  if (excerpt) {
    const cut = CUT_NUMBER.exec(text);
    const [all = '', number = ''] = cut ?? [];
    const start = text.length - all.length + all.indexOf(number);
    if (number.length >= PLACEHOLDER_MIN && start >= from)
      out.push({ start, end: start + number.length });
  }
  return out;
};
