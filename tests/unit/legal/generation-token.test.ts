/**
 * The public generation token and the run-split CNP mask (core/generation-token.ts,
 * core/mask-runs.ts). CNPs here are synthetic and belong to nobody: their birth date is
 * 31 February (the mask's date check allows day 31 in any month).
 */
import { describe, expect, it } from 'vitest';

import { CNP_PLACEHOLDER, isValidCnp } from '@/common/privacy/cnp.js';
import { legalGenerationToken } from '@/modules/legal/core/generation-token.js';
import { LEGAL_FOLD_MASK_VERSION, maskCnpAcrossRuns } from '@/modules/legal/core/mask-runs.js';
import { tldfToPlainText } from '@/modules/legal/core/tldf/fold.js';

import type { TldfEnvelope } from '@/modules/legal/core/tldf/types.js';

const WEIGHTS = [2, 7, 9, 1, 4, 6, 3, 5, 8, 2, 7, 9];
const withChecksum = (twelve: string): string => {
  const sum = WEIGHTS.reduce((acc, w, i) => acc + Number(twelve.charAt(i)) * w, 0) % 11;
  return `${twelve}${String(sum === 10 ? 1 : sum)}`;
};
const CNP = withChecksum('290023112345');

const served = {
  documentId: 'f9',
  runId: '55',
  compilerVersion: 'v4',
  renderStatus: 'served',
  privacyClass: 'public',
} as const;

describe('legalGenerationToken', () => {
  it('names document, generation pin and compiler', () => {
    expect(legalGenerationToken(served)).toBe('gen1:f9:55:v4');
  });

  it('percent-encodes each part: no collision, no comma, only etagc characters', () => {
    const spaced = legalGenerationToken({ ...served, compilerVersion: 'tldf v4' });
    const underscored = legalGenerationToken({ ...served, compilerVersion: 'tldf_v4' });
    expect(spaced).not.toBe(underscored);
    const odd = legalGenerationToken({ ...served, compilerVersion: 'a,b:"c"' });
    expect(odd).not.toContain(',');
    expect(odd).not.toContain('"');
    expect(odd.split(':')).toHaveLength(4);
    expect(odd).toMatch(/^[\x21\x23-\x7E]+$/u);
  });

  it('is empty unless a public generation is served', () => {
    expect(legalGenerationToken({ ...served, runId: '' })).toBe('');
    expect(legalGenerationToken({ ...served, renderStatus: 'content_unavailable' })).toBe('');
    expect(legalGenerationToken({ ...served, privacyClass: 'restricted' })).toBe('');
  });
});

const run = (text: string, start: number, extra: Record<string, unknown> = {}) => ({
  text,
  span: [start, start + text.length] as [number, number],
  ...extra,
});

describe("maskCnpAcrossRuns (the payload's reading text)", () => {
  it('the fixture CNP is valid', () => {
    expect(isValidCnp(CNP)).toBe(true);
  });

  it('masks a CNP split across two runs of one block, keeping every run length and span', () => {
    const a = `CNP ${CNP.slice(0, 6)}`;
    const b = `${CNP.slice(6)}, domiciliat`;
    const tldf = {
      format: 'tldf',
      blocks: [
        {
          id: 'p:0',
          span: [0, a.length + b.length],
          content: [run(a, 0), run(b, a.length, { role: 'bdy' })],
        },
      ],
    };
    const out = maskCnpAcrossRuns(tldf);
    const runs = (out['blocks'] as { content: { text: string; span: number[] }[] }[])[0]?.content;
    expect(runs?.map((r) => r.text).join('')).toBe(`CNP ${CNP_PLACEHOLDER}, domiciliat`);
    expect(runs?.[0]?.text).toHaveLength(a.length);
    expect(runs?.[1]?.text).toHaveLength(b.length);
    expect(runs?.[1]?.span).toEqual([a.length, a.length + b.length]);
    expect(JSON.stringify(out)).not.toContain(CNP.slice(0, 6));
    // The input is not mutated.
    expect(tldf.blocks[0]?.content[0]?.text).toBe(a);
  });

  it('masks across a block and its child, and across sibling blocks, when the source has no gap', () => {
    const head = `CNP ${CNP.slice(0, 6)}`;
    const tail = CNP.slice(6);
    // A cell's own run ends with six digits; its child block starts with seven (no sep).
    const cell = {
      id: 'cell',
      span: [0, head.length + tail.length],
      content: [run(head, 0)],
      children: [
        {
          id: 'cell.1',
          span: [head.length, head.length + tail.length],
          content: [run(tail, head.length)],
        },
      ],
    };
    // Two sibling top-level blocks, the second starting with no gap.
    const siblings = [
      { id: 'a', span: [0, head.length], content: [run(head, 0)] },
      {
        id: 'b',
        span: [head.length, head.length + tail.length],
        content: [run(tail, head.length)],
      },
    ];
    for (const blocks of [[cell], siblings]) {
      const out = maskCnpAcrossRuns({ blocks });
      const text = JSON.stringify(out);
      expect(text).not.toContain(CNP.slice(0, 6));
      expect(text).not.toContain(tail);
      expect(text).toContain(`CNP ${CNP_PLACEHOLDER.slice(0, 6)}`);
      expect(text).toContain(CNP_PLACEHOLDER.slice(6));
    }
  });

  it('masks a CNP a reader sees alone even when a neighbouring line touches it in the source', () => {
    // A digit-ending sibling block, then a block whose CNP is split across two runs, no gaps:
    // the fold holds 5 + 13 digits, the reader shows "12345" and the CNP on separate lines.
    const half = CNP.slice(0, 6);
    const rest = CNP.slice(6);
    const blocks = [
      { id: 'a', span: [0, 5], content: [run('12345', 0)] },
      { id: 'b', span: [5, 18], content: [run(half, 5), run(rest, 11)] },
    ];
    const out = maskCnpAcrossRuns({ blocks }) as { blocks: { content: { text: string }[] }[] };
    expect(out.blocks[0]?.content[0]?.text).toBe('12345');
    expect(out.blocks[1]?.content.map((r) => r.text).join('')).toBe(CNP_PLACEHOLDER);
  });

  it('agrees with tldfToPlainText on a nested fixture (tie, sep, 3-run match, 2 matches in a run)', () => {
    const a = CNP.slice(0, 3);
    const b = CNP.slice(3, 8);
    const c = CNP.slice(8);
    const two = `${CNP} și ${CNP}`;
    // Block 'p': a run and a child that START at the same offset (the run folds first), then,
    // after a sep, a CNP split across three runs. Block 'q' holds two CNPs in one run. Block 'r'
    // holds none and must keep its identity.
    const tieRun = run('Art. ', 0);
    const child = { id: 'p.1', span: [0, 4], content: [run('nr. ', 5)] };
    const p = {
      id: 'p',
      span: [0, 30],
      content: [tieRun, run(a, 10, { sep: ' ' }), run(b, 13), run(c, 18)],
      children: [child],
    };
    const q = { id: 'q', span: [31, 31 + two.length], content: [run(two, 31, { sep: '\n' })] };
    const r = { id: 'r', span: [60, 64], content: [run('fără', 60, { sep: '\n' })] };
    const tldf = { blocks: [p, q, r] };
    const out = maskCnpAcrossRuns(tldf) as { blocks: typeof tldf.blocks };

    const before = tldfToPlainText(tldf as unknown as TldfEnvelope);
    const after = tldfToPlainText(out as unknown as TldfEnvelope);
    expect(before).toBe(`Art. nr.  ${CNP}\n${two}\nfără`);
    expect(after).toBe(before.split(CNP).join(CNP_PLACEHOLDER));
    expect(after).toHaveLength(before.length);
    expect(out.blocks[2]).toBe(r);
    expect((out.blocks[0] as { children?: unknown } | undefined)?.children).toBe(p.children);
  });

  it('masks a 4 MiB run with many CNPs quickly (one join per run)', () => {
    const filler = 'x'.repeat(6000);
    const text = Array.from({ length: 700 }, () => `${filler} ${CNP} `).join('');
    const tldf = { blocks: [{ id: 'p', span: [0, text.length], content: [run(text, 0)] }] };
    const t0 = performance.now();
    const out = maskCnpAcrossRuns(tldf) as { blocks: { content: { text: string }[] }[] };
    const ms = performance.now() - t0;
    expect(out.blocks[0]?.content[0]?.text).not.toContain(CNP);
    expect(out.blocks[0]?.content[0]?.text).toHaveLength(text.length);
    expect(ms).toBeLessThan(500);
  });

  it('GOLDEN: what this rule masks; a change here needs LEGAL_FOLD_MASK_VERSION bumped', () => {
    expect(LEGAL_FOLD_MASK_VERSION).toBe('1');
    const cases: [string[], string[]][] = [
      [[`CNP ${CNP}.`], [`CNP ${CNP_PLACEHOLDER}.`]],
      [[`abc${CNP}`], [`abc${CNP_PLACEHOLDER}`]],
      [
        [CNP.slice(0, 4), CNP.slice(4)],
        [CNP_PLACEHOLDER.slice(0, 4), CNP_PLACEHOLDER.slice(4)],
      ],
      [[`${CNP}0`], [`${CNP}0`]],
    ];
    for (const [input, expected] of cases) {
      let at = 0;
      const content = input.map((text) => {
        const r = run(text, at);
        at += text.length;
        return r;
      });
      const out = maskCnpAcrossRuns({ blocks: [{ id: 'p', span: [0, at], content }] }) as {
        blocks: { content: { text: string }[] }[];
      };
      expect(out.blocks[0]?.content.map((r) => r.text)).toEqual(expected);
    }
  });

  it('a source gap (sep) keeps two digit groups apart', () => {
    const blocks = [
      { id: 'a', span: [0, 6], content: [run(CNP.slice(0, 6), 0)] },
      { id: 'b', span: [7, 14], content: [run(CNP.slice(6), 7, { sep: '\n' })] },
    ];
    const tldf = { blocks };
    expect(maskCnpAcrossRuns(tldf)).toBe(tldf);
  });

  it('masks a CNP inside one run, also right after hex letters (no digest exception in prose)', () => {
    for (const text of [CNP, `abc${CNP}`, `x ${CNP} y ${CNP}`]) {
      const tldf = { blocks: [{ id: 'p', span: [0, text.length], content: [run(text, 0)] }] };
      const out = maskCnpAcrossRuns(tldf) as { blocks: { content: { text: string }[] }[] };
      const masked = out.blocks[0]?.content[0]?.text ?? '';
      expect(masked).toHaveLength(text.length);
      expect(masked).not.toContain(CNP);
    }
  });

  it('returns the same object when nothing is split', () => {
    const tldf = { blocks: [{ id: 'p', span: [0, 5], content: [run('ab', 0), run('cde', 2)] }] };
    expect(maskCnpAcrossRuns(tldf)).toBe(tldf);
    const manifest = { physical: 'manifest', chunks: [] };
    expect(maskCnpAcrossRuns(manifest)).toBe(manifest);
  });
});
