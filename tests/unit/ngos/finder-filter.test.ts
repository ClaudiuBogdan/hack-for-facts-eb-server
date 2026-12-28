import { describe, expect, it } from 'vitest';

import { finderRequestFilter } from '@/modules/ngos/core/finder.js';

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
