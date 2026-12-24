/**
 * Which passage of a hit the word search shows (personal-data's rule, owner 2026-12-24). Pure.
 *
 * A result list takes a passage out of its page, so it shows less than the page does:
 *  - outside articles, an act whose indexing is OPEN: without the passage when it names a person;
 *    another act: the act alone for an annex or another provision, no hit for any other text;
 *  - inside articles of the other acts: no passage that names a person;
 *  - an act on sanctions, known by its title or subject: no passage;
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
}

/**
 * `shown`; `place`: the place of the match without its passage; `act`: the act alone; `none`: no hit
 * through this text.
 */
export type Passage = 'shown' | 'place' | 'act' | 'none';

/** Where a match stands: an article, another provision (an annex, a point), or text of neither. */
export type MatchPlace = 'article' | 'provision' | 'text';

const NAME_WORDS: ReadonlySet<string> = new Set([...GIVEN_NAME_TOKENS, ...NAME_TOKENS]);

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
 * A known name word beside another word or an initial, both with a capital, whatever stands before
 * them. A street or a school named after somebody counts too: that costs a click.
 */
export const namesPerson = (passage: string): boolean => {
  const text = passage.replace(/<\/?em>/gu, '').normalize('NFC');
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

/** The rule; `person`: `asksForPerson` of the search. */
export const passageOf = (
  snippet: string | null,
  where: MatchPlace,
  act: PassageAct,
  person: boolean
): Passage => {
  if (where !== 'article') {
    if (!act.open) return where === 'provision' ? 'act' : 'none';
    if (person) return 'act';
  }
  const mayName = where !== 'article' || !act.open;
  const held = act.sanctions || (mayName && (snippet === null || namesPerson(snippet)));
  if (held) return person ? 'act' : 'place';
  return snippet === null ? 'place' : 'shown';
};
