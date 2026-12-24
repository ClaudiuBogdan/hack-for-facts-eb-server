/**
 * Which passage of a hit the word search shows (personal-data's rule, owner 2026-12-24). Pure.
 *
 * A result list takes a passage out of its page, so it shows less than the page does:
 *  - outside articles, an act whose indexing is OPEN: without the passage when it names a person;
 *    another act: the act alone for an annex or another provision, no hit for any other text;
 *  - inside articles of the other acts: no passage that names a person;
 *  - an act on sanctions, known by its title or subject: no passage;
 *  - an act about single persons, known by its kind or its title lines: no passage, whatever it says;
 *  - when the search is a person's name: the act alone for all text outside articles and wherever a
 *    passage is held back.
 * The page of the act is unchanged.
 */
import { GIVEN_NAME_TOKENS, NAME_TOKENS } from './seo-names.js';
import { foldDiacritics } from './seo.js';

/** What the rule needs to know of an act. */
export interface PassageAct {
  /** `decideIndexing` says OPEN. */
  readonly open: boolean;
  readonly sanctions: boolean;
  /** About single persons: an appointment, a decoration, a pardon. */
  readonly individual: boolean;
}

/**
 * `shown`; `place`: the place of the match without its passage; `act`: the act alone; `none`: no hit
 * through this text.
 */
export type Passage = 'shown' | 'place' | 'act' | 'none';

/** Where a match stands: an article, another provision (an annex, a point), or text of neither. */
export type MatchPlace = 'article' | 'provision' | 'text';

const NAME_WORDS: ReadonlySet<string> = new Set([...GIVEN_NAME_TOKENS, ...NAME_TOKENS]);

const HYPHEN = '\\s?[-\\u2010-\\u2015\\u2212]\\s?';
/** A form of address, diacritics folded, also shortened ("d-na", "dlui"). */
const ADDRESS_RE = new RegExp(
  `(?<![\\p{L}\\p{N}])(?:${[
    'domn(?:ul|ului|ule|ii|ilor)',
    'doamn(?:a|ei|ele|elor)',
    'domnisoar(?:a|ei|ele|elor)',
    `d${HYPHEN}(?:l|na|ra)`,
    `d(?:${HYPHEN})?(?:lui|lor|nul|nului|nii|nilor|nei|nele|nelor|rei|rele|relor)`,
    `d(?:${HYPHEN})?soar(?:a|ei|ele|elor)`,
  ].join('|')})(?![\\p{L}\\p{N}])`,
  'u'
);
/**
 * "dl", "dna" and "dra" are other words as well (the decilitre, an acid, an office): one is a form of
 * address only when it is not all in capitals, stands neither after a digit nor after a slash, and has
 * a capital within the next seven words.
 */
const SHORT_ADDRESS_RE =
  /(?<![\p{L}\p{N}])(?<![\p{N}/]\s*)[Dd](?:l|n[a\u0103]|r[a\u0103])(?![\p{L}\p{N}])(?:\P{L}+\p{Ll}\p{L}*(?!\p{L})){0,6}\P{L}+\p{Lu}/u;

/** Soft hyphens and the other signs without a width. */
const NO_WIDTH_RE = /\p{Cf}/gu;
/** What may stand between two neighbours: white space and the marks that join or list names. */
const BETWEEN_RE = /^[\s.,|¦│┃\u2010-\u2015-]*$/u;
/** A search of at most this many words with a first name in it is a person's name. */
const SHORT_SEARCH = 4;
/** First names that are places or plain words as well: alone they make no search a person's name. */
const ALSO_PLACES: ReadonlySet<string> = new Set(
  'constanta floarea iulia traian victoria'.split(' ')
);
/** The first names of a short search: the short list, and common ones of the longer list. */
const FIRST_NAMES: ReadonlySet<string> = new Set([
  ...GIVEN_NAME_TOKENS.filter((name) => !ALSO_PLACES.has(name)),
  ...'andrei constantin dumitru mihai radu stefan'.split(' '),
]);

/**
 * A form of address, whatever follows it: a title may stand between it and the name. Or a known name
 * word beside another word or an initial, both with a capital, whatever stands before them. An office
 * addressed without a name, a street or a school named after somebody count too: that costs a click.
 */
const holdsPerson = (text: string): boolean => {
  if (ADDRESS_RE.test(foldDiacritics(text)) || SHORT_ADDRESS_RE.test(text)) return true;
  const words = [...text.matchAll(/\p{L}+/gu)].map((m) => ({
    start: m.index,
    end: m.index + m[0].length,
    capital: /^\p{Lu}/u.test(m[0]),
    known: NAME_WORDS.has(foldDiacritics(m[0])),
  }));
  return words.some((word, i) => {
    const next = words[i + 1];
    if (next === undefined || !word.capital || !next.capital) return false;
    return (word.known || next.known) && BETWEEN_RE.test(text.slice(word.end, next.start));
  });
};

/** `holdsPerson` of a passage as the search engine cut it. */
export const namesPerson = (passage: string): boolean => {
  const plain = passage.replace(/<\/?em>/gu, '').normalize('NFC');
  // such a sign stands inside a word or between two
  return ['', ' '].some((gap) => holdsPerson(plain.replace(NO_WIDTH_RE, gap)));
};

/** The search is a person's name, in any case: two name words side by side, or few words and a first name. */
export const asksForPerson = (q: string): boolean => {
  const words = (foldDiacritics(q).match(/\p{L}+/gu) ?? []).filter((w) => w.length > 1);
  return words.some((word, i) => {
    const next = words[i + 1];
    if (next === undefined) return false;
    if (NAME_WORDS.has(word) && NAME_WORDS.has(next)) return true;
    // a neighbour of two letters joins words ("ion de calciu")
    const both = Math.min(word.length, next.length) > 2;
    return both && words.length <= SHORT_SEARCH && (FIRST_NAMES.has(word) || FIRST_NAMES.has(next));
  });
};

const SANCTIONS_RE = new RegExp(
  `\\b(?:${[
    'masuri\\w* (?:\\w+ ){0,3}restrictive',
    'sanctiun\\w* (?:\\w+ ){0,2}internationale',
    'sanctiun\\w* (?:economice|financiare)',
    'consiliul\\w* de securitate(?! si sanatate)',
    '(?:blocar|inghet)\\w* (?:\\w+ ){0,3}(?:fonduri|active|resurse)',
    'embargo',
    'al-? ?qaida|taliban',
    'list\\w* (?:\\w+[ ,]+){0,4}(?:persoane\\w*|entitat\\w*) (?:\\w+[ ,]+){0,14}terori',
    'restrictii (?:\\w+ ){0,2}in relatiile economice',
  ].join('|')})`,
  'u'
);

/** The title or subject of an act on sanctions: such lists change, so no passage of theirs is shown. */
export const onSanctions = (titleOrSubject: string): boolean =>
  SANCTIONS_RE.test(foldDiacritics(titleOrSubject).replace(/\s+/gu, ' '));

/** The rule; `person`: `asksForPerson` of the search; `before`: the words before the passage, judged with it. */
export const passageOf = (
  snippet: string | null,
  where: MatchPlace,
  act: PassageAct,
  person: boolean,
  before = ''
): Passage => {
  if (where !== 'article') {
    if (!act.open) return where === 'provision' ? 'act' : 'none';
    if (person) return 'act';
  }
  const mayName = where !== 'article' || !act.open;
  const held =
    act.sanctions ||
    act.individual ||
    (mayName && (snippet === null || namesPerson(snippet) || namesPerson(before + snippet)));
  if (held) return person ? 'act' : 'place';
  return snippet === null ? 'place' : 'shown';
};
