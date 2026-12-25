/**
 * The digit mask of legislation texts, next to the API-wide CNP mask (`cnp.ts`), which stays as it
 * is for everything else.
 *
 * In a legislation text it replaces, with a placeholder of the same length:
 *  - every run of exactly 13 digits that touches no other digit;
 *  - a valid CNP written in groups on one line, one separator between two groups (a space, a
 *    no-break or thin space, a dot, a dash). A separator may not split the year, the month or the
 *    day, so an amount in thousands and a range of dates are left as they are.
 *
 * NEAR a code it also replaces the runs of 12 and 14 digits, and the groups that have a code's usual
 * shape give or take one digit, whatever their check digit. Alone, such numbers are mostly
 * accounts, so the act render applies this part only to a payload that holds a valid code or names
 * one ("CNP", "cod numeric personal": `holdsCodeContext`); a short text (a title, an excerpt, a
 * summary, a tool's answer) does not show its context, so there it always applies.
 *
 * NEAR a code, 12 to 14 single digits in the boxes of a form ("│1│2│") count as one number too.
 *
 * An excerpt can begin or end inside a number: the digits next to its edges are replaced too.
 *
 * The series and number of an identity card (`identity-card.ts`) are always replaced. Texts that are
 * not legislation can take this part alone (`cardsOnly`): the parliament's do.
 *
 * Directly behind "CNP" or "cod numeric personal" a number of 6 to 15 digits is replaced whatever its
 * check digit; a date is not.
 *
 * Only strings are read: a number is never legislation text. Identifiers a caller sends back or
 * compares (cursors, tokens, hashes) are kept by key.
 *
 * Pure: no I/O, no throws.
 */
import { isValidCnp } from './cnp.js';
import { cardRanges } from './identity-card.js';

/** Bumped whenever the rule changes, so a validator over masked text changes with it. */
export const ACT_TEXT_MASK_VERSION = '5';

const CNP_LENGTH = 13;

/** Half-open [start, end), in UTF-16 code units. */
export interface TextRange {
  readonly start: number;
  readonly end: number;
  /** The range is an identity card's series and number, not a code. */
  readonly card?: true;
}

/** What applies besides the two rules that always do. */
export interface ActTextOptions {
  /** The rules for text near a code. */
  readonly near?: boolean;
  /** The text is an excerpt: a number can be cut at either end. */
  readonly excerpt?: boolean;
  /** Only the identity cards: for a text that is not legislation. */
  readonly cardsOnly?: boolean;
}

const isDigit = (c: number): boolean => c >= 48 && c <= 57;

/** Space, no-break space, thin space, narrow no-break space, dot, hyphen, no-break hyphen, en dash. */
const SEPARATORS: ReadonlySet<number> = new Set([
  0x20, 0xa0, 0x2009, 0x202f, 0x2e, 0x2d, 0x2011, 0x2013,
]);

/** Whether a separator may stand after this many digits: never inside the year, month or day. */
const mayBreakAfter = (digits: number): boolean =>
  digits === 1 || digits === 3 || digits === 5 || digits >= 7;

/** Sorted, with overlapping ranges joined; a card that overlaps a code counts as the code. */
export const mergeRanges = (ranges: readonly TextRange[]): TextRange[] => {
  const sorted = [...ranges].sort((a, b) => a.start - b.start);
  const merged: TextRange[] = [];
  for (const range of sorted) {
    const last = merged[merged.length - 1];
    if (last !== undefined && range.start < last.end) {
      merged[merged.length - 1] = {
        start: last.start,
        end: Math.max(last.end, range.end),
        ...(last.card === true && range.card === true && { card: true }),
      };
    } else merged.push(range);
  }
  return merged;
};

/** The ranges to mask in one chain of digit groups, each one separator away from the next. */
const rangesInChain = (text: string, groups: readonly TextRange[], out: TextRange[]): void => {
  for (let i = 0; i < groups.length; i += 1) {
    const first = groups[i];
    if (first === undefined) continue;
    let digits = text.slice(first.start, first.end);
    if (digits.length === CNP_LENGTH) out.push(first);
    for (let j = i + 1; j < groups.length && digits.length < CNP_LENGTH; j += 1) {
      const next = groups[j];
      if (next === undefined || !mayBreakAfter(digits.length)) break;
      digits += text.slice(next.start, next.end);
      if (digits.length === CNP_LENGTH && isValidCnp(digits))
        out.push({ start: first.start, end: next.end });
    }
  }
};

/** The usual groupings of a code. The one of seven groups counts near a code only with dots. */
const CODE_SHAPES: readonly (readonly number[])[] = [
  [1, 2, 2, 2, 6],
  [7, 2, 4],
  [1, 6, 6],
];
const DOTTED_SHAPE: readonly number[] = [1, 2, 2, 2, 2, 2, 2];

/** Whether the groups from `at` have the shape's sizes, at most one digit off in one group. */
const hasShape = (groups: readonly TextRange[], at: number, shape: readonly number[]): boolean => {
  if (at + shape.length > groups.length) return false;
  let off = 0;
  for (let k = 0; k < shape.length; k += 1) {
    const group = groups[at + k];
    if (group === undefined) return false;
    off += Math.abs(group.end - group.start - (shape[k] ?? 0));
    if (off > 1) return false;
  }
  return true;
};

const nearRangesInChain = (text: string, groups: readonly TextRange[], out: TextRange[]): void => {
  const push = (at: number, count: number): void => {
    const first = groups[at];
    const last = groups[at + count - 1];
    if (first !== undefined && last !== undefined) out.push({ start: first.start, end: last.end });
  };
  groups.forEach((group, i) => {
    const length = group.end - group.start;
    if (length === CNP_LENGTH - 1 || length === CNP_LENGTH + 1) out.push(group);
    for (const shape of CODE_SHAPES) if (hasShape(groups, i, shape)) push(i, shape.length);
    // Seven groups of two digits are a budget classification.
    if (
      length === 1 &&
      hasShape(groups, i, DOTTED_SHAPE) &&
      groups.slice(i, i + DOTTED_SHAPE.length - 1).every((g) => text.charCodeAt(g.end) === 0x2e)
    )
      push(i, DOTTED_SHAPE.length);
  });
};

/**
 * Single digits, one box line between two of them, perhaps with spaces beside it. Digits with only a
 * line break or a space between them are the numbers of a form's fields.
 */
const BOXED_DIGITS =
  /(?<![0-9])[0-9](?:[ \u00a0\u2009\u202f]*[│┃|¦][ \u00a0\u2009\u202f]*[0-9](?![0-9]))+/gu;

const boxedRanges = (text: string, out: TextRange[]): void => {
  for (const { index, 0: boxes } of text.matchAll(BOXED_DIGITS)) {
    const digits = boxes.replace(/[^0-9]/gu, '').length;
    if (Math.abs(digits - CNP_LENGTH) <= 1) out.push({ start: index, end: index + boxes.length });
  }
};

/** The maximal chains of digit groups, each group one separator away from the next. */
const digitChains = (text: string): TextRange[][] => {
  const chains: TextRange[][] = [];
  let chain: TextRange[] = [];
  let i = 0;
  while (i < text.length) {
    if (!isDigit(text.charCodeAt(i))) {
      i += 1;
      continue;
    }
    let j = i;
    while (j < text.length && isDigit(text.charCodeAt(j))) j += 1;
    const previous = chain[chain.length - 1];
    if (
      previous !== undefined &&
      !(i === previous.end + 1 && SEPARATORS.has(text.charCodeAt(previous.end)))
    ) {
      chains.push(chain);
      chain = [];
    }
    chain.push({ start: i, end: j });
    i = j;
  }
  if (chain.length > 0) chains.push(chain);
  return chains;
};

/** A cut number shows at most this many of its digits, and fewer than the second say nothing. */
const EDGE_DIGITS_MAX = CNP_LENGTH - 1;
const EDGE_DIGITS_MIN = 6;
/** What may stand between an excerpt's end and its first or last digit. */
const EDGE_FILL = /^[\s.\u2026\u2010-\u2013-]*$/u;

const YEAR = '(?:19|20)[0-9]{2}';
/** A whole chain that is a date, a range of years or an amount in thousands: not a cut number. */
const PLAIN_CHAIN = new RegExp(
  [
    `(?:0?[1-9]|[12][0-9]|3[01])[.-](?:0?[1-9]|1[0-2])[.-]${YEAR}`,
    `${YEAR}-(?:0[1-9]|1[0-2])-(?:0[1-9]|[12][0-9]|3[01])`,
    `${YEAR}[-\\u2013]${YEAR}`,
    '[1-9][0-9]{0,2}(?:([. \\u00a0])[0-9]{3})(?:\\1[0-9]{3})*',
  ]
    .map((form) => `^${form}$`)
    .join('|'),
  'u'
);

/** The digit groups next to one end of an excerpt, or null when they are too few to matter. */
const edgeRange = (groups: readonly TextRange[]): TextRange | null => {
  let digits = 0;
  let start = Number.POSITIVE_INFINITY;
  let end = 0;
  for (const group of groups) {
    const length = group.end - group.start;
    if (digits + length > EDGE_DIGITS_MAX) break;
    digits += length;
    start = Math.min(start, group.start);
    end = Math.max(end, group.end);
  }
  return digits >= EDGE_DIGITS_MIN ? { start, end } : null;
};

const excerptEdges = (text: string, chains: readonly (readonly TextRange[])[]): TextRange[] => {
  const out: TextRange[] = [];
  const isPlain = (chain: readonly TextRange[]): boolean =>
    PLAIN_CHAIN.test(text.slice(chain[0]?.start, chain[chain.length - 1]?.end));
  const first = chains[0];
  const last = chains[chains.length - 1];
  if (
    first?.[0] !== undefined &&
    EDGE_FILL.test(text.slice(0, first[0].start)) &&
    !isPlain(first)
  ) {
    const range = edgeRange(first);
    if (range !== null) out.push(range);
  }
  const end = last?.[last.length - 1]?.end;
  if (
    last !== undefined &&
    end !== undefined &&
    EDGE_FILL.test(text.slice(end)) &&
    !isPlain(last)
  ) {
    const range = edgeRange([...last].reverse());
    if (range !== null) out.push(range);
  }
  return out;
};

/** "CNP", "C.N.P.", "cod numeric personal" and its inflected forms. */
const LABEL =
  '(?<!\\p{L})(?:C[\\s.]{0,3}N[\\s.]{0,3}P(?:-?(?:ul|ului|uri|urile|urilor))?(?!\\p{L})|cod(?:ul|ului|uri|urile|urilor)?[\\s-]+numerice?[\\s-]+personale?(?!\\p{L}))';
/**
 * Beside a tax code ("cod fiscal/CNP", "CUI (CNP)") the number can be that one. Asked only where a
 * label can start and with few spaces, so that a long run of them costs nothing.
 */
const NOT_A_PAIR =
  '(?=c)(?<!(?:fiscal(?:ă|a\\u0306?)?|(?:î|i\\u0302?)nregistrare|C\\.?\\s?U\\.?\\s?I\\.?|C\\.?\\s?I\\.?\\s?F\\.?|C\\.?\\s?F\\.?|N\\.?\\s?I\\.?\\s?F\\.?)\\s{0,5}(?:[/(,-]|sau|(?:ș|s\\u0326?)i)\\s{0,5})';
/** Directly behind the label, only signs and at most "nr." between: groups of digits, one sign apart. No amount. */
const LABELLED = new RegExp(
  `${NOT_A_PAIR}${LABEL}([^\\p{L}\\p{Nd}]{0,40}(?:(?:nr|num(?:ă|a\\u0306?)r(?:ul)?)(?!\\p{L})[^\\p{L}\\p{Nd}]{0,10})?)([0-9]+(?:[-\\u2010\\u2011\\u2013/ \\u00a0][0-9]+)*)(?!\\p{Nd})(?!\\s?(?:lei|euro|ron)(?!\\p{L}))`,
  'giu'
);
const LABELLED_DIGITS_MIN = 6;
const LABELLED_DIGITS_MAX = 15;

/**
 * How much of the groups behind a label is one number: those that hyphens join, or, when the first one
 * is long, all that give the 13 digits of a code together ("1234567/890123"). Otherwise a paper has its
 * date behind a slash or a space, and a form its single digits.
 */
const numberLength = (groups: string): number => {
  const hyphened = /^[0-9]+(?:[^0-9/\s][0-9]+)*/u.exec(groups)?.[0].length ?? 0;
  if (!/^[0-9]{6}/u.test(groups)) return hyphened;
  let digits = 0;
  for (const { index, 0: group } of groups.matchAll(/[0-9]+/gu)) {
    digits += group.length;
    if (digits === CNP_LENGTH) return index + group.length;
    if (digits > CNP_LENGTH) break;
  }
  return hyphened;
};

/** Numbers of 6 to 15 digits directly behind the label, whatever their check digit; no dates. */
const labelledRanges = (text: string, out: TextRange[]): void => {
  for (const { index, 0: all, 1: between = '', 2: groups = '' } of text.matchAll(LABELLED)) {
    // The label of a placeholder: what stands behind it was read with the first pass.
    if (text[index - 1] === '[' && between.startsWith('*')) continue;
    const start = index + all.length - groups.length;
    const number = groups.slice(0, numberLength(groups));
    const digits = number.replace(/[^0-9]/gu, '').length;
    if (digits < LABELLED_DIGITS_MIN || digits > LABELLED_DIGITS_MAX || PLAIN_CHAIN.test(number))
      continue;
    out.push({ start, end: start + number.length });
  }
};

/** What the rule masks in `text`, sorted and disjoint. */
export const actTextRanges = (text: string, options: ActTextOptions = {}): TextRange[] => {
  const out: TextRange[] = cardRanges(text, options.excerpt).map((range) => ({
    ...range,
    card: true,
  }));
  if (options.cardsOnly === true) return mergeRanges(out);
  labelledRanges(text, out);
  const chains = digitChains(text);
  for (const chain of chains) {
    rangesInChain(text, chain, out);
    // Every window counts, also one that overlaps a code already found: that code can be a chance
    // join of the ends of two numbers. The group beside a code is masked with it now and then.
    if (options.near === true) nearRangesInChain(text, chain, out);
  }
  if (options.near === true) boxedRanges(text, out);
  if (options.excerpt === true)
    for (const range of excerptEdges(text, chains))
      // The digits of a card at the edge are known already; more digits beside it count.
      if (!out.some((r) => r.card === true && r.start <= range.start && range.end <= r.end))
        out.push(range);
  return mergeRanges(out);
};

const CODE_LABEL = new RegExp(LABEL, 'iu');

/** Whether a text holds a valid code, in one piece or in groups, or names one. */
export const holdsCodeContext = (text: string): boolean =>
  CODE_LABEL.test(text) ||
  digitChains(text).some((chain) => {
    const found: TextRange[] = [];
    rangesInChain(text, chain, found);
    return found.some(({ start, end }) =>
      isValidCnp(text.slice(start, end).replace(/[^0-9]/gu, ''))
    );
  });

/** Whether any string of a JSON-shaped value does, `skippedKey`'s aside. */
export const holdsCodeContextDeep = (value: unknown, skippedKey?: string): boolean => {
  if (typeof value === 'string') return holdsCodeContext(value);
  if (typeof value !== 'object' || value === null) return false;
  return Object.entries(value).some(
    ([key, child]) => key !== skippedKey && holdsCodeContextDeep(child, skippedKey)
  );
};

/** `[CNP********]` for 13 characters, more stars for a longer range; `[CI***…]` for a card. */
const placeholderOf = ({ start, end, card }: TextRange): string => {
  const name = card === true ? '[CI' : '[CNP';
  return `${name}${'*'.repeat(end - start - name.length - 1)}]`;
};

/** `text` with each range (sorted, disjoint) replaced by a placeholder of its length. */
export const replaceRanges = (text: string, ranges: readonly TextRange[]): string => {
  const parts: string[] = [];
  let last = 0;
  for (const range of ranges) {
    parts.push(text.slice(last, range.start), placeholderOf(range));
    last = range.end;
  }
  parts.push(text.slice(last));
  return parts.join('');
};

/** The search engine's highlight marks around a matched word. */
const HIGHLIGHT_MARKS = /<\/?em>|[⟦⟧]/gu;

/** A web address and nothing else: its digits (a time stamp, a file name) are not text. */
const WEB_ADDRESS = /^https?:\/\/\S+$/u;

/**
 * One legislation text, masked; `near` unless told otherwise. A highlighted excerpt is read without
 * its marks, which can stand between two groups; when something is masked, the excerpt comes back
 * without them. A web address keeps to the rules that always apply.
 */
export const maskActText = (text: string, options: ActTextOptions = { near: true }): string => {
  const plain = text.replace(HIGHLIGHT_MARKS, '');
  const ranges = actTextRanges(
    plain,
    WEB_ADDRESS.test(plain) ? { cardsOnly: options.cardsOnly === true } : options
  );
  return ranges.length === 0 ? text : replaceRanges(plain, ranges);
};

/** Keys whose string values are not text: a caller sends them back or compares them. */
export const ACT_TEXT_KEPT_KEYS: ReadonlySet<string> = new Set([
  'cursor',
  'endCursor',
  'next',
  'nextCursor',
  'startCursor',
  'generationToken',
  'textSha256',
  'text_sha256',
  'body_sha256',
  'sha256',
  'contentKey',
  'formKey',
  'moActKey',
  'sourceMoActKey',
  'targetMoActKey',
  'mo_act_key',
  'source_mo_act_key',
  'target_mo_act_key',
]);

/** A digest or a UUID and nothing else, under any key: its digits are not a number. */
const DIGEST = /^(?:(?=.*[a-f])[0-9a-f]{32,128}|[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12})$/iu;
const WHITESPACE = /\s/u;

/** Whether the string under `key` is an identifier: kept whole. Text under such a key is masked. */
const isIdentifier = (key: string, value: string): boolean =>
  DIGEST.test(value) || (ACT_TEXT_KEPT_KEYS.has(key) && !WHITESPACE.test(value));

/** The key of a search hit's excerpt, in GraphQL and in the tools' answers. */
const EXCERPT_KEY = 'snippet';
/** The key of the first part of a speech; in legislation a summary is a whole text. */
const SPEECH_PART_KEY = 'summary';

export interface ActTextDeepOptions {
  /** The rules for text near a code (default: yes). */
  readonly near?: boolean;
  /** Only the identity cards: for texts that are not legislation. */
  readonly cardsOnly?: boolean;
  /** The key the value itself stands under (a GraphQL field's name). */
  readonly key?: string;
  /** A key whose values the caller has masked itself. */
  readonly skippedKey?: string;
}

/**
 * A JSON-shaped value with every string masked as legislation text, except identifiers. An object
 * with `toJSON` is read through it. Copy-on-write: a value with nothing to mask is returned
 * as is.
 */
export const maskActTextDeep = <T>(value: T, options: ActTextDeepOptions = {}): T => {
  const { near = true, cardsOnly = false } = options;
  const walk = (node: unknown, key: string): unknown => {
    if (typeof node === 'string')
      return isIdentifier(key, node)
        ? node
        : maskActText(node, {
            near,
            cardsOnly,
            excerpt: key === EXCERPT_KEY || (cardsOnly && key === SPEECH_PART_KEY),
          });
    if (typeof node !== 'object' || node === null) return node;
    const toJson = (node as { toJSON?: unknown }).toJSON;
    if (typeof toJson === 'function') {
      const json: unknown = (toJson as (key: string) => unknown).call(node, key);
      if (json !== node) {
        const masked = walk(json, key);
        return masked === json ? node : masked;
      }
    }
    if (Array.isArray(node)) {
      let copy: unknown[] | undefined;
      node.forEach((child: unknown, index) => {
        const masked = walk(child, key);
        if (masked === child) return;
        copy ??= [...(node as unknown[])];
        copy[index] = masked;
      });
      return copy ?? node;
    }
    let copy: Record<string, unknown> | undefined;
    for (const [name, child] of Object.entries(node)) {
      if (name === options.skippedKey) continue;
      const masked = walk(child, name);
      if (masked === child) continue;
      copy ??= { ...node };
      copy[name] = masked;
    }
    return copy ?? node;
  };
  return walk(value, options.key ?? '') as T;
};

/** Arguments that carry a cursor, not a search. */
const CURSOR_ARGUMENTS: ReadonlySet<string> = new Set(['after', 'cursor']);

/**
 * Whether a search input holds a number the rules that always apply would mask: such a search is
 * refused, so its answer says nothing about the number.
 */
export const inputHoldsMaskedNumber = (
  value: unknown,
  options: Pick<ActTextOptions, 'cardsOnly'> = {}
): boolean => {
  if (typeof value === 'string')
    return !DIGEST.test(value) && actTextRanges(value, options).length > 0;
  if (typeof value !== 'object' || value === null) return false;
  return Object.entries(value).some(
    ([key, child]) => !CURSOR_ARGUMENTS.has(key) && inputHoldsMaskedNumber(child, options)
  );
};
