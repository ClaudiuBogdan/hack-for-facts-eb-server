/**
 * SYNTHETIC rows for the national budget e2e over the real DDL
 * (`national-catalog-ddl.sql`). Every code, label, source and UUID is invented.
 *
 * The approved groups are chosen to exercise the lane token: per
 * `(budget_year, publication, fund, form, interpretation_id)` group the token
 * counts lines, so the seed has
 * - recognised forms of two editions, one with two interpretations of a form;
 * - an unrecognised (fund, form) group, which the token counts and the
 *   catalog does not serve;
 * - two groups that differ ONLY by fund (same edition, form and
 *   interpretation), which stay two token rows;
 * - uneven slot counts per record (1, 2 or 4 value slots), several sources and
 *   authorities, and credit rows.
 */

interface ApprovedGroup {
  readonly year: number;
  readonly publication: string;
  readonly fund: string;
  readonly form: string;
  readonly interpretation: string;
  readonly firstRecord: number;
  readonly records: number;
}

const LAW_2024 = 'law_2024_as_published_in_monitorul_oficial';
const LAW_2025 = 'law_2025_as_sent_to_monitorul_oficial';
const LAW_2026 = 'law_2026_as_published_in_monitorul_oficial';

export const E2025 = `2025:${LAW_2025}`;

const group = (
  year: number,
  publication: string,
  fund: string,
  form: string,
  interpretation: string,
  records: number,
  firstRecord = 0
): ApprovedGroup => ({ year, publication, fund, form, interpretation, firstRecord, records });

export const APPROVED_GROUPS: readonly ApprovedGroup[] = [
  group(2025, LAW_2025, 'state_budget', 'state_budget_synthesis', 'e2e:2025-sbs', 40),
  group(2025, LAW_2025, 'state_budget', 'state_budget_authority_detail', 'e2e:2025-sbad', 120),
  group(2025, LAW_2025, 'health_insurance', 'health_insurance_synthesis', 'e2e:2025-his', 15),
  group(2026, LAW_2026, 'state_budget', 'state_budget_synthesis', 'e2e:2026-sbs-a', 30),
  group(2026, LAW_2026, 'state_budget', 'state_budget_synthesis', 'e2e:2026-sbs-b', 31),
  // Outside the reviewed (fund, form) vocabulary: counted by the token only.
  group(2025, LAW_2025, 'local_budgets', 'local_budget_synthesis', 'e2e:2025-local', 9),
  // The same edition, form and interpretation under two funds: two token rows.
  group(
    2024,
    LAW_2024,
    'unemployment_insurance',
    'unemployment_insurance_synthesis',
    'e2e:2024-uis',
    20
  ),
  group(
    2024,
    LAW_2024,
    'state_social_insurance',
    'unemployment_insurance_synthesis',
    'e2e:2024-uis',
    7,
    20
  ),
];

/** A later load of a new interpretation: it moves the approved token. */
export const APPROVED_REPUBLISH: readonly ApprovedGroup[] = [
  group(
    2025,
    LAW_2025,
    'unemployment_insurance',
    'unemployment_insurance_synthesis',
    'e2e:2025-uis',
    5
  ),
];

const literal = (value: string): string => `'${value.replaceAll("'", "''")}'`;

/** One INSERT for the groups' lines: record r carries 4, 1 or 2 value slots (r mod 3). */
export const approvedLinesSql = (groups: readonly ApprovedGroup[]): string => `
insert into budget.approved_budget_lines (interpretation_id, record_index, field, budget_year,
  publication, fund, form, annex, authority_code, authority_name, report_title, capitol, subcapitol,
  paragraf, grupa, titlu, articol, alineat, label, row_role, credit_type, context_record_index,
  context_label, measure, measure_year, token, amount, unit, source_file_id, content_sha256,
  object_key, object_version_id, run_id)
select g.interpretation, r, case when k = 0 then 'PROGRAM_' || g.y else 'ESTIMARI' || (g.y + k) end,
  g.y, g.publication, g.fund, g.form, 'A' || (r % 3),
  case when g.form = 'state_budget_authority_detail' then (array['01','02','999'])[r % 3 + 1] else '00' end,
  'Synthetic authority ' || case when g.form = 'state_budget_authority_detail' then (r % 3)::text else 'x' end,
  'Synthetic report', lpad((r % 90)::text, 2, '0') || '.01', lpad((r % 7)::text, 2, '0'),
  lpad((r % 5)::text, 2, '0'),
  case when r % 2 = 0 then '10' end, case when r % 2 = 1 then '20' end,
  lpad((r % 4)::text, 2, '0'), '00', 'Synthetic line ' || r,
  case when g.form = 'state_budget_authority_detail' and r % 4 = 0 then 'credit' else 'descriptor' end,
  case when g.form = 'state_budget_authority_detail' and r % 4 = 0
    then (case when r % 8 = 0 then 'commitment_credits' else 'budget_credits' end) end,
  case when g.form = 'state_budget_authority_detail' and r % 4 = 0 then r + 1000 end,
  case when g.form = 'state_budget_authority_detail' and r % 4 = 0 then 'Synthetic context' end,
  case when k = 0 then 'approved' else 'forecast' end, g.y + k,
  'tok-' || r || '-' || k, (r * 100 + k)::numeric / 10, 'thousand_lei',
  'e2e-source:' || g.interpretation || case when g.form = 'state_budget_authority_detail' then ':' || (r % 2) else '' end,
  md5(g.interpretation) || md5(g.interpretation || (r % 2)::text),
  'synthetic/' || g.interpretation, 'v1', null
from (values ${groups
  .map(
    (g) =>
      `(${String(g.year)}, ${literal(g.publication)}, ${literal(g.fund)}, ${literal(g.form)}, ${literal(g.interpretation)}, ${String(g.firstRecord)}, ${String(g.records)})`
  )
  .join(',\n  ')}) as g(y, publication, fund, form, interpretation, first_record, records)
cross join lateral generate_series(g.first_record, g.first_record + g.records - 1) r
cross join lateral generate_series(0, case r % 3 when 0 then 3 when 1 then 0 else 1 end) k;
`;

const uuid = (n: number): string => `7e2e0000-0000-4000-8000-${String(n).padStart(12, '0')}`;

/** Six selected months (2025-01..06); 2025-03 already has a superseded selection. */
export const SELECTIONS_SQL = `
insert into budget.execution_release_selections (selection_id, period_end, release_id, seal_sha256,
  previous_selection_id, load_run_id, reason, gate_artifact)
values
  ('${uuid(1)}', '2025-01-31', '${uuid(101)}', 'seal-1', null, 1, 'initial', '{}'),
  ('${uuid(2)}', '2025-02-28', '${uuid(102)}', 'seal-2', null, 2, 'initial', '{}'),
  ('${uuid(3)}', '2025-03-31', '${uuid(103)}', 'seal-3', null, 3, 'initial', '{}'),
  ('${uuid(4)}', '2025-03-31', '${uuid(104)}', 'seal-4', '${uuid(3)}', 4, 'revision', '{}'),
  ('${uuid(5)}', '2025-04-30', '${uuid(105)}', 'seal-5', null, 5, 'initial', '{}'),
  ('${uuid(6)}', '2025-05-31', '${uuid(106)}', 'seal-6', null, 6, 'initial', '{}'),
  ('${uuid(7)}', '2025-06-30', '${uuid(107)}', 'seal-7', null, 7, 'initial', '{}');
`;

/** A bulletin revision of 2025-06: it moves the execution token. */
export const SELECTION_REPUBLISH_SQL = `
insert into budget.execution_release_selections (selection_id, period_end, release_id, seal_sha256,
  previous_selection_id, load_run_id, reason, gate_artifact)
values ('${uuid(8)}', '2025-06-30', '${uuid(108)}', 'seal-8', '${uuid(7)}', 8, 'revision', '{}');
`;
