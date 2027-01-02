/** The contract of a stored chunk, compiled once: the verdicts are those of the interpreted contract. */

import { readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { Value } from '@sinclair/typebox/value';
import { describe, expect, it } from 'vitest';

import { StoredChunkBody, storedChunkContract } from '@/modules/legal/core/v2/tldf-unit.js';

const interpreted = (chunk: unknown): boolean => Value.Check(StoredChunkBody, chunk);

const dir = path.join(path.dirname(fileURLToPath(import.meta.url)), '../../fixtures/legal/v2');
const storedBodies = (): string[] =>
  readdirSync(dir).flatMap((file) => {
    // eslint-disable-next-line no-restricted-syntax -- committed repo fixture, trusted source
    const unit = JSON.parse(readFileSync(path.join(dir, file), 'utf8')) as {
      render: { body: string }[];
    };
    return unit.render.map((r) => r.body);
  });

/** One chunk with every field of the contract. */
const full = {
  format: 'tldf-unit',
  format_version: '1',
  offset_unit: 'utf16_code_unit',
  contains_non_bmp: false,
  shape: 'standard_articles',
  blocks: [
    {
      id: 'a1',
      kind: 'articol',
      type: 'ART',
      span: [0, 3],
      source_element_id: 'id_a1',
      label: 'Articolul 1',
      number: { key: '1', system: 'arabic' },
      origin: 'unmarked',
      placement: 'positional',
      grid: { cols: 2, rows: 3 },
      asset: { asset_ordinal: 0, width: 10, height: 20, alt: 'x' },
      struck: 'partial',
      struck_repealed: true,
      annotation_role: 'amendment_note',
      changed_since_base_form: false,
      content: [{ text: 'abc', span: [0, 3], role: 'ttl', sep: '\n', struck: 'full' }],
      children: [{ id: 'a2', kind: 'paragraf', type: 'PAR', span: [0, 3], content: [] }],
    },
  ],
  marks: [{ ordinal: 0, kind: 'reference', span: [0, 3], link_ordinal: 7 }],
};

type Node = Record<string, unknown>;
const ODD: readonly unknown[] = [
  null,
  true,
  false,
  0,
  -1,
  1.5,
  40_000,
  2 ** 60,
  '',
  '0',
  'constructor',
  'x'.repeat(513),
  '\u{1F600}'.repeat(300),
  [],
  [0],
  [0, 1, 2],
  ['0', 3],
  {},
  { length: 2, 0: 0, 1: 3 },
];

/** Every path of `full`, each once without its value and once with each odd value in its place. */
const brokenChunks = (): { name: string; chunk: unknown }[] => {
  const out: { name: string; chunk: unknown }[] = [];
  const visit = (at: readonly (string | number)[]): void => {
    const read = (root: unknown): unknown => at.reduce<unknown>((o, k) => (o as Node)[k], root);
    const value = read(full);
    if (at.length > 0) {
      const last = at[at.length - 1]!;
      const parentOf = (root: unknown): Node =>
        at.slice(0, -1).reduce<unknown>((o, k) => (o as Node)[k], root) as Node;
      const gone = structuredClone(full);
      Reflect.deleteProperty(parentOf(gone), last);
      out.push({ name: `${at.join('.')} missing`, chunk: gone });
      for (const [i, odd] of ODD.entries()) {
        const changed = structuredClone(full);
        parentOf(changed)[last] = odd;
        out.push({ name: `${at.join('.')} odd ${String(i)}`, chunk: changed });
      }
    }
    if (typeof value === 'object' && value !== null) {
      for (const key of Object.keys(value))
        visit([...at, Array.isArray(value) ? Number(key) : key]);
    }
  };
  visit([]);
  return [...out, ...ODD.map((chunk, i) => ({ name: `whole odd ${String(i)}`, chunk }))];
};

describe('the stored chunk contract', () => {
  it('accepts every stored chunk of the real units', () => {
    const bodies = storedBodies();
    expect(bodies).toHaveLength(3);
    for (const body of bodies) {
      // eslint-disable-next-line no-restricted-syntax -- committed repo fixture, trusted source
      const chunk: unknown = JSON.parse(body);
      expect([interpreted(chunk), storedChunkContract.Check(chunk)]).toEqual([true, true]);
    }
  });

  it('the compiled contract gives the same verdict', () => {
    const chunks = brokenChunks();
    const verdicts = chunks.map(({ name, chunk }) => ({ name, ok: interpreted(chunk) }));
    expect(verdicts.filter((v) => !v.ok).length).toBeGreaterThan(500);
    expect(verdicts.filter((v) => v.ok).length).toBeGreaterThan(50);
    expect(
      chunks.map(({ name, chunk }) => ({ name, ok: storedChunkContract.Check(chunk) }))
    ).toEqual(verdicts);
  });
});
