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
 * Only strings are read: a number is never legislation text. Identifiers a caller sends back or
 * compares (cursors, tokens, hashes) are kept by key.
 *
 * Pure: no I/O, no throws.
 */
import { isValidCnp } from './cnp.js';

/** Bumped whenever the rule changes, so a validator over masked text changes with it. */
export const ACT_TEXT_MASK_VERSION = '1';

const CNP_LENGTH = 13;

/** Half-open [start, end), in UTF-16 code units. */
export interface TextRange {
  readonly start: number;
  readonly end: number;
}

const isDigit = (c: number): boolean => c >= 48 && c <= 57;

/** Space, no-break space, thin space, narrow no-break space, dot, hyphen, no-break hyphen, en dash. */
const SEPARATORS: ReadonlySet<number> = new Set([
  0x20, 0xa0, 0x2009, 0x202f, 0x2e, 0x2d, 0x2011, 0x2013,
]);

/** Whether a separator may stand after this many digits: never inside the year, month or day. */
const mayBreakAfter = (digits: number): boolean =>
  digits === 1 || digits === 3 || digits === 5 || digits >= 7;

/** Sorted, with overlapping ranges joined. */
export const mergeRanges = (ranges: readonly TextRange[]): TextRange[] => {
  const sorted = [...ranges].sort((a, b) => a.start - b.start);
  const merged: TextRange[] = [];
  for (const range of sorted) {
    const last = merged[merged.length - 1];
    if (last !== undefined && range.start < last.end) {
      merged[merged.length - 1] = { start: last.start, end: Math.max(last.end, range.end) };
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

/** What the rule masks in `text`, sorted and disjoint. */
export const actTextRanges = (text: string): TextRange[] => {
  const out: TextRange[] = [];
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
      rangesInChain(text, chain, out);
      chain = [];
    }
    chain.push({ start: i, end: j });
    i = j;
  }
  rangesInChain(text, chain, out);
  return mergeRanges(out);
};

/** `[CNP********]` for 13 characters, more stars for a longer range. */
export const placeholderOf = (length: number): string => `[CNP${'*'.repeat(length - 5)}]`;

/** `text` with each range (sorted, disjoint) replaced by a placeholder of its length. */
export const replaceRanges = (text: string, ranges: readonly TextRange[]): string => {
  const parts: string[] = [];
  let last = 0;
  for (const { start, end } of ranges) {
    parts.push(text.slice(last, start), placeholderOf(end - start));
    last = end;
  }
  parts.push(text.slice(last));
  return parts.join('');
};

/** The search engine's highlight marks around a matched word. */
const HIGHLIGHT_MARKS = /<\/?em>|[⟦⟧]/gu;

/**
 * One legislation text, masked. A highlighted excerpt is read without its marks, which can stand
 * between two groups; when something is masked, the excerpt comes back without them.
 */
export const maskActText = (text: string): string => {
  const plain = text.replace(HIGHLIGHT_MARKS, '');
  const ranges = actTextRanges(plain);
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

export interface ActTextDeepOptions {
  /** A key whose values the caller has masked itself. */
  readonly skippedKey?: string;
}

/**
 * A JSON-shaped value with every string masked as legislation text, except identifiers. An object
 * with `toJSON` is read through it. Copy-on-write: a value with nothing to mask is returned
 * as is.
 */
export const maskActTextDeep = <T>(value: T, options: ActTextDeepOptions = {}): T => {
  const walk = (node: unknown, key: string): unknown => {
    if (typeof node === 'string') return isIdentifier(key, node) ? node : maskActText(node);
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
        const masked = walk(child, String(index));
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
  return walk(value, '') as T;
};
