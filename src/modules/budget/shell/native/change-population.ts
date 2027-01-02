import { sql } from 'kysely';
import { err, ok, type Result } from 'neverthrow';

import {
  databaseError,
  type AnnualPopulationCell,
  type AnnualPopulationSnapshot,
  type ApiError,
} from '@/modules/shared/index.js';

import { EXECUTION_REPORT_TYPE_LABELS } from '../../core/constants.js';

import type { AppliedPopulation, BudgetSeriesPoint, TimeseriesQuery } from '../../core/types.js';

// An explicit projection prevents publication locators, source hashes and
// internal release information from entering the tool result.
function observation(cell: AnnualPopulationCell): AppliedPopulation | null {
  const { metadata: m, year, population } = cell;
  if (m == null || typeof population !== 'string' || !/^[1-9][0-9]{0,8}$/u.test(population))
    return null;
  const {
    sourceYearMin,
    sourceYearMax,
    calculation,
    carriedCount,
    provisionalCount,
    constituentCount,
  } = m;
  const someCarried = sourceYearMin < year;
  const allCarried = sourceYearMax < year;
  if (
    ![sourceYearMin, sourceYearMax, carriedCount, provisionalCount, constituentCount].every(
      Number.isSafeInteger
    ) ||
    sourceYearMin < 1 ||
    sourceYearMax > year ||
    sourceYearMin > sourceYearMax ||
    m.maxCarryAge !== year - sourceYearMin ||
    constituentCount < 1 ||
    carriedCount < 0 ||
    carriedCount > constituentCount ||
    provisionalCount < 0 ||
    provisionalCount > constituentCount ||
    !['SOURCE', 'TERRITORY_SUM'].includes(calculation) ||
    (calculation === 'SOURCE' && constituentCount !== 1) ||
    (sourceYearMin !== sourceYearMax && constituentCount < 2) ||
    someCarried !== (carriedCount !== 0) ||
    allCarried !== (carriedCount === constituentCount)
  )
    return null;
  return {
    persons: population,
    sourceYearMin,
    sourceYearMax,
    calculation,
    carriedCount,
    provisionalCount,
  };
}

// Same shape as the core money input, so the numeric casts below cannot fail.
const money = /^-?[0-9]{1,17}(?:\.[0-9]{1,2}0*)?$/u;

// With calculation SOURCE, observation() already ties an uncarried value to its own year.
const eligible = ({
  period,
  amount,
  annualEvidence: e,
  appliedPopulation: p,
}: BudgetSeriesPoint): boolean =>
  period.month === null &&
  period.quarter === null &&
  typeof amount === 'string' &&
  money.test(amount) &&
  e?.status === 'unknown' &&
  e.reason === 'no_matching_periods' &&
  p?.calculation === 'SOURCE' &&
  p.carriedCount === 0 &&
  p.provisionalCount === 0;

/** One check for both endpoints. It reconciles reported amounts only and does
 * not certify period coverage. SQL errors propagate to the caller. */
async function monthlyReconciles(
  snapshot: AnnualPopulationSnapshot,
  query: TimeseriesQuery,
  points: readonly BudgetSeriesPoint[],
  from: number,
  to: number
): Promise<boolean> {
  const [a, b, ...others] = points.filter(
    ({ period }) => period.year === from || period.year === to
  );
  if (
    from >= to ||
    a === undefined ||
    b === undefined ||
    others.length !== 0 ||
    query.mainCreditorCui !== undefined ||
    query.includePopulationChange !== true ||
    query.frequency !== 'YEAR' ||
    query.metric !== 'EXPENSE' ||
    query.reportType !== 'EXECUTION_DETAILED' ||
    query.normalization !== 'TOTAL' ||
    (query.currency !== undefined && query.currency !== 'RON') ||
    query.inflationAdjusted === true ||
    a.period.year !== from ||
    b.period.year !== to ||
    !eligible(a) ||
    !eligible(b)
  )
    return false;
  const cui = query.entityCui;
  const label = EXECUTION_REPORT_TYPE_LABELS[query.reportType];
  // The summaries discard sector and report ID. Match every expense report to
  // its header before comparing sums. An income-only month has no expense row.
  const result = await sql<{ reconciled: boolean }>`
    with observed_headers as (
      select reporting_year as year, report_id, reporting_period,
        main_creditor_cui as creditor, budget_sector_id as sector
      from budget.reports
      where entity_cui = ${cui} and report_type = ${label} and reporting_year in (${from}, ${to})
    ), expenses as (
      select reporting_year as year, report_id, reporting_month as month,
        main_creditor_cui as creditor, budget_sector_id as sector,
        sum(monthly_amount) filter (where is_monthly) as movement,
        sum(ytd_amount) filter (where is_yearly) as endpoint
      from budget.execution_line_items
      where entity_cui = ${cui} and report_type = ${label} and reporting_year in (${from}, ${to})
        and account_category = 'ch' and (is_monthly or is_yearly)
      group by reporting_year, report_id, reporting_month, main_creditor_cui, budget_sector_id
    ), monthly as (
      select year, month, main_creditor_cui as creditor, total_expense
      from budget.mv_execution_reported_monthly
      where entity_cui = ${cui} and report_type = ${label} and year in (${from}, ${to})
    ), checked as (
      select year, min(creditor) as creditor, min(sector) as sector, sum(movement) as total
      from observed_headers h
      full join expenses e using (year, report_id, creditor, sector)
      full join monthly m using (year, month, creditor)
      group by year
      -- Exactly one matching header, expense group and summary per month.
      -- Keep unmatched rows visible so a correct subset cannot pass alone.
      having count(*) = 12 and count(distinct month) filter (where month between 1 and 12) = 12
        and count(*) filter (where h.reporting_period = lpad(e.month::text,2,'0')
          and e.movement = m.total_expense) = 12
        and count(distinct creditor) = 1 and min(creditor) ~ '^[0-9]+$'
        and count(distinct sector) = 1
        and count(endpoint) = 1 and max(month) filter (where endpoint is not null) = 12
        and sum(movement) = sum(endpoint)
    ), annual as (
      select year, min(main_creditor_cui) as creditor, min(total_expense) as total
      from budget.mv_execution_reported_annual
      where entity_cui = ${cui} and report_type = ${label} and year in (${from}, ${to})
      group by year having count(*) = 1
    )
    select count(*) = 2 and count(distinct c.creditor) = 1
      and count(distinct c.sector) = 1 as reconciled
    from (values (${from}::int, ${a.amount}::numeric), (${to}::int, ${b.amount}::numeric))
      as expected(year, amount)
    join checked c using (year)
    join annual y using (year, creditor, total)
    where c.total = expected.amount
  `.execute(snapshot.trx);
  return result.rows[0]?.reconciled === true;
}

export async function attachChangePopulation(
  snapshot: AnnualPopulationSnapshot,
  query: TimeseriesQuery,
  rows: readonly BudgetSeriesPoint[]
): Promise<Result<readonly BudgetSeriesPoint[], ApiError>> {
  const { yearFrom: from, yearTo: to } = query;
  if (
    from === undefined ||
    to === undefined ||
    rows[0]?.period.year !== from ||
    rows.at(-1)?.period.year !== to
  )
    return ok(rows);
  try {
    // Amounts have already passed the entity disclosure gate. Select at most
    // one public territorial executive inside the very same read snapshot.
    const anchors = await snapshot.trx
      .selectFrom('core.public_entities as e')
      .innerJoin('core.territories as t', 't.id', 'e.territory_id')
      .select('t.id')
      .where('e.cui', '=', query.entityCui)
      .where('e.is_territorial_executive', '=', true)
      .where('t.privacy_class', '=', 'public')
      .limit(2)
      .execute();
    const id = anchors[0]?.id;
    if (id === undefined || !Number.isSafeInteger(id) || id < 1 || anchors.length !== 1)
      return ok(rows);
    const cells = await snapshot.cells([id], [from, to]);
    if (cells.isErr()) return err(cells.error);
    const attached: readonly BudgetSeriesPoint[] = rows.map((point) => {
      const year = point.period.year;
      if (year !== from && year !== to) return point;
      const matching = cells.value.filter((c) => c.year === year && c.territoryId === id);
      return {
        ...point,
        appliedPopulation:
          matching.length === 1 && matching[0] !== undefined ? observation(matching[0]) : null,
      };
    });
    if (!(await monthlyReconciles(snapshot, query, attached, from, to))) return ok(attached);
    return ok(
      attached.map((point) => {
        const year = point.period.year;
        if (year !== from && year !== to) return point;
        return { ...point, monthlyReconciled: true as const };
      })
    );
  } catch (cause) {
    return err(databaseError('Comparison population unavailable', cause));
  }
}
