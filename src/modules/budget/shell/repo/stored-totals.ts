/**
 * When the stored execution totals (`budget.mv_execution_reported_{monthly,quarterly,annual}`, refreshed
 * together at the end of a load) may answer for the budget lines: a map of years, a chart of many
 * institutions.
 */
import { sql, type Kysely } from 'kysely';

import type { ProdDatabase } from '@/modules/shared/index.js';

/** The totals were compared with the lines after the full refresh that began here; it or a later one is needed. */
const COMPARED_REFRESH = '2026-12-14T10:38:10Z';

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
  select coalesce(refresh.began >= ${COMPARED_REFRESH}::timestamptz, false) and not exists (
    select 1 from loads left join etl.load_runs run on run.run_id = loads.build_run_id
    where coalesce(run.finished_at, 'infinity') + interval '10 minutes' > refresh.began
  ) and not exists (
    select 1 from etl.load_runs run
    where run.source_id = 'anaf-extranet'
      and run.target_table in ('budget.execution_line_items', 'budget.execution_line_items:partial')
      and not (run.started_at < ${COMPARED_REFRESH}::timestamptz
        and run.status in ('running', 'abandoned'))
      and coalesce(run.finished_at, 'infinity') + interval '10 minutes' > refresh.began
  ) as current
  from refresh
`;

/** The check on the stored totals failed; the snapshot it ran in is lost with it. */
export class TotalsCheckError extends Error {}

export const totalsAreCurrent = async (
  trx: Kysely<ProdDatabase>,
  years: readonly number[]
): Promise<boolean> => {
  try {
    await sql`set local statement_timeout = 1000`.execute(trx);
    return (await totalsAreCurrentSql(years).execute(trx)).rows[0]?.current === true;
  } catch (cause) {
    throw new TotalsCheckError('The stored budget totals could not be checked', { cause });
  }
};
