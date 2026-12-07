import { describe, expect, it } from 'vitest';

import {
  allSnapshotFinancialGroups,
  deriveSnapshotFinancialGroups,
} from '@/modules/advanced-map-analytics/shell/rest/snapshot-financial-groups.js';

/** The combined, sorted list that the route bundles. */
const derive = (state: Record<string, unknown>) =>
  allSnapshotFinancialGroups(deriveSnapshotFinancialGroups(state)._unsafeUnwrap());

// A filter the route's grouped-series schema accepts, so these states also pass the route's checks.
const perCapitaFilter = {
  normalization: 'per_capita',
  account_category: 'ch',
  report_type: 'Executie bugetara agregata la nivel de ordonator principal',
  report_period: { type: 'YEAR', selection: { dates: ['2025'] } },
};
const source = {
  id: 'money',
  type: 'line-items-aggregated-yearly',
  enabled: false,
  filter: perCapitaFilter,
};
const grouped = {
  id: 'grouped',
  type: 'map-grouped-value-series',
  sourceSeriesId: 'money',
  groupWorkspaceId: 'w',
};
const workspace = {
  id: 'w',
  groups: [{ id: 'g', memberSirutaCodes: [' 200 ', '100', '200', ''] }],
};
const expected = {
  groupWorkspaceId: 'w',
  groupId: 'g',
  sourceSeriesId: 'money',
  memberTerritoryCodes: ['100', '200'],
};

describe('snapshot financial groups', () => {
  it('handles incomplete editors and malformed scalar types without coercion', () => {
    expect(derive({ series: [source, grouped] })).toEqual([]);
    expect(
      derive({
        series: [{ ...source, type: { toString: null } }, grouped],
      })
    ).toEqual([]);
    expect(
      deriveSnapshotFinancialGroups({ series: [source, grouped], groupWorkspaces: {} }).isErr()
    ).toBe(true);
  });
  it('derives one request from many repeated references', () => {
    const result = derive({
      series: [
        source,
        ...Array.from({ length: 5000 }, (_, index) => ({ ...grouped, id: String(index) })),
      ],
      groupWorkspaces: [workspace],
    });
    expect(result).toEqual([expected]);
  });
  it('normalizes exact membership and deduplicates repeated derived series, retaining disabled sources', () => {
    const result = derive({
      series: [source, grouped, { ...grouped, id: 'another' }],
      groupWorkspaces: [workspace],
    });
    expect(result).toEqual([expected]);
  });
  it('keeps different financial sources separate and skips empty groups', () => {
    const result = derive({
      series: [
        source,
        { ...source, id: 'commit', type: 'commitments-analytics' },
        grouped,
        { ...grouped, id: 'second', sourceSeriesId: 'commit' },
      ],
      groupWorkspaces: [
        { ...workspace, groups: [...workspace.groups, { id: 'empty', memberSirutaCodes: [] }] },
      ],
    });
    expect(result).toEqual(
      expect.arrayContaining([expected, { ...expected, sourceSeriesId: 'commit' }])
    );
    expect(result).toHaveLength(2);
  });
  it('supports legacy aliases only when modern fields are absent', () => {
    const legacy = {
      id: grouped.id,
      type: grouped.type,
      sourceSeriesId: grouped.sourceSeriesId,
      groupingId: 'w',
    };
    expect(
      derive({
        series: [source, legacy],
        groupings: [workspace],
      })
    ).toEqual([expected]);
    expect(
      derive({
        series: [source, legacy],
        groupWorkspaces: [],
        groupings: [workspace],
      })
    ).toEqual([]);
    expect(
      derive({
        series: [source, { ...legacy, groupWorkspaceId: '' }],
        groupWorkspaces: [workspace],
      })
    ).toEqual([]);
  });
  it.each(['total', 'total_euro', 'percent_gdp'])(
    'does not derive additive %s requests',
    (normalization) => {
      expect(
        derive({
          series: [{ ...source, filter: { ...perCapitaFilter, normalization } }, grouped],
        })
      ).toEqual([]);
    }
  );
  it.each(['ins-series', 'uploaded-map-dataset', 'aggregated-series-calculation'])(
    'does not derive requests for %s sources',
    (type) => {
      expect(derive({ series: [{ ...source, type }, grouped] })).toEqual([]);
    }
  );
  it('does not request annual unions for first aggregation', () => {
    expect(
      derive({
        series: [source, { ...grouped, aggregation: 'first' }],
      })
    ).toEqual([]);
  });
  it.each([
    [workspace, workspace],
    [{ ...workspace, groups: [workspace.groups[0], workspace.groups[0]] }],
    [{ ...workspace, groups: [{ id: 'g', memberSirutaCodes: [100] }] }],
    [{ ...workspace, groups: [workspace.groups[0], { id: 'other', memberSirutaCodes: ['100'] }] }],
  ])('rejects ambiguous membership %j', (...groupWorkspaces) => {
    expect(
      deriveSnapshotFinancialGroups({ series: [source, grouped], groupWorkspaces }).isErr()
    ).toBe(true);
  });
});

const perCapita = {
  id: 'money',
  type: 'line-items-aggregated-yearly',
  enabled: true,
  filter: perCapitaFilter,
};
const active = {
  id: 'active',
  key: 'custom',
  groups: [
    { id: 'g1', memberSirutaCodes: ['B', 'A'] },
    { id: 'g2', memberSirutaCodes: ['C'] },
  ],
};
const activeRequests = [
  {
    groupWorkspaceId: 'active',
    groupId: 'g1',
    sourceSeriesId: 'money',
    memberTerritoryCodes: ['A', 'B'],
  },
  {
    groupWorkspaceId: 'active',
    groupId: 'g2',
    sourceSeriesId: 'money',
    memberTerritoryCodes: ['C'],
  },
];
const activeState = {
  series: [perCapita],
  groupWorkspaces: [active],
  activeGroupWorkspaceId: 'active',
};
const manyGroups = (workspaceId: string, count: number) => ({
  id: workspaceId,
  key: 'custom',
  groups: Array.from({ length: count }, (_, index) => ({
    id: `g${String(index)}`,
    memberSirutaCodes: [`${workspaceId}-${String(index)}`],
  })),
});

// Each case mirrors a test of the client's buildFinancialMapGroups, in
// src/lib/map-series/financial-groups.test.ts, and asserts the same requests in the same order.
describe('snapshot financial groups: parity with the client', () => {
  const clientWorkspace = {
    id: 'workspace',
    key: 'custom',
    groups: [{ id: 'g', memberSirutaCodes: ['A', 'B'] }],
  };
  const clientGrouped = {
    id: 'grouped',
    type: 'map-grouped-value-series',
    enabled: true,
    sourceSeriesId: 'money',
    groupWorkspaceId: 'workspace',
    aggregation: 'sum',
  };

  it('"uses the native union value instead of adding displayed per-capita cells"', () => {
    expect(
      derive({ series: [perCapita, clientGrouped], groupWorkspaces: [clientWorkspace] })
    ).toEqual([
      {
        groupWorkspaceId: 'workspace',
        groupId: 'g',
        sourceSeriesId: 'money',
        memberTerritoryCodes: ['A', 'B'],
      },
    ]);
  });

  it('"separates live queries when only group membership changes"', () => {
    const narrowed = { ...clientWorkspace, groups: [{ id: 'g', memberSirutaCodes: ['A'] }] };
    expect(derive({ series: [perCapita, clientGrouped], groupWorkspaces: [narrowed] })).toEqual([
      {
        groupWorkspaceId: 'workspace',
        groupId: 'g',
        sourceSeriesId: 'money',
        memberTerritoryCodes: ['A'],
      },
    ]);
  });

  it('"does not sum calculated descendants of financial per-capita values"', () => {
    const calculation = {
      id: 'calc',
      type: 'aggregated-series-calculation',
      enabled: true,
      calculation: { op: 'multiply', args: ['money', 2] },
    };
    expect(
      derive({
        series: [perCapita, calculation, { ...clientGrouped, sourceSeriesId: 'calc' }],
        groupWorkspaces: [clientWorkspace],
      })
    ).toEqual([]);
  });

  it('"requests the active group set for a per-inhabitant series"', () => {
    expect(derive(activeState)).toEqual(activeRequests);
    expect(derive({ series: [perCapita], groupWorkspaces: [active] })).toEqual([]);
    expect(derive({ ...activeState, series: [{ ...perCapita, enabled: false }] })).toEqual([]);
    expect(
      derive({
        ...activeState,
        series: [{ ...perCapita, filter: { ...perCapitaFilter, normalization: 'total' } }],
      })
    ).toEqual([]);
  });

  it('"adds active-set requests by whole series within the server limit of 256 groups"', () => {
    const requests = derive({
      series: [perCapita, { ...perCapita, id: 'money-second' }],
      groupWorkspaces: [manyGroups('active', 200)],
      activeGroupWorkspaceId: 'active',
    });
    expect(requests).toHaveLength(200);
    expect(new Set(requests.map((request) => request.sourceSeriesId))).toEqual(new Set(['money']));
  });

  it('"changes the live query with the active group set, for UAT maps only"', () => {
    const other = { ...active, id: 'other' };
    const state = { ...activeState, groupWorkspaces: [active, other] };
    expect(derive({ ...state, mapViewType: 'UAT' })).toEqual(activeRequests);
    expect(derive({ ...state, activeGroupWorkspaceId: 'other' })).toEqual(
      activeRequests.map((request) => ({ ...request, groupWorkspaceId: 'other' }))
    );
    expect(derive({ ...state, mapViewType: 'County' })).toEqual([]);
  });

  it('"keeps first-observation and additive nominal groups local"', () => {
    expect(
      derive({
        series: [perCapita, { ...clientGrouped, aggregation: 'first' }],
        groupWorkspaces: [clientWorkspace],
      })
    ).toEqual([]);
    expect(
      derive({
        series: [
          { ...perCapita, filter: { ...perCapitaFilter, normalization: 'total' } },
          clientGrouped,
        ],
        groupWorkspaces: [clientWorkspace],
      })
    ).toEqual([]);
  });
});

describe('snapshot financial groups: active group set', () => {
  it('requests the active set for every enabled per-inhabitant financial series', () => {
    const requests = derive({
      ...activeState,
      series: [
        {
          ...perCapita,
          id: 'zeta',
          filter: { ...perCapitaFilter, normalization: 'per_capita_euro' },
        },
        { ...perCapita, id: 'alpha', type: 'commitments-analytics' },
        { id: 'ins', type: 'ins-series', enabled: true },
      ],
    });
    // The final order is that of the serialized request: workspace, then group, then source.
    expect(requests).toEqual([
      { ...activeRequests[0], sourceSeriesId: 'alpha' },
      { ...activeRequests[0], sourceSeriesId: 'zeta' },
      { ...activeRequests[1], sourceSeriesId: 'alpha' },
      { ...activeRequests[1], sourceSeriesId: 'zeta' },
    ]);
  });

  it('treats a missing enabled flag and a missing map type as the client defaults', () => {
    const withoutEnabled = { id: perCapita.id, type: perCapita.type, filter: perCapita.filter };
    expect(derive({ ...activeState, series: [withoutEnabled] })).toEqual(activeRequests);
  });

  it('adds nothing without an active set', () => {
    expect(derive(activeState)).toEqual(activeRequests);
    expect(derive({ series: [perCapita], groupWorkspaces: [active] })).toEqual([]);
    expect(derive({ ...activeState, activeGroupWorkspaceId: '' })).toEqual([]);
  });

  it('adds nothing when the active set id matches no workspace', () => {
    expect(derive({ ...activeState, activeGroupWorkspaceId: 'missing' })).toEqual([]);
  });

  it('adds nothing for a disabled per-inhabitant series', () => {
    expect(derive({ ...activeState, series: [{ ...perCapita, enabled: false }] })).toEqual([]);
  });

  it.each(['total', 'total_euro', 'percent_gdp', undefined])(
    'adds nothing for a %s series',
    (normalization) => {
      expect(
        derive({
          ...activeState,
          series: [{ ...perCapita, filter: { ...perCapitaFilter, normalization } }],
        })
      ).toEqual([]);
    }
  );

  it('adds nothing on a County map', () => {
    expect(derive({ ...activeState, mapViewType: 'County' })).toEqual([]);
  });

  it('keeps grouped-value requests on a County map', () => {
    const grouped = {
      id: 'grouped',
      type: 'map-grouped-value-series',
      sourceSeriesId: 'money',
      groupWorkspaceId: 'active',
    };
    expect(derive({ ...activeState, series: [perCapita, grouped], mapViewType: 'County' })).toEqual(
      activeRequests
    );
  });

  it('requests a group once when a grouped-value series already covers it', () => {
    const grouped = {
      id: 'grouped',
      type: 'map-grouped-value-series',
      sourceSeriesId: 'money',
      groupWorkspaceId: 'active',
    };
    expect(derive({ ...activeState, series: [perCapita, grouped] })).toEqual(activeRequests);
  });

  it('skips empty groups and normalizes membership as the client schema does', () => {
    expect(
      derive({
        ...activeState,
        groupWorkspaces: [
          {
            ...active,
            groups: [
              { id: 'g1', memberSirutaCodes: [' B ', 'A', 'B', ''] },
              { id: 'empty', memberSirutaCodes: [] },
              { id: 'blank', memberSirutaCodes: [' '] },
              { id: 'g2', memberSirutaCodes: ['C'] },
            ],
          },
        ],
      })
    ).toEqual(activeRequests);
  });

  it('counts grouped-value requests toward the cap of 256 groups', () => {
    const state = (groupedCount: number) => ({
      series: [
        perCapita,
        { ...perCapita, id: 'other-money', enabled: false },
        {
          id: 'grouped',
          type: 'map-grouped-value-series',
          sourceSeriesId: 'other-money',
          groupWorkspaceId: 'other',
        },
      ],
      groupWorkspaces: [manyGroups('other', groupedCount), manyGroups('active', 200)],
      activeGroupWorkspaceId: 'active',
    });
    const fits = derive(state(56));
    expect(fits).toHaveLength(256);
    expect(fits.filter((request) => request.groupWorkspaceId === 'active')).toHaveLength(200);
    const over = derive(state(57));
    expect(over).toHaveLength(57);
    expect(over.every((request) => request.groupWorkspaceId === 'other')).toBe(true);
  });

  it('adds series in id order, so the first series by id takes the room', () => {
    const requests = derive({
      series: [
        { ...perCapita, id: 'b' },
        { ...perCapita, id: 'a' },
      ],
      groupWorkspaces: [manyGroups('active', 150)],
      activeGroupWorkspaceId: 'active',
    });
    expect(requests).toHaveLength(150);
    expect(requests.every((request) => request.sourceSeriesId === 'a')).toBe(true);
  });

  it('reads the legacy aliases as the client decoder does', () => {
    const base = { series: [perCapita] };
    expect(derive({ ...base, groupings: [active], activeGroupingId: 'active' })).toEqual(
      activeRequests
    );
    expect(derive({ ...base, groupWorkspaces: [active], activeGroupingId: 'active' })).toEqual(
      activeRequests
    );
    expect(
      derive({
        ...base,
        groupWorkspaces: [active],
        activeGroupWorkspaceId: undefined,
        activeGroupingId: 'active',
      })
    ).toEqual([]);
    expect(
      derive({
        ...base,
        groupWorkspaces: [],
        groupings: [active],
        activeGroupWorkspaceId: 'active',
      })
    ).toEqual([]);
  });

  it('takes the first workspace with the active id, as the client does', () => {
    const second = { ...active, groups: [{ id: 'other', memberSirutaCodes: ['Z'] }] };
    expect(derive({ ...activeState, groupWorkspaces: [active, second] })).toEqual(activeRequests);
  });

  it.each([
    ['not a record', ['active']],
    ['with duplicate group ids', [{ ...active, groups: [active.groups[0], active.groups[0]] }]],
    [
      'with shared members',
      [{ ...active, groups: [active.groups[0], { id: 'g2', memberSirutaCodes: ['A'] }] }],
    ],
    ['with non-string members', [{ ...active, groups: [{ id: 'g1', memberSirutaCodes: [1] }] }]],
    ['with groups not in a list', [{ ...active, groups: {} }]],
  ])('skips an active set that is %s, without failing the read', (_label, groupWorkspaces) => {
    expect(derive({ ...activeState, groupWorkspaces })).toEqual([]);
  });

  it('skips the active set when the workspaces are not a list', () => {
    expect(derive({ ...activeState, groupWorkspaces: {} })).toEqual([]);
  });

  it('still rejects ambiguous membership of a grouped-value workspace that is also active', () => {
    const grouped = {
      id: 'grouped',
      type: 'map-grouped-value-series',
      sourceSeriesId: 'money',
      groupWorkspaceId: 'active',
    };
    expect(
      deriveSnapshotFinancialGroups({
        ...activeState,
        series: [perCapita, grouped],
        groupWorkspaces: [active, active],
      }).isErr()
    ).toBe(true);
  });
});

describe('snapshot financial groups: required and optional requests', () => {
  const groupedOnActive = {
    id: 'grouped',
    type: 'map-grouped-value-series',
    sourceSeriesId: 'money',
    groupWorkspaceId: 'active',
  };

  it('keeps grouped-value requests required and the extra active-set requests optional', () => {
    const second = { ...perCapita, id: 'second' };
    const groups = deriveSnapshotFinancialGroups({
      ...activeState,
      series: [perCapita, second, groupedOnActive],
    })._unsafeUnwrap();
    expect(groups.required).toEqual(activeRequests);
    expect(groups.optional).toEqual(
      activeRequests.map((request) => ({ ...request, sourceSeriesId: 'second' }))
    );
    expect(allSnapshotFinancialGroups(groups)).toEqual([
      activeRequests[0],
      { ...activeRequests[0], sourceSeriesId: 'second' },
      activeRequests[1],
      { ...activeRequests[1], sourceSeriesId: 'second' },
    ]);
  });

  it('has no optional requests without an active set', () => {
    const groups = deriveSnapshotFinancialGroups({
      series: [perCapita, groupedOnActive],
      groupWorkspaces: [active],
    })._unsafeUnwrap();
    expect(groups).toEqual({ required: activeRequests, optional: [] });
  });
});

describe('snapshot financial groups: round 2 rulings', () => {
  it('gives a padded source id no optional requests', () => {
    const padded = { ...perCapita, id: ' money ' };
    expect(derive({ ...activeState, series: [padded] })).toEqual([]);
  });

  it('keeps a padded grouped-value source id as it was before S1', () => {
    const padded = { ...perCapita, id: ' money ' };
    const grouped = {
      id: 'grouped',
      type: 'map-grouped-value-series',
      sourceSeriesId: ' money ',
      groupWorkspaceId: 'active',
    };
    const groups = deriveSnapshotFinancialGroups({
      ...activeState,
      series: [padded, grouped],
    })._unsafeUnwrap();
    expect(groups).toEqual({
      required: activeRequests.map((request) => ({ ...request, sourceSeriesId: ' money ' })),
      optional: [],
    });
  });

  it('client parity: sources " z " and "a" at the cap admit "a" only', () => {
    const requests = derive({
      series: [
        { ...perCapita, id: ' z ' },
        { ...perCapita, id: 'a' },
      ],
      groupWorkspaces: [manyGroups('active', 150)],
      activeGroupWorkspaceId: 'active',
    });
    expect(requests).toHaveLength(150);
    expect(requests.every((request) => request.sourceSeriesId === 'a')).toBe(true);
  });

  it('drops a blank group before the overlap check on the optional path, as the client decoder does', () => {
    const overlapping = {
      ...active,
      groups: [
        { id: '', memberSirutaCodes: ['A'] },
        { id: 'valid', memberSirutaCodes: ['A'] },
      ],
    };
    expect(derive({ ...activeState, groupWorkspaces: [overlapping] })).toEqual([
      {
        groupWorkspaceId: 'active',
        groupId: 'valid',
        sourceSeriesId: 'money',
        memberTerritoryCodes: ['A'],
      },
    ]);
    const grouped = {
      id: 'grouped',
      type: 'map-grouped-value-series',
      sourceSeriesId: 'money',
      groupWorkspaceId: 'active',
    };
    // The required path is unchanged: the same workspace behind a grouped-value series is still ambiguous.
    expect(
      deriveSnapshotFinancialGroups({
        ...activeState,
        series: [perCapita, grouped],
        groupWorkspaces: [overlapping],
      }).isErr()
    ).toBe(true);
  });

  it('gives a source without an id no requests', () => {
    const withoutId = { type: perCapita.type, enabled: true, filter: perCapitaFilter };
    expect(derive({ ...activeState, series: [withoutId] })).toEqual([]);
    expect(derive({ ...activeState, series: [{ ...perCapita, id: '  ' }] })).toEqual([]);
  });

  it('orders sources by code unit, whatever the locale, so the same series takes the room', () => {
    const requests = derive({
      series: [
        { ...perCapita, id: '\u00e4' },
        { ...perCapita, id: 'z' },
      ],
      groupWorkspaces: [manyGroups('active', 150)],
      activeGroupWorkspaceId: 'active',
    });
    expect(requests).toHaveLength(150);
    expect(requests.every((request) => request.sourceSeriesId === 'z')).toBe(true);
  });

  it('orders the final list by code unit', () => {
    const requests = derive({
      ...activeState,
      groupWorkspaces: [
        {
          ...active,
          groups: [
            { id: '\u00e4', memberSirutaCodes: ['A'] },
            { id: 'z', memberSirutaCodes: ['B'] },
            { id: 'Z', memberSirutaCodes: ['C'] },
          ],
        },
      ],
    });
    expect(requests.map((request) => request.groupId)).toEqual(['Z', 'z', '\u00e4']);
  });

  it('skips a blank group id but keeps the other groups of the active set', () => {
    expect(
      derive({
        ...activeState,
        groupWorkspaces: [
          {
            ...active,
            groups: [{ id: ' ', memberSirutaCodes: ['Z'] }, ...active.groups],
          },
        ],
      })
    ).toEqual(activeRequests);
  });

  it('skips the whole active set when its workspace id is blank', () => {
    expect(
      derive({
        ...activeState,
        groupWorkspaces: [{ ...active, id: ' ' }],
        activeGroupWorkspaceId: ' ',
      })
    ).toEqual([]);
  });

  it('applies the defaults to absent keys only: an explicit null gives no active requests', () => {
    expect(derive({ ...activeState, mapViewType: null })).toEqual([]);
    expect(derive({ ...activeState, series: [{ ...perCapita, enabled: null }] })).toEqual([]);
  });
});
