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
 * Behind a card word with "seria" and a series of two letters the number can also have five, seven or
 * eight digits (`WIDE_NUMBER`). This is a second look beside the first, so it only ever adds.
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

/** The same behind a card word with "seria", with other lengths: the letters of the series, then the digits. */
const WIDE_NUMBER =
  /^[^\p{L}\p{Nd}*]*seri[ae](?!\p{L})[^\p{L}\p{Nd}*]*(\p{L}([\s.]{0,2})\p{L}(?!\p{L})[^\p{L}\p{Nd}*]*(?:(?:nr|num(?:ă|a\u0306?)r(?:ul)?)(?!\p{L})[^\p{L}\p{Nd}*]*)?)([0-9]{5,8})(?!\p{Nd})/iu;
/** The card of a weapon or a vehicle is no person's, and RO stands before a tax code. */
const OF_A_THING = /^\s+a\s+(?:armei|(?:auto)?vehiculului|aeronavei)(?!\p{L})/iu;
const RO = /^R[\s.]{0,2}O(?!\p{L})/iu;

/** In a text that arrives cut: "seria", two letters and the number, or its first digits at the end. */
const BARE_CARD =
  /(?<![\p{L}\p{Nd}*])seri[ae](?!\p{L})[^\p{L}\p{Nd}*]*((?!nr(?!\p{L}))\p{L}(?:[\s.]{1,2})?\p{L}(?!\p{L})[^\p{L}\p{Nd}*]*(?:(?:nr|num(?:ă|a\u0306?)r(?:ul)?)(?!\p{L})[^\p{L}\p{Nd}*]*)?(?:[0-9]{6}(?!\p{Nd})|[0-9]{1,5}(?=[\s.\u2026]*$)))/giu;
/** The same with the other lengths. */
const BARE_WIDE_CARD =
  /(?<![\p{L}\p{Nd}*])seri[ae](?!\p{L})[^\p{L}\p{Nd}*]*((?!nr(?!\p{L}))\p{L}(?:[\s.]{1,2})?\p{L}(?!\p{L})[^\p{L}\p{Nd}*]*(?:(?:nr|num(?:ă|a\u0306?)r(?:ul)?)(?!\p{L})[^\p{L}\p{Nd}*]*)?[0-9]{5,8}(?!\p{Nd}))/giu;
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

/** The number after a card word at `from` with "seria" and another length, when nothing else stands between. */
const wideCardAfter = (text: string, from: number): Range | null => {
  const near = text.slice(from, from + NUMBER_ROOM);
  if (OF_A_THING.test(near)) return null;
  const dots = /^[^\p{L}\p{Nd}*]*/u.exec(near)?.[0].length ?? 0;
  if (dots > reachFrom(text, from).length) return null;
  const match = WIDE_NUMBER.exec(near);
  if (match === null) return null;
  const [all, series = '', gap = '', number = ''] = match;
  if (RO.test(series)) return null;
  const end = from + all.length;
  // "Q.W. nr. 1234567": the number alone, as for six digits.
  return { start: end - number.length - (gap === '' ? series.length : 0), end };
};

/**
 * What to replace, not sorted, and a card can come twice: from the first letter of the series to the
 * last digit, or the number alone when the series is written in another way ("G.H.", "KX și
 * numărul"). `excerpt` says that the text arrived cut.
 */
export const cardRanges = (text: string, excerpt = false): Range[] => {
  const out: Range[] = [];
  // Most texts hold no such number; a cut one can hold less of it.
  if (!(excerpt ? /[0-9]/u : /[0-9]{5}/u).test(text)) return out;
  const collect = (words: RegExp, by: Named): void => {
    for (const { index, 0: word } of text.matchAll(words)) {
      if (text[index - 1] === '[' && text[index + word.length] === '*') continue;
      const from = by === 'issuer' ? index : index + word.length;
      const card = cardAfter(text, from, by);
      if (card !== null) out.push(card);
      const wide = by === 'card' ? wideCardAfter(text, from) : null;
      if (wide !== null) out.push(wide);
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
    for (const { index, 0: all, 1: card = '' } of text.matchAll(BARE_WIDE_CARD)) {
      const end = index + all.length;
      if (!RO.test(card) && (index < reach || text.length - end <= ISSUER_WITHIN))
        out.push({ start: end - card.length, end });
    }
  }
  return out;
};

// ── Purchases ────────────────────────────────────────────────────────────────

/**
 * The same for the text of a purchase, a notice or a contract award. Such a text names goods with the
 * words `cardRanges` looks for ("CI" is also a quality class, "BI-METAL" a kind of blade), so it has
 * a narrower rule of its own, and `cardRanges` stays as it is. The examples are one list for every
 * implementation of the rule: `tests/fixtures/procurement/text-mask-cases.json`.
 */
const ALONE = '(?<![\\p{L}\\p{Nd}])';
const SEP = '[\\s.,:;()/_\\\\-]{0,20}';
const NR = `(?:(?:nr|num[aă]r(?:ul)?|no)(?!\\p{L})${SEP})?`;
/** Six digits, or two groups of three. */
const SIX = '[0-9]{3}[ .]?[0-9]{3}(?![0-9])';
const CARD =
  `(?:${ALONE}[cb](?:\\.\\s?)?i\\.?(?![\\p{L}-])|` +
  `${ALONE}(?:c[aă]r[tț](?:e|ea|ii)|act(?:ul|ului|e)?|buletin(?:ul|ului)?)\\s+(?:de\\s+)?identitate(?!\\p{L})|` +
  `${ALONE}buletin(?:ul|ului)?(?!\\p{L}))`;
const SERIES_WORD = '(?:seri[ae]i?|series)(?!\\p{L})';
const AND = `(?:(?:și|si|cu|având|avand|este|are)\\s+|${NR.slice(0, -1)})?`;
const TWO_LETTERS = '\\p{L}\\.?\\s?\\p{L}';

/** 1. A card word, "seria", any two letters and the number, here also of five or seven digits. */
const WITH_SERIA = new RegExp(
  `${CARD}${SEP}${AND}${SERIES_WORD}${SEP}${AND}${SEP}(${TWO_LETTERS}${SEP}${NR}[0-9]{3}[ .]?[0-9]{2,4}(?![0-9]))`,
  'giu'
);
/** 2. "seria" before the card word: "serie C.I. QW 123456", "seria și numărul CI QW 123456". */
const SERIA_FIRST = new RegExp(
  `${ALONE}${SERIES_WORD}${SEP}(?:(?:și|si|/)\\s*)?${NR}${SEP}${CARD}${SEP}(${TWO_LETTERS}${SEP}${NR}${SIX})`,
  'giu'
);
/** 3. A card word in capitals, or written out, and directly a series in capitals: "CI QW 123456". */
const CAPITALS = '(?!RO|SF|KG|UM|CO|CM|ML)\\p{Lu}{2}';
const WITHOUT_SERIA = new RegExp(
  `(?:${ALONE}(?:[CB]\\.?\\s?I\\.?|[cb]\\.i\\.|(?<=[/;,]\\s?)ci)(?![\\p{L}-])|` +
    `${ALONE}(?:[Cc][aă]r[tț](?:e|ea|ii)|[Aa]ct(?:ul|ului)?|[Bb]uletin(?:ul|ului)?|CARTEA?|ACT|BULETIN)\\s+(?:de\\s+|DE\\s+)?(?:identitate|IDENTITATE)(?!\\p{L}))` +
    `${SEP}(${CAPITALS}(?!\\p{L})[\\s.,:;/-]*(?:(?:nr|NR|Nr|num[aă]r(?:ul)?|NUM[AĂ]R(?:UL)?)[\\s.,:;/-]*)?${SIX})`,
  'gu'
);
const UNIT_AFTER = /^\s*(?:KG|BUC|CUT|SET)\b/u;
/**
 * 4. "seria", two letters and six digits without a card word: when a personal code or the issuer
 * stands within 60 characters and no other paper within 45 before.
 */
const SERIA_ALONE = new RegExp(`${ALONE}${SERIES_WORD}${SEP}(\\p{L}{2}${SEP}${NR}${SIX})`, 'giu');
const PERSON_NEAR =
  /(?<!\p{L})c\.?n\.?p(?!\p{L})|cod(?:ul)?\s+(?:numeric\s+)?personal|s\.?p\.?c\.?l?\.?e\.?p(?!\p{L})|eliberat\p{L}*\s+de\s+poli/iu;
const OTHER_PAPER =
  /(?:autoriza|atestat|certificat|licen|diplom|chitan|factur|poli[tțţ]|contract|carnet|bilet|[sș]asiu|aparat|echipament)[^;]{0,45}$/iu;
const PERSON_WITHIN = 60;
/** 5. A personal code, or its label, and directly a series: "[cod personal] QW 123456". */
const AFTER_CODE = new RegExp(
  '(?:\\[cod personal\\]|\\[CNP[^\\]]*\\]|(?<![0-9])[1-8][0-9]{12}(?![0-9]))[\\s.,:;/-]*(?:[CcBb]\\.?[Ii]\\.?[\\s.,:;-]*)?' +
    `((?!MM)${CAPITALS}(?:\\s+|[\\s.,:;]*(?:nr|NR|Nr)[\\s.,:;]*)${SIX})`,
  'gu'
);
/** 6. A text that arrives cut: the first digits of the number at its very end. */
const AT_END = new RegExp(
  `${CARD}${SEP}${AND}${SERIES_WORD}${SEP}${AND}${SEP}(${TWO_LETTERS}${SEP}${NR}[0-9]{1,5})(?=[\\s.\u2026]*$)`,
  'giu'
);

/** 7. A card word or a delegate's paper, "nr." or nothing, and a series in capitals. */
const NUMBERED = new RegExp(
  `(?:${ALONE}(?:C\\.?I\\.?|B\\.?I\\.?)(?!\\p{L})[\\s.,:;-]*(?:nr|NR|Nr|num[aă]r(?:ul)?|NUM[AĂ]R(?:UL)?)[\\s.,:;-]*|` +
    `${ALONE}(?:[Aa]ct(?:ul)?|ACT(?:UL)?|[Dd]ocument(?:ul)?|DOCUMENT(?:UL)?)\\s+(?:(?:de|DE)\\s+)?(?:[Dd]elegat(?:ului)?|DELEGAT(?:ULUI)?|[Ii]dentificare|IDENTIFICARE)[\\s.,:;-]*(?:(?:nr|NR|Nr|seria|Seria|SERIA)[\\s.,:;-]*)?)` +
    `(${CAPITALS}[\\s.,:;-]*(?:(?:nr|NR|Nr)[\\s.,:;-]*)?[0-9]{6,7}(?![0-9]))`,
  'gu'
);
/** 8. A role, a name of two to four words, and directly the series. */
const NAME = '\\p{Lu}[\\p{L}.-]+(?:\\s+\\p{Lu}[\\p{L}.-]*){1,3}';
const ROLE = new RegExp(
  `${ALONE}(?:[Dd]elegat(?:ul|a|ului)?|DELEGAT(?:UL|A|ULUI)?|[Șș]ofer(?:ul|ului)?|[Ss]ofer(?:ul|ului)?|[ȘS]OFER(?:UL|ULUI)?|[Cc]onduc[aă]tor(?:ul)?\\s+auto|CONDUC[AĂ]TOR\\s+AUTO|[Pp]e\\s+numele|PE\\s+NUMELE|[Ss]ubsemnat(?:ul|a)|SUBSEMNAT(?:UL|A)|[ÎîIi]mputernicit(?:ul|a|ului)?)` +
    `[\\s:,;-]*(?:(?:dl|dna|d-na|d-l|domnul|doamna|Dl|Dna|D-na|D-l)[\\s.]+)?${NAME}[\\s,;:/(-]{1,4}(?:(?:cu\\s+)?(?:seria|Seria|SERIA)[\\s.:]*)?` +
    `((?!ID|PN|CF|CN|MC|DV|TM(?=[0-9]+\\/))${CAPITALS}[\\s.,:;-]*(?:(?:nr|NR|Nr|num[aă]r)[\\s.,:;-]*)?[0-9]{6}(?![0-9]))`,
  'gu'
);

/** What to replace in such a text, sorted: from the first letter of the series to the last digit. */
export const purchaseCardRanges = (text: string): Range[] => {
  // Every shape holds a digit; most texts without one end here.
  if (!/[0-9]/u.test(text)) return [];
  const byEnd = new Map<number, Range>();
  const collect = (
    shape: RegExp,
    counts: (start: number, end: number, card: string) => boolean = () => true
  ): void => {
    for (const { index, 0: all, 1: card = '' } of text.matchAll(shape)) {
      const end = index + all.length;
      if (counts(index, end, card)) byEnd.set(end, { start: end - card.length, end });
    }
  };
  collect(WITH_SERIA);
  collect(SERIA_FIRST);
  collect(WITHOUT_SERIA, (_start, end) => !UNIT_AFTER.test(text.slice(end)));
  collect(SERIA_ALONE, (start, end) => {
    const before = text.slice(Math.max(0, start - PERSON_WITHIN), start);
    return (
      !OTHER_PAPER.test(before) &&
      (PERSON_NEAR.test(before) || PERSON_NEAR.test(text.slice(end, end + PERSON_WITHIN)))
    );
  });
  collect(AFTER_CODE);
  collect(AT_END, (_start, _end, card) => card.length >= PLACEHOLDER_MIN);
  collect(NUMBERED);
  collect(ROLE);
  return [...byEnd.values()].sort((a, b) => a.start - b.start);
};
