import { err, ok } from 'neverthrow';
import { describe, expect, it, vi } from 'vitest';

import { Frequency } from '@/common/types/temporal.js';
import { getGroupedSeriesData } from '@/modules/advanced-map-analytics/grouped-series/core/usecases/get-grouped-series-data.js';
import {
  makeNativeMapSeriesProvider,
  type NativeMapSeriesProviderDeps,
} from '@/modules/advanced-map-analytics/grouped-series/shell/providers/native-map-series-provider.js';

import { makeFakeRepo } from '../../../fixtures/ins-native/fake-repo.js';

import type { GroupedSeriesDataRequest } from '@/modules/advanced-map-analytics/grouped-series/core/types.js';

const deps = (): NativeMapSeriesProviderDeps => ({
  territoryLookup: (granularity) => async () =>
    granularity === 'County' ? ['CJ', 'AB'] : ['54975', '1017'],
  budget: {
    repo: {
      yearlyAmounts: async (queries, granularity) => {
        expect(granularity).toBe('County');
        return ok(
          queries.map(() => [
            {
              territoryCode: 'CJ',
              year: 2025,
              nominalAmount: '9007199254740993.01',
              territoryIds: [1],
              observationCount: '2',
              coverage: 'mapped' as const,
            },
          ])
        );
      },
    },
    factors: { yearly: async () => ok(null) },
    population: { annualUnions: async () => ok([]) },
  },
  readCommitments: async () => ok({ unit: 'RON', values: [], years: [], populations: [] }),
  createInsReadSession: () => ({
    getRepo: async () => ok(makeFakeRepo()),
    close: async () => ok(undefined),
  }),
  datasetRepo: { getAccessibleDataset: async () => ok(null) },
});
const request: GroupedSeriesDataRequest = {
  granularity: 'County',
  series: [
    {
      id: 'budget',
      type: 'line-items-aggregated-yearly',
      filter: {
        account_category: 'ch',
        report_type: 'PRINCIPAL_AGGREGATED',
        report_period: { type: Frequency.YEAR, selection: { dates: ['2025'] } },
      },
    },
  ],
};

describe('native map provider composition', () => {
  it('uses native county aggregation and preserves exact values through the matrix', async () => {
    const result = (
      await getGroupedSeriesData({ provider: makeNativeMapSeriesProvider(deps()) }, { request })
    )._unsafeUnwrap();
    expect(result.manifest.granularity).toBe('County');
    expect(result.rows.find((row) => row.sirutaCode === 'CJ')?.valuesBySeriesId.get('budget')).toBe(
      '9007199254740993.01'
    );
  });
  it('returns exact fixed-member group cells separately from territory rows', async () => {
    const result = (
      await getGroupedSeriesData(
        { provider: makeNativeMapSeriesProvider(deps()) },
        {
          request: {
            ...request,
            groups: [
              {
                groupWorkspaceId: 'w',
                groupId: 'g',
                sourceSeriesId: 'budget',
                memberTerritoryCodes: ['CJ'],
              },
            ],
          },
        }
      )
    )._unsafeUnwrap();
    expect(result.groupValues).toEqual([
      {
        groupWorkspaceId: 'w',
        groupId: 'g',
        sourceSeriesId: 'budget',
        memberTerritoryCodes: ['CJ'],
        value: '9007199254740993.01',
        unit: 'RON',
        missingYears: [],
      },
    ]);
    expect(result.rows.some((row) => row.sirutaCode === 'g')).toBe(false);
  });
  it('rejects group members from a different geometry', async () => {
    const result = await getGroupedSeriesData(
      { provider: makeNativeMapSeriesProvider(deps()) },
      {
        request: {
          ...request,
          groups: [
            {
              groupWorkspaceId: 'w',
              groupId: 'g',
              sourceSeriesId: 'budget',
              memberTerritoryCodes: ['54975'],
            },
          ],
        },
      }
    );
    expect(result._unsafeUnwrapErr().type).toBe('InvalidInputError');
  });
  it('keeps per-capita unavailable when an exact annual denominator is missing', async () => {
    const first = request.series[0]!;
    if (first.type !== 'line-items-aggregated-yearly') throw new Error('wrong fixture');
    const result = (
      await makeNativeMapSeriesProvider(deps()).fetchGroupedSeriesVectors({
        ...request,
        series: [{ ...first, filter: { ...first.filter, normalization: 'per_capita' } }],
      })
    )._unsafeUnwrap();
    expect(result.vectors[0]?.valuesBySirutaCode.get('CJ')).toBeUndefined();
    expect(result.warnings[0]?.details).toMatchObject({
      unavailableTerritories: [{ code: 'CJ', missingYears: [2025] }],
    });
  });
  it('applies a saved or live execution exclude-transfers option only when it is on (BUD-1WE7)', async () => {
    const seen: unknown[] = [];
    const d = deps();
    d.budget.repo.yearlyAmounts = async (queries) => {
      seen.push(...queries);
      return ok(queries.map(() => []));
    };
    const [budget] = request.series;
    if (budget?.type !== 'line-items-aggregated-yearly') throw new Error('wrong fixture');
    const withFlag = (flag?: boolean): GroupedSeriesDataRequest => ({
      ...request,
      series: [
        {
          ...budget,
          filter: { ...budget.filter, ...(flag === undefined ? {} : { exclude_transfers: flag }) },
        },
      ],
    });
    await makeNativeMapSeriesProvider(d).fetchGroupedSeriesVectors(withFlag());
    await makeNativeMapSeriesProvider(d).fetchGroupedSeriesVectors(withFlag(true));
    const [plain, excluded] = seen as { exclude?: { economicPrefixes?: string[] } }[];
    expect(plain?.exclude?.economicPrefixes ?? []).not.toContain('51.01');
    expect(excluded?.exclude?.economicPrefixes).toEqual(expect.arrayContaining(['51.01', '51.02']));
  });
  it('reads all execution series in one call, before population and factors, and keeps their order', async () => {
    const d = deps();
    const steps: string[] = [];
    d.budget.repo.yearlyAmounts = async (queries) => {
      steps.push(`amounts:${String(queries.length)}`);
      return ok(
        queries.map((query) => [
          {
            territoryCode: 'CJ',
            year: 2025,
            nominalAmount: query.accountCategory === 'vn' ? '7' : '3',
            territoryIds: [1],
            observationCount: '1',
            coverage: 'mapped' as const,
          },
        ])
      );
    };
    d.budget.population.annualUnions = async () => {
      steps.push('population');
      return ok([{ territoryCode: 'CJ', year: 2025, population: '1' }]);
    };
    const [budget] = request.series;
    if (budget?.type !== 'line-items-aggregated-yearly') throw new Error('wrong fixture');
    const filter = { ...budget.filter, normalization: 'per_capita' as const };
    const result = (
      await makeNativeMapSeriesProvider(d).fetchGroupedSeriesVectors({
        ...request,
        series: [
          { ...budget, id: 'income', filter: { ...filter, account_category: 'vn' } },
          { ...budget, id: 'spending', filter },
        ],
      })
    )._unsafeUnwrap();
    expect(steps).toEqual(['amounts:2', 'population', 'population']);
    expect(result.vectors.map((v) => [v.seriesId, v.valuesBySirutaCode.get('CJ')])).toEqual([
      ['income', '7'],
      ['spending', '3'],
    ]);
  });
  it('reads a map with more than twelve execution series one series at a time, from the lines', async () => {
    const [budget] = request.series;
    if (budget?.type !== 'line-items-aggregated-yearly') throw new Error('wrong fixture');
    for (const [count, expected] of [
      [12, ['12 false']],
      [13, Array.from({ length: 13 }, () => '1 true')],
    ] as const) {
      const d = deps();
      const reads: string[] = [];
      d.budget.repo.yearlyAmounts = async (queries, _granularity, linesOnly) => {
        reads.push(`${String(queries.length)} ${String(linesOnly)}`);
        return ok(
          queries.map(({ entityCuis }) => [
            {
              territoryCode: 'CJ',
              year: 2025,
              nominalAmount: entityCuis?.[0] ?? '',
              territoryIds: [1],
              observationCount: '1',
              coverage: 'mapped' as const,
            },
          ])
        );
      };
      const ids = Array.from({ length: count }, (_, i) => String(i + 1));
      const result = (
        await makeNativeMapSeriesProvider(d).fetchGroupedSeriesVectors({
          ...request,
          series: ids.map((id) => ({
            ...budget,
            id,
            filter: { ...budget.filter, entity_cuis: [id] },
          })),
        })
      )._unsafeUnwrap();
      expect(reads).toEqual(expected);
      expect(result.vectors.map((v) => [v.seriesId, v.valuesBySirutaCode.get('CJ')])).toEqual(
        ids.map((id) => [id, id])
      );
    }
  });
  it('propagates source failure instead of falling back to legacy data', async () => {
    const d = deps();
    d.budget.repo.yearlyAmounts = async () =>
      err({ type: 'ServiceUnavailable', message: 'failed' });
    expect(
      (await makeNativeMapSeriesProvider(d).fetchGroupedSeriesVectors(request))._unsafeUnwrapErr()
        .type
    ).toBe('ProviderError');
  });
  it('passes uploaded dataset access through the requesting user on every read', async () => {
    const d = deps();
    const callers: (string | undefined)[] = [];
    d.datasetRepo.getAccessibleDataset = async (input) => {
      callers.push(input.requestUserId);
      return ok(null);
    };
    const provider = makeNativeMapSeriesProvider(d);
    const datasetRequest: GroupedSeriesDataRequest = {
      granularity: 'UAT',
      series: [{ id: 'upload', type: 'uploaded-map-dataset', datasetId: 'private-id' }],
    };
    expect(
      (
        await provider.fetchGroupedSeriesVectors({ ...datasetRequest, requestUserId: 'owner' })
      )._unsafeUnwrapErr().type
    ).toBe('NotFoundError');
    expect((await provider.fetchGroupedSeriesVectors(datasetRequest))._unsafeUnwrapErr().type).toBe(
      'NotFoundError'
    );
    expect(callers).toEqual(['owner', undefined]);
  });
});

describe('native map failure and source boundaries', () => {
  it('routes commitments to the required native reader with the selected county view', async () => {
    const d = deps();
    const calls: string[] = [];
    const provider = makeNativeMapSeriesProvider({
      ...d,
      readCommitments: async (series, granularity) => {
        calls.push(`${series.metric}:${granularity}`);
        return ok({
          unit: 'RON',
          years: [],
          populations: [],
          values: [{ territoryCode: 'CJ', value: '0', status: 'available', missingYears: [] }],
        });
      },
    });
    const result = (
      await provider.fetchGroupedSeriesVectors({
        granularity: 'County',
        series: [
          {
            id: 'commitment',
            type: 'commitments-analytics',
            metric: 'CREDITE_ANGAJAMENT',
            filter: { report_period: { type: Frequency.YEAR, selection: { dates: ['2025'] } } },
          },
        ],
      })
    )._unsafeUnwrap();
    expect(calls).toEqual(['CREDITE_ANGAJAMENT:County']);
    expect(result.vectors[0]?.valuesBySirutaCode.get('CJ')).toBe('0');
  });
  it('keeps values and order of a map with a commitments series, and lets it read only the lines', async () => {
    const [budget] = request.series;
    if (budget?.type !== 'line-items-aggregated-yearly') throw new Error('wrong fixture');
    const d = deps();
    const linesOnly: (boolean | undefined)[] = [];
    d.budget.repo.yearlyAmounts = async (queries, _granularity, only) => {
      linesOnly.push(only);
      return ok(
        queries.map((query) => [
          {
            territoryCode: 'CJ',
            year: 2025,
            nominalAmount: query.accountCategory === 'vn' ? '7' : '3',
            territoryIds: [1],
            observationCount: '1',
            coverage: 'mapped' as const,
          },
        ])
      );
    };
    const provider = makeNativeMapSeriesProvider({
      ...d,
      readCommitments: async () =>
        ok({
          unit: 'RON',
          years: [],
          populations: [],
          values: [{ territoryCode: 'CJ', value: '5', status: 'available', missingYears: [] }],
        }),
    });
    const { report_period: period } = budget.filter;
    const result = (
      await provider.fetchGroupedSeriesVectors({
        granularity: 'County',
        series: [
          { ...budget, id: 'income', filter: { ...budget.filter, account_category: 'vn' } },
          {
            id: 'commitment',
            type: 'commitments-analytics',
            metric: 'CREDITE_ANGAJAMENT',
            filter: { report_period: period },
          },
          { ...budget, id: 'spending' },
        ],
      })
    )._unsafeUnwrap();
    expect(result.vectors.map((v) => [v.seriesId, v.valuesBySirutaCode.get('CJ')])).toEqual([
      ['income', '7'],
      ['commitment', '5'],
      ['spending', '3'],
    ]);
    await provider.fetchGroupedSeriesVectors(request);
    expect(linesOnly).toEqual([true, false]);
  });
  it('contains thrown lookup failures without exposing internal messages', async () => {
    const result = await makeNativeMapSeriesProvider({
      ...deps(),
      territoryLookup: () => async () => {
        throw new Error('private database detail');
      },
    }).fetchGroupedSeriesVectors(request);
    expect(result._unsafeUnwrapErr().message).toBe('Native map data is unavailable');
  });
  it('rejects duplicate boundary identities before reading data', async () => {
    let read = false;
    const d = deps();
    d.budget.repo.yearlyAmounts = async () => {
      read = true;
      return ok([]);
    };
    const result = await makeNativeMapSeriesProvider({
      ...d,
      territoryLookup: () => async () => ['CJ', 'CJ'],
    }).fetchGroupedSeriesVectors(request);
    expect(result.isErr()).toBe(true);
    expect(read).toBe(false);
  });
  it('preserves exact uploaded decimals and reports rows outside the selected geometry', async () => {
    const d = deps();
    d.datasetRepo.getAccessibleDataset = async () =>
      ok({
        id: 'dataset',
        publicId: 'public',
        userId: 'owner',
        title: 'Values',
        description: null,
        markdown: null,
        unit: 'persons',
        visibility: 'private',
        rowCount: 2,
        replacedAt: null,
        createdAt: new Date(0),
        updatedAt: new Date(0),
        rows: [
          { sirutaCode: 'CJ', valueNumber: '9007199254740993.001', valueJson: null },
          { sirutaCode: '54975', valueNumber: '12', valueJson: null },
        ],
      });
    const result = (
      await makeNativeMapSeriesProvider(d).fetchGroupedSeriesVectors({
        granularity: 'County',
        requestUserId: 'owner',
        series: [{ id: 'upload', type: 'uploaded-map-dataset', datasetId: 'dataset' }],
      })
    )._unsafeUnwrap();
    expect(result.vectors[0]?.valuesBySirutaCode.get('CJ')).toBe('9007199254740993.001');
    expect(result.vectors[0]?.valuesBySirutaCode.has('54975')).toBe(false);
    expect(result.warnings[0]?.details).toEqual({ excludedRows: 1, granularity: 'County' });
  });
  it('keeps the other series exactly as they are beside an INS selection that cannot be used', async () => {
    const good = { id: 'good', type: 'ins-series' as const, datasetCode: 'POPTEST' };
    const refused = { id: 'refused', type: 'ins-series' as const };
    const d: NativeMapSeriesProviderDeps = {
      ...deps(),
      createInsReadSession: () => ({
        getRepo: async () => ok(makeFakeRepo({ seriesValue: '12.5' })),
        close: async () => ok(undefined),
      }),
    };
    const read = async (series: GroupedSeriesDataRequest['series']) =>
      (
        await getGroupedSeriesData(
          {
            provider: makeNativeMapSeriesProvider(d),
            now: () => new Date('2026-03-01T10:00:00.000Z'),
          },
          { request: { granularity: 'County', series } }
        )
      )._unsafeUnwrap();
    const alone = await read([...request.series, good]);
    const beside = await read([refused, ...request.series, good]);
    const valuesOf = (data: typeof alone, id: string) =>
      data.rows.map((row) => [row.sirutaCode, row.valuesBySeriesId.get(id)]);
    expect(valuesOf(alone, 'good')).toContainEqual(['CJ', '12.5']);
    for (const id of ['budget', 'good']) expect(valuesOf(beside, id)).toEqual(valuesOf(alone, id));
    expect(valuesOf(beside, 'refused').every(([, value]) => value === undefined)).toBe(true);
    expect(beside.manifest.series).toEqual([
      { series_id: 'refused', defined_value_count: 0 },
      ...alone.manifest.series,
    ]);
    expect(beside.warnings.slice(1)).toEqual(alone.warnings);
    expect(beside.warnings[0]).toMatchObject({
      type: 'INS_MAP_SELECTION_REFUSED',
      seriesId: 'refused',
    });
  });
  it('still fails when another series fails beside an INS selection that cannot be used', async () => {
    const result = await makeNativeMapSeriesProvider(deps()).fetchGroupedSeriesVectors({
      granularity: 'County',
      series: [
        { id: 'refused', type: 'ins-series' },
        { id: 'upload', type: 'uploaded-map-dataset', datasetId: 'dataset' },
      ],
    });
    expect(result._unsafeUnwrapErr().type).toBe('NotFoundError');
  });
  it('rejects ambiguous uploaded references before an access lookup', async () => {
    let read = false;
    const d = deps();
    d.datasetRepo.getAccessibleDataset = async () => {
      read = true;
      return ok(null);
    };
    const result = await makeNativeMapSeriesProvider(d).fetchGroupedSeriesVectors({
      granularity: 'UAT',
      series: [
        { id: 'upload', type: 'uploaded-map-dataset', datasetId: 'id', datasetPublicId: 'public' },
      ],
    });
    expect(result._unsafeUnwrapErr().type).toBe('InvalidInputError');
    expect(read).toBe(false);
  });
});

describe('financial map request work limits', () => {
  it.each([
    { dates: ['2025junk'] },
    { dates: ['0000'] },
    { dates: ['2025', '2025'] },
    { interval: { start: '2025', end: '2024' } },
    { interval: { start: '0001', end: '9999' } },
    { dates: ['2025-01'] },
  ])('rejects invalid or excessive periods before source IO: %j', async (selection) => {
    const provider = { fetchGroupedSeriesVectors: vi.fn() };
    const base = request.series[0]!;
    if (base.type !== 'line-items-aggregated-yearly') throw new Error('wrong fixture');
    const result = await getGroupedSeriesData(
      { provider },
      {
        request: {
          ...request,
          series: [
            {
              ...base,
              filter: {
                ...base.filter,
                report_period: {
                  type: Frequency.YEAR,
                  selection: selection as typeof base.filter.report_period.selection,
                },
              },
            },
          ],
        },
      }
    );
    expect(result._unsafeUnwrapErr().type).toBe('InvalidInputError');
    expect(provider.fetchGroupedSeriesVectors).not.toHaveBeenCalled();
  });
  it('allows a valid historical interval without imposing a coverage cutoff', async () => {
    const provider = {
      fetchGroupedSeriesVectors: vi.fn(async () =>
        ok({ sirutaUniverse: [], vectors: [], warnings: [] })
      ),
    };
    const base = request.series[0]!;
    if (base.type !== 'line-items-aggregated-yearly') throw new Error('wrong fixture');
    await getGroupedSeriesData(
      { provider },
      {
        request: {
          ...request,
          series: [
            {
              ...base,
              filter: {
                ...base.filter,
                report_period: {
                  type: Frequency.YEAR,
                  selection: { interval: { start: '1850', end: '1899' } },
                },
              },
            },
          ],
        },
      }
    );
    expect(provider.fetchGroupedSeriesVectors).toHaveBeenCalledOnce();
  });
  it('rejects aggregate member-year amplification before source IO', async () => {
    const provider = { fetchGroupedSeriesVectors: vi.fn() };
    const base = request.series[0]!;
    if (base.type !== 'line-items-aggregated-yearly') throw new Error('wrong fixture');
    const result = await getGroupedSeriesData(
      { provider },
      {
        request: {
          ...request,
          series: [
            {
              ...base,
              filter: {
                ...base.filter,
                report_period: {
                  type: Frequency.YEAR,
                  selection: { interval: { start: '1800', end: '2199' } },
                },
              },
            },
          ],
          groups: [
            {
              groupWorkspaceId: 'w',
              groupId: 'g',
              sourceSeriesId: 'budget',
              memberTerritoryCodes: Array.from({ length: 4096 }, (_, i) => String(i)),
            },
          ],
        },
      }
    );
    expect(result._unsafeUnwrapErr()).toMatchObject({
      type: 'InvalidInputError',
      message: expect.stringContaining('member-years'),
    });
    expect(provider.fetchGroupedSeriesVectors).not.toHaveBeenCalled();
  });
});
