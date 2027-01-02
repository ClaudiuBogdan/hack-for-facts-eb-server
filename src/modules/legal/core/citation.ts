/**
 * Legal module — citation parsing (the identifier router, §9). Pure. Parses a
 * free-text citation like "legea 227/2015", "legea 227 din 2015", "oug 57/2019",
 * "hg 1/2016" into a partial `LegalCitationKey` (no issuer_slug — that is
 * cross-checked against `act_citation_keys`). Returns null when the text is not a
 * recognizable numbered citation (then the alias/trigram path runs).
 *
 * This is deliberately conservative: it only fires on a clear `<type> <number>/<year>`
 * shape so the retrieval router can short-circuit to a direct act lookup (no
 * embeddings) — a fuzzy/topical query falls through to null and the hybrid path.
 */

import type { LegalCitationKey } from './types.js';

/** Map common Romanian act-type words/abbreviations to the `act_type` vocab. */
const TYPE_ALIASES: Record<string, string> = {
  lege: 'lege',
  legea: 'lege',
  l: 'lege',
  oug: 'oug',
  og: 'og',
  ordonanta: 'og',
  hotarare: 'hotarare',
  hotararea: 'hotarare',
  hg: 'hotarare',
  h: 'hotarare',
  ordin: 'ordin',
  ordinul: 'ordin',
  o: 'ordin',
  decizie: 'decizie',
  decizia: 'decizie',
  decret: 'decret',
  decretul: 'decret',
  decretlege: 'decret-lege',
};

/**
 * Kinds that people write out in full, each as its one type word. Read by its first word,
 * "Ordonanța de urgență nr. 4/2026" was OG 4/2026, and 1,406 numbers belong to both an OG
 * and an OUG (2026-12-31). "Hotărârea Guvernului" is read as "HG" is.
 */
const WRITTEN_OUT: readonly (readonly [RegExp, string])[] = [
  [/^ordonanta de urgenta(?: a guvernului(?: romaniei)?)?(?= )/u, 'oug'],
  [/^ordonanta guvernului(?: romaniei)?(?= )/u, 'og'],
  [/^hotararea? (?:de guvern|guvernului(?: romaniei)?)(?= )/u, 'hg'],
  [/^decret(?:ul)?[ -]lege(?= )/u, 'decretlege'],
];

const fold = (s: string): string => s.normalize('NFD').replace(/[̀-ͯ]/gu, '').toLowerCase();

/**
 * An alias as stored: folded and single-spaced. All 90 stored aliases are ASCII
 * lower case ("codul de procedura penala", measured 2026-10-18), so an input
 * with diacritics ("Codul de procedură penală") matched none of them.
 */
export const normalizeAlias = (raw: string): string => fold(raw).replace(/\s+/gu, ' ').trim();

const DIN_YEAR =
  /(\d) din (?:\d{1,2} (?:ianuarie|februarie|martie|aprilie|mai|iunie|iulie|august|septembrie|octombrie|noiembrie|decembrie) )?(\d{4})\b/u;

/** "nr. 3.993/2020": the Gazette's dot in a number, which no stored number has. */
const THOUSANDS = /(?<!\d\.?)([1-9]\d?)\.(\d{3})(?= ?\/)/u;

/**
 * One spelling per citation: folded, "nr." dropped with or without a space
 * before its dot (behind a digit a comma stays: in "anul 2024 nr. 421/2023" the
 * year is no part of the number), and a dotted type abbreviation ("O.U.G.", "H.G.", "L.") joined
 * into its word. Read letter by letter, "O.U.G. 57/2019" was an ordin (`o`). An
 * abbreviation that is no known type word ("H.G.R.") stays as written, so the
 * permissive reading keeps its first letter, as before. "227 din 2015" and
 * "227 din 8 septembrie 2015" are written "227/2015": the year of the act's date
 * is its year.
 */
const normalize = (raw: string): string => {
  const text = fold(raw).trim();
  const dotted = /^(?:[a-z] ?\. ?)+/u.exec(text)?.[0];
  const joined = dotted?.replace(/[ .]/gu, '');
  const head =
    dotted !== undefined && joined !== undefined && TYPE_ALIASES[joined] !== undefined
      ? `${joined} ${text.slice(dotted.length)}`
      : text;
  const spaced = head
    .replace(/(\d)\s*\bnr *\.?/gu, '$1, ')
    .replace(/\bnr *\.?/gu, ' ')
    .replace(/\s+/gu, ' ')
    .replace(DIN_YEAR, '$1/$2')
    .replace(THOUSANDS, '$1$2')
    .trim();
  return WRITTEN_OUT.reduce((words, [kind, word]) => words.replace(kind, word), spaced);
};

/**
 * Parse a citation into a `{ actType, actNumber, actYear }` key with an empty
 * `issuerSlug` (the citation key lookup matches on the first three; the repo
 * picks the highest-in_degree act when several issuers share the number/year).
 *
 * Returns null when no numbered citation shape is present.
 */
export const parseCitation = (raw: string): (LegalCitationKey & { issuerSlug: string }) | null => {
  const text = normalize(raw);
  // <typeword> ... <number>/<year>  e.g. "legea 227/2015", "oug 57 / 2019"
  // and never the end of a longer number: "1234567/2020" is no 34567/2020, "1,234/2020" no 234/2020.
  // A year before it ("anul 2024 421/2023") is no group of a number
  const m = /^([a-z]+)\b.*?(?<!\d|(?<!\d)\d{1,3}(?:[. ]{1,3}|,))(\d{1,5})\s*\/\s*(\d{4})\b/u.exec(
    text
  );
  if (m === null) return null;
  const [, typeWord, num, year] = m;
  const actType = TYPE_ALIASES[typeWord ?? ''];
  if (actType === undefined || num === undefined || year === undefined) return null;
  const y = Number(year);
  if (y < 1850 || y > 2100) return null;
  return { actType, actNumber: num, actYear: y, issuerSlug: '' };
};

/** "HG 1/2016", "HG1/2016" and "Hotărârea Guvernului nr. 1/2016" name the issuer too, which the key leaves out. */
export const namesGovernmentDecision = (raw: string): boolean =>
  /^hg(?![a-z])/u.test(normalize(raw));

/**
 * The query IS one citation: a type word, an optional "nr.", the number and the
 * year, and nothing else. Issuer words ("ordinul ministrului finanțelor nr.
 * 1/2020"), a second citation ("legea 227/2015 și legea 95/2006") or trailing text
 * are constraints this key cannot express, so they return null: the caller must
 * not answer such a query with the key's acts as if it were exact (I-21).
 */
export const parseExactCitation = (raw: string): LegalCitationKey | null => {
  // English law numbers use the same key. Keep issuer and provision queries on
  // the normal retrieval path and leave the loose citation parser unchanged.
  const text = normalize(raw)
    .replace(/ ?(?<![,;.:?!])[,;.:?!]+$/u, '')
    .replace(/^law (?:no\.? )?(?=\d)/u, 'legea ');
  const m = /^([a-z]+) ?(\d{1,5}) ?\/ ?(\d{4})$/u.exec(text);
  if (m === null) return null;
  const [, typeWord, num, year] = m;
  const actType = TYPE_ALIASES[typeWord ?? ''];
  if (actType === undefined || num === undefined || year === undefined) return null;
  const y = Number(year);
  if (y < 1850 || y > 2100) return null;
  return { actType, actNumber: num, actYear: y, issuerSlug: '' };
};
