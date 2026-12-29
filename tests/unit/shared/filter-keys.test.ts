import { describe, expect, it } from 'vitest';

import { validateFilterKeys, type CollectionFilterSpec } from '@/modules/shared/index.js';

describe('Open range bounds', () => {
  const spec: CollectionFilterSpec = {
    collection: 'samples',
    fields: [
      {
        name: 'year',
        type: 'int',
        ops: ['between'],
        column: { alias: 's', column: 'year' },
        exclude: true,
      },
    ],
    sort: { default: 'year', allowed: ['year'] },
  };
  it('keeps numeric bounds, zero and open ends', () => {
    for (const between of [{ from: 0 }, { from: -1, to: '0' }, { to: 1 }]) {
      expect(validateFilterKeys(spec, { year: { between } }).isOk()).toBe(true);
    }
  });
  it('refuses non-scalar bounds even under a supported exclusion', () => {
    for (const between of [{ from: [] }, { to: null }, { from: false }, { to: {} }]) {
      const field = { year: { between } };
      expect(validateFilterKeys(spec, field).isErr()).toBe(true);
      expect(validateFilterKeys(spec, { exclude: field }).isErr()).toBe(true);
    }
  });
});
