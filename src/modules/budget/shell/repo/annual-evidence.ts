import { sql, type RawBuilder } from 'kysely';

import type { AnnualEvidence } from '../../core/types.js';

/**
 * One observation per annual result, within the statement that selected it.
 * Never join period rows directly to the monetary summaries.
 * A marker for another creditor cannot date this selection. The summary
 * has one row per creditor, while one creditor may cover several sectors.
 * Inspect unmarked reports too, since an earlier marker may have a successor.
 */
export const annualEvidence = (
  cui: RawBuilder<unknown>,
  year: RawBuilder<unknown>,
  reportLabel: string,
  creditor: string | undefined,
  contributors: RawBuilder<unknown>
): RawBuilder<AnnualEvidence> => sql<AnnualEvidence>`(
  select case
    when count(*) = 0
      then jsonb_build_object('status', 'unknown', 'reason', 'no_matching_periods')
    when min(first_run) <> max(last_run)
      then jsonb_build_object('status', 'unknown', 'reason', 'mixed_source_runs')
    when bool_or(ambiguous)
      then jsonb_build_object('status', 'unknown', 'reason', 'repeated_sector_month')
    when bool_or(markers <> 1)
      then jsonb_build_object('status', 'needs_review', 'reason', 'latest_marker_count')
    when bool_or(endpoint is distinct from last_report)
      then jsonb_build_object('status', 'needs_review', 'reason', 'latest_report_unconfirmed')
    when array_agg(distinct owner_cui order by owner_cui) is distinct from ${contributors}
      then jsonb_build_object('status', 'unknown', 'reason', 'creditor_scope_mismatch')
    when min(endpoint) <> max(endpoint)
      then jsonb_build_object('status', 'different_endpoints',
        'earliestMonth', min(endpoint), 'latestMonth', max(endpoint))
    else jsonb_build_object('status', 'source_only', 'sourceThroughMonth', min(endpoint), 'amountThroughMonth', null)
  end
  from (
    select min(p.build_run_id) as first_run, max(p.build_run_id) as last_run,
      count(distinct p.reporting_month) <> count(*) as ambiguous,
      count(*) filter (where p.is_latest_ytd) as markers,
      min(p.main_creditor_cui) filter (where p.is_latest_ytd) as owner_cui,
      max(p.reporting_month) filter (where p.is_latest_ytd and p.financially_admitted
        and p.is_latest_present) as endpoint,
      max(p.reporting_month) as last_report
    from budget.scope_periods p
    where p.stream = 'execution' and p.entity_cui = ${cui}
      and p.reporting_year = ${year} and p.report_type = ${reportLabel}
      ${creditor === undefined ? sql`` : sql`and p.main_creditor_cui = ${creditor}`}
    group by p.budget_sector_id
  ) as sectors
)`;
