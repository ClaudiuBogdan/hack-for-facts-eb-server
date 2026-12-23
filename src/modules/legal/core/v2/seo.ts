/**
 * Act-page SEO signals: the act's Felul category, whether its page may be indexed, and the subject
 * line search heads and share cards may show (owner, 2026-12-04; the scrapper repo's decision
 * docs/domains/legislation/decisions/20261204-serve-the-act-category-an-indexing-flag-and-the-subject-line.md).
 *
 * INDEXING fails closed. OPEN only for a firm placement (not weak) in an allowlisted group, so a
 * group a later insights layer adds stays CLOSED until someone decides otherwise. Individual acts,
 * court decisions, unplaced or weak placements, acts missing from the current layer and the legacy
 * source are CLOSED. An act whose masthead subtitle holds a person marker, on ANY of its served
 * forms, is CLOSED too (owner, root's question tool 2026-12-04: "Close those acts"). OPEN means
 * these rules passed, nothing more: it does not look for masked CNPs in the act's text (not
 * approved, 2026-12-04), and a given-name pair nulls the subject only.
 *
 * SUBJECT (personal-data's ruling, confirmed by the owner 2026-12-04): served only where indexing
 * is OPEN, CNPs masked with the legal fold rule, and null even then when that rule masks any other
 * number, 11 or more digits in a row remain, the line holds a person marker, or a given name sits next to another name word
 * (owner, root's question tool 2026-12-04: "Add the guard"; personal-data's rule, no context
 * exception). `servedSubject` is the one function that decides it; any surface that carries the
 * subject calls it.
 */
import { actTextRanges } from '@/common/privacy/act-text.js';
import { isValidCnp } from '@/common/privacy/cnp.js';

import { GIVEN_NAME_TOKENS, NAME_TOKENS } from './seo-names.js';
import { maskCnpAcrossRuns } from '../mask-runs.js';

export interface LegalActFelul {
  readonly group: string;
  readonly kind: string;
  /** The placement rests on one of the layer's own weak bases: read it as uncertain. */
  readonly weak: boolean;
}

export type LegalActIndexing = 'OPEN' | 'CLOSED';

/** The Felul groups whose firm placements may be indexed. An allowlist: anything else is CLOSED. */
export const INDEXING_OPEN_GROUPS: ReadonlySet<string> = new Set([
  'rule-making',
  'budget-property-organisation',
  'procedure',
  'reports-notices',
]);

/**
 * Why an act is OPEN or CLOSED (owner, 2026-12-04, root's question tool: "Yes, build it"). The client noindexes
 * only PERSON_MARKER acts ("Only person-marked (0.2%)") and fails closed on anything it does not know.
 */
export type LegalActIndexingReason =
  | 'OPEN'
  | 'PERSON_MARKER'
  | 'INDIVIDUAL'
  | 'COURT'
  | 'WEAK'
  | 'UNPLACED'
  | 'OTHER_GROUP'
  | 'NOT_PLACED'
  | 'LEGACY_SOURCE'
  | 'SEVERAL_ACTS';

export interface LegalActIndexingDecision {
  readonly indexing: LegalActIndexing;
  readonly reason: LegalActIndexingReason;
}

/**
 * The category's reason to close, or null when the category rule passes (a firm placement in an
 * allowlisted group). A weak placement reads WEAK whatever its group.
 */
export const categoryReason = (
  felul: LegalActFelul | null | undefined
): LegalActIndexingReason | null => {
  if (felul == null) return 'NOT_PLACED';
  if (felul.weak) return 'WEAK';
  if (INDEXING_OPEN_GROUPS.has(felul.group)) return null;
  if (felul.group === 'individual') return 'INDIVIDUAL';
  if (felul.group === 'court') return 'COURT';
  if (felul.group === 'unplaced') return 'UNPLACED';
  return 'OTHER_GROUP';
};

/** The category rule alone: a firm placement in an allowlisted group; no placement fails it. */
export const categoryOpen = (felul: LegalActFelul | null | undefined): boolean =>
  categoryReason(felul) === null;

/**
 * The one indexing decision: the category first, then the act's masthead subtitles (`mastheads`,
 * every served form's, null where a form has none). OPEN only when the category passes and no
 * subtitle holds a person marker. The masthead is never consulted for a category-closed act, so
 * such an act keeps its category reason.
 */
export const decideIndexing = (
  felul: LegalActFelul | null | undefined,
  mastheads: readonly (SubjectBlock | null)[] = []
): LegalActIndexingDecision => {
  const category = categoryReason(felul);
  if (category !== null) return { indexing: 'CLOSED', reason: category };
  if (mastheads.some((b) => b !== null && holdsPersonMarker(foldText(b, ' ')))) {
    return { indexing: 'CLOSED', reason: 'PERSON_MARKER' };
  }
  return { indexing: 'OPEN', reason: 'OPEN' };
};

/** `decideIndexing`'s OPEN or CLOSED. */
export const actIndexing = (
  felul: LegalActFelul | null | undefined,
  mastheads: readonly (SubjectBlock | null)[] = []
): LegalActIndexing => decideIndexing(felul, mastheads).indexing;

// ── subject ──────────────────────────────────────────────────────────────────────

interface SubjectRun {
  readonly text: string;
  readonly span: readonly [number, number];
  readonly sep?: string;
}
/** A stored or served TLDF block, as far as the subject needs it. */
export interface SubjectBlock {
  readonly kind: string;
  readonly span: readonly [number, number];
  readonly content?: readonly SubjectRun[];
  readonly children?: readonly SubjectBlock[];
}

/**
 * The masthead's kinds, in the order the Portal writes them above the act's text. The masthead read
 * sends only the leading blocks of these kinds (shell/repo/v2/render-v2.ts).
 */
export const MASTHEAD_KINDS: ReadonlySet<string> = new Set([
  'titlu_act',
  'subtitlu_act',
  'emitent',
  'publicare',
]);

/**
 * The masthead's subtitle (`subtitlu_act`, the Portal's S_HDR line) among the leading masthead
 * blocks of a component's first chunk; null when the masthead has none. A later block of that
 * kind (an annex's own masthead) is never taken for the act's.
 */
export const mastheadSubtitle = (blocks: readonly SubjectBlock[]): SubjectBlock | null => {
  for (const block of blocks) {
    if (!MASTHEAD_KINDS.has(block.kind)) return null;
    if (block.kind === 'subtitlu_act') return block;
  }
  return null;
};

/**
 * The block's reading text: runs and children by span start, a run first at an equal start.
 * `joiner` goes before a child's text: '' gives the source text, ' ' the text a reader sees.
 */
const foldText = (block: SubjectBlock, joiner: string): string => {
  const items: { start: number; order: number; run?: SubjectRun; child?: SubjectBlock }[] = [
    ...(block.content ?? []).map((run) => ({ start: run.span[0], order: 0, run })),
    ...(block.children ?? []).map((child) => ({ start: child.span[0], order: 1, child })),
  ];
  items.sort((a, b) => (a.start === b.start ? a.order - b.order : a.start - b.start));
  let text = '';
  for (const item of items) {
    if (item.run !== undefined) text += (item.run.sep ?? '') + item.run.text;
    else if (item.child !== undefined) text += joiner + foldText(item.child, joiner) + joiner;
  }
  return text;
};

/**
 * Personal-data's markers, diacritics folded, exact forms (their inflections listed, never open
 * prefixes). A space stands for any run of whitespace.
 */
const PERSON_MARKERS = [
  'domnul',
  'domnului',
  'doamna',
  'doamnei',
  'dl.',
  'd-l',
  'dna',
  'd-na',
  'd-lui',
  'd-nei',
  'numirea',
  'numirii',
  ...['eliberarea', 'eliberarii'].flatMap((w) =>
    ['functie', 'functia', 'functiile'].map((f) => `${w} din ${f}`)
  ),
  'revocarea',
  'revocarii',
  'decorarea',
  'decorarii',
  'conferirea',
  'conferirii',
  'gratierea',
  'gratierii',
  'acordarea cetateniei',
  'acordarii cetateniei',
  'retragerea cetateniei',
  'retragerii cetateniei',
];

// '-' needs no escape outside a class (and the u flag refuses `\-` there).
const escapeRe = (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&');

/** A marker between non-alphanumerics (Unicode classes) or the line's ends. */
const PERSON_MARKER_RE = new RegExp(
  `(?<![\\p{L}\\p{N}])(?:${PERSON_MARKERS.map((m) => escapeRe(m).replace(/ /gu, '\\s+')).join('|')})(?![\\p{L}\\p{N}])`,
  'u'
);

/** Lower case, combining marks removed: ș and ş both become s, ț and ţ t, ă a. */
export const foldDiacritics = (text: string): string =>
  text
    .normalize('NFD')
    .replace(/\p{M}+/gu, '')
    .toLowerCase();

export const holdsPersonMarker = (text: string): boolean =>
  PERSON_MARKER_RE.test(foldDiacritics(text));

const GIVEN_NAMES: ReadonlySet<string> = new Set(GIVEN_NAME_TOKENS);
const ANY_NAMES: ReadonlySet<string> = new Set([...GIVEN_NAME_TOKENS, ...NAME_TOKENS]);

/**
 * A given name immediately next to (either side) another name word, on the folded line split on
 * every run of non-letters (digits, punctuation, hyphens and spaces all separate). Case does not
 * matter, and no place or institution word exempts a pair: it fails closed.
 */
export const holdsGivenNamePair = (text: string): boolean => {
  const tokens = foldDiacritics(text)
    .split(/[^\p{L}]+/u)
    .filter((t) => t !== '');
  return tokens.some(
    (t, i) =>
      GIVEN_NAMES.has(t) &&
      (ANY_NAMES.has(tokens[i - 1] ?? '') || ANY_NAMES.has(tokens[i + 1] ?? ''))
  );
};

/** Digits left after masking that could still be an identifier. */
const LONG_DIGIT_RUN_RE = /\p{Nd}{11,}/u;

export type SubjectOutcome =
  | { readonly subject: string }
  | {
      readonly subject: null;
      readonly reason:
        'not_open' | 'no_subtitle' | 'empty' | 'long_digit_run' | 'person_marker' | 'given_name';
    };

/**
 * The one decision on the subject line (personal-data's ruling): null unless the act's indexing
 * is OPEN; else the subtitle's text with CNPs masked by the legal fold rule and whitespace
 * collapsed, null when 11+ digits in a row remain, it holds a person marker, or a given name
 * sits next to another name word. `reason` is for counts only and never served.
 */
export const decideSubject = (
  indexing: LegalActIndexing | null,
  subtitle: SubjectBlock | null
): SubjectOutcome => {
  if (indexing !== 'OPEN') return { subject: null, reason: 'not_open' };
  if (subtitle === null) return { subject: null, reason: 'no_subtitle' };
  // A masked number that is not a plain CNP says the line is not a subject: refused, as any other
  // long digit run is.
  for (const reading of [foldText(subtitle, ' '), foldText(subtitle, '')]) {
    if (
      actTextRanges(reading, { near: true }).some((r) => !isValidCnp(reading.slice(r.start, r.end)))
    )
      return { subject: null, reason: 'long_digit_run' };
  }
  const masked =
    (maskCnpAcrossRuns({ blocks: [subtitle] })['blocks'] as readonly SubjectBlock[])[0] ?? subtitle;
  const text = foldText(masked, ' ').replace(/\s+/gu, ' ').trim();
  if (text === '') return { subject: null, reason: 'empty' };
  // Both readings: digits that touch only in the source text count too.
  if (LONG_DIGIT_RUN_RE.test(text) || LONG_DIGIT_RUN_RE.test(foldText(masked, ''))) {
    return { subject: null, reason: 'long_digit_run' };
  }
  if (holdsPersonMarker(text)) return { subject: null, reason: 'person_marker' };
  if (holdsGivenNamePair(text)) return { subject: null, reason: 'given_name' };
  return { subject: text };
};

/** The served subject: `decideSubject`'s text, or null. */
export const servedSubject = (
  indexing: LegalActIndexing | null,
  subtitle: SubjectBlock | null
): string | null => decideSubject(indexing, subtitle).subject;
