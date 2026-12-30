import { ok } from 'neverthrow';
import { describe, expect, it } from 'vitest';

import {
  checkNgoFinderList,
  finderQuestion,
  finderRequestFilter,
  type NgoFinderRepository,
} from '@/modules/ngos/core/finder.js';

import type { FilterInput } from '@/modules/shared/index.js';

const accepted = (filter: FilterInput, includeNeighbours = false) =>
  finderRequestFilter(filter, includeNeighbours)._unsafeUnwrap();
const refused = (filter: FilterInput, includeNeighbours = false) => {
  const { type, message } = finderRequestFilter(filter, includeNeighbours)._unsafeUnwrapErr();
  return { type, message };
};

describe('the filter of the NGO finder', () => {
  it('reads name and locality as the register normalises them', () => {
    expect(
      accepted({
        name: { contains: ' Asociația  "Șansă" ' },
        locality: { contains: 'Târgu-Mureș' },
      })
    ).toEqual({ name: { contains: 'asociatia_sansa' }, locality: { contains: 'targu_mures' } });
  });

  it('takes a fiscal code with or without RO', () => {
    for (const cui of ['4267117', 'RO4267117', ' ro 4267117 '])
      expect(accepted({ cui: { eq: cui } })).toEqual({ cui: { eq: '4267117' } });
  });

  it('refuses a value that would filter nothing or is no fiscal code, without repeating it', () => {
    expect(refused({ name: { contains: '„”!' } })).toEqual({
      type: 'InvalidInput',
      message: 'name must contain a letter or a digit',
    });
    expect(refused({ locality: { contains: ' ' } }).message).toBe(
      'locality must contain a letter or a digit'
    );
    for (const cui of ['1', '12345678901', '1900101000000', 'abc', ''])
      expect(refused({ cui: { eq: cui } }).message).toBe('cui must have 2 to 10 digits');
  });

  it('refuses neighbours without a county', () => {
    expect(refused({ status: { eq: 'Inregistrat' } }, true).message).toBe(
      'includeNeighbours needs countyCode'
    );
    expect(accepted({ countyCode: { eq: 'CJ' } }, true)).toEqual({ countyCode: { eq: 'CJ' } });
  });
});

const codes = (count: number) => Array.from({ length: count }, (_, n) => String(1_000_000 + n));

describe("the user's own list", () => {
  const ask = (ownList?: readonly (readonly string[])[], filter: FilterInput = {}) =>
    finderQuestion({
      filter,
      includeNeighbours: false,
      hideOutOfFocus: false,
      ...(ownList !== undefined && { ownList }),
    });

  it('is taken with up to five groups and 20,000 codes, empty groups too', () => {
    const lists = [[], [['12'], [], ['1234567890']], [codes(19_999), [], [], [], ['12']]];
    for (const ownList of lists)
      expect(ask(ownList)._unsafeUnwrap()).toEqual({
        filter: {},
        includeNeighbours: false,
        hideOutOfFocus: false,
        ownList,
      });
  });

  it('is refused as a whole when a rule is broken, without repeating a value', () => {
    for (const ownList of [
      [['1']],
      [['12345678901']],
      [['RO1000001']],
      [[' 1000001']],
      [['']],
      [['1000001', '1000001']],
      [['1000001'], ['1000001']],
      [[], [], [], [], [], []],
      [codes(20_001)],
    ])
      expect(ask(ownList)._unsafeUnwrapErr()).toMatchObject({
        type: 'InvalidInput',
        message: 'ownList is not valid',
      });
  });

  it('is needed by the filter on it', () => {
    const relation = { relation: { in: ['group_1', 'none'] } };
    expect(ask(undefined, relation)._unsafeUnwrapErr().message).toBe('relation needs ownList');
    expect(ask([['1000001']], relation)._unsafeUnwrap().filter).toEqual(relation);
  });

  it('is checked in memory: how many codes stand in the finder, and the places of the others', async () => {
    const repo = {
      approvedCodes: () => Promise.resolve(ok(new Set(['1000001', '3000003']))),
    } as Partial<NgoFinderRepository> as NgoFinderRepository;
    const check = (list: readonly string[]) => checkNgoFinderList(repo, list);
    const list = ['9000009', '1000001', '2000002', '3000003'];
    expect((await check(list))._unsafeUnwrap()).toEqual({ matched: 2, notFound: [0, 2] });
    expect((await check([]))._unsafeUnwrap()).toEqual({ matched: 0, notFound: [] });
    for (const wrong of [['1000001', 'x1'], codes(20_001)])
      expect((await check(wrong))._unsafeUnwrapErr().message).toBe('codes is not valid');
  });
});
