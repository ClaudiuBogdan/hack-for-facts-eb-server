/**
 * CNPs split across TLDF runs (owner decision 2026-11-30: the API masks every CNP it serves).
 *
 * The app-wide response hook masks each JSON string on its own, so a CNP whose digits sit in two
 * adjacent runs of one block (a role or mark boundary inside the number) would pass it, and the
 * reader would show the digits joined. This masks each block's READING text instead: runs and
 * children interleaved by span start exactly as `tldfToPlainText` folds them, each run contributing
 * `sep + text`, a child breaking the line (it is folded on its own). The masked text has the same
 * length, so each run gets back its own slice and every span and offset stays valid.
 *
 * Measured on dev 2026-11-30 (forms f170600, f4528, f140059; 683 valid runs): none was split
 * across runs, so this is a guard, not the common path. Copy-on-write: a payload without a split
 * CNP is returned as the same object.
 */
import { maskCnpRuns } from '@/common/privacy/cnp.js';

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

/** One block (and its children) with split CNPs masked; the same object when nothing changed. */
const maskBlock = (block: Block): Block => {
  const children = block.children?.map(maskBlock);
  const childrenChanged = children?.some((c, i) => c !== block.children?.[i]) === true;

  const runs = block.content ?? [];
  let content: readonly Run[] = runs;
  if (runs.length > 1) {
    // Fold order: runs and children by span start, a run before a child at an equal start.
    const items: { start: number; run: Run | null; index: number }[] = [
      ...runs.map((run, index) => ({ start: run.span[0], run, index })),
      ...(block.children ?? []).map((child) => ({ start: child.span[0], run: null, index: -1 })),
    ].sort((a, b) => a.start - b.start);
    // Each line: consecutive runs with no child between them.
    const lines: { run: Run; index: number }[][] = [[]];
    for (const item of items) {
      if (item.run === null) lines.push([]);
      else lines[lines.length - 1]?.push({ run: item.run, index: item.index });
    }
    const next: Run[] = [...runs];
    let changed = false;
    for (const line of lines) {
      if (line.length < 2) continue;
      const joined = line.map(({ run }) => (run.sep ?? '') + run.text).join('');
      const masked = maskCnpRuns(joined);
      if (masked.count === 0) continue;
      let at = 0;
      for (const { run, index } of line) {
        at += (run.sep ?? '').length;
        const text = masked.text.slice(at, at + run.text.length);
        at += run.text.length;
        if (text !== run.text) {
          next[index] = { ...run, text };
          changed = true;
        }
      }
    }
    if (changed) content = next;
  }

  if (content === runs && !childrenChanged) return block;
  return {
    ...block,
    ...(block.content !== undefined && { content }),
    ...(children !== undefined && { children }),
  };
};

/** The TLDF payload (envelope or chunk) with CNPs split across runs masked; manifests pass. */
export const maskCnpAcrossRuns = (tldf: Record<string, unknown>): Record<string, unknown> => {
  const blocks = tldf['blocks'];
  if (!Array.isArray(blocks)) return tldf;
  const masked = (blocks as Block[]).map(maskBlock);
  return masked.some((b, i) => b !== blocks[i]) ? { ...tldf, blocks: masked } : tldf;
};
