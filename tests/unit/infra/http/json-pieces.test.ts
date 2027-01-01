import { describe, expect, it } from 'vitest';

import { JsonPieces } from '@/infra/http/json-pieces.js';

const piecesOf = async (value: Record<string, unknown>): Promise<string[]> => {
  const pieces: string[] = [];
  for await (const piece of new JsonPieces(value)) pieces.push(piece as string);
  return pieces;
};

describe('a JSON answer in pieces', () => {
  const rows = (n: number) =>
    Array.from({ length: n }, (_, i) => ({ id: i, name: `Școala "${String(i)}"\n`, none: null }));

  it.each([
    ['a short list', { ok: true, data: { rows: rows(3) } }],
    ['one piece exactly', { ok: true, data: { rows: rows(500) } }],
    ['one row more', { ok: true, data: { rows: rows(501) } }],
    [
      'many pieces, fields before and after',
      { a: 1.5, data: { x: 'y', rows: rows(2_345), z: [] } },
    ],
    ['two long lists', { one: rows(1_200), two: { three: rows(700) } }],
    [
      'a long list of numbers and gaps',
      { n: Array.from({ length: 1_501 }, (_, i) => (i % 7 === 0 ? undefined : i)) },
    ],
    ['fields without a JSON value', { a: undefined, b: () => 1, c: Symbol('c'), d: NaN, e: null }],
    ['nothing', {}],
    ['values that write themselves', { day: new Date(0), own: { toJSON: () => ({ a: 1 }) } }],
    ['a field named as a list index', { '10': 1, '2': rows(501), 'a"b': 2 }],
  ])('writes the bytes of JSON.stringify: %s', async (_name, value) => {
    expect((await piecesOf(value)).join('')).toBe(JSON.stringify(value));
  });

  it('cuts between two rows only', async () => {
    const pieces = await piecesOf({ rows: rows(2_345) });
    const long = pieces.filter((piece) => piece.length > 1_000);
    expect(long).toHaveLength(5);
    for (const piece of long) expect(piece).toMatch(/^[[,]\{"id":[^]*\}$/u);
  });

  it('a value that cannot be written ends the answer with an error', async () => {
    const own = {
      toJSON: () => {
        throw new Error('no');
      },
    };
    await expect(piecesOf({ rows: [...rows(600), own] })).rejects.toThrow('no');
  });
});
