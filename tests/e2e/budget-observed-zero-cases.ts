/** Observed zero and absent reports are distinct; use real DDL and literal amounts. */
import { Decimal } from 'decimal.js';
import { sql, type Kysely } from 'kysely';
import { expect } from 'vitest';

import { cleanFilter } from '@/modules/budget/core/legacy-analytics/clean.js';
import { selectedPeriodLabels } from '@/modules/budget/core/legacy-analytics/native-normalize.js';
import { makeBudgetRepo } from '@/modules/budget/shell/repo/budget-repo.js';
import {
  legacyAggregateSql,
  makeLegacyAnalyticsRepo,
} from '@/modules/budget/shell/repo/legacy-analytics-repo.js';

import type {
  LegacyAnalyticsFilter,
  LegacyFrequency,
} from '@/modules/budget/core/legacy-analytics/types.js';
import type { ProdDatabase } from '@/modules/shared/index.js';

type Fixture = (run: (db: Kysely<ProdDatabase>) => Promise<void>) => Promise<void>;

export function registerBudgetObservedZeroCases(
  it: (name: string, run: () => Promise<void>) => void,
  fixture: Fixture
): void {
  it('observed zero preserves gaps, signed compensation and source filters', async () =>
    fixture(async (db) => {
      const rt = 'Executie bugetara detaliata';
      await sql`delete from budget.execution_line_items where reporting_year=2024`.execute(db);
      await sql`create table budget.scope_periods_execution_y2024 partition of budget.scope_periods_execution for values from (2024) to (2025)`.execute(
        db
      );
      const run = (
        await sql<{
          run_id: string;
        }>`insert into etl.load_runs(source_id,target_table) values ('observed-zero-fixture','budget.scope_periods') returning run_id`.execute(
          db
        )
      ).rows[0]!.run_id;
      await sql`insert into budget.reporting_calendar(calendar_version,stream,report_type,report_family,reporting_year,months,valid_from,listing_sha256,source_url)
      values (repeat('a',64),'execution',${rt},'detailed',2024,array[1,2,3,5],now(),repeat('a',64),'https://example.com/listing')`.execute(
        db
      );
      await sql`insert into budget.scope_periods(
      stream,reporting_year,report_id,report_type,report_family,entity_cui,main_creditor_cui,budget_sector_id,reporting_month,
      calendar_version,source_url,xml_sha256,parser_version,configuration_version,membership_sha256,admission_sha256,build_run_id,
      report_status,observation,financially_admitted,continuity,is_latest_present,
      previous_available_month,previous_base_report_id,interval_start_month,months_covered,is_monthly,is_interval,is_quarterly,is_latest_ytd,is_year_end,quarter_span_months)
      select 'execution',2024,v.id,${rt},'detailed','111','111',2,v.month,
        repeat('a',64),'https://example.com/'||v.id,repeat('a',64),'fixture','fixture',repeat('a',64),repeat('a',64),${run}::bigint,
        null,v.observation,v.admitted,'first',false,
        case when v.month=3 then 2 end,case when v.month=3 then 'source-empty' end,case when v.admitted then v.month end,case when v.admitted then 1 end,
        v.admitted,false,v.month=3,v.month=3,false,case when v.month=3 then 3 end
      from (values ('observed-zero',1,'declared-zero',true),('source-empty',2,'source-empty-no-amounts',false),
        ('compensation',3,'declared-zero',true),('unadmitted-zero',5,'declared-zero',false)) v(id,month,observation,admitted)`.execute(
        db
      );
      await sql`insert into budget.execution_line_items
      (report_id,line_key,line_order,reporting_year,reporting_month,entity_cui,report_type,main_creditor_cui,
       budget_sector_id,account_category,functional_code,economic_code,ytd_amount,monthly_amount,quarterly_amount,
       is_monthly,is_quarterly,is_yearly,quarter)
      values ('compensation','line',1,2024,3,'111',${rt},'111',2,'ch','65','10',0,-25,-25,true,true,true,1)`.execute(
        db
      );
      for (const suffix of ['annual', 'monthly', 'quarterly'])
        await sql`refresh materialized view ${sql.ref('budget.mv_execution_reported_' + suffix)}`.execute(
          db
        );
      const filter: LegacyAnalyticsFilter = {
        account_category: 'ch',
        report_type: rt,
        entity_cuis: ['111'],
        report_period: {
          type: 'MONTH',
          selection: { interval: { start: '2024-01', end: '2024-06' } },
        },
      };
      const read = async (changes: Partial<LegacyAnalyticsFilter> = {}) => {
        const rows = (
          await legacyAggregateSql(
            cleanFilter({ ...filter, ...changes })._unsafeUnwrap(),
            () => undefined
          ).execute(db)
        ).rows;
        return rows.map((r) => [r.period_value, new Decimal(r.amount).toString()]);
      };
      expect(await read()).toEqual([
        [1, '0'],
        [3, '-25'],
      ]);
      expect(await read({ functional_prefixes: ['99'] })).toEqual([[1, '0']]);
      expect(await read({ aggregate_min_amount: 1 })).toEqual([]);
      expect(await read({ main_creditor_cui: '222' })).toEqual([]);
      expect(await read({ budget_sector_ids: ['5'] })).toEqual([]);
      expect(await read({ exclude: { report_ids: ['observed-zero'] } })).toEqual([[3, '-25']]);
      // Reported: the admitted zero of January and the lines of March. Not reported: the empty report
      // of February, April without a report, and the zero of May nobody admitted.
      const reported = async (frequency: LegacyFrequency, dates: string[]) => {
        const query = cleanFilter({
          ...filter,
          functional_prefixes: ['99'],
          report_period: { type: frequency, selection: { dates } },
        })._unsafeUnwrap();
        const periods = selectedPeriodLabels(query.period, frequency);
        const [labels] = (
          await makeLegacyAnalyticsRepo(db).reportedPeriods([{ query, periods }])
        )._unsafeUnwrap();
        return [...labels!].sort();
      };
      expect(
        await reported('MONTH', ['2024-01', '2024-02', '2024-03', '2024-04', '2024-05'])
      ).toEqual(['2024-01', '2024-03']);
      expect(await reported('QUARTER', ['2024-Q1', '2024-Q2'])).toEqual(['2024-Q1']);
      expect(await reported('YEAR', ['2024', '2025'])).toEqual(['2024']);
      const repo = makeBudgetRepo(db);
      // A later unadmitted report exists. Keep the zero without claiming a cutoff.
      const annual = {
        reportType: 'EXECUTION_DETAILED',
        metric: 'EXPENSE',
        frequency: 'YEAR',
        normalization: 'TOTAL',
        yearFrom: 2024,
        yearTo: 2024,
        entityCui: '111',
      } as const;
      const before = (await repo.executionTimeseries(annual))._unsafeUnwrap();
      const enriched = (
        await repo.executionTimeseries({ ...annual, includeAnnualEvidence: true })
      )._unsafeUnwrap();
      expect(before).toHaveLength(1);
      expect(before[0]).not.toHaveProperty('annualEvidence');
      expect(new Decimal(before[0]!.amount).isZero()).toBe(true);
      expect(enriched).toEqual([
        {
          ...before[0],
          annualEvidence: { status: 'needs_review', reason: 'latest_report_unconfirmed' },
        },
      ]);
      const query = {
        reportType: 'EXECUTION_DETAILED' as const,
        metric: 'EXPENSE' as const,
        frequency: 'MONTH' as const,
        yearFrom: 2024,
        yearTo: 2024,
        normalization: 'TOTAL' as const,
      };
      for (const result of [
        await repo.executionTimeseries({ ...query, entityCui: '111' }),
        await repo.aggregateTimeseries(query),
        await repo.aggregateTimeseries({ ...query, isUat: true }),
        await repo.aggregateTimeseries({ ...query, isTerritorialExecutive: true }),
      ]) {
        if (result.isErr())
          throw new Error(result.error.message, {
            cause: 'cause' in result.error ? result.error.cause : undefined,
          });
        expect(
          result
            ._unsafeUnwrap({ withStackTrace: true })
            .map((r) => [r.periodLabel, new Decimal(r.amount).toString()])
        ).toEqual([
          ['2024-01', '0'],
          ['2024-03', '-25'],
        ]);
      }

      // One side of a report: April has spending and declares an income of zero. Its source says so,
      // and so does the source of the report before it (March, no income either).
      await sql`insert into budget.scope_periods(
      stream,reporting_year,report_id,report_type,report_family,entity_cui,main_creditor_cui,budget_sector_id,reporting_month,
      calendar_version,source_url,xml_sha256,parser_version,configuration_version,membership_sha256,admission_sha256,build_run_id,
      observation,financially_admitted,continuity,is_latest_present,
      previous_available_month,previous_base_report_id,interval_start_month,months_covered,is_monthly,is_interval,is_quarterly,is_latest_ytd,is_year_end)
      values ('execution',2024,'spending-only',${rt},'detailed','111','111',2,4,
        repeat('a',64),'https://example.com/spending-only',repeat('a',64),'fixture','fixture',repeat('a',64),repeat('a',64),${run}::bigint,
        'values',true,'first',false,3,'compensation',4,1,true,false,false,false,false)`.execute(db);
      await sql`insert into budget.execution_line_items
      (report_id,line_key,line_order,reporting_year,reporting_month,entity_cui,report_type,main_creditor_cui,
       budget_sector_id,account_category,functional_code,economic_code,ytd_amount,monthly_amount,quarterly_amount,
       is_monthly,is_quarterly,is_yearly,quarter)
      values ('spending-only','line',1,2024,4,'111',${rt},'111',2,'ch','65','10',10,10,0,true,false,false,2)`.execute(
        db
      );
      const income = () => read({ account_category: 'vn' });
      expect(await income()).toEqual([[1, '0']]);
      const admit = async (id: string, month: number, observation: string) => {
        await sql`insert into budget_staging.reports
        (report_id,document_id,listing_item_id,stream,report_family,report_date,reporting_year,reporting_month,entity_cui,entity_name,
         main_creditor_cui,budget_sector_id,xml_object_key,xml_hash,format_id,metadata,report_type)
        values (${id},'d','l','execution','detailed','2024-01-31',2024,${month},'111','EXAMPLE','111',2,'k',repeat('a',64),'fixture',
          '{"declaredTotals":{"income":0,"expenses":10},"parsedTotals":{"income":0,"expenses":10}}'::jsonb,${rt})`.execute(
          db
        );
        await sql`insert into budget_staging.report_admissions
        (stream,report_id,xml_sha256,admission_version,observation,financially_admitted,evidence_sha256,source_url)
        values ('execution',${id},repeat('a',64),'fixture',${observation},true,repeat('b',64),'https://example.com/source')`.execute(
          db
        );
      };
      // The source of the report before it alone proves nothing for April.
      await admit('compensation', 3, 'declared-zero');
      expect(await income()).toEqual([[1, '0']]);
      await admit('spending-only', 4, 'values');
      // March stays empty: the report before it was never admitted.
      expect(await income()).toEqual([
        [1, '0'],
        [4, '0'],
      ]);
      expect(await read({ account_category: 'vn', entity_cuis: ['222'] })).toEqual([]);
      // Only a quarter's amount can be empty: such a line gives the quarter no total, and the zero
      // income 111 declared for it still counts.
      const quarter = (cuis: string[]) =>
        read({
          account_category: 'vn',
          entity_cuis: cuis,
          report_period: { type: 'QUARTER', selection: { dates: ['2024-Q1'] } },
        });
      await sql`insert into budget.execution_line_items
      (report_id,line_key,line_order,reporting_year,reporting_month,entity_cui,report_type,main_creditor_cui,
       budget_sector_id,account_category,functional_code,economic_code,ytd_amount,monthly_amount,quarterly_amount,
       is_monthly,is_quarterly,is_yearly,quarter)
      values ('no-amount','line',1,2024,3,'222',${rt},'222',2,'vn','65','10',0,0,null,true,true,false,1)`.execute(
        db
      );
      expect(await quarter(['111'])).toEqual([[1, '0']]);
      expect(await quarter(['111', '222'])).toEqual([[1, '0']]);
    }));
}
