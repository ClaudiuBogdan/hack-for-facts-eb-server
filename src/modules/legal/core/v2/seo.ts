/**
 * Act-page SEO signals: the act's Felul category, whether its page may be indexed, and the subject
 * line search heads and share cards may show (owner, 2026-12-04; the scrapper repo's decision
 * docs/domains/legislation/decisions/20261204-serve-the-act-category-an-indexing-flag-and-the-subject-line.md).
 *
 * INDEXING fails closed. OPEN only for a firm placement (not weak) in an allowlisted group, so a
 * group a later insights layer adds stays CLOSED until someone decides otherwise. Individual acts,
 * court decisions, unplaced or weak placements, acts missing from the current layer and the legacy
 * source are CLOSED. An act whose masthead holds a person marker, on ANY of its served forms, is
 * CLOSED too (owner, root's question tool 2026-12-04: "Close those acts"): in the subtitle or in a
 * plain line between the title and the issuer (owner, 2026-12-23). OPEN means
 * these rules passed, nothing more: it does not look for masked CNPs in the act's text (not
 * approved, 2026-12-04), and a given-name pair nulls the subject only.
 *
 * SUBJECT (personal-data's ruling, confirmed by the owner 2026-12-04): served only where indexing
 * is OPEN, CNPs masked with the legal fold rule, and null even then when that rule masks any other
 * number, 11 or more digits in a row remain, the line holds a person marker or a word that stands
 * before a name, or a given name sits next to another name word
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
 * The one indexing decision: the category first, then the act's mastheads (every served form's).
 * OPEN only when the category passes and no masthead holds a person marker, in its subtitle or in
 * the plain lines beside it. The masthead is never consulted for a category-closed act, so such an
 * act keeps its category reason.
 */
export const decideIndexing = (
  felul: LegalActFelul | null | undefined,
  mastheads: readonly Masthead[] = []
): LegalActIndexingDecision => {
  const category = categoryReason(felul);
  if (category !== null) return { indexing: 'CLOSED', reason: category };
  if (mastheads.some((m) => holdsPersonMarker(mastheadText(m)))) {
    return { indexing: 'CLOSED', reason: 'PERSON_MARKER' };
  }
  return { indexing: 'OPEN', reason: 'OPEN' };
};

/** `decideIndexing`'s OPEN or CLOSED. */
export const actIndexing = (
  felul: LegalActFelul | null | undefined,
  mastheads: readonly Masthead[] = []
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

/** What stands above an act's text on one served form, beside its title and its issuer. */
export interface Masthead {
  /** The line typed as the act's subtitle. */
  readonly subtitle: SubjectBlock | null;
  /** The other blocks between the title and the issuer: many acts write the same line there. */
  readonly lines: readonly SubjectBlock[];
}

/**
 * The masthead's kinds, in the order the Portal writes them above the act's text. The masthead read
 * sends the leading blocks of these kinds, and the lines before the issuer (shell/repo/v2/render-v2.ts).
 */
export const MASTHEAD_KINDS: ReadonlySet<string> = new Set([
  'titlu_act',
  'subtitlu_act',
  'emitent',
  'publicare',
]);

/** The kinds that end the lines under the title. */
export const MASTHEAD_ISSUER_KINDS: ReadonlySet<string> = new Set(['emitent', 'publicare']);

/** The kinds a plain line under the title has. */
export const MASTHEAD_LINE_KINDS: ReadonlySet<string> = new Set(['paragraf', 'nota']);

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
 * The blocks between the title and the issuer that are not the act's subtitle (a second one is a
 * line like the others). None unless the masthead opens with the title and reaches the issuer
 * through masthead and plain lines only: otherwise they are the act's own text. `cut`: the read
 * stopped at a block it could not check, so the lines before it count although no issuer follows.
 */
const mastheadLines = (
  blocks: readonly SubjectBlock[],
  subtitle: SubjectBlock | null,
  cut: boolean
): readonly SubjectBlock[] => {
  if (blocks[0]?.kind !== 'titlu_act') return [];
  const lines: SubjectBlock[] = [];
  for (const block of blocks.slice(1)) {
    if (MASTHEAD_ISSUER_KINDS.has(block.kind)) return lines;
    if (!MASTHEAD_KINDS.has(block.kind) && !MASTHEAD_LINE_KINDS.has(block.kind)) return [];
    if (block !== subtitle) lines.push(block);
  }
  return cut ? lines : [];
};

/** The masthead of a component's first chunk, from its leading blocks (`cut`: see `mastheadLines`). */
export const mastheadOf = (blocks: readonly SubjectBlock[], cut = false): Masthead => {
  const subtitle = mastheadSubtitle(blocks);
  return { subtitle, lines: mastheadLines(blocks, subtitle, cut) };
};

/** The text of the subtitle and of every line beside it, as a reader sees it. */
const mastheadText = ({ subtitle, lines }: Masthead): string =>
  [...(subtitle === null ? [] : [subtitle]), ...lines].map((b) => foldText(b, ' ')).join(' ');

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

/** One of the forms between non-alphanumerics (Unicode classes) or the line's ends. */
const delimited = (forms: readonly string[]): RegExp =>
  new RegExp(
    `(?<![\\p{L}\\p{N}])(?:${forms.map((m) => escapeRe(m).replace(/ /gu, '\\s+')).join('|')})(?![\\p{L}\\p{N}])`,
    'u'
  );
const PERSON_MARKER_RE = delimited(PERSON_MARKERS);

/**
 * Words that stand before a name, diacritics folded, exact forms (personal-data's rule,
 * 2026-12-23). For the subject only: they never close an act.
 */
const NAME_WORD_RE = delimited([
  'candidat',
  'candidatul',
  'candidatului',
  'candidata',
  'candidatei',
]);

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
        | 'not_open'
        | 'no_subtitle'
        | 'empty'
        | 'long_digit_run'
        | 'person_marker'
        | 'name_word'
        | 'given_name';
    };

/**
 * The one decision on the subject line (personal-data's ruling): null unless the act's indexing
 * is OPEN; else the subtitle's text with CNPs masked by the legal fold rule and whitespace
 * collapsed, null when 11+ digits in a row remain, it holds a person marker or a word that stands
 * before a name, or a given name sits next to another name word. `reason` is for counts only and never served.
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
  if (NAME_WORD_RE.test(foldDiacritics(text))) return { subject: null, reason: 'name_word' };
  if (holdsGivenNamePair(text)) return { subject: null, reason: 'given_name' };
  return { subject: text };
};

/** The served subject: `decideSubject`'s text, or null. */
export const servedSubject = (
  indexing: LegalActIndexing | null,
  subtitle: SubjectBlock | null
): string | null => decideSubject(indexing, subtitle).subject;
