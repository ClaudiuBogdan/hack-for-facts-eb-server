/**
 * The masthead's blocks from the FIRST CHARACTERS of a stored chunk, so that the title lines of an act
 * are read without unpacking a chunk of several hundred kilobytes. Pure.
 *
 * The same run as `leadOnce` (shell/repo/v2/render-v2.ts) takes from the whole chunk: the leading
 * masthead blocks, or, when the title opens the chunk and only plain lines stand before the issuer, the
 * blocks through the issuer. Null when these characters do not decide it: the caller reads the chunk.
 *
 * What follows these characters is not looked at, and a comma too many is read over: a stored body is
 * one that `JSON.stringify` wrote. Of a key written twice the first counts; jsonb takes the last.
 */
import { fromThrowable } from 'neverthrow';

import { MASTHEAD_ISSUER_KINDS, MASTHEAD_KINDS, MASTHEAD_LINE_KINDS } from './seo.js';

const safeJsonParse = fromThrowable(JSON.parse as (text: string) => unknown);

/** The end of the JSON value that starts at `at`, or -1 when the text ends before it. */
const valueEnd = (text: string, at: number): number => {
  let depth = 0;
  for (let i = at; i < text.length; i += 1) {
    const c = text[i];
    if (c === '"') {
      i += 1;
      while (i < text.length && text[i] !== '"') i += text[i] === '\\' ? 2 : 1;
      if (i >= text.length) return -1;
      if (depth === 0) return i + 1;
    } else if (c === '{' || c === '[') depth += 1;
    else if (c === '}' || c === ']') {
      depth -= 1;
      if (depth === 0) return i + 1;
      if (depth < 0) return i;
    } else if (depth === 0 && (c === ',' || c === ' ')) return i;
  }
  return -1;
};

const skip = (text: string, at: number, extra = ''): number => {
  let i = at;
  while (i < text.length && ` \n\r\t${extra}`.includes(text[i] ?? '')) i += 1;
  return i;
};

/** Where the elements of the top level's `blocks` start, or -1. */
const blocksStart = (text: string): number => {
  let i = skip(text, 0);
  if (text[i] !== '{') return -1;
  i = skip(text, i + 1);
  while (text[i] === '"') {
    const keyEnd = valueEnd(text, i);
    if (keyEnd < 0) return -1;
    const key = text.slice(i, keyEnd);
    i = skip(text, keyEnd, ':');
    if (key === '"blocks"') return text[i] === '[' ? i + 1 : -1;
    const end = valueEnd(text, i);
    if (end < 0) return -1;
    i = skip(text, end, ',');
  }
  return -1;
};

const kindOf = (block: unknown): string =>
  typeof block === 'object' && block !== null && 'kind' in block && typeof block.kind === 'string'
    ? block.kind
    : '';

/** What jsonb refuses and this parser takes (an escape such as \u0000, a huge number): not decided here. */
const NOT_FOR_JSONB = /\\u|[0-9][eE][+-]?[0-9]/u;

/** At most `max` blocks count, as in the full read. */
export const leadingBlocksOf = (text: string, max: number): readonly unknown[] | null => {
  if (NOT_FOR_JSONB.test(text)) return null;
  let at = blocksStart(text);
  if (at < 0) return null;
  const blocks: unknown[] = [];
  /** The first block that is no masthead block, and the issuer when only plain lines stand before it. */
  let run = -1;
  let issuer = -1;
  let ended = false;
  while (!ended) {
    at = skip(text, at, ',');
    if (text[at] === ']') break;
    const end = text[at] === '{' ? valueEnd(text, at) : -1;
    if (end < 0) return null;
    const parsed = safeJsonParse(text.slice(at, end));
    if (parsed.isErr()) return null;
    const index = blocks.push(parsed.value) - 1;
    const kind = kindOf(parsed.value);
    if (run < 0 && !MASTHEAD_KINDS.has(kind)) run = index;
    if (issuer < 0 && MASTHEAD_ISSUER_KINDS.has(kind)) issuer = index;
    const line = MASTHEAD_KINDS.has(kind) || MASTHEAD_LINE_KINDS.has(kind);
    // Decided: a block of another kind, or the end of the run when no issuer matters or it is found.
    const titled = kindOf(blocks[0]) === 'titlu_act';
    ended = !line || blocks.length === max || (run >= 0 && (issuer >= 0 || !titled));
    at = end;
  }
  const titled = kindOf(blocks[0]) === 'titlu_act';
  if (run < 0) run = blocks.length;
  return blocks.slice(0, titled && issuer >= 0 ? Math.max(run, issuer + 1) : run);
};
