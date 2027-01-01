/**
 * Shared Kernel — the key lists behind the client's child sitemaps (owner-approved design and
 * storage, 1 Dec 2026; step 1 only).
 *
 * `GET /api/v1/sitemap/{type}?part=n` serves, per page type, the route-parameter values of every
 * detail page that may be listed, in a stable order, at most 50,000 a part. Each source module
 * supplies its candidates (`SitemapListSource`); the kernel screens them here, then applies the
 * directory rule and the name mask's own natural-person-form function (shell), checks the final
 * list again and only then publishes it.
 *
 * A key is never rewritten: a candidate off its type's pattern, or holding a run of 11 or more
 * digits (whatever the pattern allows), is dropped and counted. Ids only: no name, and no
 * identifier longer than 10 digits, ever reaches a list, a log or a cache key.
 *
 * Pure: no I/O.
 */

import { err, ok, type Result } from 'neverthrow';

import type { ApiError } from './errors.js';

/** The most keys one part of a list holds (the sitemap protocol's limit per file). */
export const SITEMAP_PART_SIZE = 50_000;

/** A published list is served for at most this long after its build started. */
export const SITEMAP_MAX_AGE_MS = 24 * 60 * 60 * 1000;

/** The longest public cache lifetime of an answer, in seconds. */
export const SITEMAP_MAX_CACHE_SECONDS = 3600;

/** Any run of 11 or more digits: never in a key, of any type. */
export const ELEVEN_DIGIT_RUN = /[0-9]{11,}/u;

/** How a type's keys are ordered: numeric codes by value, text keys by UTF-16 code unit. */
export type SitemapKeyOrder = 'numeric' | 'text';

export interface SitemapTypeSpec {
  /** The type's name in the route (`/api/v1/sitemap/{type}`). */
  readonly type: string;
  /** What a key must be, whole: the page's route parameter, never rewritten. */
  readonly pattern: RegExp;
  readonly order: SitemapKeyOrder;
  /**
   * The keys are organization codes: the directory rule and the name mask's natural-person-form
   * function apply to them.
   */
  readonly organizationCodes: boolean;
  /**
   * A public-body type: with no directory row, membership in `core.public_entities` stands in for
   * it (privacy review, 1 Dec). A directory row, when there is one, always decides.
   */
  readonly publicEntityStandsIn: boolean;
  /**
   * A code outside `core.public_entities` and with no registry profile is left out when its
   * directory name carries a natural person's legal-form marker (`hasNaturalPersonFormMarker`):
   * the registry says nothing of such a code (personal-data, 1 Dec, the buyers). One that is on
   * the list of persons' codes is left out by the natural-person-form function already.
   */
  readonly nameMarkerGuard: boolean;
  /**
   * A code is kept only when the organization label names it (`organizationLabels`, the read the
   * buyer page names itself by): a placeholder, blank or missing name leaves it out (owner, 2 Dec,
   * the buyers).
   */
  readonly pageNameGuard: boolean;
  /** The most parts of 50,000 keys the type's list may fill (one for step 1). */
  readonly maxParts: number;
  /** The type's own whole-build deadline; null for the store's default (120 s). */
  readonly buildDeadlineMs: number | null;
  /**
   * Whether the index waits for the type: true answers no index until its list is fresh; false
   * leaves it out of the index until it is (the companies, a long build: root, 3 Dec 2026).
   */
  readonly indexWaits: boolean;
}

const NUMERIC_CODE = /^[1-9][0-9]{0,9}$/u;
const NUMERIC_CODE_TWO_DIGITS = /^[1-9][0-9]{1,9}$/u;

/**
 * The step-1 types and then the companies, in the index's fixed order. Election contests are on
 * hold, not listed.
 */
export const SITEMAP_TYPES: readonly SitemapTypeSpec[] = [
  {
    type: 'entities',
    pattern: NUMERIC_CODE,
    order: 'numeric',
    organizationCodes: true,
    publicEntityStandsIn: true,
    nameMarkerGuard: false,
    pageNameGuard: false,
    maxParts: 1,
    buildDeadlineMs: null,
    indexWaits: true,
  },
  {
    type: 'procurement-institutions',
    pattern: NUMERIC_CODE,
    order: 'numeric',
    organizationCodes: true,
    publicEntityStandsIn: true,
    nameMarkerGuard: true,
    pageNameGuard: true,
    maxParts: 1,
    buildDeadlineMs: null,
    indexWaits: true,
  },
  {
    type: 'public-enterprises',
    pattern: NUMERIC_CODE_TWO_DIGITS,
    order: 'numeric',
    organizationCodes: true,
    publicEntityStandsIn: false,
    nameMarkerGuard: false,
    pageNameGuard: false,
    maxParts: 1,
    buildDeadlineMs: null,
    indexWaits: true,
  },
  {
    type: 'public-enterprise-authorities',
    pattern: NUMERIC_CODE_TWO_DIGITS,
    order: 'numeric',
    organizationCodes: true,
    publicEntityStandsIn: false,
    nameMarkerGuard: false,
    pageNameGuard: false,
    maxParts: 1,
    buildDeadlineMs: null,
    indexWaits: true,
  },
  {
    type: 'courts',
    pattern: /^[A-Za-z][A-Za-z0-9]{3,63}$/u,
    order: 'text',
    organizationCodes: false,
    publicEntityStandsIn: false,
    nameMarkerGuard: false,
    pageNameGuard: false,
    maxParts: 1,
    buildDeadlineMs: null,
    indexWaits: true,
  },
  {
    type: 'ins-datasets',
    pattern: /^[A-Z0-9][A-Z0-9_.-]{0,63}$/u,
    order: 'text',
    organizationCodes: false,
    publicEntityStandsIn: false,
    nameMarkerGuard: false,
    pageNameGuard: false,
    maxParts: 1,
    buildDeadlineMs: null,
    indexWaits: true,
  },
  {
    type: 'ins-territories',
    pattern: /^[1-9][0-9]{0,5}$/u,
    order: 'numeric',
    organizationCodes: false,
    publicEntityStandsIn: false,
    nameMarkerGuard: false,
    pageNameGuard: false,
    maxParts: 1,
    buildDeadlineMs: null,
    indexWaits: true,
  },
  {
    type: 'elections',
    pattern: /^ro:[a-z]+:[0-9]{4}(?::[0-9]{4}-[0-9]{2}-[0-9]{2})?$/u,
    order: 'text',
    organizationCodes: false,
    publicEntityStandsIn: false,
    nameMarkerGuard: false,
    pageNameGuard: false,
    maxParts: 1,
    buildDeadlineMs: null,
    indexWaits: true,
  },
  {
    type: 'election-places',
    pattern: /^[1-9][0-9]{0,6}$/u,
    order: 'numeric',
    organizationCodes: false,
    publicEntityStandsIn: false,
    nameMarkerGuard: false,
    pageNameGuard: false,
    maxParts: 1,
    buildDeadlineMs: null,
    indexWaits: true,
  },
  {
    // The private companies (owner, 3 Dec 2026, relayed by root): every legal person whose
    // profile opens and shows a filed financial year or public money, about 1.6M codes in one
    // whole-edition statement. Its source drops a shown name with a legal-form marker; the
    // kernel applies the directory rule and the natural-person forms on top.
    type: 'companies',
    pattern: NUMERIC_CODE,
    order: 'numeric',
    organizationCodes: true,
    publicEntityStandsIn: false,
    nameMarkerGuard: false,
    pageNameGuard: false,
    maxParts: 64,
    buildDeadlineMs: 900_000,
    indexWaits: false,
  },
];

export type SitemapTypeName = (typeof SITEMAP_TYPES)[number]['type'];

/**
 * The Latin small capitals NFKD leaves as they are, read as their letters (an `ᴘꜰᴀ` is a PFA).
 */
const SMALL_CAPITALS: Readonly<Record<string, string>> = {
  '\u1D00': 'a',
  '\u0299': 'b',
  '\u1D04': 'c',
  '\u1D05': 'd',
  '\u1D07': 'e',
  '\uA730': 'f',
  '\u0262': 'g',
  '\u029C': 'h',
  '\u026A': 'i',
  '\u1D0A': 'j',
  '\u1D0B': 'k',
  '\u029F': 'l',
  '\u1D0D': 'm',
  '\u0274': 'n',
  '\u1D0F': 'o',
  '\u1D18': 'p',
  '\uA7AF': 'q',
  '\u0280': 'r',
  '\uA731': 's',
  '\u1D1B': 't',
  '\u1D1C': 'u',
  '\u1D20': 'v',
  '\u1D21': 'w',
  '\u028F': 'y',
  '\u1D22': 'z',
  '\u0131': 'i',
};
const SMALL_CAPITAL = new RegExp(`[${Object.keys(SMALL_CAPITALS).join('')}]`, 'gu');

/** Letters that show nothing (the Hangul fillers), read as separators. */
const INVISIBLE_LETTERS = /[\u115F\u1160\u3164\uFFA0]/gu;

/**
 * The words of a name: NFKD (compatibility forms such as full-width letters fold too), every
 * combining mark dropped, every invisible character (a format character such as a soft hyphen or
 * a zero-width space, a Hangul filler) and every modifier letter (an apostrophe-like letter) read
 * as a separator, small capitals and the dotless i read as their letters, lower case, then split
 * on everything that is not a letter or a digit.
 */
const wordsOf = (name: string): string[] =>
  name
    .normalize('NFKD')
    .replace(/\p{M}/gu, '')
    .replace(/[\p{Cf}\p{Lm}]/gu, ' ')
    .replace(INVISIBLE_LETTERS, ' ')
    .replace(SMALL_CAPITAL, (letter) => SMALL_CAPITALS[letter] ?? letter)
    .toLowerCase()
    .split(/[^\p{L}\p{N}]+/u)
    .filter((word) => word !== '');

/**
 * The short markers, as they read once their letters are joined: II, PFA, IF, and AF (asociație
 * familială) and PF (persoană fizică), added for the companies list (personal-data, 3 Dec 2026).
 */
const SHORT_MARKERS: ReadonlySet<string> = new Set(['ii', 'pfa', 'if', 'af', 'pf']);
/** The longest word that can be a short marker or a piece of one. */
const SHORT_WORD = 3;

/**
 * The markers of several words, as their letters read joined: a phrase is found whatever divides
 * its words or splits one of them (a line-break hyphen, a missing space).
 */
const PHRASE_MARKERS: readonly string[] = [
  'persoanafizica',
  'intreprindereindividuala',
  'intreprinderefamiliala',
  'asociatiefamiliala',
];

/**
 * A short marker written in pieces: within each run of consecutive short words, any consecutive
 * words that join into II, PFA, IF, AF or PF (`I.I.`, `P.F.A.`, `P.FA.`, `PF A`, `I F`, `A&F`).
 * A whole word is itself such a run of one.
 */
const hasShortMarker = (words: readonly string[]): boolean => {
  for (let i = 0; i < words.length; i += 1) {
    let joined = '';
    for (let j = i; j < words.length && (words[j] ?? '').length <= SHORT_WORD; j += 1) {
      joined += words[j] ?? '';
      if (SHORT_MARKERS.has(joined)) return true;
      if (joined.length > SHORT_WORD) break;
    }
  }
  return false;
};

/**
 * The name carries the legal form of a natural person's business: II, PFA or IF as whole words
 * (also dotted, spaced or split, e.g. `P.F.A.`, `P.FA.`, `I I`), or the words PERSOANA FIZICA
 * AUTORIZATA, INTREPRINDERE INDIVIDUALA or INTREPRINDERE FAMILIALA however divided, in any case
 * and with any diacritics, compatibility forms, small capitals or invisible characters.
 */
export const hasNaturalPersonFormMarker = (name: string): boolean => {
  const words = wordsOf(name);
  const joined = words.join('');
  return hasShortMarker(words) || PHRASE_MARKERS.some((marker) => joined.includes(marker));
};

/** The name holds no letter and no digit once read as above: nothing to test. */
export const isBlankName = (name: string): boolean => wordsOf(name).length === 0;

/**
 * A name whose letters and digits, read as the markers read them, are `code` alone: a page so
 * named shows only its code (a placeholder with an invisible character, say).
 */
export const isOnlyTheCode = (name: string, code: string): boolean =>
  wordsOf(name).join('') === code;

const BY_NAME = new Map(SITEMAP_TYPES.map((spec) => [spec.type, spec]));

/** A step-1 type by its exact name, or null. */
export const sitemapType = (type: string): SitemapTypeSpec | null => BY_NAME.get(type) ?? null;

/**
 * A source's candidates with the facts of its read, for the build's log line: only the names of
 * `SITEMAP_SOURCE_FACTS`, each a count (whole, not negative), a month (`YYYY-MM`, `none` or
 * null) or one of `SITEMAP_FACT_REASONS`; never a key or a name.
 */
export interface SitemapCandidates {
  readonly keys: readonly unknown[];
  readonly facts?: Readonly<Record<string, number | string | null>>;
}

/**
 * A source module's candidates for one type: the keys whose detail page its own read answers,
 * alone or with the facts of the read. Read-only; the kernel screens and guards whatever it
 * returns. `signal` aborts when the build is abandoned (its deadline, or the store closing): a
 * source of several reads starts no further one.
 */
export interface SitemapListSource {
  readonly type: SitemapTypeName;
  listKeys(signal: AbortSignal): Promise<Result<readonly unknown[] | SitemapCandidates, ApiError>>;
}

/**
 * The facts a source may give, each of its kind: a count, a month (or null for none), or one of
 * the known reasons. No other name or value reaches the log.
 */
export const SITEMAP_SOURCE_FACTS: Readonly<Record<string, 'count' | 'month' | 'reason'>> = {
  pageCutoff: 'month',
  countedThrough: 'month',
  droppedAfterCutoff: 'count',
  cutoffUnavailable: 'reason',
  // The companies' source: the open profiles with substance, and what it leaves out by the name
  // the page shows.
  withSubstance: 'count',
  droppedShownNameMarker: 'count',
  droppedNameless: 'count',
  // Direct-acquisition money only, of a supplier that is not shown: the page shows no money.
  droppedWithheldMoney: 'count',
  // Which path gave the list (built here, or read from the other pod's share), why a pod that
  // built did not use the share, and what became of the share.
  listPath: 'reason',
  shareRead: 'reason',
  share: 'reason',
};
/** The reasons a fact may give: why the buyers' cutoff could not be read; the companies' list path. */
export const SITEMAP_FACT_REASONS: ReadonlySet<string> = new Set([
  'series-failed',
  'series-abstained',
  'series-unanswered',
  'series-malformed',
  'built',
  'shared',
  'share-off',
  'share-read',
  'share-written',
  'share-write-failed',
  'share-missing',
  'share-unreachable',
  'share-corrupt',
  'share-other-scope',
]);
const FACT_MONTH = /^([0-9]{4}-(0[1-9]|1[0-2])|none)$/u;
const MALFORMED_ANSWER = 'the source answer is malformed';

/**
 * A source's answer as keys and facts. The kernel trusts no source: an answer that is neither a
 * key list nor `{ keys, facts? }`, or a fact that is not one of `SITEMAP_SOURCE_FACTS` of its
 * kind, is refused whole (the build fails; nothing of it is logged).
 */
export const candidatesOf = (
  answer: unknown
): Result<
  { keys: readonly unknown[]; facts: Readonly<Record<string, number | string | null>> | null },
  string
> => {
  if (Array.isArray(answer)) return ok({ keys: answer, facts: null });
  if (typeof answer !== 'object' || answer === null) return err(MALFORMED_ANSWER);
  const { keys, facts } = answer as { keys?: unknown; facts?: unknown };
  if (!Array.isArray(keys)) return err(MALFORMED_ANSWER);
  if (facts === undefined) return ok({ keys, facts: null });
  if (typeof facts !== 'object' || facts === null || Array.isArray(facts)) {
    return err(MALFORMED_ANSWER);
  }
  const out: Record<string, number | string | null> = {};
  for (const [name, value] of Object.entries(facts)) {
    const fact: unknown = value;
    const kind = Object.hasOwn(SITEMAP_SOURCE_FACTS, name) ? SITEMAP_SOURCE_FACTS[name] : undefined;
    if (kind === 'count' && typeof fact === 'number' && Number.isSafeInteger(fact) && fact >= 0) {
      out[name] = fact;
    } else if (kind === 'month' && typeof fact === 'string' && FACT_MONTH.test(fact)) {
      out[name] = fact;
    } else if (kind === 'month' && fact === null) {
      out[name] = null;
    } else if (kind === 'reason' && typeof fact === 'string' && SITEMAP_FACT_REASONS.has(fact)) {
      out[name] = fact;
    } else {
      return err(MALFORMED_ANSWER);
    }
  }
  return ok({ keys, facts: out });
};

export interface SitemapScreenCounts {
  readonly candidates: number;
  readonly duplicates: number;
  readonly droppedPattern: number;
  readonly droppedLongRun: number;
}

/**
 * Work over a whole list, in pieces: it stops after every `SITEMAP_PIECE` keys, and its runner
 * (`inPieces`) lets the requests that wait have the thread before it goes on. A list holds up to
 * 1.8M keys: in one go each of these steps kept a pod from answering for a second and more.
 */
export type InPieces<T> = Generator<undefined, T, undefined>;
export const SITEMAP_PIECE = 20_000;
/** Whether a piece ends after `done` keys; a list shorter than a piece never stops. */
export const pieceEnds = (done: number): boolean => done > 0 && done % SITEMAP_PIECE === 0;

/** The keys `keep` keeps, in their order. */
export function* keptKeys(
  keys: readonly string[],
  keep: (key: string) => boolean
): InPieces<string[]> {
  const kept: string[] = [];
  for (let i = 0; i < keys.length; i += 1) {
    if (pieceEnds(i)) yield;
    const key = keys[i] ?? '';
    if (keep(key)) kept.push(key);
  }
  return kept;
}

/**
 * The candidates of a type that are keys of it: strings matching its pattern whole and holding no
 * run of 11 or more digits, each once, in their first order. Nothing is trimmed or fixed.
 */
export function* screenKeys(
  spec: SitemapTypeSpec,
  candidates: readonly unknown[]
): InPieces<{ readonly kept: string[]; readonly counts: SitemapScreenCounts }> {
  const seen = new Set<string>();
  const kept: string[] = [];
  let duplicates = 0;
  let droppedPattern = 0;
  let droppedLongRun = 0;
  for (let i = 0; i < candidates.length; i += 1) {
    if (pieceEnds(i)) yield;
    const candidate = candidates[i];
    if (typeof candidate !== 'string') {
      droppedPattern += 1;
      continue;
    }
    if (ELEVEN_DIGIT_RUN.test(candidate)) {
      droppedLongRun += 1;
      continue;
    }
    if (!spec.pattern.test(candidate)) {
      droppedPattern += 1;
      continue;
    }
    if (seen.has(candidate)) {
      duplicates += 1;
      continue;
    }
    seen.add(candidate);
    kept.push(candidate);
  }
  return {
    kept,
    counts: { candidates: candidates.length, duplicates, droppedPattern, droppedLongRun },
  };
}

const byCodeUnit = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

/** Numeric keys hold no leading zero (their patterns), so a shorter one is the smaller. */
const byValue = (a: string, b: string): number =>
  a.length !== b.length ? a.length - b.length : byCodeUnit(a, b);

/**
 * The keys in their type's order, as a new array: the same on every pod, no collation. Pieces are
 * sorted each by itself, then merged two and two.
 */
export function* orderKeys(spec: SitemapTypeSpec, keys: readonly string[]): InPieces<string[]> {
  const compare = spec.order === 'numeric' ? byValue : byCodeUnit;
  let runs: string[][] = [];
  for (let start = 0; start < keys.length; start += SITEMAP_PIECE) {
    if (pieceEnds(start)) yield;
    runs.push(keys.slice(start, start + SITEMAP_PIECE).sort(compare));
  }
  while (runs.length > 1) {
    const merged: string[][] = [];
    for (let i = 0; i < runs.length; i += 2) {
      const left = runs[i] ?? [];
      const right = runs[i + 1] ?? [];
      const run: string[] = [];
      for (let l = 0, r = 0; l < left.length || r < right.length;) {
        if (pieceEnds(run.length)) yield;
        const a = left[l];
        const b = right[r];
        if (b === undefined || (a !== undefined && compare(a, b) <= 0)) {
          run.push(a ?? '');
          l += 1;
        } else {
          run.push(b);
          r += 1;
        }
      }
      merged.push(run);
    }
    runs = merged;
  }
  return runs[0] ?? [];
}

/** How many parts a list of `total` keys has: at least one, an empty list being one empty part. */
export const partsFor = (total: number): number =>
  total <= SITEMAP_PART_SIZE ? 1 : Math.floor((total + SITEMAP_PART_SIZE - 1) / SITEMAP_PART_SIZE);

/** Part `part` (1-based) of an ordered list, or null outside its range. */
export const partOf = (keys: readonly string[], part: number): readonly string[] | null => {
  if (!Number.isInteger(part) || part < 1 || part > partsFor(keys.length)) return null;
  return keys.slice((part - 1) * SITEMAP_PART_SIZE, part * SITEMAP_PART_SIZE);
};

const PART = /^[1-9][0-9]{0,5}$/u;

/** The `part` query argument: absent is 1; else a positive integer of at most 6 digits; or null. */
export const parsePart = (raw: unknown): number | null => {
  if (raw === undefined) return 1;
  if (typeof raw !== 'string' || !PART.test(raw)) return null;
  return Number(raw);
};

/** The public cache lifetime of an answer: an hour at most, and never past the list's expiry. */
export const maxAgeSeconds = (expiresAtMs: number, nowMs: number): number => {
  const left = expiresAtMs - nowMs;
  if (left <= 0) return 0;
  return Math.min(SITEMAP_MAX_CACHE_SECONDS, Math.floor(left / 1000));
};

/**
 * The after-check of a final list before it is published: every key of the type's pattern with
 * no 11-digit run, strictly in the type's order (so each once), within the type's parts, and
 * no key the natural-person-form function gives (`personCodes`, counted by the caller over the
 * final list). The failure names a cause, never a key.
 */
export function* checkFinalList(
  spec: SitemapTypeSpec,
  keys: readonly string[],
  personCodes: number
): InPieces<Result<void, string>> {
  if (keys.length > SITEMAP_PART_SIZE * spec.maxParts) return err('more keys than the type holds');
  if (personCodes !== 0) return err('a natural-person form on the final list');
  const compare = spec.order === 'numeric' ? byValue : byCodeUnit;
  for (let i = 0; i < keys.length; i += 1) {
    if (pieceEnds(i)) yield;
    const key = keys[i] ?? '';
    if (ELEVEN_DIGIT_RUN.test(key)) return err('a run of 11 or more digits on the final list');
    if (!spec.pattern.test(key)) return err('a key off the type pattern on the final list');
    if (i > 0 && compare(keys[i - 1] ?? '', key) >= 0) return err('the final list is not ordered');
  }
  return ok(undefined);
}
