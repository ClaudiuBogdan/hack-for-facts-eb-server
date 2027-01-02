import { ok } from 'neverthrow';
import { describe, expect, it } from 'vitest';

import { populationChange } from '@/modules/budget/core/population-change.js';
import { makeBudgetMcpTools } from '@/modules/budget/shell/mcp/tools.js';
import { makeNativeBudgetRepo } from '@/modules/budget/shell/native/budget-repo.js';
import { makeBudgetDiscoveryRepo } from '@/modules/budget/shell/repo/discovery-repo.js';
import { makeCuratedAnnualPopulationPort } from '@/modules/shared/index.js';

import { makeCapturingDb, type CapturedQuery } from '../../fixtures/capturing-db.js';
import cases from '../../fixtures/mcp-eval/population-change.json' with { type: 'json' };

import type { BudgetSeriesPoint } from '@/modules/budget/core/types.js';

const yearPoint = (year: number, amount: string, persons: string, sourceYear = year) =>
  ({
    period: { year, month: null, quarter: null },
    periodLabel: String(year),
    amount,
    annualEvidence: { status: 'source_only', sourceThroughMonth: 12, amountThroughMonth: null },
    appliedPopulation: {
      persons,
      calculation: 'SOURCE',
      sourceYearMin: sourceYear,
      sourceYearMax: sourceYear,
      carriedCount: sourceYear === year ? 0 : 1,
      provisionalCount: 0,
    },
  }) as const satisfies BudgetSeriesPoint;
const from = yearPoint(2023, '1000', '100'),
  to = yearPoint(2024, '1000', '80');
const split = (points: readonly BudgetSeriesPoint[]) => populationChange(points, 2023, 2024);
describe('reported annual expense change', () => {
  it.each(cases)('checks both signed terms independently for $id', (v) => {
    expect(
      split([
        yearPoint(2023, v.from, v.peopleFrom),
        yearPoint(2024, v.to, v.peopleTo, v.observedTo),
      ])
    ).toMatchObject(v.expected);
  });
  it('keeps cancelling effects and distinct zero observations', () => {
    expect(split([from, to])).toMatchObject({
      recordedExpenseChangeRon: '0',
      components: { populationRon: '-225.00', perInhabitantRon: '225.00' },
    });
    expect(split([from, yearPoint(2024, '0', '100')])).toMatchObject({
      components: { populationRon: '0.00', perInhabitantRon: '-1000.00' },
    });
    expect(
      split([from, { ...to, appliedPopulation: { ...to.appliedPopulation, provisionalCount: 1 } }])
    ).toMatchObject({ provisionalPopulation: true });
  });
  it('uses the pinned tie rule for half a ban and keeps the remaining ban', () => {
    expect(split([yearPoint(2023, '0.01', '1'), yearPoint(2024, '0', '2')])).toMatchObject({
      components: { populationRon: '0.00', perInhabitantRon: '-0.01' },
    });
    expect(split([yearPoint(2023, '0.0300', '1'), yearPoint(2024, '0', '2')])).toMatchObject({
      components: { populationRon: '0.02', perInhabitantRon: '-0.05' },
    });
  });
  it('distinguishes unverified months from known differences without inventing a cutoff', () => {
    for (const [annualEvidence, periodEvidence] of [
      [undefined, 'source_month_unverified'],
      [{ status: 'unknown' }, 'source_month_unverified'],
      [{ status: 'needs_review' }, 'source_month_unverified'],
      [{ ...to.annualEvidence, sourceThroughMonth: 13 }, 'source_month_unverified'],
      [{ ...to.annualEvidence, sourceThroughMonth: 9 }, 'different_months_between_years'],
      [
        { status: 'different_endpoints', earliestMonth: 7, latestMonth: 12 },
        'mixed_months_within_year',
      ],
    ] as const) {
      const point = {
        period: to.period,
        periodLabel: to.periodLabel,
        amount: to.amount,
        appliedPopulation: to.appliedPopulation,
      };
      expect(
        split([from, annualEvidence === undefined ? point : { ...point, annualEvidence }])
      ).toMatchObject({
        components: null,
        reason: 'reporting_endpoints_not_aligned',
        periodEvidence,
      });
    }
  });

  it('leaves incompatible sources, absent years and invalid amounts uncomputed', () => {
    for (const rows of [[from], [from, to, to], [from, { ...to, periodLabel: '2024-12' }]]) {
      expect(split(rows).components).toBeNull();
    }
    const ineligible: BudgetSeriesPoint[] = [
      { ...to, annualEvidence: { status: 'needs_review' } },
      { ...to, annualEvidence: { ...to.annualEvidence, sourceThroughMonth: 9 } },
      {
        ...to,
        annualEvidence: { status: 'different_endpoints', earliestMonth: 6, latestMonth: 12 },
      },
      { ...to, appliedPopulation: null },
      { ...to, appliedPopulation: { ...to.appliedPopulation, calculation: 'TERRITORY_SUM' } },
      { ...to, appliedPopulation: { ...to.appliedPopulation, sourceYearMax: 2023 } },
      ...['0', '-1', '1.1', 'a'].map((persons) => yearPoint(2024, '10', persons)),
      ...['', '1e4', '1.005', 'Infinity', 'NaN'].map((amount) => yearPoint(2024, amount, '514')),
    ];
    for (const p of ineligible) expect(split([from, p]).components).toBeNull();
  });
});

const unmatched = { status: 'unknown', reason: 'no_matching_periods' } as const;
const reported = (year: number, amount: string, persons: string): BudgetSeriesPoint => ({
  ...yearPoint(year, amount, persons),
  annualEvidence: unmatched,
  monthlyReconciled: true,
});
const reportedFrom = reported(2023, '15000', '1000'),
  reportedTo = reported(2024, '16400', '1100');
const strictOnly = {
  components: null,
  reason: 'reporting_endpoints_not_aligned',
  periodEvidence: 'source_month_unverified',
};

describe('reported-only arithmetic', () => {
  it('adds a separate result and leaves the strict result unavailable', () => {
    expect(split([reportedFrom, reportedTo])).toStrictEqual({
      ...strictOnly,
      reportedArithmetic: {
        method: 'symmetric_midpoint',
        fromYear: 2023,
        toYear: 2024,
        expenseChangeRon: '1400',
        populationTermRon: '1495.45',
        perInhabitantTermRon: '-95.45',
        caution: expect.stringContaining('Complete years'),
      },
    });
  });

  it('keeps the rounding remainder in the per-inhabitant term', () => {
    expect(split([reported(2023, '0.0300', '1'), reported(2024, '0', '2')])).toMatchObject({
      reportedArithmetic: {
        expenseChangeRon: '-0.03',
        populationTermRon: '0.02',
        perInhabitantTermRon: '-0.05',
      },
    });
  });

  it('requires the proof and the exact unknown reason at both endpoints', () => {
    const unprovenFrom = { ...yearPoint(2023, '15000', '1000'), annualEvidence: unmatched };
    const unprovenTo = { ...yearPoint(2024, '16400', '1100'), annualEvidence: unmatched };
    expect(split([unprovenFrom, reportedTo])).toStrictEqual(strictOnly);
    expect(split([reportedFrom, unprovenTo])).toStrictEqual(strictOnly);
    for (const annualEvidence of [
      { status: 'unknown' },
      { status: 'unknown', reason: 'creditor_scope_mismatch' },
      { status: 'needs_review', reason: 'no_matching_periods' },
      from.annualEvidence,
    ] as const) {
      expect(split([{ ...reportedFrom, annualEvidence }, reportedTo])).toStrictEqual(strictOnly);
      expect(split([reportedFrom, { ...reportedTo, annualEvidence }])).toStrictEqual(strictOnly);
    }
  });

  it('omits the result when population or amount checks fail', () => {
    const population = yearPoint(2024, '16400', '1100').appliedPopulation;
    const ineligible: BudgetSeriesPoint[] = [
      { ...reportedTo, appliedPopulation: null },
      { ...reportedTo, appliedPopulation: { ...population, provisionalCount: 1 } },
      { ...reportedTo, appliedPopulation: { ...population, carriedCount: 1 } },
      { ...reportedTo, appliedPopulation: { ...population, calculation: 'TERRITORY_SUM' } },
      { ...reportedTo, appliedPopulation: { ...population, sourceYearMin: 2023 } },
      reported(2024, '1.005', '1100'),
      reported(2024, '16400', '0'),
    ];
    for (const p of ineligible) expect(split([reportedFrom, p])).toStrictEqual(strictOnly);
  });

  it('does not change a result with aligned source months', () => {
    expect(
      split([
        { ...from, monthlyReconciled: true },
        { ...to, monthlyReconciled: true },
      ])
    ).toStrictEqual(split([from, to]));
  });
});

const base = { cui: '8300144', yearFrom: 2023, yearTo: 2024 };
const ask = { ...base, explainPopulationChange: true };
function setup(mode = 'ok') {
  const reads: CapturedQuery[] = [];
  const transactions: (string | undefined)[] = [];
  const db = makeCapturingDb(reads, {
    onBeginTransaction: (settings) => transactions.push(settings.isolationLevel),
    respond: (sql) => {
      if (sql.includes('with observed_headers')) {
        if (mode === 'failed') throw new Error('test database detail');
        return [{ reconciled: mode === 'checked' }];
      }
      if (sql.includes('select named.cui')) return mode === 'withheld' ? [] : [{ cui: base.cui }];
      if (sql.includes('with summaries as materialized'))
        return [from, to].map((p) => ({
          year: p.period.year,
          amount: p.amount,
          evidence:
            mode === 'unknown'
              ? { status: 'unknown', reason: 'creditor_scope_mismatch' }
              : ['no-periods', 'checked', 'provisional', 'failed'].includes(mode)
                ? unmatched
                : p.annualEvidence,
          period: null,
        }));
      if (sql.includes('"core"."public_entities" as "e"'))
        return mode === 'no-anchor' ? [] : [{ id: 12 }];
      if (sql.includes('p.population::text'))
        return [from, to].map((p) => ({
          territory_id: 12,
          applied_year: p.period.year,
          population: p.appliedPopulation.persons,
          calculation: 'SOURCE',
          source_year_min: p.period.year,
          source_year_max: p.period.year,
          provisional_count: mode === 'provisional' ? 1 : 0,
          carried_count: mode === 'inconsistent' ? 1 : 0,
          constituent_count: 1,
          source_locator: { hidden: 'opaque-marker' },
          load_run_id: 'opaque-marker',
          input_sha256: 'opaque-marker',
        }));
      return [];
    },
  });
  const repo = makeNativeBudgetRepo({
    db,
    population: makeCuratedAnnualPopulationPort(db),
    factors: { yearly: async () => ok(new Map()) },
  });
  const tool = makeBudgetMcpTools({
    repo,
    discovery: makeBudgetDiscoveryRepo(db),
    clientBaseUrl: 'https://fixture.invalid',
  }).find((v) => v.name === 'get_budget_timeseries')!;
  return { reads, transactions, tool };
}
describe('optional population evidence', () => {
  it('keeps the old response when no monthly proof is supplied', async () => {
    const { tool } = setup('no-periods');
    const answer = await tool.handler(ask);
    expect(answer.meta?.['populationChange']).toStrictEqual(strictOnly);
    expect(answer.summary).not.toContain('Conditional arithmetic');
    expect(JSON.stringify(answer)).not.toContain('monthlyReconciled');
  });
  it('keeps a failed evidence read distinct from no match and never retries', async () => {
    const { tool, reads } = setup('failed');
    const answer = await tool.handler(ask);
    expect(answer.ok).toBe(false);
    expect(JSON.stringify(answer)).not.toContain('test database detail');
    expect(reads.filter((r) => r.sql.includes('observed_headers'))).toHaveLength(1);
    expect((await tool.handler(base)).ok).toBe(true);
    expect(reads.filter((r) => r.sql.includes('observed_headers'))).toHaveLength(1);
  });
  it('only reads the cross-check on request and keeps internal flags out of both representations', async () => {
    const { tool, transactions, reads } = setup('checked');
    const before = await tool.handler(base);
    expect(reads.some((r) => r.sql.includes('observed_headers'))).toBe(false);
    reads.splice(0);
    const answer = await tool.handler(ask);
    expect(answer.meta?.['populationChange']).toMatchObject({
      ...strictOnly,
      reportedArithmetic: { populationTermRon: '-225.00', perInhabitantTermRon: '225.00' },
    });
    expect(reads.filter((r) => r.sql.includes('with observed_headers'))).toHaveLength(1);
    expect(transactions).toEqual(['repeatable read']);
    expect(answer.items).toMatchObject(before.items!);
    expect(answer.link).toBe(before.link);
    expect(JSON.stringify(answer)).not.toContain('monthlyReconciled');
    expect(answer.summary).toContain('reported totals only');
    for (const mode of ['unknown', 'provisional', 'no-anchor', 'inconsistent', 'withheld', 'ok']) {
      const check = setup(mode);
      await check.tool.handler(ask);
      expect(check.reads.some((r) => r.sql.includes('observed_headers'))).toBe(false);
    }
  });
  it('queries the public denominator once and keeps ordinary annual points and URLs', async () => {
    const { reads, transactions, tool } = setup();
    const usual = await tool.handler(base);
    expect(await tool.handler({ ...base, explainPopulationChange: false })).toEqual(usual);
    expect(await tool.handler({ ...base, explainPopulationChange: null })).toEqual(usual);
    expect(transactions).toEqual([]);
    reads.splice(0);
    const answer = await tool.handler(ask);
    expect(answer).toMatchObject({
      ok: true,
      query: ask,
      meta: {
        populationChange: { components: { populationRon: '-225.00', perInhabitantRon: '225.00' } },
      },
    });
    expect(answer.items).toMatchObject(usual.items!);
    expect(answer.link).toBe(usual.link);
    expect(answer.meta?.['fromLink']).toBe(usual.meta?.['fromLink']);
    expect(transactions).toEqual(['repeatable read']);
    expect(reads.filter((r) => r.sql.includes('p.population::text'))).toHaveLength(1);
    const anchor = reads.find((r) => r.sql.includes('"core"."public_entities" as "e"'));
    expect(anchor?.sql).toContain('"is_territorial_executive"');
    expect(anchor?.parameters).toContain('public');
    expect(JSON.stringify(answer)).not.toContain('opaque-marker');
  });
  it('retains the source reason and amounts without asserting different months', async () => {
    const { tool } = setup('unknown');
    const answer = await tool.handler(ask);
    expect(answer.items?.[0]).toMatchObject({
      amount: from.amount,
      annualEvidence: { status: 'unknown', reason: 'creditor_scope_mismatch' },
    });
    expect(answer.meta?.['populationChange']).toMatchObject({
      components: null,
      periodEvidence: 'source_month_unverified',
    });
    expect(answer.summary).toContain('unverified');
    expect(answer.summary).not.toContain('different months');
  });
  it('refuses scope substitutions without reading anything', async () => {
    const { reads, tool } = setup();
    for (const p of [
      { yearFrom: null },
      { yearTo: 2023 },
      { yearTo: 10000 },
      { period: '2024-12' },
      { inflationAdjusted: true },
      { frequency: 'MONTH' },
      { metric: 'BALANCE' },
      { normalization: 'PER_CAPITA' },
      { reportType: 'EXECUTION_PRINCIPAL' },
      { mainCreditorCui: '831001' },
      { currency: 'EUR' },
      { excludeTransfers: true },
      { includeTransfers: false },
    ]) {
      expect(await tool.handler({ ...ask, ...p })).toMatchObject({
        ok: false,
        errorCode: 'INVALID_INPUT',
      });
    }
    expect(reads).toEqual([]);
  });
  it.each(['withheld', 'no-anchor', 'inconsistent'])(
    'returns no invented population for %s',
    async (mode) => {
      const { reads, tool } = setup(mode);
      const response = await tool.handler(ask);
      expect(response).toMatchObject({
        ok: true,
        meta: { populationChange: { components: null } },
      });
      if (mode !== 'inconsistent')
        expect(reads.every((r) => !r.sql.includes('p.population::text'))).toBe(true);
      if (mode === 'withheld') expect(response.items).toEqual([]);
    }
  );
});
