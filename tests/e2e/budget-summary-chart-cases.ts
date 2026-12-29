/** Charts of many institutions from the execution summaries, against the budget lines (real DDL). */
import { Decimal } from 'decimal.js';
import { sql, type Kysely } from 'kysely';
import { expect } from 'vitest';

import { cleanFilter } from '@/modules/budget/core/legacy-analytics/clean.js';
import {
  legacyAggregateSql,
  makeLegacyAnalyticsRepo,
} from '@/modules/budget/shell/repo/legacy-analytics-repo.js';

import type { LegacyAnalyticsFilter } from '@/modules/budget/core/legacy-analytics/types.js';
import type { ProdDatabase } from '@/modules/shared/index.js';

type Db = Kysely<ProdDatabase>;
type Fixture = (run: (db: Db) => Promise<void>) => Promise<void>;

const DETAILED = 'Executie bugetara detaliata';

const refresh = async (db: Db): Promise<void> => {
  for (const view of ['annual', 'monthly', 'quarterly'])
    await sql`refresh materialized view ${sql.ref('budget.mv_execution_reported_' + view)}`.execute(
      db
    );
};

/** A recorded run of the budget loader; `finished: null` is still running. */
const loaderRun = async (
  db: Db,
  target: 'budget.execution_line_items:partial' | 'anaf-extranet:read-models',
  started: string,
  finished: string | null
): Promise<string> =>
  (
    await sql<{ run_id: string }>`insert into etl.load_runs
      (source_id,target_table,status,started_at,finished_at)
      values ('anaf-extranet',${target},${finished === null ? 'running' : 'succeeded'},
        ${started}::timestamptz,${finished}::timestamptz) returning run_id`.execute(db)
  ).rows[0]!.run_id;

/** One line with the amount of its month; March closes a quarter, December the year too. */
const addLine = async (
  db: Db,
  line: { report: string; cui: string; month: number; category: 'vn' | 'ch'; amount: string }
): Promise<void> => {
  const { month, amount } = line;
  await sql`insert into budget.execution_line_items
    (report_id,line_key,line_order,reporting_year,reporting_month,entity_cui,report_type,main_creditor_cui,
     budget_sector_id,account_category,functional_code,economic_code,ytd_amount,monthly_amount,quarterly_amount,
     is_monthly,is_quarterly,is_yearly,quarter)
    values (${line.report},${line.category + '|line'},1,2024,${month},${line.cui},${DETAILED},'111',2,
      ${line.category},'65',${line.category === 'ch' ? '10' : null},${amount}::numeric,${amount}::numeric,
      ${month % 3 === 0 ? amount : null}::numeric,true,${month % 3 === 0},${month === 12},
      ${month % 3 === 0 ? month / 3 : null})`.execute(db);
};

const amounts = (rows: readonly { period_value: number; amount: string }[]): [number, string][] =>
  rows.map((r) => [r.period_value, new Decimal(r.amount).toString()]);

export function registerBudgetSummaryChartCases(
  it: (name: string, run: () => Promise<void>) => void,
  fixture: Fixture
): void {
  const chart = async (db: Db, over: Partial<LegacyAnalyticsFilter> = {}) => {
    const query = cleanFilter({
      account_category: 'ch',
      report_type: DETAILED,
      report_period: {
        type: 'MONTH',
        selection: { interval: { start: '2024-01', end: '2024-12' } },
      },
      ...over,
    })._unsafeUnwrap();
    const served = (await makeLegacyAnalyticsRepo(db).legacyExecutionAggregate(query))
      ._unsafeUnwrap({ withStackTrace: true })
      .rows.map((r) => ({ period_value: r.periodValue, amount: r.amount }));
    const from = async (source: 'lines' | 'summary') =>
      (await legacyAggregateSql(query, () => undefined, source).execute(db)).rows;
    return { served: amounts(served), lines: await from('lines'), summary: await from('summary') };
  };

  it('reads the lines while a load runs, the summary after its refresh, and never invents a 0', async () =>
    fixture(async (db) => {
      await sql`delete from budget.execution_line_items where reporting_year=2024`.execute(db);
      await sql`create table budget.scope_periods_execution_y2024 partition of budget.scope_periods_execution for values from (2024) to (2025)`.execute(
        db
      );
      await sql`insert into budget.reporting_calendar(calendar_version,stream,report_type,report_family,reporting_year,months,valid_from,listing_sha256,source_url)
        values (repeat('a',64),'execution',${DETAILED},'detailed',2024,array[1,2,3,4],now(),repeat('a',64),'https://example.com/listing')`.execute(
        db
      );
      const LOAD = 'budget.execution_line_items:partial';
      const admit = async (run: string, cui: string, month: number, observation: string) => {
        await sql`insert into budget.scope_periods(
          stream,reporting_year,report_id,report_type,report_family,entity_cui,main_creditor_cui,budget_sector_id,reporting_month,
          calendar_version,source_url,xml_sha256,parser_version,configuration_version,membership_sha256,admission_sha256,build_run_id,
          observation,financially_admitted,continuity,is_latest_present,previous_available_month,previous_base_report_id,
          interval_start_month,months_covered,is_monthly,is_interval,is_quarterly,quarter_span_months,is_latest_ytd,is_year_end)
          values ('execution',2024,${`${cui}-${String(month)}`},${DETAILED},'detailed',${cui},'111',2,${month},
            repeat('a',64),'https://example.com/report',repeat('a',64),'fixture','fixture',repeat('a',64),repeat('a',64),${run}::bigint,
            ${observation},true,'first',false,${month === 1 ? null : month - 1}::int,
            ${month === 1 ? null : `${cui}-${String(month - 1)}`}::text,
            ${month},1,true,false,${month === 3},${month === 3 ? 3 : null}::int,false,false)`.execute(
          db
        );
      };
      const report = async (run: string, cui: string, month: number, amount: string) => {
        await admit(run, cui, month, 'values');
        const id = `${cui}-${String(month)}`;
        await addLine(db, { report: id, cui, month, category: 'ch', amount });
      };
      const first = await loaderRun(db, LOAD, '2026-12-20T08:00:00Z', '2026-12-20T09:00:00Z');
      await report(first, '111', 1, '10');
      await report(first, '222', 1, '20');
      // Nobody spent in March and both say so: an observed zero.
      await admit(first, '111', 3, 'declared-zero');
      await admit(first, '222', 3, 'declared-zero');
      // April cancels out between the two institutions: a total of 0 made of amounts.
      await report(first, '111', 4, '25');
      await report(first, '222', 4, '-25');
      await refresh(db);
      await loaderRun(
        db,
        'anaf-extranet:read-models',
        '2026-12-20T10:00:00Z',
        '2026-12-20T10:05:00Z'
      );
      const before = [
        [1, '30'],
        [3, '0'],
        [4, '0'],
      ];
      expect((await chart(db)).served).toEqual(before);
      // Only the summary can still give that answer after a line changed by hand, without a load.
      await addLine(db, {
        report: 'by-hand',
        cui: '111',
        month: 1,
        category: 'ch',
        amount: '7',
      });
      expect((await chart(db)).served).toEqual(before);
      await sql`delete from budget.execution_line_items where report_id='by-hand'`.execute(db);

      // February is being loaded: one institution's lines are in, another one declares zero, and the
      // summary knows neither. It would say 0 for the whole selection.
      const second = await loaderRun(db, LOAD, '2026-12-28T08:00:00Z', null);
      await report(second, '111', 2, '5');
      await admit(second, '222', 2, 'declared-zero');
      const loading = await chart(db);
      expect(amounts(loading.summary)).toContainEqual([2, '0']);
      const after = [
        [1, '30'],
        [2, '5'],
        [3, '0'],
        [4, '0'],
      ];
      expect(loading.served).toEqual(after);
      await sql`update etl.load_runs set status='succeeded',finished_at='2026-12-28T09:00:00Z'
        where run_id=${second}::bigint`.execute(db);
      expect((await chart(db)).served).toEqual(after);
      await refresh(db);
      await loaderRun(
        db,
        'anaf-extranet:read-models',
        '2026-12-28T10:00:00Z',
        '2026-12-28T10:05:00Z'
      );
      await addLine(db, {
        report: 'by-hand',
        cui: '111',
        month: 1,
        category: 'ch',
        amount: '7',
      });
      expect((await chart(db)).served).toEqual(after);

      // Nobody has a line of income: the summary holds 0 for it in every month.
      const income = await chart(db, { account_category: 'vn' });
      expect(income.summary.some((r) => r.certain !== true)).toBe(true);
      // An institution declares zero for both sides in February, all of them in March. In January and
      // April nobody has a line of income: no value, where the summary holds 0.
      const declared = [
        [2, '0'],
        [3, '0'],
      ];
      expect(amounts(income.lines)).toEqual(declared);
      expect(income.served).toEqual(declared);
    }));

  it('serves the amounts of the lines for every choice of institutions, side and period', async () =>
    fixture(async (db) => {
      await sql`delete from budget.execution_line_items where reporting_year=2024`.execute(db);
      // A fixed sequence of pseudo-random numbers, so a failure repeats.
      let state = 20261229;
      const next = (limit: number): number => {
        state = (state * 48271) % 2147483647;
        return state % limit;
      };
      for (const cui of ['111', '222', '333', '444'])
        for (let month = 1; month <= 12; month += 1)
          for (const category of ['vn', 'ch'] as const) {
            const kind = next(6);
            if (kind === 0) continue; // no line at all
            const amount = kind === 1 ? '0' : `${kind === 2 ? '-' : ''}${String(next(9000))}.25`;
            await addLine(db, {
              report: `${cui}-${String(month)}`,
              cui,
              month,
              category,
              amount,
            });
          }
      await refresh(db);
      await loaderRun(
        db,
        'anaf-extranet:read-models',
        '2026-12-20T10:00:00Z',
        '2026-12-20T10:05:00Z'
      );
      const seen = { certain: 0, uncertain: 0 };
      for (const period of [
        { type: 'MONTH', selection: { interval: { start: '2023-01', end: '2024-12' } } },
        { type: 'QUARTER', selection: { dates: ['2023-Q4', '2024-Q1', '2024-Q3'] } },
        { type: 'YEAR', selection: { interval: { start: '2023', end: '2024' } } },
      ] as const)
        for (const side of ['vn', 'ch'] as const)
          for (const over of [
            {},
            { report_type: null },
            { county_codes: ['CJ'] },
            { entity_cuis: ['222', '333'] },
            { is_uat: false },
            { main_creditor_cui: '111' },
            { exclude: { entity_cuis: ['111'] } },
            { exclude: { main_creditor_cui: '111' } },
            { aggregate_min_amount: 100 },
          ] satisfies Partial<LegacyAnalyticsFilter>[]) {
            const { served, lines, summary } = await chart(db, {
              report_period: period,
              account_category: side,
              ...over,
            });
            const label = JSON.stringify([period.type, side, over]);
            expect(served, label).toEqual(amounts(lines));
            const certain = summary.length > 0 && summary.every((r) => r.certain === true);
            if (certain) expect(amounts(summary), label).toEqual(amounts(lines));
            seen[certain ? 'certain' : 'uncertain'] += 1;
          }
      // Both ways were taken, or the comparison proves nothing.
      expect(seen.certain).toBeGreaterThan(20);
      expect(seen.uncertain).toBeGreaterThan(0);
    }));
}
