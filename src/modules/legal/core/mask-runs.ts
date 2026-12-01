/**
 * CNPs in TLDF text, masked over the payload's READING text (owner decision 2026-11-30: the API
 * masks every CNP it serves).
 *
 * The app-wide response hook masks each JSON string on its own. A TLDF payload splits its text
 * into runs, and a run's `sep` is the exact one-character gap of the source text, absent where
 * the source had none (TLDF spec §0.1, gate-checked on every promoted document). So the fold,
 * `(sep ?? '') + text` over every run in `tldfToPlainText` order (blocks in order; within a block,
 * runs and children by span start, a run first at an equal start), IS the source text: digits
 * that touch in the fold touched in the source, across runs, children and sibling blocks alike.
 *
 * This masks every valid CNP in that fold with the same-length placeholder and gives each run
 * back its own slice, so every span and offset stays valid. The matcher is strict: a run of
 * exactly 13 digits not touching another digit. The hook's hex-token exception (for digests) does
 * not apply to prose: "abc" before a CNP must not exempt it.
 *
 * Bounds: one payload. A CNP split across two chunks of one document is not seen here. That needs
 * digits on both sides of a chunk cut: a text-only unit's 32,768-unit cut, or two top-level blocks
 * with no gap at a structured boundary. The corpus held none on 2026-12-01. The next loader version adds
 * a compiler gate and a blocking post-load check for it (docs/server-redesign/05). Copy-on-write: a payload with no CNP in
 * its runs is returned as is.
 */
import { CNP_PLACEHOLDER, isValidCnp } from '@/common/privacy/cnp.js';

interface Run {
  readonly text: string;
  readonly span: readonly [number, number];
  readonly sep?: string;
}
interface Block {
  readonly span: readonly [number, number];
  readonly content?: readonly Run[];
  readonly children?: readonly Block[];
}

/**
 * The version of THIS rule (which text is read, how a match is projected back). It is part of
 * the legal render ETag and `meta.bodyMask` next to the shared CNP_MASK_VERSION: bump it with any
 * change to what this masks, so no body masked under another rule revalidates with a 304.
 */
export const LEGAL_FOLD_MASK_VERSION = '1';

const CNP_LENGTH = 13;
const isDigit = (c: number): boolean => c >= 48 && c <= 57;

/** Start offsets of the valid CNPs in `text`: maximal digit runs of exactly 13. */
export const strictCnpStarts = (text: string): number[] => {
  const starts: number[] = [];
  let i = 0;
  while (i < text.length) {
    if (!isDigit(text.charCodeAt(i))) {
      i += 1;
      continue;
    }
    let j = i;
    while (j < text.length && isDigit(text.charCodeAt(j))) j += 1;
    if (j - i === CNP_LENGTH && isValidCnp(text.slice(i, j))) starts.push(i);
    i = j;
  }
  return starts;
};

/**
 * Every run of the payload, in fold order (`tldfToPlainText`), with its display LINE: the runs of
 * one block with no child between them. The reader shows each line on its own, so a line edge is
 * also a digit boundary for what a reader sees.
 */
const foldRuns = (
  blocks: readonly Block[],
  out: { run: Run; line: number }[],
  state: { line: number }
): void => {
  for (const block of blocks) {
    const items: { start: number; order: number; run?: Run; child?: Block }[] = [
      ...(block.content ?? []).map((run) => ({ start: run.span[0], order: 0, run })),
      ...(block.children ?? []).map((child) => ({ start: child.span[0], order: 1, child })),
    ];
    // By start; a run before a child at an equal start (fold.ts).
    items.sort((a, b) => (a.start === b.start ? a.order - b.order : a.start - b.start));
    state.line += 1;
    for (const item of items) {
      if (item.run !== undefined) out.push({ run: item.run, line: state.line });
      else if (item.child !== undefined) {
        foldRuns([item.child], out, state);
        state.line += 1;
      }
    }
  }
};

/** The blocks with each replaced run swapped in; unchanged subtrees keep their identity. */
const rebuild = (blocks: readonly Block[], replaced: ReadonlyMap<Run, Run>): readonly Block[] => {
  const next: Block[] = [];
  let changed = 0;
  for (const block of blocks) {
    const mapped = block.content?.map((run) => replaced.get(run) ?? run);
    const contentChanged = mapped?.some((run, i) => run !== block.content?.[i]) === true;
    const rebuilt = block.children === undefined ? undefined : rebuild(block.children, replaced);
    const childrenChanged = rebuilt !== undefined && rebuilt !== block.children;
    if (!contentChanged && !childrenChanged) {
      next.push(block);
      continue;
    }
    changed += 1;
    // An unchanged array keeps its identity.
    next.push({
      ...block,
      ...(contentChanged && { content: mapped }),
      ...(childrenChanged && { children: rebuilt }),
    });
  }
  return changed > 0 ? next : blocks;
};

/** The TLDF payload (envelope or chunk) with every CNP in its reading text masked. */
export const maskCnpAcrossRuns = (tldf: Record<string, unknown>): Record<string, unknown> => {
  const blocks = tldf['blocks'];
  if (!Array.isArray(blocks)) return tldf;
  const placed: { run: Run; line: number }[] = [];
  foldRuns(blocks as Block[], placed, { line: 0 });
  const runs = placed.map((p) => p.run);

  // Two readings of the same text. The fold is the source text (digits that touch there
  // touched in the source); the display text adds a non-digit at every line edge (what a reader
  // sees joined). A CNP in either is masked: neighbouring digits in another line must not hide
  // one a reader sees alone.
  const textStart: number[] = [];
  const displayShift: number[] = [];
  let fold = '';
  let display = '';
  placed.forEach(({ run, line }, k) => {
    if (k > 0 && placed[k - 1]?.line !== line) display += '\u0000';
    fold += run.sep ?? '';
    display += run.sep ?? '';
    textStart.push(fold.length);
    displayShift.push(display.length - fold.length);
    fold += run.text;
    display += run.text;
  });
  const fromDisplay = (at: number): number => {
    // The run holding display offset `at` (a CNP never covers a line edge in the display).
    let lo = 0;
    let hi = runs.length - 1;
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1;
      if ((textStart[mid] ?? 0) + (displayShift[mid] ?? 0) <= at) lo = mid;
      else hi = mid - 1;
    }
    return at - (displayShift[lo] ?? 0);
  };
  const starts = [
    ...new Set([...strictCnpStarts(fold), ...strictCnpStarts(display).map(fromDisplay)]),
  ].sort((a, b) => a - b);
  if (starts.length === 0) return tldf;

  // The masked fold, built once (overlapping matches from the two readings share their chars).
  // A sep is a single non-digit gap, so a match covers run text only.
  const parts: string[] = [];
  let last = 0;
  for (const start of starts) {
    const stop = start + CNP_LENGTH;
    if (stop <= last) continue;
    if (start >= last) parts.push(fold.slice(last, start), CNP_PLACEHOLDER);
    else parts.push(CNP_PLACEHOLDER.slice(last - start));
    last = stop;
  }
  parts.push(fold.slice(last));
  const masked = parts.join('');

  // Each run touched by a match takes its slice of the masked fold (one pass, both in order).
  const replaced = new Map<Run, Run>();
  let k = 0;
  for (const start of starts) {
    const stop = start + CNP_LENGTH;
    while (k < runs.length && (textStart[k] ?? 0) + (runs[k]?.text.length ?? 0) <= start) k += 1;
    for (let j = k; j < runs.length && (textStart[j] ?? 0) < stop; j += 1) {
      const run = runs[j];
      const at = textStart[j];
      if (run === undefined || at === undefined || replaced.has(run)) continue;
      const text = masked.slice(at, at + run.text.length);
      if (text !== run.text) replaced.set(run, { ...run, text });
    }
  }
  return { ...tldf, blocks: rebuild(blocks as Block[], replaced) };
};
