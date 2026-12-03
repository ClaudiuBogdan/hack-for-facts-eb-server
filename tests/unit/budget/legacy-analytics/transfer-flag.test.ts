import { describe, expect, it } from 'vitest';

import { withExecutionTransferFlag } from '@/modules/budget/index.js';

describe('withExecutionTransferFlag (BUD-1WE7: transfers included by default)', () => {
  it('leaves a filter without the option unchanged, flag removed', () => {
    expect(withExecutionTransferFlag({ account_category: 'ch' })).toEqual({
      account_category: 'ch',
    });
    expect(withExecutionTransferFlag({ account_category: 'ch', exclude_transfers: false })).toEqual(
      {
        account_category: 'ch',
      }
    );
  });

  it('adds the expense transfer prefixes to the user exclusions', () => {
    expect(
      withExecutionTransferFlag({
        account_category: 'ch',
        exclude_transfers: true,
        exclude: { economic_prefixes: ['51.01', '20.30'], entity_cuis: ['1'] },
      })
    ).toEqual({
      account_category: 'ch',
      exclude: { economic_prefixes: ['51.01', '20.30', '51.02'], entity_cuis: ['1'] },
    });
  });

  it('adds the income transfer prefixes for revenues', () => {
    expect(withExecutionTransferFlag({ account_category: 'vn', exclude_transfers: true })).toEqual({
      account_category: 'vn',
      exclude: { functional_prefixes: ['36.02.05', '37.02.03', '37.02.04', '47.02.04'] },
    });
  });
});
