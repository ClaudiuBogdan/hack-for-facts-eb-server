import { sql } from 'kysely';
import { ok, err } from 'neverthrow';
import { describe, it, expect } from 'vitest';

import { benchmarkExpenses, type ExpenseBenchmarkReader } from '@/modules/budget/core/benchmark.js';
import { makeBudgetMcpTools, type BudgetMcpDeps } from '@/modules/budget/shell/mcp/tools.js';
import { makeBudgetRepo } from '@/modules/budget/shell/repo/budget-repo.js';
import { serviceUnavailable } from '@/modules/shared/index.js';

import { makeCapturingDb, type CapturedQuery } from '../../fixtures/capturing-db.js';
import cases from '../../fixtures/mcp-eval/expense-benchmark.json' with { type: 'json' };

const make = (repo: ExpenseBenchmarkReader) =>
  makeBudgetMcpTools({ repo, clientBaseUrl: 'https://fixture.invalid' } as BudgetMcpDeps).find(
    (t) => t.name === 'benchmark_budget_expenses'
  )!;

describe('reported spending per person', () => {
  it.each(cases)(
    'keeps target evidence separate from the comparison population: $id',
    async ({ query, expected }) => {
      const { peerSourceMonths, populationSourceYear, ...values } = expected;
      const { target, ...cohort } = values;
      const repo: ExpenseBenchmarkReader = {
        benchmarkExpenses: async () =>
          ok({
            ...values,
            target:
              target === null
                ? null
                : {
                    ...target,
                    targetSourceMonths: {
                      status: 'different_endpoints',
                      earliestMonth: 6,
                      latestMonth: 12,
                    },
                  },
          }),
      };
      const out = await make(repo).handler(query);
      expect(out).toMatchObject({
        ok: true,
        query: {
          year: 2024,
          regions: query.regions,
          metric: 'EXPENSE',
          normalization: 'PER_CAPITA',
          isUat: true,
          isTerritorialExecutive: true,
          reportType: 'EXECUTION_DETAILED',
        },
        item: target,
        meta: { cohort: { ...cohort, peerSourceMonths, populationSourceYear } },
      });
      expect(out.link).toContain('/public-institutions?');
      expect(decodeURIComponent(out.link ?? '')).toContain(query.regions[0]);
      if (target === null) expect(out.item).toBeNull();
      else
        expect(out.item).toMatchObject({
          entityLink: expect.stringContaining('/entities/8300133?'),
        });
    }
  );
  it('does not silently widen unsupported selections or drop a year', async () => {
    let attempts = 0;
    const repo = {
      benchmarkExpenses: async () => {
        attempts++;
        return err(serviceUnavailable('unavailable'));
      },
    };
    const input = { year: 2024, cui: '8300133' };
    for (const args of [
      { regions: [] },
      { countyCodes: [] },
      { regions: [' '] },
      { minPopulation: 1001, maxPopulation: 1000 },
      { cui: 'Town 12345' },
      { normalization: 'TOTAL' },
      { currency: 'EUR' },
      { excludeTransfers: true },
      { metric: 'INCOME' },
      { year: 0 },
      { limit: 4 },
    ]) {
      expect(await make(repo).handler({ ...input, ...args })).toMatchObject({ ok: false });
    }
    expect(await benchmarkExpenses(repo, { ...input, maxPopulation: 2147483648 })).toMatchObject({
      error: { field: 'maxPopulation' },
    });

    expect(attempts).toBe(0);
    expect(await benchmarkExpenses(repo, input)).toMatchObject({
      error: { type: 'ServiceUnavailable' },
    });
    expect(attempts).toBe(1);
  });
  it('keeps the target out of the membership predicate, with a genuine zero still eligible', async () => {
    const captures: CapturedQuery[] = [];
    const db = makeCapturingDb(captures, {
      respond: (s) =>
        s.includes('from stats s')
          ? [
              {
                entity_cui: '8300133',
                amount: '0',
                per_capita: '0',
                population: 200,
                eligible: 3,
                higher: 2,
                tied: 1,
                matched: 4,
                missing: 1,
                median: '12.005',
                evidence: { status: 'unknown' },
              },
            ]
          : [{ territory_id: 3, is_executive: true }],
    });
    try {
      const repo = makeBudgetRepo(db, {
        populationRelation: async () =>
          ok(sql`select 3 as territory_id,2024 as year,200 as population`),
      });
      const result = await benchmarkExpenses(repo, {
        year: 2024,
        cui: '8300133',
        countyCodes: ['bv'],
        regions: ['Centru'],
        minPopulation: 150,
      });
      expect(result).toMatchObject({
        value: {
          eligible: 3,
          medianRonPerInhabitant: '12.005',
          target: { rank: 3, expenseRon: '0', ronPerInhabitant: '0' },
        },
      });
      expect(captures).toHaveLength(2);
      expect(captures[0]?.parameters).not.toContain('8300133');
      const joined = captures[1]!;
      expect(joined.parameters).toEqual(
        expect.arrayContaining(['BV', 'Centru', 150, 2024, '8300133'])
      );
      expect(joined.sql).toContain('mv_execution_reported_annual');
      expect(joined.sql).toContain('is_territorial_executive');
      expect(joined.sql).toContain('o.amount * f.population = f.amount * o.population');
      expect(joined.sql).toContain('o.amount * f.population > f.amount * o.population');
      expect(joined.sql).toContain('sector');
      expect(joined.sql).toContain("t.privacy_class='public'");
      expect(joined.sql).toContain('privacy_class');
      expect(joined.sql).not.toMatch(/limit|offset|percentile_cont/iu);
    } finally {
      await db.destroy();
    }
  });
});
