/**
 * Legacy `executionAnalytics` aggregate over `budget.execution_line_items`
 * (docs/server-redesign/13 §3 rule 3: the fact path, pruning triple per period
 * year; an omitted `report_type` sums ALL SUPPORTED execution report types
 * through a parameterized `IN` over the three L2 partition literals).
 *
 * Port of the legacy `KyselyAnalyticsRepo.getAggregatedSeries` +
 * `infra/database/query-filters/*` builders onto the Chronos columns:
 *   year→reporting_year · month→reporting_month · quarter→quarter ·
 *   amount by frequency: MONTH→monthly_amount WHERE is_monthly,
 *   QUARTER→quarterly_amount WHERE is_quarterly, YEAR→ytd_amount WHERE is_yearly ·
 *   entities→core.public_entities (cui) · uats→core.territories via
 *   public_entities.territory_id · uat_id→core.territories.id ·
 *   funding_source_ids: phoenix ordinal → stored id via v_funding_sources_compat.
 *
 * Verified live 2026-09-02 (y2025_rt1_ch): 0 rows with `not is_monthly and
 * monthly_amount <> 0`, so the `is_monthly` predicate (legacy MONTH had no flag)
 * is sum-equivalent and selects the partial period-scope index.
 *
 * Every user value is a bound parameter (Kysely `sql` templates; `sql.ref` for
 * the trusted column names). No `sql.raw`. Statement timeout 30 s (legacy
 * `QUERY_TIMEOUT_MS`) via `SET LOCAL` inside a read transaction — the kernel
 * pool default is 15 s. The 10,000-point cap fetches one row over and reports
 * `capped` (the usecase logs it) instead of truncating silently.
 *
 * A chart of many institutions that names nothing a line holds is read from the execution summary
 * (BUD-G3GQ) while that is as new as the lines: ten years of the country are 36 million lines.
 *
 * Intentional deltas from legacy (manifest "fix the bugs, document every
 * difference"):
 *  - `aggregate_min/max_amount` applied as HAVING on the period sum (legacy ignored);
 *  - all 16 `exclude.*` fields applied — main_creditor_cui, funding_source_ids,
 *    budget_sector_ids, expense_types, program_codes were ignored;
 *  - every exclusion on a NULLABLE column is NULL-safe (`col IS NULL OR col NOT IN`):
 *    legacy `economic_code NOT IN (…)` silently dropped NULL-economic-code rows
 *    (measured: 0 such rows in y2025_rt1_ch, so no live delta on expense);
 *  - `exclude.regions` alone works (legacy joined uats without entities → SQL error);
 *  - omitted `report_type` (codex 2026-09-02 finding 3): legacy emitted NO
 *    report_type predicate (`infra/database/query-filters/dimension-filter.ts:38-39`
 *    only when set) and summed whatever the phoenix table held. Here the omitted
 *    case is `report_type IN (<the three supported execution literals>)` — the
 *    same rows on today's data (the `_default` partitions are empty), but the
 *    planner prunes to the `_rtN_<cat>` leaves only, and an unexpected report
 *    type landing in a `_default` leaf is never summed into a chart silently.
 */

import { sql, type Kysely, type RawBuilder } from 'kysely';
import { err, ok, type Result } from 'neverthrow';

import {
  andConditions,
  databaseError,
  escapeLike,
  timeoutError,
  type ApiError,
  type ProdDatabase,
} from '@/modules/shared/index.js';

import { execMvTable } from './budget-repo-shared.js';
import { FUNDING_SOURCE_NO_MATCH } from './filter-helpers.js';
import { makeFundingSourceMap, type FundingSourceMapLoader } from './funding-source-map.js';
import {
  inList,
  notInNullSafe,
  legacyEntityConditions,
  lineMayBeShown,
} from './legacy-entity-predicates.js';
import { servableQueries } from './servable-entities.js';
import { totalsAreCurrent } from './stored-totals.js';
import {
  EXECUTION_AMOUNT_COLUMN,
  EXECUTION_REPORT_TYPE_LABELS,
  EXECUTION_REPORT_TYPES,
  FREQUENCY_FLAG_COLUMN,
} from '../../core/constants.js';
import { groupedYears } from '../../core/legacy-analytics/grouped-usecase.js';
import {
  LEGACY_ANALYTICS_MAX_POINTS,
  type LegacyAggregateResult,
  type LegacyExecutionAggregateRepo,
  type ReadReportedPeriods,
} from '../../core/legacy-analytics/ports.js';

import type { LegacyAggregateQuery, LegacyFrequency } from '../../core/legacy-analytics/types.js';

type Db = Kysely<ProdDatabase>;
type Cond = RawBuilder<unknown>;

/** Legacy `QUERY_TIMEOUT_MS` (30 s). Static SQL text — SET LOCAL takes no bind. */
const STATEMENT_TIMEOUT_SQL = sql`set local statement_timeout = 30000`;

/**
 * The L2 partition literals an omitted `report_type` expands to: the three
 * supported execution report types (`EXECUTION_REPORT_TYPES`), so the planner
 * prunes to the `_rt1|_rt2|_rt3` × `<account_category>` leaves and never scans
 * a `_default` leaf.
 */
export const ALL_EXECUTION_REPORT_TYPE_LITERALS: readonly string[] = EXECUTION_REPORT_TYPES.map(
  (e) => EXECUTION_REPORT_TYPE_LABELS[e]
);

interface AggregatedRow {
  year: number;
  period_value: number;
  amount: string;
  /** From a summary only: false when it cannot tell the period's total from no value at all. */
  certain?: boolean;
}

type AggregateSource = 'lines' | 'summary';

const periodColumn = (frequency: LegacyFrequency): RawBuilder<unknown> =>
  frequency === 'MONTH'
    ? sql.ref('eli.reporting_month')
    : frequency === 'QUARTER'
      ? sql.ref('eli.quarter')
      : sql.ref('eli.reporting_year');

const amountColumn = (frequency: LegacyFrequency): RawBuilder<unknown> =>
  sql.ref(`eli.${EXECUTION_AMOUNT_COLUMN[frequency]}`);

const flagColumn = (frequency: LegacyFrequency): RawBuilder<unknown> =>
  sql.ref(`eli.${FREQUENCY_FLAG_COLUMN[frequency]}`);

const anyPrefix = (col: RawBuilder<unknown>, prefixes: readonly string[]): Cond =>
  sql`(${sql.join(
    prefixes.map((p) => sql`${col} like ${escapeLike(p) + '%'}`),
    sql` or `
  )})`;

const noPrefixNullSafe = (col: RawBuilder<unknown>, prefixes: readonly string[]): Cond =>
  sql`(${col} is null or (${sql.join(
    prefixes.map((p) => sql`${col} not like ${escapeLike(p) + '%'}`),
    sql` and `
  )}))`;

/** Whether the query needs the entity / territory joins (only when a predicate uses them). */
export const legacyJoinNeeds = (
  q: LegacyAggregateQuery
): { readonly entity: boolean; readonly territory: boolean } => {
  const ex = q.exclude;
  const territory =
    q.uatIds !== undefined ||
    q.countyCodes !== undefined ||
    q.regions !== undefined ||
    q.minPopulation !== undefined ||
    q.maxPopulation !== undefined ||
    ex?.uatIds !== undefined ||
    ex?.countyCodes !== undefined ||
    ex?.regions !== undefined;
  const entity =
    territory ||
    q.entityTypes !== undefined ||
    q.isUat !== undefined ||
    q.isTerritorialExecutive !== undefined ||
    q.search !== undefined ||
    q.tagFacets !== undefined ||
    ex?.entityTypes !== undefined ||
    ex?.tags !== undefined;
  return { entity, territory };
};

/** Build the WHERE conditions (order: pruning triple first, then the rest). */
export const legacyAggregateConditions = (
  q: LegacyAggregateQuery,
  toStoredFundingId: (publicId: number) => number | undefined,
  source?: {
    readonly amount: RawBuilder<unknown>;
    readonly reportTypes: readonly string[];
    readonly hasAccountCategory: boolean;
    /** Empty admitted reports have no line dimensions to filter. */
    readonly hasFactDimensions?: boolean;
  }
): Cond[] => {
  const conds: Cond[] = [];
  const facts = source?.hasFactDimensions !== false;
  const year = sql.ref('eli.reporting_year');
  const period = periodColumn(q.frequency);
  const amount = source?.amount ?? amountColumn(q.frequency);

  // ── §0.3 pruning: L1 year(s), L2 report_type (literal, or IN over the three
  //    supported literals when omitted), L3 account_category ──
  if ('in' in q.period.years) conds.push(inList(year, q.period.years.in));
  else conds.push(sql`${year} between ${q.period.years.from} and ${q.period.years.to}`);
  const reportType = sql.ref('eli.report_type');
  if (q.reportType !== null) conds.push(sql`${reportType} = ${q.reportType}`);
  else conds.push(inList(reportType, source?.reportTypes ?? ALL_EXECUTION_REPORT_TYPE_LITERALS));
  if (source?.hasAccountCategory !== false)
    conds.push(sql`${sql.ref('eli.account_category')} = ${q.accountCategory}`);
  conds.push(sql`${flagColumn(q.frequency)} = true`);

  // ── period tuple / year-range / date-list predicates (legacy buildPeriodConditions) ──
  const p = q.period;
  if (p.tupleRange !== undefined) {
    conds.push(
      sql`(${year}, ${period}) >= (${p.tupleRange.start.year}, ${p.tupleRange.start.sub})`
    );
    conds.push(sql`(${year}, ${period}) <= (${p.tupleRange.end.year}, ${p.tupleRange.end.sub})`);
  }
  if (p.tupleList !== undefined) {
    conds.push(
      sql`(${sql.join(
        p.tupleList.map((t) => sql`(${year} = ${t.year} and ${period} = ${t.sub})`),
        sql` or `
      )})`
    );
  }
  if (p.yearList !== undefined) conds.push(inList(year, p.yearList));

  // ── dimensions (legacy buildDimensionConditions) ──
  if (q.mainCreditorCui !== undefined) {
    conds.push(sql`${sql.ref('eli.main_creditor_cui')} = ${q.mainCreditorCui}`);
  }
  if (q.reportIds !== undefined)
    conds.push(inList(sql.ref('eli.report_id'), q.reportIds), lineMayBeShown());
  if (facts && q.fundingSourceIds !== undefined) {
    // PUBLIC (phoenix ordinal) → STORED id; an unknown public id selects nothing.
    const stored = q.fundingSourceIds.map((id) => toStoredFundingId(id) ?? FUNDING_SOURCE_NO_MATCH);
    conds.push(inList(sql.ref('eli.funding_source_id'), stored));
  }
  if (q.budgetSectorIds !== undefined) {
    conds.push(inList(sql.ref('eli.budget_sector_id'), q.budgetSectorIds));
  }
  if (facts && q.expenseTypes !== undefined)
    conds.push(inList(sql.ref('eli.expense_type'), q.expenseTypes));

  // ── classification codes (legacy buildCodeConditions) ──
  const functional = sql.ref('eli.functional_code');
  const economic = sql.ref('eli.economic_code');
  if (facts && q.functionalCodes !== undefined) conds.push(inList(functional, q.functionalCodes));
  if (facts && q.functionalPrefixes !== undefined)
    conds.push(anyPrefix(functional, q.functionalPrefixes));
  if (facts && q.economicCodes !== undefined) conds.push(inList(economic, q.economicCodes));
  if (facts && q.economicPrefixes !== undefined)
    conds.push(anyPrefix(economic, q.economicPrefixes));
  if (facts && q.programCodes !== undefined)
    conds.push(inList(sql.ref('eli.program_code'), q.programCodes));

  conds.push(...legacyEntityConditions(q, 'eli.entity_cui'));

  // ── row-level amount thresholds (legacy buildAmountConditions) ──
  if (facts && q.itemMinAmount !== undefined)
    conds.push(sql`${amount} >= ${q.itemMinAmount}::numeric`);
  if (facts && q.itemMaxAmount !== undefined)
    conds.push(sql`${amount} <= ${q.itemMaxAmount}::numeric`);

  // ── exclusions (legacy buildExclusionConditions + the 5 previously ignored) ──
  const ex = q.exclude;
  if (ex !== undefined) {
    if (ex.reportIds !== undefined) {
      conds.push(
        sql`(${sql.ref('eli.report_id')} not in (${sql.join(ex.reportIds)}) or not ${lineMayBeShown()})`
      );
    }
    if (ex.mainCreditorCui !== undefined) {
      const col = sql.ref('eli.main_creditor_cui');
      conds.push(sql`(${col} is null or ${col} <> ${ex.mainCreditorCui})`);
    }
    if (facts && ex.functionalCodes !== undefined) {
      conds.push(sql`${functional} not in (${sql.join(ex.functionalCodes)})`);
    }
    if (facts && ex.functionalPrefixes !== undefined) {
      conds.push(
        sql`(${sql.join(
          ex.functionalPrefixes.map((p) => sql`${functional} not like ${escapeLike(p) + '%'}`),
          sql` and `
        )})`
      );
    }
    // Economic exclusions apply to the expense side only (legacy: `accountCategory !== 'vn'`).
    if (q.accountCategory !== 'vn') {
      if (facts && ex.economicCodes !== undefined)
        conds.push(notInNullSafe(economic, ex.economicCodes));
      if (facts && ex.economicPrefixes !== undefined) {
        conds.push(noPrefixNullSafe(economic, ex.economicPrefixes));
      }
    }
    if (facts && ex.fundingSourceIds !== undefined) {
      // Unknown public ids exclude nothing (there is no stored row to exclude).
      const stored = ex.fundingSourceIds
        .map(toStoredFundingId)
        .filter((id): id is number => id !== undefined);
      if (stored.length > 0) {
        conds.push(sql`${sql.ref('eli.funding_source_id')} not in (${sql.join(stored)})`);
      }
    }
    if (ex.budgetSectorIds !== undefined) {
      conds.push(sql`${sql.ref('eli.budget_sector_id')} not in (${sql.join(ex.budgetSectorIds)})`);
    }
    if (facts && ex.expenseTypes !== undefined) {
      conds.push(notInNullSafe(sql.ref('eli.expense_type'), ex.expenseTypes));
    }
    if (facts && ex.programCodes !== undefined) {
      conds.push(notInNullSafe(sql.ref('eli.program_code'), ex.programCodes));
    }
  }

  return conds;
};

/** HAVING on the period sum — `aggregate_min/max_amount` (legacy ignored; applied here). */
const havingClause = (q: LegacyAggregateQuery, total: RawBuilder<unknown>): RawBuilder<unknown> => {
  const parts: Cond[] = [];
  if (q.aggregateMinAmount !== undefined)
    parts.push(sql`${total} >= ${q.aggregateMinAmount}::numeric`);
  if (q.aggregateMaxAmount !== undefined)
    parts.push(sql`${total} <= ${q.aggregateMaxAmount}::numeric`);
  if (parts.length === 0) return sql``;
  return sql`having ${sql.join(parts, sql` and `)}`;
};

/** Preserve an explicitly declared category zero only on its exact admitted
 * source version. A missing category or a signed cancellation is not zero.
 * Monthly/quarterly deltas also require a zero admitted predecessor/boundary.
 */
export const categoryZeroPredicate = (q: LegacyAggregateQuery): RawBuilder<unknown> => {
  const category = q.accountCategory === 'vn' ? 'income' : 'expenses';
  const basis =
    q.frequency === 'MONTH'
      ? sql.ref('p.previous_base_report_id')
      : sql.ref('p.previous_boundary_report_id');
  const basisMonth =
    q.frequency === 'MONTH'
      ? sql.ref('p.previous_available_month')
      : sql.ref('p.previous_boundary_month');
  const bound = (period: string, header: string, admission: string) => sql`
    ${sql.ref(header + '.stream')} = ${sql.ref(period + '.stream')}
    and ${sql.ref(header + '.report_type')} = ${sql.ref(period + '.report_type')}
    and ${sql.ref(header + '.report_family')} = ${sql.ref(period + '.report_family')}
    and ${sql.ref(header + '.entity_cui')} = ${sql.ref(period + '.entity_cui')}
    and ${sql.ref(header + '.main_creditor_cui')} is not distinct from ${sql.ref(period + '.main_creditor_cui')}
    and ${sql.ref(header + '.budget_sector_id')} is not distinct from ${sql.ref(period + '.budget_sector_id')}
    and ${sql.ref(header + '.reporting_year')} = ${sql.ref(period + '.reporting_year')}
    and ${sql.ref(header + '.reporting_month')} = ${sql.ref(period + '.reporting_month')}
    and ${sql.ref(header + '.xml_hash')} = ${sql.ref(period + '.xml_sha256')}
    and ${sql.ref(admission + '.stream')} = ${sql.ref(period + '.stream')}
    and ${sql.ref(admission + '.xml_sha256')} = ${sql.ref(period + '.xml_sha256')}
    and ${sql.ref(admission + '.admission_version')} = ${sql.ref(period + '.configuration_version')}
    and ${sql.ref(admission + '.observation')} = ${sql.ref(period + '.observation')}
    and ${sql.ref(admission + '.financially_admitted')}
    and ${sql.ref(header + '.metadata')} -> 'declaredTotals' -> ${category} = '0'::jsonb
    and ${sql.ref(header + '.metadata')} -> 'parsedTotals' -> ${category} = '0'::jsonb`;
  const predecessor =
    q.frequency === 'YEAR'
      ? sql`true`
      : sql`(
    (${basis} is null and ${basisMonth} is null) or exists (
      select from budget.scope_periods b
      join budget_staging.reports bh on bh.report_id=b.report_id
      join budget_staging.report_admissions ba on ba.report_id=b.report_id
      where b.report_id=${basis} and b.stream=p.stream
        and b.reporting_year=p.reporting_year and b.reporting_month<p.reporting_month
        and b.report_type=p.report_type and b.report_family=p.report_family
        and b.entity_cui=p.entity_cui
        and b.budget_sector_id is not distinct from p.budget_sector_id
        and b.configuration_version=p.configuration_version and b.financially_admitted
        and ${bound('b', 'bh', 'ba')}
    ))`;
  // The lines first: nearly every report has some, and the look at its source costs far more.
  return sql`p.observation in ('values','declared-zero')
    and not exists(select from budget.execution_line_items f
      where f.reporting_year=p.reporting_year and f.report_type=p.report_type
        and f.report_id=p.report_id and f.account_category=${q.accountCategory})
    and exists (select from budget_staging.reports h
      join budget_staging.report_admissions a on a.report_id=h.report_id
      where h.report_id=p.report_id and ${bound('p', 'h', 'a')})
    and ${predecessor}`;
};

/** The joins the institution filters of `q` read, on relation `eli`. */
const institutionJoins = (q: LegacyAggregateQuery): RawBuilder<unknown> => {
  const needs = legacyJoinNeeds(q);
  return sql`${
    needs.entity ? sql`left join core.public_entities as e on e.cui = eli.entity_cui` : sql``
  } ${
    q.search === undefined
      ? sql``
      : sql`left join core.organizations as o on o.cui = eli.entity_cui`
  } ${needs.territory ? sql`left join core.territories as t on t.id = e.territory_id` : sql``}`;
};

/**
 * Of each series' periods, those one of its institutions has a figure for, whatever chapter, line or
 * amount filter the series sets: a summary row (income or spending), or an admitted report, which
 * can hold no line at all. Only the institutions, the main creditor and the report type narrow it.
 */
export const reportedPeriodsSql = (
  series: Parameters<ReadReportedPeriods>[0]
): RawBuilder<{ series: number; x: string }> =>
  sql`${sql.join(
    series.flatMap(({ query: q, periods }, index) => {
      if (periods.length === 0) return [];
      const joins = institutionJoins(q);
      const creditor = sql.ref('eli.main_creditor_cui');
      const scope = andConditions([
        inList(
          sql.ref('eli.report_type'),
          q.reportType === null ? ALL_EXECUTION_REPORT_TYPE_LITERALS : [q.reportType]
        ),
        ...(q.mainCreditorCui === undefined ? [] : [sql`${creditor} = ${q.mainCreditorCui}`]),
        ...(q.exclude?.mainCreditorCui === undefined
          ? []
          : [sql`(${creditor} is null or ${creditor} <> ${q.exclude.mainCreditorCui})`]),
        ...legacyEntityConditions(q, 'eli.entity_cui'),
      ]);
      const [summary, report] = {
        YEAR: [sql`true`, sql`eli.is_latest_ytd`],
        QUARTER: [
          sql`eli.quarter = g.sub`,
          sql`eli.is_quarterly and (eli.reporting_month + 2) / 3 = g.sub`,
        ],
        MONTH: [sql`eli.month = g.sub`, sql`eli.is_monthly and eli.reporting_month = g.sub`],
      }[q.frequency];
      return [
        sql`select ${index}::int as series, g.x
          from unnest(
            ${periods.map((p) => p.x)}::text[],
            ${periods.map((p) => p.year)}::int[],
            ${periods.map((p) => p.sub)}::int[]
          ) as g(x, year, sub)
          where exists (select from ${sql.table(execMvTable(q.frequency))} as eli ${joins}
              where eli.year = g.year and ${summary} and ${scope})
            or exists (select from budget.scope_periods as eli ${joins}
              where eli.stream = 'execution' and eli.financially_admitted
                and eli.reporting_year = g.year and ${report} and ${scope})`,
      ];
    }),
    sql` union all `
  )}`;

/** What a relation without lines is asked: the institutions, the report type and the periods. */
const conditionsWithoutLines = (
  q: LegacyAggregateQuery,
  toStoredFundingId: (publicId: number) => number | undefined,
  hasFactDimensions = false
): Cond[] =>
  legacyAggregateConditions(q, toStoredFundingId, {
    amount: sql`0::numeric`,
    reportTypes: ALL_EXECUTION_REPORT_TYPE_LITERALS,
    hasAccountCategory: false,
    hasFactDimensions,
  });

/**
 * Whether the execution summary can answer `q`: it holds an institution's total per creditor, report
 * type and period, so nothing that names a report, a budget sector or a line may be asked. One
 * institution is as fast from its lines.
 */
const summaryCanAnswer = (
  q: LegacyAggregateQuery,
  toStoredFundingId: (publicId: number) => number | undefined
): boolean =>
  q.entityCuis?.length !== 1 &&
  groupedYears(q.period).length > 0 &&
  [q.reportIds, q.budgetSectorIds, q.exclude?.reportIds, q.exclude?.budgetSectorIds].every(
    (filter) => filter === undefined
  ) &&
  conditionsWithoutLines(q, toStoredFundingId, true).length ===
    conditionsWithoutLines(q, toStoredFundingId).length;

/** The summary of the frequency under the columns the conditions read on the lines. */
const summaryRows = (q: LegacyAggregateQuery): RawBuilder<unknown> => {
  const period = {
    YEAR: sql``,
    QUARTER: sql`v.quarter as quarter,`,
    MONTH: sql`v.month as reporting_month,`,
  }[q.frequency];
  return sql`(select v.year as reporting_year, ${period} v.entity_cui, v.main_creditor_cui, v.report_type,
        v.${sql.ref(q.accountCategory === 'vn' ? 'total_income' : 'total_expense')} as amount,
        true as ${sql.ref(FREQUENCY_FLAG_COLUMN[q.frequency])}
      from ${sql.table(execMvTable(q.frequency))} as v)`;
};

/**
 * The full aggregate statement (exported so tests can EXPLAIN the real SQL).
 *
 * From the summary, a period is `certain` when one of its institutions has an amount other than 0:
 * the summary holds 0 for a side without a line, and a total of such zeros would read as a figure.
 */
export const legacyAggregateSql = (
  q: LegacyAggregateQuery,
  toStoredFundingId: (publicId: number) => number | undefined,
  source: AggregateSource = 'lines'
): RawBuilder<AggregatedRow> => {
  const year = sql.ref('eli.reporting_year');
  const period = periodColumn(q.frequency);
  const summary = source === 'summary';
  const amount = summary ? sql.ref('eli.amount') : amountColumn(q.frequency);
  const joins = institutionJoins(q);
  const zeroWhere = andConditions(conditionsWithoutLines(q, toStoredFundingId));
  const where = summary
    ? zeroWhere
    : andConditions(legacyAggregateConditions(q, toStoredFundingId));
  // An admitted zero-row report is an observed zero for every line subset.
  // Check for facts BEFORE line filters: a zero YTD after nonzero YTD contains
  // signed compensation rows and must never be replaced by a synthetic zero.
  // A zero added to a period's total changes nothing, so only the periods the lines give no total
  // are asked for one, and one is enough: the look at the reports of a period stops at the first
  // (the fence keeps the check of a report's source after the choice of institutions and period).
  return sql<AggregatedRow>`
    with totals as materialized (
      select ${year} as year, ${period} as period_value, sum(${amount}) as amount${
        summary ? sql`, bool_or(${amount} <> 0) as certain` : sql``
      }
      from ${summary ? summaryRows(q) : sql`budget.execution_line_items`} as eli ${joins}
      where ${where} group by ${year}, ${period}
    ), reports as not materialized (
      select eli.*, ${year} as year, ${period} as period_value
      from (select r.*,r.is_latest_ytd is_yearly,(r.reporting_month+2)/3 quarter
        from budget.scope_periods r
        where r.stream='execution' and r.financially_admitted) eli ${joins}
      where ${zeroWhere}
    ), amounts as (
      select year, period_value, amount${summary ? sql`, certain` : sql``} from totals
      union all
      select g.year, g.period_value, 0::numeric as amount${summary ? sql`, true as certain` : sql``}
      from (select distinct r.year, r.period_value from reports r
        where not exists (select from totals t where t.year=r.year
          and t.period_value=r.period_value and t.amount is not null)
      ) g
      where exists (select from (select r.* from reports r
          where r.year=g.year and r.period_value=g.period_value offset 0) p
        where p.observation='declared-zero'
            and not exists(select from budget.execution_line_items f
              where f.reporting_year=p.reporting_year and f.report_type=p.report_type and f.report_id=p.report_id)
          or ${categoryZeroPredicate(q)})
    ) select year,period_value,sum(amount)::text as amount${
      summary ? sql`,bool_and(certain) as certain` : sql``
    } from amounts
    group by year,period_value ${havingClause(q, sql`sum(amount)`)}
    order by year,period_value limit ${LEGACY_ANALYTICS_MAX_POINTS + 1}
  `;
};

const isStatementTimeout = (error: unknown): boolean => {
  if ((error as { code?: unknown } | null)?.code === '57014') return true;
  const message = error instanceof Error ? error.message : '';
  // The driver text when a `set local statement_timeout` fires is
  // `canceling statement due to statement timeout`; matching the tail keeps a
  // wrapped error without its code out of the generic branch, and keeps a
  // user-request cancel (also "canceling statement …") in it.
  return message.includes('statement timeout');
};

const readFailure = (error: unknown): ApiError =>
  isStatementTimeout(error)
    ? timeoutError('Analytics query timed out')
    : // Static message: the driver text stays in `cause` for the log, never in
      // the ApiError the resolver forwards to the client (review B/F13).
      databaseError('Analytics query failed', error);

export interface LegacyAnalyticsRepoOptions {
  /** Injectable for tests; defaults to the compat-view loader over `db`. */
  readonly fundingSourceMap?: FundingSourceMapLoader;
}

export const makeLegacyAnalyticsRepo = (
  db: Db,
  options?: LegacyAnalyticsRepoOptions
): LegacyExecutionAggregateRepo & { readonly reportedPeriods: ReadReportedPeriods } => {
  const fundingSourceMap = options?.fundingSourceMap ?? makeFundingSourceMap(db);

  // One snapshot: a load that commits after the summary was found current is not in the answer.
  const inTransaction = <T>(run: (trx: Db) => Promise<T>): Promise<T> =>
    db.isTransaction
      ? run(db)
      : db
          .transaction()
          .setIsolationLevel('repeatable read')
          .setAccessMode('read only')
          .execute(run);

  const rowsOf = async <T>(trx: Db, statement: RawBuilder<T>): Promise<T[]> => {
    await STATEMENT_TIMEOUT_SQL.execute(trx);
    return (await statement.execute(trx)).rows;
  };

  /** Whether the summary is as new as the lines. A failed check is a no; the transaction, which can be the caller's, goes on. */
  const summaryIsCurrent = async (trx: Db, q: LegacyAggregateQuery): Promise<boolean> => {
    await sql`savepoint summary_check`.execute(trx);
    try {
      return await totalsAreCurrent(trx, groupedYears(q.period));
    } catch {
      await sql`rollback to savepoint summary_check`.execute(trx);
      return false;
    }
  };

  const legacyExecutionAggregate = async (
    asked: LegacyAggregateQuery
  ): Promise<Result<LegacyAggregateResult, ApiError>> => {
    try {
      const needsFundingMap =
        asked.fundingSourceIds !== undefined || asked.exclude?.fundingSourceIds !== undefined;
      const toStoredId = needsFundingMap
        ? (await fundingSourceMap.load()).toStoredId
        : (): number | undefined => undefined;
      const rows = await inTransaction(async (trx) => {
        await STATEMENT_TIMEOUT_SQL.execute(trx);
        const [q = asked] = await servableQueries(trx, [asked]);
        if (summaryCanAnswer(q, toStoredId) && (await summaryIsCurrent(trx, q))) {
          const summary = await rowsOf(trx, legacyAggregateSql(q, toStoredId, 'summary'));
          if (summary.length > 0 && summary.every((row) => row.certain === true)) return summary;
        }
        return rowsOf(trx, legacyAggregateSql(q, toStoredId));
      });
      const capped = rows.length > LEGACY_ANALYTICS_MAX_POINTS;
      const kept = capped ? rows.slice(0, LEGACY_ANALYTICS_MAX_POINTS) : rows;
      return ok({
        rows: kept.map((r) => ({ year: r.year, periodValue: r.period_value, amount: r.amount })),
        capped,
      });
    } catch (error) {
      return err(readFailure(error));
    }
  };

  const reportedPeriods: ReadReportedPeriods = async (series) => {
    try {
      const reported = series.map(() => new Set<string>());
      const rows = await inTransaction(async (trx) => {
        await STATEMENT_TIMEOUT_SQL.execute(trx);
        const queries = await servableQueries(
          trx,
          series.map(({ query }) => query)
        );
        const asked = series.map((one, index) => ({ ...one, query: queries[index] ?? one.query }));
        return rowsOf(trx, reportedPeriodsSql(asked));
      });
      for (const row of rows) reported[row.series]?.add(row.x);
      return ok(reported);
    } catch (error) {
      return err(readFailure(error));
    }
  };

  return { legacyExecutionAggregate, reportedPeriods };
};
