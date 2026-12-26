/**
 * Which periods of a chart count as missing: the ones no institution reported, or that lack a
 * population or a rate. A reported period the series' own filter left without a value is neither
 * shown nor missing.
 */
import { err, ok } from 'neverthrow';
import { describe, expect, it } from 'vitest';

import { databaseError } from '@/modules/shared/core/errors.js';

import { legacyDecimal } from '../../../../src/modules/budget/core/legacy-analytics/decimal.js';
import { nativeExecutionSeries } from '../../../../src/modules/budget/core/legacy-analytics/native-usecase.js';

import type { ReadReportedPeriods } from '../../../../src/modules/budget/core/legacy-analytics/ports.js';
import type {
  LegacyAnalyticsFilter,
  LegacyAnalyticsInput,
} from '../../../../src/modules/budget/core/legacy-analytics/types.js';

const chart = (
  seriesId: string,
  filter: Partial<LegacyAnalyticsFilter> = {}
): LegacyAnalyticsInput => ({
  seriesId,
  filter: {
    account_category: 'ch',
    report_period: { type: 'YEAR', selection: { dates: ['2021', '2022', '2023', '2024'] } },
    ...filter,
  },
});

/** `values`: what the filtered statement finds. `reported`: the years with any figure at all. */
const run = async (
  inputs: readonly LegacyAnalyticsInput[],
  values: Readonly<Record<number, string>>,
  reported: readonly string[],
  population: Readonly<Record<number, number>> = {}
) => {
  const asked: Parameters<ReadReportedPeriods>[0][] = [];
  const result = await nativeExecutionSeries(
    {
      factors: { yearly: () => Promise.resolve(ok(null)) },
      annualPopulation: () =>
        Promise.resolve(
          ok(new Map(Object.entries(population).map(([y, n]) => [Number(y), legacyDecimal(n)])))
        ),
      aggregate: {
        legacyExecutionAggregate: () =>
          Promise.resolve(
            ok({
              rows: Object.entries(values).map(([year, amount]) => ({
                year: Number(year),
                periodValue: Number(year),
                amount,
              })),
              capped: false,
            })
          ),
      },
      reportedPeriods: (series) => {
        asked.push(series);
        return Promise.resolve(
          ok(
            series.map(
              ({ periods }) =>
                new Set(periods.map((p) => p.x).filter((label) => reported.includes(label)))
            )
          )
        );
      },
    },
    inputs
  );
  return { asked, series: result._unsafeUnwrap() };
};

describe('missing periods of an execution chart', () => {
  it('names a year nobody reported, and not one the amount filter left out', async () => {
    const { series } = await run(
      [chart('a', { aggregate_min_amount: 8 })],
      { 2022: '9', 2024: '10' },
      ['2021', '2022', '2024']
    );
    expect(series[0]?.data.map((p) => p.x)).toEqual(['2022', '2024']);
    expect(series[0]?.missingPeriods).toEqual(['2023']);
  });

  it('asks once for the whole chart, only for the years without a value', async () => {
    const { asked } = await run(
      [chart('a', { functional_prefixes: ['87'] }), chart('b', { aggregate_max_amount: 5 })],
      { 2022: '9' },
      []
    );
    expect(asked).toHaveLength(1);
    expect(asked[0]?.map(({ periods }) => periods.map((p) => p.x))).toEqual([
      ['2021', '2023', '2024'],
      ['2021', '2023', '2024'],
    ]);
  });

  it('asks nothing when every year has a value, a real zero included', async () => {
    const { asked, series } = await run(
      [chart('a')],
      { 2021: '1', 2022: '0', 2023: '-2', 2024: '3' },
      []
    );
    expect(asked).toEqual([]);
    expect(series[0]?.data.map((p) => p.y.toString())).toEqual(['1', '0', '-2', '3']);
    expect(series[0]?.missingPeriods).toEqual([]);
  });

  it('keeps a year without a population missing, reported or not', async () => {
    const { series } = await run(
      [chart('a', { normalization: 'per_capita', aggregate_min_amount: 8 })],
      { 2022: '9' },
      ['2021', '2022', '2023', '2024'],
      { 2021: 3, 2022: 3, 2024: 3 }
    );
    expect(series[0]?.missingPeriods).toEqual(['2023']);
  });

  it('keeps a year whose growth has no year before it missing', async () => {
    const { series } = await run(
      [chart('a', { show_period_growth: true, aggregate_min_amount: 8 })],
      { 2022: '9', 2023: '18' },
      ['2021', '2022', '2023', '2024']
    );
    expect(series[0]?.data.map((p) => [p.x, p.y.toString()])).toEqual([['2023', '100']]);
    expect(series[0]?.missingPeriods).toEqual(['2022']);
  });

  it('answers the error of the read', async () => {
    const result = await nativeExecutionSeries(
      {
        factors: { yearly: () => Promise.resolve(ok(null)) },
        annualPopulation: () => Promise.resolve(ok(new Map())),
        aggregate: {
          legacyExecutionAggregate: () => Promise.resolve(ok({ rows: [], capped: false })),
        },
        reportedPeriods: () => Promise.resolve(err(databaseError('Analytics query failed'))),
      },
      [chart('a')]
    );
    expect(result._unsafeUnwrapErr().type).toBe('Database');
  });
});
