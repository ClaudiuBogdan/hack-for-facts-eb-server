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
 * Bounds: one payload. A CNP split across two chunks of one document (only where the source has
 * no gap between two top-level blocks at a chunk boundary) is not seen here. Copy-on-write: a
 * payload with no CNP in its runs is returned as is.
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

/** Every run of the payload, in fold order (`tldfToPlainText`). */
const foldRuns = (blocks: readonly Block[], out: Run[]): void => {
  for (const block of blocks) {
    const items: { start: number; order: number; run?: Run; child?: Block }[] = [
      ...(block.content ?? []).map((run) => ({ start: run.span[0], order: 0, run })),
      ...(block.children ?? []).map((child) => ({ start: child.span[0], order: 1, child })),
    ];
    // By start; a run before a child at an equal start (fold.ts).
    items.sort((a, b) => (a.start === b.start ? a.order - b.order : a.start - b.start));
    for (const item of items) {
      if (item.run !== undefined) out.push(item.run);
      else if (item.child !== undefined) foldRuns([item.child], out);
    }
  }
};

/** The blocks with each replaced run swapped in; unchanged subtrees keep their identity. */
const rebuild = (blocks: readonly Block[], replaced: ReadonlyMap<Run, Run>): Block[] =>
  blocks.map((block) => {
    const content = block.content?.map((run) => replaced.get(run) ?? run);
    const children = block.children === undefined ? undefined : rebuild(block.children, replaced);
    const contentChanged = content?.some((run, i) => run !== block.content?.[i]) === true;
    const childrenChanged = children?.some((child, i) => child !== block.children?.[i]) === true;
    if (!contentChanged && !childrenChanged) return block;
    return {
      ...block,
      ...(content !== undefined && { content }),
      ...(children !== undefined && { children }),
    };
  });

/** The TLDF payload (envelope or chunk) with every CNP in its reading text masked. */
export const maskCnpAcrossRuns = (tldf: Record<string, unknown>): Record<string, unknown> => {
  const blocks = tldf['blocks'];
  if (!Array.isArray(blocks)) return tldf;
  const runs: Run[] = [];
  foldRuns(blocks as Block[], runs);

  // Where each run's text starts in the fold.
  const textStart: number[] = [];
  let fold = '';
  for (const run of runs) {
    fold += run.sep ?? '';
    textStart.push(fold.length);
    fold += run.text;
  }
  const starts = strictCnpStarts(fold);
  if (starts.length === 0) return tldf;

  // A sep is a single non-digit gap, so a CNP covers run text only: mask it run by run.
  // One pass: starts and runs are both in fold order.
  const texts = new Map<number, string>();
  let k = 0;
  for (const start of starts) {
    const stop = start + CNP_LENGTH;
    while (k < runs.length && (textStart[k] ?? 0) + (runs[k]?.text.length ?? 0) <= start) k += 1;
    for (let j = k; j < runs.length && (textStart[j] ?? 0) < stop; j += 1) {
      const run = runs[j];
      const at = textStart[j];
      if (run === undefined || at === undefined) continue;
      const from = Math.max(start, at);
      const to = Math.min(stop, at + run.text.length);
      if (from >= to) continue;
      const text = texts.get(j) ?? run.text;
      texts.set(
        j,
        text.slice(0, from - at) +
          CNP_PLACEHOLDER.slice(from - start, to - start) +
          text.slice(to - at)
      );
    }
  }
  const replaced = new Map<Run, Run>();
  for (const [j, text] of texts) {
    const run = runs[j];
    if (run !== undefined && text !== run.text) replaced.set(run, { ...run, text });
  }
  return { ...tldf, blocks: rebuild(blocks as Block[], replaced) };
};
