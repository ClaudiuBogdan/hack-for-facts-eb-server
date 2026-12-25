/**
 * Act-page SEO signals: the act's Felul category, whether its page may be indexed, and the subject
 * line search heads and share cards may show (owner, 2026-12-04; the scrapper repo's decision
 * docs/domains/legislation/decisions/20261204-serve-the-act-category-an-indexing-flag-and-the-subject-line.md).
 *
 * INDEXING fails closed. OPEN only for a firm placement (not weak) in an allowlisted group, so a
 * group a later insights layer adds stays CLOSED until someone decides otherwise. Individual acts,
 * court decisions, unplaced or weak placements, acts missing from the current layer and the legacy
 * source are CLOSED. An act whose masthead names a person, on ANY of its served forms, is CLOSED
 * too (owner, root's question tool 2026-12-04: "Close those acts"): a form of address, a
 * citizenship decision or the correction of an award (owner, 2026-12-25), in the subtitle or in a
 * plain line between the title and the issuer (owner, 2026-12-23). OPEN means
 * these rules passed, nothing more: it does not look for masked CNPs in the act's text (not
 * approved, 2026-12-04), and a given-name pair nulls the subject only.
 *
 * SUBJECT (personal-data's ruling, confirmed by the owner 2026-12-04): served only where indexing
 * is OPEN, CNPs masked with the legal fold rule, and null even then when that rule masks any other
 * number, 11 or more digits in a row remain, a line holds a person marker or a word that stands
 * before a name, a given name sits next to another name word, or a name follows what a person is
 * (owner, root's question tool 2026-12-04: "Add the guard"; personal-data's rule, no context
 * exception). The subject is the typed subtitle, or the plain line many acts write in its place
 * (owner, 2026-12-23); the guards read every line under the title, shown or not. `servedSubject`
 * is the one function that decides it; any surface that carries the subject calls it.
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
 * OPEN only when the category passes and no masthead names a person (`namesPerson`), in its
 * subtitle or in the plain lines beside it. The masthead is never consulted for a category-closed
 * act, so such an act keeps its category reason.
 */
export const decideIndexing = (
  felul: LegalActFelul | null | undefined,
  mastheads: readonly Masthead[] = []
): LegalActIndexingDecision => {
  const category = categoryReason(felul);
  if (category !== null) return { indexing: 'CLOSED', reason: category };
  if (mastheads.some(namesPerson)) {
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

/** What stands above an act's text on one served form, beside its issuer. */
export interface Masthead {
  /** The act's title: its kind, number and date, on some acts with the subject. */
  readonly title: SubjectBlock | null;
  /** The line typed as the act's subtitle. */
  readonly subtitle: SubjectBlock | null;
  /** The other blocks between the title and the issuer: many acts write the same line there. */
  readonly lines: readonly SubjectBlock[];
  /** The title says the text corrects another act. */
  readonly correction: boolean;
  /** No issuer was seen after `lines`: they may be the act's own text. */
  readonly cut: boolean;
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
  const title = blocks[0]?.kind === 'titlu_act' ? blocks[0] : null;
  const correction = title !== null && CORRECTION_RE.test(foldDiacritics(lineOf(title)));
  return { title, subtitle, lines: mastheadLines(blocks, subtitle, cut), correction, cut };
};

/** The subtitle and every line beside it. */
const mastheadBlocks = ({ subtitle, lines }: Masthead): readonly SubjectBlock[] =>
  subtitle === null ? lines : [subtitle, ...lines];

/** Their text, as a reader sees it, without the title. */
export const mastheadText = (masthead: Masthead): string =>
  mastheadBlocks(masthead).map(lineOf).join(' ');

/** The title as a reader sees it. */
export const mastheadTitle = ({ title }: Masthead): string => (title === null ? '' : lineOf(title));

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

/** The block's text on one line, as a reader sees it. */
const lineOf = (block: SubjectBlock): string => foldText(block, ' ').replace(/\s+/gu, ' ').trim();

/**
 * Personal-data's markers, diacritics folded, exact forms (their inflections listed, never open
 * prefixes). A space stands for any run of whitespace.
 */
const NAMING_FORMS = [
  // a form of address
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
  // citizenship given or withdrawn
  'acordarea cetateniei',
  'acordarii cetateniei',
  'retragerea cetateniei',
  'retragerii cetateniei',
];
const AWARD_FORMS = ['decorarea', 'decorarii', 'conferirea', 'conferirii'];
const PERSON_MARKERS = [
  ...NAMING_FORMS,
  'numirea',
  'numirii',
  ...['eliberarea', 'eliberarii'].flatMap((w) =>
    ['functie', 'functia', 'functiile'].map((f) => `${w} din ${f}`)
  ),
  'revocarea',
  'revocarii',
  ...AWARD_FORMS,
  'gratierea',
  'gratierii',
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
 * Words that stand beside a name, diacritics folded, exact forms (personal-data's rule,
 * 2026-12-23 and 2026-12-24). For the subject only: they never close an act.
 */
const NAME_WORD_RE = delimited([
  'candidat',
  'candidatul',
  'candidatului',
  'candidata',
  'candidatei',
  'deputatului',
  'deputatei',
  'senatorului',
  'senatoarei',
  'impotriva romaniei',
]);

/** Combining marks removed, case kept: Ș and Ş both become S, ț and ţ t, ă a. */
const foldMarks = (text: string): string => text.normalize('NFD').replace(/\p{M}+/gu, '');

/** The same in lower case. */
export const foldDiacritics = (text: string): string => foldMarks(text).toLowerCase();

export const holdsPersonMarker = (text: string): boolean =>
  PERSON_MARKER_RE.test(foldDiacritics(text));

const NAMING_RE = delimited(NAMING_FORMS);
const AWARD_RE = delimited(AWARD_FORMS);

/**
 * Indexing checks for a form of address, a citizenship decision or a correction concerning an
 * award (measured on the acts the wider set closed, 2026-12-25). Subjects and search passages use
 * the wider set of person markers.
 */
const namesPerson = (masthead: Masthead): boolean => {
  const text = foldDiacritics(mastheadText(masthead));
  return NAMING_RE.test(text) || (masthead.correction && AWARD_RE.test(text));
};

/** The letters of a pattern in either case, where the pattern as a whole must tell the cases apart. */
const eitherCase = (pattern: string): string =>
  pattern.replace(/[a-z]/gu, (c) => `[${c}${c.toUpperCase()}]`);

/**
 * What a person is ("persoanei fizice", "cetățenilor români") directly before a capital letter, with
 * or without a comma between: a name follows (personal-data's rule, 2026-12-24).
 */
const NAMED_PERSON_RE = new RegExp(
  `(?<![\\p{L}\\p{N}])(?:${eitherCase('persoan(?:a|e|ei|ele|elor)')}\\s+${eitherCase('fizic(?:a|e)')}` +
    `|${eitherCase('cetat(?:ean(?:ul|ului|ca)?|eni(?:i|lor)?|ence(?:i|le|lor)?|ene(?:i|le|lor))')}\\s+${eitherCase('roman(?:a|e|i)?')})` +
    `(?!\\p{L})\\s*,?\\s*\\p{Lu}`,
  'u'
);

/** For the subject only: it never closes an act. */
const holdsNamedPerson = (text: string): boolean => NAMED_PERSON_RE.test(foldMarks(text));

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

// What a line under the title is when it is not the subject; every pattern reads the folded line.
/** The title of a correction. */
const CORRECTION_RE = /^rectificare(?!\p{L})/u;
/** A note on the version ("(actualizată până la data de ...)") or a footnote. */
const NOTE_RE = /^(?:\*|[(\s*]*actualizat[ae]?(?!\p{L})|\([\s*]*aplicabil[ae]?(?!\p{L}))/u;
/** The footnote signs a line ends in ("*)", "**),*1)"), and a comma left there: no part of the subject. */
const FOOTNOTE_SIGNS_RE = /(?:[\s,]|\*\p{Nd}?\)?)+$/u;
/** Nothing but the citation of an act: its kind, its number and its year. */
const CITATION_RE = new RegExp(
  '^\\(?(?:referitoare la |la )?' +
    '(?:legea?|ordonanta(?: de urgenta)?(?: a guvernului)?|hotararea?(?: guvernului)?' +
    '|ordin(?:ul)?|decret(?:ul)?(?:-lege)?|decizi[ae])' +
    '(?: nr\\.?)? ?\\p{Nd}[\\p{Nd}.]*(?: ?/ ?| din (?:\\p{Nd}{1,2} \\p{L}+ )?)\\p{Nd}{4}[ .)]*$',
  'u'
);

export type SubjectOutcome =
  | { readonly subject: string }
  | {
      readonly subject: null;
      readonly reason:
        | 'not_open'
        | 'no_line'
        | 'long_digit_run'
        | 'person_marker'
        | 'name_word'
        | 'given_name'
        | 'named_person'
        | 'correction'
        | 'note'
        | 'several_lines'
        | 'citation';
    };

const refused = (
  reason: Extract<SubjectOutcome, { readonly subject: null }>['reason']
): SubjectOutcome => ({ subject: null, reason });

/** The line with CNPs masked by the legal fold rule; null when a long number would remain. */
const maskedLine = (block: SubjectBlock): string | null => {
  // A masked number that is not a plain CNP says the line is not a subject: refused, as any other
  // long digit run is.
  for (const reading of [foldText(block, ' '), foldText(block, '')]) {
    if (
      actTextRanges(reading, { near: true }).some((r) => !isValidCnp(reading.slice(r.start, r.end)))
    )
      return null;
  }
  const masked =
    (maskCnpAcrossRuns({ blocks: [block] })['blocks'] as readonly SubjectBlock[])[0] ?? block;
  const line = lineOf(masked);
  // Both readings: digits that touch only in the source text count too.
  return LONG_DIGIT_RUN_RE.test(line) || LONG_DIGIT_RUN_RE.test(foldText(masked, '')) ? null : line;
};

/**
 * The one decision on the subject line (personal-data's ruling; the plain line: owner, 2026-12-23):
 * null unless the act's indexing is OPEN and every line under the title passes the guards: no long
 * number after CNPs are masked, no person marker, no word that stands before a name, no given name
 * next to another name word, no name after what a person is. Then the typed subtitle, else the one plain line that is no note, on
 * one line and without the footnote signs at its end. Null for the plain line of a correction, for a
 * line that only cites an act, and when several lines could be the subject: each may be half a sentence.
 * `reason` is for counts only and never served.
 */
export const decideSubject = (
  indexing: LegalActIndexing | null,
  masthead: Masthead
): SubjectOutcome => {
  if (indexing !== 'OPEN') return refused('not_open');
  const texts = new Map<SubjectBlock, string>();
  for (const block of mastheadBlocks(masthead)) {
    const line = maskedLine(block);
    if (line === null) return refused('long_digit_run');
    if (line !== '') texts.set(block, line);
  }
  if (LONG_DIGIT_RUN_RE.test([...texts.values()].join(''))) return refused('long_digit_run');
  const all = [...texts.values()].join(' ');
  if (holdsPersonMarker(all)) return refused('person_marker');
  if (NAME_WORD_RE.test(foldDiacritics(all))) return refused('name_word');
  if (holdsGivenNamePair(all)) return refused('given_name');
  if (holdsNamedPerson(all)) return refused('named_person');

  const { lines, correction, cut } = masthead;
  const subtitle =
    masthead.subtitle !== null && texts.has(masthead.subtitle) ? masthead.subtitle : null;
  if (subtitle === null && correction) return refused('correction');
  const written = subtitle !== null ? [subtitle] : cut ? [] : lines.filter((b) => texts.has(b));
  if (written.length === 0) return refused('no_line');
  const [line, ...others] = written
    .filter((b) => b.kind !== 'nota')
    .map((b) => texts.get(b) ?? '')
    .filter((text) => !NOTE_RE.test(foldDiacritics(text)));
  if (line === undefined) return refused('note');
  if (others.length > 0) return refused('several_lines');
  const subject = line.replace(FOOTNOTE_SIGNS_RE, '');
  if (subject === '') return refused('no_line');
  return CITATION_RE.test(foldDiacritics(subject)) ? refused('citation') : { subject };
};

/** The served subject: `decideSubject`'s text, or null. */
export const servedSubject = (
  indexing: LegalActIndexing | null,
  masthead: Masthead
): string | null => decideSubject(indexing, masthead).subject;
