/**
 * The digit mask of TLDF text (`common/privacy/act-text.ts` holds the rule), applied to the
 * payload's READING text.
 *
 * The app-wide response hook masks each JSON string on its own. A TLDF payload splits its text
 * into runs, and a run's `sep` is the exact one-character gap of the source text, absent where
 * the source had none (TLDF spec §0.1, gate-checked on every promoted document). So the fold,
 * `(sep ?? '') + text` over every run in `tldfToPlainText` order (blocks in order; within a block,
 * runs and children by span start, a run first at an equal start), IS the source text: digits
 * that touch in the fold touched in the source, across runs, children and sibling blocks alike.
 *
 * This applies the rule to that fold and gives each run back its own slice of the masked text, the
 * same length, so every span and offset stays valid; a `sep` inside a masked range stays as it is.
 * The rest of the payload's strings (labels, link targets, image descriptions) are masked one by
 * one. The hook's hex-token exception (for digests) does not apply to prose.
 *
 * Bounds: one payload. A number split across two chunks of one document is not seen here. That needs
 * digits on both sides of a chunk cut: a text-only unit's 32,768-unit cut, or two top-level blocks
 * with no gap at a structured boundary. The corpus held none on 2026-12-21
 * (docs/server-redesign/05). Copy-on-write: a payload with nothing to mask is returned as is.
 */
import {
  actTextRanges,
  holdsCodeContext,
  holdsCodeContextDeep,
  maskActTextDeep,
  mergeRanges,
  replaceRanges,
} from '@/common/privacy/act-text.js';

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
export const LEGAL_FOLD_MASK_VERSION = '6';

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

/**
 * The blocks with the rule applied to the reading text of their runs. `near` says whether the
 * payload holds a code or names one, there or in another string (`context`), so the rules for text
 * near a code apply to all of it.
 */
const maskBlocks = (
  blocks: readonly Block[],
  context: () => boolean
): { blocks: readonly Block[]; near: boolean } => {
  const placed: { run: Run; line: number }[] = [];
  foldRuns(blocks, placed, { line: 0 });
  const runs = placed.map((p) => p.run);

  // Two readings of the same text. The fold is the source text (digits that touch there
  // touched in the source); the display text adds a non-digit at every line edge (what a reader
  // sees joined). What the rule finds in either is masked: neighbouring digits in another line
  // must not hide a number a reader sees alone. A line is the source's: groups one space apart are
  // one number there even when they stand in neighbouring cells.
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
    // The run holding the character at display offset `at`. A range starts and ends on a letter or a
    // digit, and those are always run text; a line edge can only stand inside it (a card's series
    // and number in two cells).
    let lo = 0;
    let hi = runs.length - 1;
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1;
      if ((textStart[mid] ?? 0) + (displayShift[mid] ?? 0) <= at) lo = mid;
      else hi = mid - 1;
    }
    return at - (displayShift[lo] ?? 0);
  };
  const near = holdsCodeContext(fold) || holdsCodeContext(display) || context();
  const ranges = mergeRanges([
    ...actTextRanges(fold, { near }),
    ...actTextRanges(display, { near }).map((range) => ({
      ...range,
      start: fromDisplay(range.start),
      end: fromDisplay(range.end - 1) + 1,
    })),
  ]);
  if (ranges.length === 0) return { blocks, near };
  const masked = replaceRanges(fold, ranges);

  // Each run touched by a range takes its slice of the masked fold (one pass, both in order).
  const replaced = new Map<Run, Run>();
  let k = 0;
  for (const { start, end } of ranges) {
    while (k < runs.length && (textStart[k] ?? 0) + (runs[k]?.text.length ?? 0) <= start) k += 1;
    for (let j = k; j < runs.length && (textStart[j] ?? 0) < end; j += 1) {
      const run = runs[j];
      const at = textStart[j];
      if (run === undefined || at === undefined || replaced.has(run)) continue;
      const text = masked.slice(at, at + run.text.length);
      if (text !== run.text) replaced.set(run, { ...run, text });
    }
  }
  return { blocks: rebuild(blocks, replaced), near };
};

/** The TLDF payload (envelope, manifest or chunk) with the rule applied to all its text. */
export const maskCnpAcrossRuns = (tldf: Record<string, unknown>): Record<string, unknown> => {
  const blocks = tldf['blocks'];
  const context = (): boolean => holdsCodeContextDeep(tldf, 'text');
  if (!Array.isArray(blocks)) return maskActTextDeep(tldf, { near: context() });
  const masked = maskBlocks(blocks as Block[], context);
  return maskActTextDeep(masked.blocks === blocks ? tldf : { ...tldf, blocks: masked.blocks }, {
    near: masked.near,
    // A run's text is masked through the fold, never on its own: its neighbours decide with it.
    skippedKey: 'text',
  });
};
