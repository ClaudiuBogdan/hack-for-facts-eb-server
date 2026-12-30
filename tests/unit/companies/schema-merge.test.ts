import { describe, expect, it } from 'vitest';

import {
  companiesTypeDefs,
  anafSecondaryTypeDefs,
} from '@/modules/companies/shell/graphql/typedefs.js';
import { pnrrTypeDefs } from '@/modules/pnrr/shell/graphql/typedefs.js';
import { mergeGraphqlSlices, baseTypeDefs } from '@/modules/shared/index.js';

describe('companies schema slice', () => {
  it('merges with kernel base + pnrr without a conflict', () => {
    expect(() =>
      mergeGraphqlSlices(baseTypeDefs, [
        { source: 'pnrr', typeDefs: pnrrTypeDefs },
        { source: 'companies', typeDefs: companiesTypeDefs },
      ])
    ).not.toThrow();
  });

  it('merges the optional ANAF lookup with the companies slice', () => {
    const merged = mergeGraphqlSlices(baseTypeDefs, [
      { source: 'companies', typeDefs: `${companiesTypeDefs}\n${anafSecondaryTypeDefs}` },
    ]);
    expect(merged.typeDefs).toContain('companyAnafSecondaryLinks');
  });

  it('describes versions and states by what the caller can do with them', () => {
    for (const text of [
      '"Version of the published edition; it changes whenever the published edition changes."\n    publicationEpoch: BigInt',
      '"Version of what the API may show of the companies; it changes with every new edition and at other times. Compare it only for equality."\n    accessEpoch: BigInt',
      '"The active edition is not available now."\n    WITHDRAWN',
      '"Every pin of the refresh (edition and publication epoch, catalog, policies, corrections) and the company\'s full fiscal tuple still hold."\n    CURRENT',
    ])
      expect(companiesTypeDefs).toContain(text);
  });

  it('declares the company Query fields', () => {
    const merged = mergeGraphqlSlices(baseTypeDefs, [
      { source: 'companies', typeDefs: companiesTypeDefs },
    ]);
    expect(merged.typeDefs).toContain('company(cui: CUI!)');
    expect(merged.typeDefs).not.toContain('companyAnafSecondaryLinks');
    expect(merged.typeDefs).toContain('companyCountyProfile');
    expect(merged.typeDefs).toContain('CompaniesFilter');
  });
});
