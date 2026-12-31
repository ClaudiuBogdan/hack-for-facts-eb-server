/**
 * PNRR — one project from its several rows. The source lists a project once per measure or funding
 * source, and each row has its own part of the money. A project's amounts are the sums of its rows;
 * any other value is the project's only when all its rows have the same one.
 */
import { sql, type RawBuilder } from 'kysely';

/** Each row has its own part. A sum is null only when no row has a value. */
const SUMMED = [
  'total_value',
  'eu_value',
  'national_public_value',
  'vat_value',
  'ineligible_value',
] as const;

/**
 * The project's value when every row has the same one, else null. The title and the locality are not
 * here: they come from the canonical row. Nor are the beneficiary and the county, which are the same in
 * every row. The name mask reads these five together (`core/served-names.ts`), so none of them may be
 * emptied by this rule.
 */
const SHARED = [
  'contract_number',
  'component_code',
  'measure_raw',
  'submeasure_raw',
  'responsible_institution_code',
  'responsible_institution_name',
  'financing_source',
  'commitment_date',
  'start_date',
  'end_date',
  'last_funding_date',
  'received_amount_lei',
  'allocated_eur',
  'paid_eur',
  'received_eur',
  'prefinancing_eur',
  'suspended_eur',
  'revoked_eur',
  'project_count',
  'contract_beneficiary_count',
  'payment_beneficiary_count',
  'national_impact_project_count',
  'payment_count',
  'beneficiary_count',
  'total_eur',
  'total_ron',
  'financial_progress',
  'physical_progress',
  'impact_raw',
  'timeline_month',
  'timeline_label',
  'status_raw',
] as const;

type CombinedColumn = (typeof SUMMED)[number] | (typeof SHARED)[number];

const COMBINED: readonly CombinedColumn[] = [...SUMMED, ...SHARED];

/** The number of a project's rows and the values over all of them, as text. */
export type CombinedRow = { readonly source_row_count: string } & {
  readonly [C in CombinedColumn as `all_${C}`]: string | null;
};

const column = (name: CombinedColumn) => sql.ref(`p.${name}`);

/**
 * Rows that repeat the money of their project's row without a submeasure: the engagement number and the
 * submeasure of the repeating row. Such a row is left out of the project's values, and stays in its
 * history and in the filters.
 */
export const REPEATED_ROWS = [{ engagement: '3239556054', submeasure: 'a' }] as const;

const isRepeating = sql`(p.commitment_business_id, p.submeasure_raw) in (${sql.join(
  REPEATED_ROWS.map((row) => sql`(${row.engagement}, ${row.submeasure})`)
)})`;
const isRepeated = sql`p.submeasure_raw is null
  and p.commitment_business_id in (${sql.join(REPEATED_ROWS.map((row) => row.engagement))})`;

/**
 * The id of a project's repeating row, over the rows of the project aliased `p`: only while the two
 * totals are within one percent of each other. Once they are not, both rows are added up again.
 */
const repeatingRowId = sql`case
  when abs(max(p.total_value) filter (where ${isRepeating})
      - max(p.total_value) filter (where ${isRepeated}))
    <= max(p.total_value) filter (where ${isRepeated}) / 100
  then max(p.observation_id) filter (where ${isRepeating}) end`;

/** A current project row of a scoped release in the history view aliased `p`, canonical or not. */
export const isCurrentProjectRow = (releaseId: string): RawBuilder<unknown> =>
  sql`p.release_id = ${releaseId} and p.is_current_observation
    and p.record_kind = 'project_progress'`;

/**
 * A page of projects, chosen in one pass over the release's current rows: each project's canonical
 * row (the list's order and cursor) and the ids of the rows to add up. `anyRow` finds a project when one of
 * its rows meets it; `rows` is one that all rows of a project meet or none, asked first.
 */
export const projectPage = (page: {
  readonly releaseId: string;
  readonly rows?: RawBuilder<unknown>;
  readonly anyRow?: RawBuilder<unknown>;
  readonly after?: RawBuilder<unknown>;
  readonly order: RawBuilder<unknown>;
  readonly limit: number;
}): RawBuilder<{ observation_id: string; row_ids: string[] }> => sql`(
  select p.observation_id, p.row_ids from (
    select max(p.observation_id) filter (where p.is_canonical) as observation_id,
      max(p.snapshot_date) filter (where p.is_canonical) as snapshot_date,
      array_remove(array_agg(p.observation_id), ${repeatingRowId}) as row_ids
    from pnrr.api_release_project_history_v1 p
    where ${isCurrentProjectRow(page.releaseId)} and ${page.rows ?? sql`true`}
    group by p.project_key_v1
    having bool_or(p.is_canonical) and bool_or(${page.anyRow ?? sql`true`})
  ) p
  where ${page.after ?? sql`true`}
  order by ${page.order}
  limit ${page.limit})`;

/**
 * The values over the rows of each project of `page`, a relation in scope (see `projectPage`). The ids
 * are asked as a list too, because the view then reads those rows by their key.
 */
export const combinedRows = (
  releaseId: string
): RawBuilder<CombinedRow & { observation_id: string }> => sql`(
  select page.observation_id, count(*)::text as source_row_count,
    ${sql.join([
      ...SUMMED.map((name) => sql`sum(${column(name)})::text as ${sql.ref(`all_${name}`)}`),
      ...SHARED.map(
        (name) => sql`case when count(${column(name)}) = count(*)
          and min(${column(name)}) = max(${column(name)})
          then min(${column(name)})::text end as ${sql.ref(`all_${name}`)}`
      ),
    ])}
  from pnrr.api_release_project_history_v1 p join page on p.observation_id = any(page.row_ids)
  where ${isCurrentProjectRow(releaseId)}
    and p.observation_id = any(array(select unnest(page.row_ids) from page))
  group by page.observation_id)`;

/** The repeating rows of a release (`REPEATED_ROWS`), each with the row whose money it repeats. */
export const repeatingRows = (
  releaseId: string
): RawBuilder<{ observation_id: string | null; repeated_id: string | null }> => sql`
  select ${repeatingRowId} as observation_id,
    max(p.observation_id) filter (where ${isRepeated}) as repeated_id
  from pnrr.api_release_project_history_v1 p
  where ${isCurrentProjectRow(releaseId)}
    and p.commitment_business_id in (${sql.join(REPEATED_ROWS.map((row) => row.engagement))})
  group by p.project_key_v1`;

/** The canonical row of a project with the values over its rows in place of its own. */
export const withAllRows = <R extends CombinedRow>(row: R): R => ({
  ...row,
  ...Object.fromEntries(COMBINED.map((name) => [name, row[`all_${name}`]])),
});
