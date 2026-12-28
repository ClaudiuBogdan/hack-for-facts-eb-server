/** Detail bundles: the duplicate-driver fallback chain. */

import { describe, expect, it } from 'vitest';

import {
  pickDuplicateDriver,
  type DuplicateAnchor,
} from '@/modules/procurement/shell/repo/detail-repo.js';

const anchor = (over: Partial<DuplicateAnchor> = {}): DuplicateAnchor => ({
  id: '2022821',
  dupGroupId: '2022821',
  authorityCui: '4350505',
  supplierCui: '29852817',
  ...over,
});

describe('duplicate lookup: the driving-column fallback chain', () => {
  it('prefers authority_cui (the partial dup index does not cover suppressed rows)', () => {
    expect(pickDuplicateDriver(anchor())).toEqual({ column: 'authority_cui', value: '4350505' });
  });

  it('falls back to supplier_cui when the authority is unknown', () => {
    expect(pickDuplicateDriver(anchor({ authorityCui: null }))).toEqual({
      column: 'supplier_cui',
      value: '29852817',
    });
  });

  it('both cuis null → no affordable lookup → no driver (the bundle serves [])', () => {
    expect(pickDuplicateDriver(anchor({ authorityCui: null, supplierCui: null }))).toBeNull();
  });

  it('no dup group → no lookup at all, even with both cuis present', () => {
    expect(pickDuplicateDriver(anchor({ dupGroupId: null }))).toBeNull();
  });
});
