import { err, ok, type Result } from 'neverthrow';
import { describe, expect, it } from 'vitest';

import { Frequency } from '@/common/types/temporal.js';
import {
  nativeInsMapInput,
  extractNativeInsSeries,
} from '@/modules/advanced-map-analytics/grouped-series/shell/providers/native-ins-series.js';

import { CJ, AB, POPTEST, makeFakeRepo } from '../../../fixtures/ins-native/fake-repo.js';

import type { InsMapSeries } from '@/modules/advanced-map-analytics/grouped-series/core/types.js';
import type { ApiError } from '@/modules/shared/index.js';

const series: InsMapSeries = { id: 'ins', type: 'ins-series', datasetCode: 'POPTEST' };
const universe = ['54975', '1017', '179141'];

describe('native INS map request adapter', () => {
  it('defaults to shared latest and lets the publication resolve certified defaults', () => {
    expect(nativeInsMapInput(series, 'UAT', universe)._unsafeUnwrap()).toEqual({
      datasetCode: 'POPTEST',
      granularity: 'UAT',
      territoryCodes: universe,
      sourcePins: [],
    });
  });
  it('keeps exact source pairs and explicit frequency for latest', () => {
    const result = nativeInsMapInput(
      {
        ...series,
        periodicity: 'MONTHLY',
        unitCodes: ['9685'],
        classificationSelections: { D0: ['1'], D1: ['105'] },
      },
      'County',
      ['CJ']
    )._unsafeUnwrap();
    expect(result).toMatchObject({
      periodicity: 'MONTHLY',
      unitCode: '9685',
      sourcePins: [
        { dimensionIndex: 0, memberCode: '1' },
        { dimensionIndex: 1, memberCode: '105' },
      ],
    });
  });
  it.each([
    { classificationSelections: { SEXE: ['M'] } },
    { classificationSelections: { D0: ['1', '2'] } },
    { classificationSelections: { D0: [] } },
    { classificationSelections: { D01: ['1'] } },
    { aggregation: 'first' },
    { hasValue: false },
    { unitCodes: ['1', '2'] },
  ] as Partial<InsMapSeries>[])('rejects unproven legacy interpretation %j', (patch) => {
    expect(nativeInsMapInput({ ...series, ...patch }, 'UAT', universe).isErr()).toBe(true);
  });
  it('accepts the full native member range and rejects noncanonical source IDs', () => {
    for (const member of ['0', '-1', '-2147483648', '2147483647']) {
      expect(
        nativeInsMapInput(
          { ...series, classificationSelections: { D0: [member] } },
          'UAT',
          universe
        )._unsafeUnwrap().sourcePins
      ).toEqual([{ dimensionIndex: 0, memberCode: member }]);
    }
    for (const member of ['-0', '+1', '01', '2147483648', '-2147483649']) {
      expect(
        nativeInsMapInput(
          { ...series, classificationSelections: { D0: [member] } },
          'UAT',
          universe
        ).isErr()
      ).toBe(true);
    }
  });

  it('requires the operation even for an existing saved interval', () => {
    const period = {
      type: Frequency.YEAR,
      selection: { interval: { start: '2020', end: '2021' } },
    } as const;
    expect(
      nativeInsMapInput({ ...series, period, aggregation: 'sum' }, 'UAT', universe).isErr()
    ).toBe(true);
    expect(
      nativeInsMapInput(
        { ...series, period, intervalOperation: 'average' },
        'UAT',
        universe
      )._unsafeUnwrap().interval
    ).toEqual({ operation: 'average', periodTokens: ['2020', '2021'] });
  });
  it('expands bounded partial-year intervals without including outside months', () => {
    const result = nativeInsMapInput(
      {
        ...series,
        intervalOperation: 'sum',
        period: {
          type: Frequency.MONTH,
          selection: { interval: { start: '2020-11', end: '2021-02' } },
        },
      },
      'UAT',
      universe
    )._unsafeUnwrap();
    expect(result.interval?.periodTokens).toEqual(['2020-11', '2020-12', '2021-01', '2021-02']);
    expect(result.periodicity).toBe('MONTHLY');
  });
  it('preserves gaps between selected dates and rejects duplicates or frequency mismatch', () => {
    const request: InsMapSeries = {
      ...series,
      intervalOperation: 'latest',
      period: { type: Frequency.YEAR, selection: { dates: ['2020', '2022'] } },
    };
    expect(
      nativeInsMapInput(request, 'UAT', universe)._unsafeUnwrap().interval?.periodTokens
    ).toEqual(['2020', '2022']);
    expect(nativeInsMapInput({ ...request, periodicity: 'MONTHLY' }, 'UAT', universe).isErr()).toBe(
      true
    );
    expect(
      nativeInsMapInput(
        { ...request, period: { type: Frequency.YEAR, selection: { dates: ['2020', '2020'] } } },
        'UAT',
        universe
      ).isErr()
    ).toBe(true);
  });
  it('rejects reversed and oversized intervals before reading data', () => {
    for (const interval of [
      { start: '2021', end: '2020' },
      { start: '0001', end: '9999' },
      { start: '0000', end: '0001' },
    ]) {
      expect(
        nativeInsMapInput(
          {
            ...series,
            intervalOperation: 'sum',
            period: {
              type: Frequency.YEAR,
              selection: { interval: interval as { start: '2020'; end: '2021' } },
            },
          },
          'UAT',
          universe
        ).isErr()
      ).toBe(true);
    }
  });
});

describe('native INS map read lifecycle', () => {
  it('replays old county letters and canonical new inputs with unchanged map keys', async () => {
    const repo = makeFakeRepo();
    repo.countyAliases = async () =>
      ok([
        { sirutaCode: '127', node: CJ },
        { sirutaCode: '10', node: AB },
      ]);
    const run = (patch: Partial<InsMapSeries>) =>
      extractNativeInsSeries(
        () => ({ getRepo: async () => ok(repo), close: async () => ok(undefined) }),
        { ...series, ...patch },
        'County',
        ['CJ', 'AB']
      );
    const old = (await run({ territoryCodes: ['CJ'] }))._unsafeUnwrap();
    const canonical = (await run({ sirutaCodes: ['127'] }))._unsafeUnwrap();
    expect(canonical).toEqual(old);
    expect([...canonical.vector.valuesBySirutaCode.keys()]).toEqual(['CJ']);
    expect(
      (await run({ territoryCodes: ['CJ'], sirutaCodes: ['127', 'CJ'] }))._unsafeUnwrap()
    ).toEqual(old);
    expect(
      (await run({ territoryCodes: ['CJ'], sirutaCodes: ['10'] }))._unsafeUnwrap().vector
        .valuesBySirutaCode.size
    ).toBe(0);
    const refused = (await run({ sirutaCodes: ['403'] }))._unsafeUnwrap();
    expect(refused.vector.valuesBySirutaCode.size).toBe(0);
    expect(refused.warnings.map((warning) => warning.type)).toEqual(['INS_MAP_SELECTION_REFUSED']);
  });

  it('reads native data, preserves string values and leaves sectors unavailable', async () => {
    const repo = makeFakeRepo();
    let closed = 0;
    const result = (
      await extractNativeInsSeries(
        () => ({
          getRepo: async () => ok(repo),
          close: async () => {
            closed++;
            return ok(undefined);
          },
        }),
        { ...series, unit: 'misleading custom unit' },
        'UAT',
        universe
      )
    )._unsafeUnwrap();
    expect(closed).toBe(1);
    expect(result.vector.unit).not.toBe('misleading custom unit');
    expect(typeof result.vector.valuesBySirutaCode.get('54975')).toBe('string');
    expect(result.vector.valuesBySirutaCode.get('179141')).toBeUndefined();
    expect(result.warnings[0]?.details).toMatchObject({
      operation: 'latest',
      statuses: { UNRESOLVED_TERRITORY: 1 },
    });
  });
  it('uses an excluded territory latest null head as the shared reference period', async () => {
    const repo = makeFakeRepo();
    const read = repo.readDefaultSeries.bind(repo);
    repo.readDefaultSeries = async (requests, limit, filter) =>
      (await read(requests, limit, filter)).map((rows) =>
        rows.map((row) =>
          row.status !== 'SERIES'
            ? row
            : {
                ...row,
                observations: row.observations.map((observation, index) =>
                  row.seriesKey === '1017' && index === 0
                    ? {
                        ...observation,
                        value: null,
                        period: {
                          ...observation.period,
                          periodId: 999,
                          year: 2026,
                          periodStart: '2026-01-01',
                          periodEnd: '2026-12-31',
                        },
                      }
                    : observation
                ),
              }
        )
      );
    const result = (
      await extractNativeInsSeries(
        () => ({ getRepo: async () => ok(repo), close: async () => ok(undefined) }),
        { ...series, sirutaCodes: ['54975'] },
        'UAT',
        universe
      )
    )._unsafeUnwrap();
    expect(result.vector.valuesBySirutaCode.get('54975')).toBeUndefined();
    expect(result.vector.valuesBySirutaCode.has('1017')).toBe(false);
    expect(result.warnings[0]?.details).toMatchObject({
      referencePeriod: { year: 2026 },
      statuses: { MISSING_REFERENCE_PERIOD: 1 },
    });
  });

  it('fails on session close failure instead of returning read values', async () => {
    const result = await extractNativeInsSeries(
      () => ({
        getRepo: async () => ok(makeFakeRepo()),
        close: async () => err({ type: 'ServiceUnavailable', message: 'failed' }),
      }),
      series,
      'UAT',
      universe
    );
    expect(result._unsafeUnwrapErr().type).toBe('ProviderError');
  });
  it('closes the session when acquisition or reading fails', async () => {
    let closed = 0;
    const result = await extractNativeInsSeries(
      () => ({
        getRepo: async () => err({ type: 'Timeout', message: 'deadline' }),
        close: async () => {
          closed++;
          return ok(undefined);
        },
      }),
      series,
      'UAT',
      universe
    );
    expect(result._unsafeUnwrapErr().type).toBe('ProviderError');
    expect(closed).toBe(1);
  });
  it('refuses city and wrong-granularity filters before opening the session', async () => {
    let opened = 0;
    const result = await extractNativeInsSeries(
      () => {
        opened++;
        return { getRepo: async () => ok(makeFakeRepo()), close: async () => ok(undefined) };
      },
      { ...series, territoryCodes: ['179132'] },
      'UAT',
      universe
    );
    expect(result._unsafeUnwrap().warnings[0]?.type).toBe('INS_MAP_SELECTION_REFUSED');
    expect(opened).toBe(0);
  });
});

describe('a selection INS cannot serve', () => {
  const read = (
    patch: Partial<InsMapSeries>,
    repo = makeFakeRepo(),
    close: () => Promise<Result<void, ApiError>> = async () => ok(undefined),
    territoryCodes: readonly string[] = universe
  ) =>
    extractNativeInsSeries(
      () => ({ getRepo: async () => ok(repo), close }),
      { ...series, ...patch },
      'UAT',
      territoryCodes
    );
  const year = { type: Frequency.YEAR, selection: { dates: ['2020'] } } as const;

  it.each([
    ['no dataset', { datasetCode: undefined }, 'Choose an INS map dataset'],
    ['an unknown dataset', { datasetCode: 'NOTHERE' }, 'Choose a published INS map dataset'],
    ['a period without an operation', { period: year }, /explicit INS interval operation/u],
    ['the old operation', { aggregation: 'first' }, /Reselect this legacy INS series/u],
    ['an old code', { classificationSelections: { SEXE: ['M'] } }, /Reselect INS classifications/u],
    ['a member the dataset lacks', { classificationSelections: { D1: ['7'] } }, /Source pins/u],
    ['a unit the dataset lacks', { unitCodes: ['7'] }, /source unit belonging to this dataset/u],
    ['a unit that is no code', { unitCodes: ['M'] }, /canonical source unit code/u],
    ['a frequency the dataset lacks', { periodicity: 'MONTHLY' }, /one published INS frequency/u],
  ] as [string, Partial<InsMapSeries>, string | RegExp][])(
    'leaves a series with %s without values and names it',
    async (_name, patch, reason) => {
      const result = (await read(patch))._unsafeUnwrap();
      expect(result.vector).toEqual({ seriesId: 'ins', valuesBySirutaCode: new Map() });
      expect(result.warnings).toEqual([
        {
          type: 'INS_MAP_SELECTION_REFUSED',
          seriesId: 'ins',
          message: 'This INS series has no values because its selection cannot be used.',
          details: {
            reason: typeof reason === 'string' ? reason : expect.stringMatching(reason),
          },
        },
      ]);
    }
  );
  it('leaves a series without values when its interval mixes currency regimes', async () => {
    const repo = makeFakeRepo({ seriesValue: '1' });
    const readSeries = repo.readDefaultSeries.bind(repo);
    repo.readDefaultSeries = async (requests, limit, filter) =>
      (await readSeries(requests, limit, filter)).map((rows) =>
        rows.map((row, index) =>
          row.status !== 'SERIES'
            ? row
            : {
                ...row,
                observations: row.observations.map((observation) => ({
                  ...observation,
                  currencyCode: index === 0 ? 'RON' : 'ROL',
                })),
              }
        )
      );
    const interval: Partial<InsMapSeries> = {
      intervalOperation: 'sum',
      period: { type: Frequency.YEAR, selection: { dates: ['2021'] } },
    };
    const result = (await read(interval, repo))._unsafeUnwrap();
    expect(result.vector.valuesBySirutaCode.size).toBe(0);
    expect(result.warnings).toMatchObject([
      {
        type: 'INS_MAP_SELECTION_REFUSED',
        details: { reason: expect.stringMatching(/different currency regimes/u) },
      },
    ]);
  });
  it('still fails for a dataset that is known but not loaded', async () => {
    const error = (await read({ datasetCode: 'EMPTYTEST' }))._unsafeUnwrapErr();
    expect(error).toEqual({
      type: 'InvalidInputError',
      message: 'Choose a published INS map dataset',
    });
  });
  it('still fails when the publication is not ready', async () => {
    const repo = makeFakeRepo();
    repo.getDataset = async () => ok({ ...POPTEST, publicationStatus: 'UNCERTIFIED' });
    expect((await read({}, repo))._unsafeUnwrapErr().type).toBe('ProviderError');
  });
  it('still fails when the map boundaries themselves are not usable', async () => {
    const result = await read({}, makeFakeRepo(), undefined, ['54975', 'x']);
    expect(result._unsafeUnwrapErr().type).toBe('InvalidInputError');
  });
  it('still fails when the session of a refused selection does not close', async () => {
    const result = await read({ datasetCode: 'NOTHERE' }, makeFakeRepo(), async () =>
      err({ type: 'ServiceUnavailable', message: 'failed' })
    );
    expect(result._unsafeUnwrapErr().type).toBe('ProviderError');
  });
});
