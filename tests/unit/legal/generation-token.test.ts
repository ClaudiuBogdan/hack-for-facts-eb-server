/**
 * The public generation token and the run-split CNP mask (core/generation-token.ts,
 * core/mask-runs.ts). CNPs here are synthetic and belong to nobody: their birth date is
 * 31 February (the mask's date check allows day 31 in any month).
 */
import { describe, expect, it } from 'vitest';

import { CNP_PLACEHOLDER, isValidCnp } from '@/common/privacy/cnp.js';
import { legalGenerationToken } from '@/modules/legal/core/generation-token.js';
import { maskCnpAcrossRuns } from '@/modules/legal/core/mask-runs.js';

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
