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
}

const NUMERIC_CODE = /^[1-9][0-9]{0,9}$/u;
const NUMERIC_CODE_TWO_DIGITS = /^[1-9][0-9]{1,9}$/u;

/** The step-1 types, in the index's fixed order. Election contests are on hold, not listed. */
export const SITEMAP_TYPES: readonly SitemapTypeSpec[] = [
  {
    type: 'entities',
    pattern: NUMERIC_CODE,
    order: 'numeric',
    organizationCodes: true,
    publicEntityStandsIn: true,
  },
  {
    type: 'procurement-institutions',
    pattern: NUMERIC_CODE,
    order: 'numeric',
    organizationCodes: true,
    publicEntityStandsIn: true,
  },
  {
    type: 'public-enterprises',
    pattern: NUMERIC_CODE_TWO_DIGITS,
    order: 'numeric',
    organizationCodes: true,
    publicEntityStandsIn: false,
  },
  {
    type: 'public-enterprise-authorities',
    pattern: NUMERIC_CODE_TWO_DIGITS,
    order: 'numeric',
    organizationCodes: true,
    publicEntityStandsIn: false,
  },
  {
    type: 'courts',
    pattern: /^[A-Za-z][A-Za-z0-9]{3,63}$/u,
    order: 'text',
    organizationCodes: false,
    publicEntityStandsIn: false,
  },
  {
    type: 'ins-datasets',
    pattern: /^[A-Z0-9][A-Z0-9_.-]{0,63}$/u,
    order: 'text',
    organizationCodes: false,
    publicEntityStandsIn: false,
  },
  {
    type: 'ins-territories',
    pattern: /^[1-9][0-9]{0,5}$/u,
    order: 'numeric',
    organizationCodes: false,
    publicEntityStandsIn: false,
  },
  {
    type: 'elections',
    pattern: /^ro:[a-z]+:[0-9]{4}(?::[0-9]{4}-[0-9]{2}-[0-9]{2})?$/u,
    order: 'text',
    organizationCodes: false,
    publicEntityStandsIn: false,
  },
  {
    type: 'election-places',
    pattern: /^[1-9][0-9]{0,6}$/u,
    order: 'numeric',
    organizationCodes: false,
    publicEntityStandsIn: false,
  },
];

export type SitemapTypeName = (typeof SITEMAP_TYPES)[number]['type'];

const BY_NAME = new Map(SITEMAP_TYPES.map((spec) => [spec.type, spec]));

/** A step-1 type by its exact name, or null. */
export const sitemapType = (type: string): SitemapTypeSpec | null => BY_NAME.get(type) ?? null;

/**
 * A source module's candidates for one type: the keys whose detail page its own read answers.
 * Read-only; the kernel screens and guards whatever it returns. `signal` aborts when the build is
 * abandoned (its deadline, or the store closing): a source of several reads starts no further one.
 */
export interface SitemapListSource {
  readonly type: SitemapTypeName;
  listKeys(signal: AbortSignal): Promise<Result<readonly unknown[], ApiError>>;
}

export interface SitemapScreenCounts {
  readonly candidates: number;
  readonly duplicates: number;
  readonly droppedPattern: number;
  readonly droppedLongRun: number;
}

/**
 * The candidates of a type that are keys of it: strings matching its pattern whole and holding no
 * run of 11 or more digits, each once, in their first order. Nothing is trimmed or fixed.
 */
export const screenKeys = (
  spec: SitemapTypeSpec,
  candidates: readonly unknown[]
): { readonly kept: string[]; readonly counts: SitemapScreenCounts } => {
  const seen = new Set<string>();
  const kept: string[] = [];
  let duplicates = 0;
  let droppedPattern = 0;
  let droppedLongRun = 0;
  for (const candidate of candidates) {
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
};

const byCodeUnit = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

/** Numeric keys hold no leading zero (their patterns), so a shorter one is the smaller. */
const byValue = (a: string, b: string): number =>
  a.length !== b.length ? a.length - b.length : byCodeUnit(a, b);

/** The keys in their type's order, as a new array: the same on every pod, no collation. */
export const orderKeys = (spec: SitemapTypeSpec, keys: readonly string[]): string[] =>
  [...keys].sort(spec.order === 'numeric' ? byValue : byCodeUnit);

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
 * no 11-digit run, strictly in the type's order (so each once), within one part for step 1, and
 * no key the natural-person-form function gives (`personCodes`, counted by the caller over the
 * final list). The failure names a cause, never a key.
 */
export const checkFinalList = (
  spec: SitemapTypeSpec,
  keys: readonly string[],
  personCodes: number
): Result<void, string> => {
  if (keys.length > SITEMAP_PART_SIZE) return err('more keys than one part holds');
  if (personCodes !== 0) return err('a natural-person form on the final list');
  const compare = spec.order === 'numeric' ? byValue : byCodeUnit;
  for (let i = 0; i < keys.length; i += 1) {
    const key = keys[i] ?? '';
    if (ELEVEN_DIGIT_RUN.test(key)) return err('a run of 11 or more digits on the final list');
    if (!spec.pattern.test(key)) return err('a key off the type pattern on the final list');
    if (i > 0 && compare(keys[i - 1] ?? '', key) >= 0) return err('the final list is not ordered');
  }
  return ok(undefined);
};
