/**
 * The number of an identity card in a text, with its series: "seria" or "serie", the series, exactly
 * six digits that touch each other. Right after a card word two capital letters are the series also
 * without "seria" ("CI (...) QW nr. 123456").
 *
 * Only when the text says that it is a card: a card word stands before it (CI, BI, carte or act de
 * identitate, buletin), a holder ("legitimat cu", "identificat cu", "posesor al"), or the issuer
 * behind it ("eliberat de" and the police or a population register). The series of a contract, a
 * certificate or an invoice stays when no card word is near, and so does a number after a card word
 * that has no series or another length.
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

const SERIA = /(?<!\p{L})seri[ae](?!\p{L})/giu;

/** "ci" and "bi" are also words: in small letters they count only right before "seria". */
const CARD_WORDS: readonly RegExp[] = [
  /(?<!\p{L})(?<!\p{L}\.)(?:[CB](?:\.?\s?I|\.\])(?:\.(?!\p{L}(?!\p{L}))|(?![\p{L}.]))|[CBcb]\.?\s?[Ii]\.?(?=[^\p{L}\p{Nd}]*[sS][eE][rR][iI][aAeE](?!\p{L})))/gu,
  /(?<!\p{L})(?:(?:c(?:ă|a\u0306?)r(?:[țţ]|t[\u0326\u0327]?)(?:ea?|ii?)(?:\s+electronic(?:ă|a\u0306?|e))?|act(?:ul(?:ui)?|e(?:le)?)?)\s+(?:de\s+)?identitate|buletin(?:ul(?:ui)?|e(?:le)?)?)(?!\p{L})/giu,
];
const HOLDER_WORDS =
  /(?<!\p{L})(?:(?:legitimat|identificat)(?:ă|a\u0306?)?\s+(?:cu|prin)|poses(?:or|oare)\s+al?)(?!\p{L})/giu;
const ISSUER =
  /^\P{L}*eliberat(?:ă|a\u0306?)?(?!\p{L}).{0,40}?(?:spclep|s\.p\.c\.l\.e\.p|poli(?:[țţ]|t[\u0326\u0327]?)i|eviden[tțţ])/isu;
const ISSUER_WITHIN = 80;

/** Up to 40 characters after such a word; the dots of a form line do not count. */
const REACH = /(?:[._\u2026]*[^._\u2026]){0,40}[._\u2026]*/uy;

/**
 * Perhaps "seria" (1), perhaps the series (2) and "nr." (3), then a number (4). Any signs may stand
 * between the parts, a line break included: a table has them in neighbouring cells.
 */
const NUMBER =
  /(?<![\p{L}\p{Nd}*])(seri[ae](?!\p{L})[^\p{L}\p{Nd}*]*)?(?:(?!nr(?!\p{L}))(\p{L}{1,3})(?![\p{L}*])[^\p{L}\p{Nd}*]*)?((?:nr|num(?:ă|a\u0306?)r(?:ul)?)(?!\p{L})[^\p{L}\p{Nd}*]*)?([0-9]{6,10})(?!\p{Nd})/giu;
/** How far after the reach a number that starts within it may end. */
const NUMBER_ROOM = 120;
const CARD_DIGITS = 6;
/** A series that stands without "seria". RO stands before a tax code. */
const BARE_SERIES = /^(?!RO)\p{Lu}{2}$/u;
/** "seria" and the first letter of a series written "G.H." or "G H". */
const FIRST_LETTER = /(?<!\p{L})seri[ae][^\p{L}\p{Nd}*]*\p{L}[\s.]{1,2}$/iu;

/** In a text that arrives cut: "seria", two letters and the number, or its first digits at the end. */
const BARE_CARD =
  /(?<![\p{L}\p{Nd}*])seri[ae](?!\p{L})[^\p{L}\p{Nd}*]*((?!nr(?!\p{L}))\p{L}(?:[\s.]{1,2})?\p{L}(?!\p{L})[^\p{L}\p{Nd}*]*(?:(?:nr|num(?:ă|a\u0306?)r(?:ul)?)(?!\p{L})[^\p{L}\p{Nd}*]*)?(?:[0-9]{6}(?!\p{Nd})|[0-9]{1,5}(?=[\s.\u2026]*$)))/giu;
/** The shortest placeholder is `[CI*]`. */
const PLACEHOLDER_MIN = 5;

/** A card already replaced (a line break can stand inside it). No word reaches over it. */
const REPLACED = /\[CI[*\s]+\]/u;

/** The text after `from` in which a number may start. */
const reachFrom = (text: string, from: number): string => {
  REACH.lastIndex = from;
  return (REACH.exec(text)?.[0] ?? '').split(REPLACED, 1)[0] ?? '';
};

type Named = 'card' | 'holder' | 'issuer';

/** The first number after `from`, when it is a card's. */
const cardAfter = (text: string, from: number, by: Named): Range | null => {
  const reach = reachFrom(text, from).length;
  const near = text.slice(from, from + reach + NUMBER_ROOM);
  for (const match of near.matchAll(NUMBER)) {
    if (match.index >= reach) break;
    const [all, word, series, numberWord, number = ''] = match;
    const before = near.slice(0, match.index);
    const spelled = series?.length === 1 && FIRST_LETTER.test(before);
    const direct = spelled || (word !== undefined && series !== undefined);
    const named = word !== undefined || /^\p{Lu}{2}$/u.test(series ?? '');
    const end = from + match.index + all.length;
    if (by === 'card' ? !(direct || named || numberWord !== undefined) : !direct) continue;
    if (by === 'issuer' && !ISSUER.test(text.slice(end, end + ISSUER_WITHIN))) continue;
    // Another number after the word: the word is not about a later one.
    if (number.length !== CARD_DIGITS) return null;
    const bare = by === 'card' && BARE_SERIES.test(series ?? '');
    if (word === undefined && !bare && before.search(SERIA) < 0) return null;
    const start =
      named && series !== undefined ? from + match.index + (word?.length ?? 0) : end - CARD_DIGITS;
    return { start, end };
  }
  return null;
};

/**
 * What to replace, not sorted, and a card can come twice: from the first letter of the series to the
 * last digit, or the number alone when the series is written in another way ("G.H.", "KX și
 * numărul"). `excerpt` says that the text arrived cut.
 */
export const cardRanges = (text: string, excerpt = false): Range[] => {
  const out: Range[] = [];
  // Most texts hold no such number; a cut one can hold less of it.
  if (!(excerpt ? /[0-9]/u : /[0-9]{6}/u).test(text)) return out;
  const collect = (words: RegExp, by: Named): void => {
    for (const { index, 0: word } of text.matchAll(words)) {
      if (text[index - 1] === '[' && text[index + word.length] === '*') continue;
      const card = cardAfter(text, by === 'issuer' ? index : index + word.length, by);
      if (card !== null) out.push(card);
    }
  };
  for (const words of CARD_WORDS) collect(words, 'card');
  collect(HOLDER_WORDS, 'holder');
  collect(SERIA, 'issuer');
  if (excerpt) {
    const reach = reachFrom(text, 0).length;
    for (const { index, 0: all, 1: card = '' } of text.matchAll(BARE_CARD)) {
      const end = index + all.length;
      if (
        card.length >= PLACEHOLDER_MIN &&
        (index < reach || text.length - end <= ISSUER_WITHIN || !/[0-9]{6}$/u.test(card))
      )
        out.push({ start: end - card.length, end });
    }
  }
  return out;
};
