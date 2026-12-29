/** Native execution map aggregation; no pagination, implicit executive filter or floats. */
import { sql, type Kysely, type RawBuilder, type Transaction } from 'kysely';
import { err, ok, type Result } from 'neverthrow';

import {
  andConditions,
  databaseError,
  isCountyTerritory,
  isUatPresentationTerritory,
  timeoutError,
  serviceUnavailable,
  type ProdDatabase,
  type ApiError,
} from '@/modules/shared/index.js';

import { makeFundingSourceMap, type FundingSourceMapLoader } from './funding-source-map.js';
import { legacyAggregateConditions } from './legacy-analytics-repo.js';
import { mapPopulationFilter } from './map-population-filter.js';
import {
  BUCHAREST_COUNTY_CODE,
  BUCHAREST_SIRUTA_CODE,
  EXECUTION_AMOUNT_COLUMN,
  EXECUTION_REPORT_TYPE_LABELS,
} from '../../core/constants.js';
import { groupedYears } from '../../core/legacy-analytics/grouped-usecase.js';

import type {
  BudgetMapGranularity,
  BudgetMapRepo,
  BudgetMapYear,
} from '../../core/legacy-analytics/map-types.js';
import type { LegacyAggregateQuery } from '../../core/legacy-analytics/types.js';

export interface MapRow {
  territory_code: string | null;
  year: number;
  amount: string | null;
  invalid_amount: boolean;
  observation_count: string;
  territory_ids: number[];
  coverage: BudgetMapYear['coverage'];
}

/** Shared geometry and coverage rules for both financial sources. */
export const mapTerritorySql = (granularity: BudgetMapGranularity) => {
  // County grouping deliberately includes county institutions and PMB. The UAT
  // presentation exclusion must never be reused to build county numerators.
  const county = granularity === 'County';
  const presentUat = sql`(t.privacy_class = 'public' and ${isUatPresentationTerritory('t')}
    and not (t.county_code = ${sql.lit(BUCHAREST_COUNTY_CODE)} and t.territorial_siruta_code = ${sql.lit(BUCHAREST_SIRUTA_CODE)}))`;
  const key = county
    ? sql`case when c.matches = 1 and c.public_matches = 1 and t.privacy_class = 'public' then c.county_code end`
    : sql`case when ${presentUat} then t.territorial_siruta_code end`;
  const coverage = county
    ? sql`case when c.matches = 1 and c.public_matches = 1 and t.privacy_class = 'public' then 'mapped' else 'unresolved' end`
    : sql`case when t.id is null then 'unresolved'
        when ${presentUat} then 'mapped'
        when t.privacy_class = 'public' and (t.level in ('country','region','county')
          or (t.level='uat' and t.county_code=${sql.lit(BUCHAREST_COUNTY_CODE)} and t.territorial_siruta_code=${sql.lit(BUCHAREST_SIRUTA_CODE)}))
          then 'outside_view' else 'unresolved' end`;
  const countyJoin = county
    ? sql`left join (select county_code, count(*) as matches, count(*) filter (where privacy_class='public') as public_matches from core.territories county_node where ${isCountyTerritory('county_node')} group by county_code) c on c.county_code = t.county_code`
    : sql``;
  return { key, coverage, countyJoin };
};

/**
 * The stored yearly totals were compared with the budget lines for every year up to `lastYear`, after the
 * full refresh that began at `refreshBegan`; that refresh or a later one is needed. A further year is added
 * here only after the same comparison.
 */
const COMPARED_TOTALS = { refreshBegan: '2026-12-14T10:38:10Z', firstYear: 2016, lastYear: 2025 };

/** What the stored totals can answer. A filter that is not named here, also a new one, reads the lines. */
const TOTALS_FILTERS: ReadonlySet<string> = new Set<keyof LegacyAggregateQuery>([
  'frequency',
  'accountCategory',
  'reportType',
  'period',
  'mainCreditorCui',
  'entityCuis',
  'countyCodes',
  'regions',
  'uatIds',
  'entityTypes',
  'isUat',
  'isTerritorialExecutive',
  'search',
  'tagFacets',
  'minPopulation',
  'maxPopulation',
  'aggregateMinAmount',
  'aggregateMaxAmount',
]);

/** Exported for the unit test. */
export const canReadTotals = (q: LegacyAggregateQuery): boolean => {
  const years = groupedYears(q.period);
  // Most detailed reports have no income. Looking up a line for each of these zeros costs more than the lines.
  const mostlyZero =
    q.accountCategory === 'vn' &&
    (q.reportType === null || q.reportType === EXECUTION_REPORT_TYPE_LABELS.EXECUTION_DETAILED);
  return (
    !mostlyZero &&
    q.frequency === 'YEAR' &&
    years.length > 0 &&
    years.every((y) => y >= COMPARED_TOTALS.firstYear && y <= COMPARED_TOTALS.lastYear) &&
    Object.entries(q).every(([field, value]) => value === undefined || TOTALS_FILTERS.has(field))
  );
};

/**
 * Whether the stored totals are as new as the lines of these years: the last full refresh began after every
 * load had ended. A load notes its end shortly before it commits, hence the ten minutes; they are a margin,
 * not a guarantee.
 * - The loads that wrote a report of these years, under any name.
 * - Every recorded load of the lines, whatever its years and its outcome: it can have removed lines and left no
 *   report behind. Left out are only the dead ones of before the compared refresh, also when their record was
 *   closed later.
 * A load without an end counts as newer. A change made without a load is not seen before the next refresh.
 */
const totalsAreCurrentSql = (years: readonly number[]) => sql<{ current: boolean }>`
  with refresh as (
    select max(started_at) as began from etl.load_runs
    where source_id = 'anaf-extranet' and target_table = 'anaf-extranet:read-models' and status = 'succeeded'
  ), loads as (
    select distinct build_run_id from budget.scope_periods
    where stream = 'execution' and reporting_year in (${sql.join(years)})
  )
  select coalesce(refresh.began >= ${COMPARED_TOTALS.refreshBegan}::timestamptz, false) and not exists (
    select 1 from loads left join etl.load_runs run on run.run_id = loads.build_run_id
    where coalesce(run.finished_at, 'infinity') + interval '10 minutes' > refresh.began
  ) and not exists (
    select 1 from etl.load_runs run
    where run.source_id = 'anaf-extranet'
      and run.target_table in ('budget.execution_line_items', 'budget.execution_line_items:partial')
      and not (run.started_at < ${COMPARED_TOTALS.refreshBegan}::timestamptz
        and run.status in ('running', 'abandoned'))
      and coalesce(run.finished_at, 'infinity') + interval '10 minutes' > refresh.began
  ) as current
  from refresh
`;

/**
 * The stored totals under the names of the lines. A total of 0 counts only if a line of that kind exists.
 * `observation_count` then counts totals, not lines; no answer shows it.
 */
const totalsAsLinesSql = (category: LegacyAggregateQuery['accountCategory']) => {
  const total = sql.ref(category === 'vn' ? 'v.total_income' : 'v.total_expense');
  return sql`(
    select v.year as reporting_year, v.entity_cui, v.main_creditor_cui, v.report_type,
      ${sql.lit(category)}::text as account_category, true as is_yearly, ${total} as ytd_amount
    from budget.mv_execution_reported_annual v
    where ${total} <> 0 or exists (
      select 1 from budget.execution_line_items line
      where line.reporting_year = v.year and line.report_type = v.report_type and line.entity_cui = v.entity_cui
        and line.main_creditor_cui is not distinct from v.main_creditor_cui
        and line.account_category = ${sql.lit(category)} and line.is_yearly
    )
  )`;
};

/** Exported so actual-DDL tests execute the generated statement, not a SQL imitation. */
export const mapAnalyticsSql = (
  q: LegacyAggregateQuery,
  granularity: BudgetMapGranularity,
  toStoredFundingId: (publicId: number) => number | undefined,
  fromTotals = false
): RawBuilder<MapRow> => {
  const population = mapPopulationFilter(q);
  const amount = sql.ref(`eli.${EXECUTION_AMOUNT_COLUMN[q.frequency]}`);
  const { key, coverage, countyJoin } = mapTerritorySql(granularity);
  return sql<MapRow>`
    with matched as (
      select eli.reporting_year, case when t.privacy_class = 'public' then e.territory_id end as territory_id,
        ${key} as territory_code, ${coverage} as coverage,
        ${amount} as amount
      from ${fromTotals ? totalsAsLinesSql(q.accountCategory) : sql`budget.execution_line_items`} eli
      left join core.public_entities e on e.cui = eli.entity_cui
      left join core.territories t on t.id = e.territory_id
      ${q.search === undefined ? sql`` : sql`left join core.organizations o on o.cui = eli.entity_cui`}
      ${countyJoin}
      where ${andConditions([...legacyAggregateConditions(population.filter, toStoredFundingId), ...population.conditions])}
    )
    select territory_code, reporting_year as year, coverage,
      sum(amount)::text as amount,
      bool_or(amount is null or amount::text in ('NaN','Infinity','-Infinity')) as invalid_amount,
      count(*)::text as observation_count,
      coalesce(array_agg(distinct territory_id) filter (where territory_id is not null), '{}'::int[]) as territory_ids
    from matched
    group by territory_code, reporting_year, coverage
    order by territory_code nulls last, reporting_year, coverage
  `;
};

/** Guard the complete selected result before exposing any territory values. */
export const decodeBudgetMapRows = (
  rows: readonly MapRow[]
): Result<readonly BudgetMapYear[], ApiError> => {
  const values: BudgetMapYear[] = [];
  for (const row of rows) {
    if (row.invalid_amount || row.amount === null)
      return err(serviceUnavailable('Selected map amounts are incomplete or invalid'));
    values.push({
      territoryCode: row.territory_code,
      year: row.year,
      nominalAmount: row.amount,
      observationCount: row.observation_count,
      territoryIds: row.territory_ids,
      coverage: row.coverage,
    });
  }
  return ok(values);
};

/** The check on the stored totals failed; the snapshot it ran in is lost with it. */
class TotalsCheckError extends Error {}

const totalsAreCurrent = async (
  trx: Transaction<ProdDatabase>,
  years: readonly number[]
): Promise<boolean> => {
  try {
    await sql`set local statement_timeout = 1000`.execute(trx);
    return (await totalsAreCurrentSql(years).execute(trx)).rows[0]?.current === true;
  } catch (cause) {
    throw new TotalsCheckError('The stored budget totals could not be checked', { cause });
  }
};

export const makeBudgetMapRepo = (
  db: Kysely<ProdDatabase>,
  options?: {
    readonly fundingSourceMap?: FundingSourceMapLoader;
    /** Told when a map is read from the lines because the totals are not current or, with the error, not checked. */
    readonly onTotalsNotUsed?: (error?: Error) => void;
  }
): BudgetMapRepo => {
  const fundingSourceMap = options?.fundingSourceMap ?? makeFundingSourceMap(db);
  return {
    async yearlyAmounts(queries, granularity, linesOnly = false) {
      try {
        // Loaded before the snapshot opens: it may need a connection of its own.
        const needsFundingMap = queries.some(
          (q) => q.fundingSourceIds !== undefined || q.exclude?.fundingSourceIds !== undefined
        );
        const mapping = needsFundingMap
          ? (await fundingSourceMap.load()).toStoredId
          : (): undefined => undefined;
        const totalsQueries = linesOnly ? [] : queries.filter(canReadTotals);
        const totalsYears = [...new Set(totalsQueries.flatMap((q) => groupedYears(q.period)))];
        const read = (checkTotals: boolean) =>
          db
            .transaction()
            .setIsolationLevel('repeatable read')
            .setAccessMode('read only')
            .execute(async (trx) => {
              const current = checkTotals && (await totalsAreCurrent(trx, totalsYears));
              if (checkTotals && !current) options?.onTotalsNotUsed?.();
              await sql`set local statement_timeout = 30000`.execute(trx);
              const amounts: (readonly BudgetMapYear[])[] = [];
              for (const q of queries) {
                const statement = mapAnalyticsSql(
                  q,
                  granularity,
                  mapping,
                  current && totalsQueries.includes(q)
                );
                const decoded = decodeBudgetMapRows((await statement.execute(trx)).rows);
                if (decoded.isErr()) return err(decoded.error);
                amounts.push(decoded.value);
              }
              return ok(amounts);
            });
        return await read(totalsYears.length > 0).catch((error: unknown) => {
          if (!(error instanceof TotalsCheckError)) throw error;
          options?.onTotalsNotUsed?.(error);
          return read(false);
        });
      } catch (cause) {
        if ((cause as { code?: unknown } | null)?.code === '57014')
          return err(timeoutError('Map query timed out'));
        return err(databaseError('Map query failed', cause));
      }
    },
  };
};
