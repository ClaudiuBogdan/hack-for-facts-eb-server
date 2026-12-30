import type pg from 'pg';

/** The relations the NGO finder reads, with the columns agreed with the data repository. */
const TABLES = `
  create schema core;
  create schema ngo;
  create table core.county_neighbours (
    county_code text not null, neighbour_code text not null, primary key (county_code, neighbour_code));
  create table ngo.rnong_public_snapshots (
    source_snapshot_id text primary key, source_declared_snapshot_date date,
    loaded_at timestamptz not null, captured_at timestamptz not null, refresh_overdue boolean not null,
    accepted_at timestamptz, row_count integer not null, is_current boolean not null,
    source_url text not null, coverage_basis text not null, national_completeness text not null,
    privacy_class text not null);
  create table ngo.registry_activity (
    organization_key text not null unique, source_snapshot_id text not null,
    sort_number integer not null unique check (sort_number > 0), registry_number text not null, registration_date date,
    entry_count integer not null, organization_name text, normalized_name text,
    name_withheld boolean not null, entity_kind text, source_registry_status text,
    source_reports_public_utility boolean, county text, county_code text, locality text,
    normalized_locality text, conflicts text[] not null, organization_cui text,
    statement_state text not null, income jsonb not null, band_income numeric, income_trend text,
    activity text not null, activity_reason text, signals jsonb not null,
    loaded_years integer[] not null, privacy_class text not null);
  create table ngo.registry_out_of_focus (
    organization_key text primary key, sort_number integer not null, out_of_focus text not null,
    privacy_class text not null);`;

export const SIGNALS = [
  ['registry_status', 'registered', null, '2026-11-02', 'ngo_register', 'https://rnong.just.ro/'],
  ['statement', 'income_above_zero', 2025, null, 'finance_ministry', null],
  ['statement', 'none_served', 2024, null, 'finance_ministry', null],
  ['tax_registration', 'tax_active', null, '2026-11-05', 'tax_office', null],
].map(([kind, value, fiscalYear, asOf, source, sourceUrl]) => ({
  kind,
  value,
  fiscalYear,
  asOf,
  source,
  sourceUrl,
}));

/** A complete row; a test names only what it is about. */
export const COMPLETE_ROW = {
  organization_key: 'org-1',
  source_snapshot_id: 'edition-2',
  sort_number: 1,
  registry_number: '1/A/2001',
  registration_date: '2001-02-03',
  entry_count: 1,
  organization_name: 'ASOCIAȚIA EXEMPLU',
  normalized_name: 'asociatia_exemplu',
  name_withheld: false,
  entity_kind: 'association',
  source_registry_status: 'Inregistrat',
  source_reports_public_utility: false,
  county: 'CLUJ',
  county_code: 'CJ',
  locality: 'Cluj-Napoca',
  normalized_locality: 'cluj_napoca',
  conflicts: [] as string[],
  organization_cui: '1000001',
  statement_state: 'filed',
  income: [
    {
      fiscalYear: 2025,
      amount: '90071992547409931',
      suspected: false,
      sourceUrl: null,
      sourceRowNumber: 12,
    },
  ] as unknown[],
  band_income: '90071992547409931' as string | null,
  income_trend: null as string | null,
  activity: 'active',
  activity_reason: null as string | null,
  signals: SIGNALS as unknown[],
  loaded_years: [2025, 2024, 2023],
  privacy_class: 'public',
};
export type FinderTableRow = { [K in keyof typeof COMPLETE_ROW]: (typeof COMPLETE_ROW)[K] | null };
/** With `out_of_focus`, the row is marked in the second relation. */
type TestRow = Partial<FinderTableRow> & { readonly out_of_focus?: string };

export const createFinderTables = async (pool: pg.Pool): Promise<void> => {
  await pool.query(TABLES);
  await pool.query(`insert into ngo.rnong_public_snapshots
    select e, '2026-11-01', '2026-11-03T08:00:00Z', '2026-11-02T08:00:00Z', false,
      '2026-11-03T09:00:00Z', 5, e = 'edition-3', 'https://rnong.just.ro/registru-ong',
      'provided_artifact', 'unverified', 'public'
    from unnest(array['edition-1','edition-2','edition-3']) e`);
  await pool.query(`insert into core.county_neighbours values
    ('CJ','BH'), ('BH','CJ'), ('CJ','SJ'), ('SJ','CJ')`);
};

/** Replaces the finder's rows; each gets its own key and place in the order. */
export const setFinderRows = async (pool: pg.Pool, rows: readonly TestRow[]): Promise<void> => {
  await pool.query('truncate ngo.registry_activity, ngo.registry_out_of_focus');
  for (const [index, { out_of_focus: mark, ...row }] of rows.entries()) {
    const n = index + 1;
    const full = { ...COMPLETE_ROW, organization_key: `org-${String(n)}`, sort_number: n, ...row };
    const values = Object.entries(full).map(([name, value]) =>
      name === 'income' || name === 'signals' ? JSON.stringify(value) : value
    );
    await pool.query(
      `insert into ngo.registry_activity (${Object.keys(full).join(',')})
       values (${values.map((_, i) => `$${String(i + 1)}`).join(',')})`,
      values
    );
    if (mark !== undefined)
      await pool.query(`insert into ngo.registry_out_of_focus values ($1, $2, $3, 'public')`, [
        full.organization_key,
        full.sort_number,
        mark,
      ]);
  }
};
