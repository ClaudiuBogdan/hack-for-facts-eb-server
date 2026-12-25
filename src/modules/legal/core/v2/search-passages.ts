/**
 * Which passage of a hit the word search shows (personal-data's rule, owner 2026-12-24). Pure.
 *
 * A result list takes a passage out of its page, so it shows less than the page does:
 *  - outside articles, an act whose indexing is OPEN: without the passage when it names a person;
 *    another act: the act alone for an annex or another provision, no hit for any other text;
 *  - inside articles of the other acts: no passage that names a person;
 *  - any act: no passage that tells the birth, the home, the age or the papers of a person, or that
 *    names a relative, a child or a patient, and none in which the mask hides a number;
 *  - outside articles, and in the other acts: none that tells of a sentence or an arrest either;
 *  - some kinds of acts are judged strictly: inside articles as outside them, and streets as homes;
 *  - an act on sanctions, known by its title or subject: no passage;
 *  - an act about single persons, known by its kind or its title lines: no passage, whatever it says;
 *  - when the search is a person's name: the act alone for all text outside articles and wherever a
 *    passage is held back.
 * The page of the act is unchanged.
 */
import { maskActText } from '@/common/privacy/act-text.js';

import { GIVEN_NAME_TOKENS, NAME_TOKENS } from './seo-names.js';
import { foldDiacritics } from './seo.js';

/** What the rule needs to know of an act. */
export interface PassageAct {
  /** The category rule passes and no title line holds a person marker. */
  readonly open: boolean;
  readonly sanctions: boolean;
  /** About single persons: an appointment, a decoration, a pardon. */
  readonly individual: boolean;
  /** Judged inside articles as outside them (`judgedStrictly`). */
  readonly strict: boolean;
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
/** Words before a passage in which a name or a form of address counts. */
const WORDS_BEFORE = 7;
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

/** A passage as the search engine cut it, read twice: a sign without a width stands in a word or between two. */
const readings = (passage: string): string[] => {
  const plain = passage.replace(/<\/?em>/gu, '').normalize('NFC');
  return ['', ' '].map((gap) => plain.replace(NO_WIDTH_RE, gap));
};

/** `holdsPerson` of a passage. */
export const namesPerson = (passage: string): boolean => readings(passage).some(holdsPerson);

/** Two to five words with a capital, or initials: "Xantor Qvelbec", "Xantor Q. Qvelbec", "X-Y Qvelbec". */
const nameOf = (not = ''): string =>
  `${not}\\p{Lu}(?:\\p{L}+|\\.)(?:(?:\\s+|\\s?-\\s?)${not}\\p{Lu}(?:\\p{L}+|\\.)){1,4}`;
/** A word of `words`, whole; the texts are folded. */
const word = (words: string): string => `(?<!\\p{L})(?:${words})(?!\\p{L})`;
const STREET = word(
  'str|strada|bd|bld|bdul|b-dul|bulevardul|aleea|calea|sos|soseaua|splaiul|intrarea|nr|bl|bloc|ap|sat|satul|comuna|com|sectorul|judetul|jud'
);
/** Up to `most` characters that name no other text: the number of a law is no house number. */
const within = (most: number): string =>
  `(?:(?!${word('art|alin|lit|legea|legii|leg|ordonant\\p{L}*|hotarar\\p{L}*|ordin\\p{L}*|regulament\\p{L}*|anex\\p{L}*|termen')})[^;]){0,${String(most)}}?`;
const DATE =
  '(?<!\\d)(?:(?:1[89]|20)\\d\\d(?!\\d)|\\d{1,2}[ ./-]+(?:\\d{1,2}[ ./-]+\\d\\d|(?:ian|feb|mar|apr|mai|iun|iul|aug|sep|oct|noi|dec)))';
/** Not a home but a country: "domiciliat în România, potrivit art. 5"; a town may still follow it. */
const NO_COUNTRY = `(?! (?:strainatate|romania)(?!\\p{L})(?!${within(40)}(?:${STREET}|${word('mun|municipiul|oras|orasul|bucuresti')})))`;
const HOME =
  '(?:domiciliat[aie]?(?:\\(a\\))?|domiciliul?|domiciliile|resedinta)(?: (?:actuala?|stabila?|cunoscuta?|legal|ales|declarat))?';
/**
 * A person's birth, home or papers with their values, diacritics folded and white space single: a
 * blank form or a general sentence has none.
 */
const PRIVATE_RE = new RegExp(
  `(?<![\\p{L}\\p{N}])(?:${[
    `(?<!s-au )(?<!nou[ -])nascuta?(?!\\p{L})(?! (?:viu|incepand|dupa|inainte|pana|intre|in perioada))${within(60)}${DATE}`,
    `(?:data|anul|locul|ziua) (?:si (?:data|locul) )?(?:nasterii|de nastere)${within(60)}${DATE}`,
    `${HOME}(?: in| la| pe|:|(?= str))(?!\\p{L})${NO_COUNTRY}${within(60)}${STREET}${within(30)}\\d`,
    `${HOME} in${NO_COUNTRY}${within(20)}(?<!\\d)\\d{2,}`,
    `domiciliat[aie]? la${within(45)}\\d`,
    `(?:cart(?:e|ea|ii)|act(?:ul|ului)?) de identitate${within(30)}(?:seria|nr|numar)${within(20)}\\d{4}`,
    `(?:buletin\\p{L}*|certificat\\p{L}* de nastere)${within(20)}seria${within(20)}\\d{4}`,
    `[bc]\\.? ?i(?!\\.?\\p{L}(?!\\p{L}))(?!\\p{L})(?:${within(12)}(?:seria|nr)${within(20)}\\d{4}|\\.? [a-z]{2} ?\\d{6})`,
    `pasaport\\p{L}*${within(30)}\\d{5}`,
    '(?:cod(?:ul)? numeric personal|c\\.?n\\.?p\\.?)(?!\\p{L})[^;\\p{L}]{0,12}?[\\d*]{6}',
  ].join('|')})`,
  'u'
);
/**
 * A home town behind a person: "Xantor, domiciliat în municipiul Q", "Xantor, cu domiciliul în Q"; not
 * "o persoană domiciliată în Q". Both cases are written out: a place begins with a capital.
 */
const HOME_RE = new RegExp(
  `(?:[,(\\u2013-]|(?<!\\p{L})[sșş]i|(?<![\\p{L}-])\\p{Lu}[\\p{L}-]*\\.?)\\s*(?:${[
    '[dD]omicilia(?:t[aăe]?|[tțţ]i)|DOMICILIA(?:T[AĂE]?|[TȚŢ]I)',
    '(?:[cC]u|[aA]v[aâî]nd) (?:ultimul )?domiciliul?(?: cunoscut| actual| stabil| legal)?',
    '(?:CU|AV[AÂÎ]ND) (?:ULTIMUL )?DOMICILIUL?(?: CUNOSCUT| ACTUAL| STABIL| LEGAL)?',
  ].join(
    '|'
  )})\\s+(?:[iîÎI][nN]|la|LA)\\s+(?:\\p{L}+\\.?\\s+){0,2}(?!Rom[aâ]nia|ROM[AÂ]NIA)\\p{Lu}`,
  'u'
);
/** An age right behind a name: "Xantor Qvelbec, în vârstă de 40 de ani". */
const AGE_RE = new RegExp(
  `(?<![\\p{L}-])${nameOf()}(?:,[^.,;]{0,30})?,?\\s+(?:[iîÎI]n\\s+v[aâî]rst[aă]\\s+de|[IÎ]N\\s+V[AÂÎ]RST[AĂ]\\s+DE)\\s+\\d`,
  'u'
);

/** A person's birth, home, age or papers stand in the passage. */
export const tellsPrivate = (passage: string): boolean =>
  readings(passage).some(
    (text) =>
      PRIVATE_RE.test(foldDiacritics(text).replace(/\s+/gu, ' ')) ||
      HOME_RE.test(text) ||
      (/v[aâî]rst/iu.test(text) && AGE_RE.test(text))
  );

/** A sentence or an arrest with its date or its length. */
const SENTENCE_RE =
  /(?<!\p{L})(?:condamn(?:a|at[aie]?)|arestat[aie]?)(?!\p{L}),?(?: (?!(?:de|la|prin|conform) )[\p{L}-]+){0,3} (?:de|la|prin|conform) [^;]{0,90}?\d/u;

/** Somebody was sentenced or arrested. */
export const tellsSentence = (passage: string): boolean =>
  readings(passage).some((text) => SENTENCE_RE.test(foldDiacritics(text).replace(/\s+/gu, ' ')));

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

const STRICT_RE =
  /(?<!\p{L})acordar(?:ea|ii) un(?:ui|or) (?:\p{L}+ )?ajuto(?:r|are|arelor|rului)(?!\p{L})/u;

const RELATIVES =
  'familia familiei familiile familiilor minorul minorului minora minorei minorii minorilor copilul copilului copila ' +
  'copilei copiii copiilor fiul fiului fiica fiicei fiii fiilor pacientul pacientului pacienta pacientei pacientii ' +
  'pacienții pacienţii pacientilor pacienților pacienţilor';
const POSSESSIVES = 'sale sa său sau săi sai lor lui acestuia acesteia';
/** The words in small letters, with a first capital, and all in capitals. */
const inBothCases = (words: string): string =>
  words
    .split(' ')
    .flatMap((w) => [`[${w.charAt(0)}${w.charAt(0).toUpperCase()}]${w.slice(1)}`, w.toUpperCase()])
    .join('|');
/** Words that stand in capitals in a heading and are no name. */
const NO_NAME =
  '(?!(?:A|AL|ALE|AI|CARE|CA|CU|DE|DIN|DUPĂ|ESTE|FĂRĂ|ÎN|IN|LA|NU|O|ORI|PE|PENTRU|PRIN|SAU|SUB|SUNT|UNUI|UNEI|Ș[Ii]|Ş[Ii]|S[Ii])(?!\\p{L}))';
/** A relative, a child or a patient by name: "minorului Xantor Qvelbec", "fiicei sale, Xantor Q. Qvelbec". */
const RELATIVE_RE = new RegExp(
  `(?<!\\p{L})(?:${inBothCases(RELATIVES)})(?:\\s+(?:${inBothCases(POSSESSIVES)}),?)?\\s+${nameOf(NO_NAME)}`,
  'u'
);

/** The passage names a relative, a child or a patient. */
export const namesRelative = (passage: string): boolean =>
  readings(passage).some((text) => RELATIVE_RE.test(text));

/** A street with its number, or a flat with its block. */
const STREET_RE = new RegExp(
  `${word('str|strada|bd|bld|bdul|b-dul|bulevardul|aleea|calea|sos|soseaua|splaiul|intrarea|cartierul|cart')}[^;]{0,45}?${word('nr|bl')}\\.? ?\\p{L}?-?\\d|${word('bl|sc|et')}\\.? ?[\\p{L}\\d-]{1,5},[^;]{0,25}?${word('ap')}\\.? ?\\d`,
  'u'
);

/** An address stands in the passage. */
export const tellsStreet = (passage: string): boolean =>
  readings(passage).some((text) => STREET_RE.test(foldDiacritics(text).replace(/\s+/gu, ' ')));

/** The title or subject of an act that is judged strictly. */
export const judgedStrictly = (titleOrSubject: string): boolean =>
  STRICT_RE.test(foldDiacritics(titleOrSubject).replace(/\s+/gu, ' '));

/** The title or subject of an act on sanctions: such lists change, so no passage of theirs is shown. */
export const onSanctions = (titleOrSubject: string): boolean =>
  SANCTIONS_RE.test(foldDiacritics(titleOrSubject).replace(/\s+/gu, ' '));

/** The mask of texts hides something in the passage, read as the answer reads it. */
export const holdsMasked = (passage: string): boolean =>
  maskActText(passage, { near: true, excerpt: true }) !== passage;

/** The rule; `person`: `asksForPerson` of the search; `before`: the text before the passage, judged with it. */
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
  const closed = where !== 'article' || !act.open;
  const held =
    act.sanctions ||
    act.individual ||
    (snippet === null ? closed || act.strict : heldByText(snippet, before, act, closed));
  if (held) return person ? 'act' : 'place';
  return snippet === null ? 'place' : 'shown';
};

/**
 * What the passage says, by itself and with the text before it: more context only ever holds back
 * more. A name counts from the last words before the passage, a home or a birth from all of them.
 */
const heldByText = (snippet: string, before: string, act: PassageAct, closed: boolean): boolean => {
  const all = [snippet, before + snippet];
  const near = before.split(/(?<=\s)(?=\S)/u).slice(-WORDS_BEFORE);
  const names = [snippet, near.join('') + snippet];
  return (
    holdsMasked(snippet) ||
    all.some(tellsPrivate) ||
    names.some(namesRelative) ||
    (closed && all.some(tellsSentence)) ||
    ((closed || act.strict) && names.some(namesPerson)) ||
    (act.strict && all.some(tellsStreet))
  );
};
