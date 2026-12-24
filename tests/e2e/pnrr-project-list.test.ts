/**
 * PNRR — the project list against a real PostgreSQL: the pages hold the same rows in the same order
 * as the projects read one by one, and the columns are computed for the rows of the page only. The
 * relations are stand-ins with the columns the reader names; every row is invented.
 */
import { Kysely, PostgresDialect } from 'kysely';
import pg from 'pg';
import { afterAll, beforeAll, expect, it as vitestIt } from 'vitest';

import { makePnrrRepo, type PnrrProject, type PnrrRepository } from '@/modules/pnrr/index.js';

import { startDisposablePostgres, teardownDisposablePostgres } from './disposable-postgres.js';

import type { FilterInput, ProdDatabase } from '@/modules/shared/index.js';
import type { StartedPostgreSqlContainer } from '@testcontainers/postgresql';

const RELEASE = 'pnrr-release-v1:pnrr-v2-20261115T090000Z-0a1b2c3d4e5f';
const PROJECTS = 300;

let container: StartedPostgreSqlContainer | undefined;
let pool: pg.Pool | undefined;
let repo: PnrrRepository | undefined;
const statements: { sql: string; parameters: readonly unknown[] }[] = [];

const it = (name: string, test: () => Promise<void>): void => {
  vitestIt(name, async ({ skip }) => {
    if (repo === undefined) {
      if (process.env['TEST_E2E_REQUIRED'] === '1') throw new Error('container runtime required');
      skip();
    }
    await test();
  });
};

const TEXT_COLUMNS =
  `project_key_v1, project_key_version, observation_id, snapshot_id, endpoint_name,
  item_key, commitment_business_id, contract_number, contract_title, beneficiary_cui,
  beneficiary_name, beneficiary_type, component_code, measure_raw, submeasure_raw,
  responsible_institution_code, responsible_institution_name, financing_source, commitment_date,
  start_date, end_date, last_funding_date, received_amount_lei, allocated_eur, paid_eur,
  received_eur, prefinancing_eur, suspended_eur, revoked_eur, project_count,
  contract_beneficiary_count, payment_beneficiary_count, national_impact_project_count,
  payment_count, beneficiary_count, total_eur, total_ron, county_name, county_siruta,
  locality_name, impact_raw, timeline_month, timeline_label, status_raw, source_system, source_url,
  release_id, record_kind, commitment_envelope_key_v1`
    .split(',')
    .map((column) => `${column.trim()} text`)
    .join(', ');

const SETUP = `
  create schema pnrr; create schema etl;
  create table pnrr.stored (${TEXT_COLUMNS}, snapshot_date date, total_value numeric,
    eu_value numeric, national_public_value numeric, vat_value numeric, ineligible_value numeric,
    financial_progress numeric, physical_progress numeric, retrieved_at timestamptz);
  insert into pnrr.stored (project_key_v1, project_key_version, observation_id, snapshot_id,
      snapshot_date, endpoint_name, contract_title, beneficiary_name, component_code, status_raw,
      county_siruta, total_value, impact_raw, source_system, source_url, retrieved_at, release_id,
      record_kind, commitment_envelope_key_v1)
    select 'key-' || n, 'project_key_v1', 'obs-' || lpad(((n * 7) % 1000)::text, 4, '0'), 'snapshot',
      date '2026-10-15' - (n % 3), 'projects', 'Proiect ' || n, 'Comuna Exemplu ' || n,
      case when n % 4 = 0 then 'C10' else 'C5' end, 'in_implementare', (n % 5)::text, n * 1.5,
      'local', 'mipe', 'https://example.ro/' || n, timestamptz '2026-10-15 06:00:00+00',
      '${RELEASE}', 'project_progress', 'envelope-' || n
    from generate_series(1, ${String(PROJECTS)}) n;
  insert into pnrr.stored (project_key_v1, observation_id, snapshot_date, endpoint_name, snapshot_id,
      source_system, source_url, retrieved_at, release_id, record_kind)
    values ('other-kind', 'obs-9998', '2026-10-16', 'x', 's', 'mipe', 'u', now(), '${RELEASE}', 'other'),
      ('other-release', 'obs-9999', '2026-10-16', 'x', 's', 'mipe', 'u', now(), 'another', 'project_progress');
  create view pnrr.api_projects_v1 as select * from pnrr.stored;
  create view pnrr.api_release_progress_v1 as select * from pnrr.stored;
  create view pnrr.api_release_project_history_v1 as select * from pnrr.stored;
  create table pnrr.api_commitments (commitment_key text, envelope_candidate_key_v1 text,
    aggregation_state text);
  -- Two commitments share the envelope of one project.
  insert into pnrr.api_commitments values ('c-1', 'envelope-1', 'additive'),
    ('c-7a', 'envelope-7', 'additive'), ('c-7b', 'envelope-7', 'additive');
  create table pnrr.project_membership_generations_v1 (generation_id text);
  insert into pnrr.project_membership_generations_v1 values ('run-1');
  create table etl.pnrr_releases (release_id text, source_run_id text, release_kind text,
    release_state text, source_snapshot_at timestamptz, activated_at timestamptz, warnings text[]);
  create table etl.pnrr_release_lanes (release_id text, lane text, capability_state text,
    as_of timestamptz, suspended boolean, warnings text[], lane_epoch text, row_count bigint);
  insert into etl.pnrr_release_lanes values
    ('${RELEASE}', 'mipe_projects', 'served', '2026-10-15', false, '{}', 'mipe:1', 300),
    ('${RELEASE}', 'mipe_indicators', 'served', '2026-10-15', false, '{}', 'mipe:1', 1),
    ('${RELEASE}', 'ords_payments_capture', 'abstained', '2026-10-15', false, '{}',
      'ords-payment-snapshot:1', 0);`;
const activate = `insert into etl.pnrr_releases values ('${RELEASE}', 'run-1',
  'operational_snapshot', 'active', '2026-10-15', '2026-11-15', '{}')`;

beforeAll(async () => {
  container = await startDisposablePostgres('pnrr_project_list');
  if (container === undefined) return;
  pool = new pg.Pool({ connectionString: container.getConnectionUri(), max: 2 });
  await pool.query(SETUP);
  repo = makePnrrRepo(
    new Kysely<ProdDatabase>({
      dialect: new PostgresDialect({ pool }),
      log: ({ level, query }) => {
        if (level === 'query') statements.push({ sql: query.sql, parameters: query.parameters });
      },
    })
  );
}, 120_000);
afterAll(async () => {
  await teardownDisposablePostgres(container, () => pool?.end());
});

const reader = (): PnrrRepository => {
  if (repo === undefined) throw new Error('no repository');
  return repo;
};

/** The whole list, page by page. */
const walk = async (filter: FilterInput, first: number): Promise<PnrrProject[]> => {
  const out: PnrrProject[] = [];
  let after: string | undefined;
  for (let pages = 0; pages < 400; pages += 1) {
    const page = (
      await reader().listProjects(filter, { first, ...(after !== undefined && { after }) })
    )._unsafeUnwrap();
    expect(page.items.length).toBeLessThanOrEqual(first);
    out.push(...page.items);
    if (page.next === null) return out;
    after = page.next;
  }
  throw new Error('the list has no end');
};

/** The keys of the stored projects in the order of the list. */
const storedKeys = async (where: string): Promise<string[]> =>
  (
    await pool!.query<{ key: string }>(
      `select project_key_v1 as key from pnrr.stored where record_kind = 'project_progress' and ${where}
       order by snapshot_date desc, observation_id desc`
    )
  ).rows.map(({ key }) => key);

/** A node of a plan as PostgreSQL writes it in JSON, by its own keys. */
type PlanNode = Readonly<Record<string, unknown>>;
const nodesOf = (node: PlanNode): readonly PlanNode[] => [
  node,
  ...((node['Plans'] ?? []) as readonly PlanNode[]).flatMap(nodesOf),
];

/** The rows for which the last list statement computed a column from the row's JSON. */
const computedRows = async (): Promise<number> => {
  const list = statements.filter(({ sql }) => sql.includes("->> 'project_key_v1'")).at(-1);
  if (list === undefined) throw new Error('no list statement');
  const { rows } = await pool!.query<Record<string, readonly { readonly Plan: PlanNode }[]>>(
    `explain (analyze, verbose, format json) ${list.sql}`,
    [...list.parameters]
  );
  const computing = nodesOf(rows[0]?.['QUERY PLAN']?.[0]?.Plan ?? {}).filter((node) =>
    ((node['Output'] ?? []) as readonly string[]).some((one) => one.includes('to_jsonb('))
  );
  expect(computing.length).toBeGreaterThan(0);
  return Math.max(...computing.map((node) => Number(node['Actual Rows'])));
};

it('gives each project of the older readers once, but a shared envelope twice, as the join does', async () => {
  const expected = (await storedKeys('true')).flatMap((key) =>
    key === 'key-7' ? [key, key] : [key]
  );
  // A page as large as the list: the envelope of project 7 has two commitments.
  const all = (await reader().listProjects({}, { first: 100 }))._unsafeUnwrap().items;
  expect(all.map(({ projectKey }) => projectKey)).toEqual(expected.slice(0, 100));
  expect(await computedRows()).toBeLessThanOrEqual(102);
});

it('gives every project of a scoped release once, in order, whatever the page size', async () => {
  await pool!.query(activate);
  const expected = await storedKeys(`release_id = '${RELEASE}'`);
  expect(expected).toHaveLength(PROJECTS);
  for (const first of [7, 100]) {
    const listed = await walk({}, first);
    expect(listed.map(({ projectKey }) => projectKey)).toEqual(expected);
  }
  const c10 = await walk({ componentCode: { eq: 'C10' } }, 20);
  expect(c10.map(({ projectKey }) => projectKey)).toEqual(
    await storedKeys(`release_id = '${RELEASE}' and component_code = 'C10'`)
  );
});

it('gives in the list what it gives of a project alone', async () => {
  const [first, second] = (await reader().listProjects({}, { first: 2 }))._unsafeUnwrap().items;
  for (const listed of [first!, second!]) {
    expect(listed.contractTitle).toMatch(/^Proiect \d+$/u);
    expect((await reader().getProject(listed.projectKey))._unsafeUnwrap()).toEqual(listed);
  }
});

it('computes the columns for the rows of the page only', async () => {
  for (const [filter, first] of [
    [{}, 3],
    [{ componentCode: { eq: 'C10' } }, 20],
  ] as const) {
    const page = (await reader().listProjects(filter, { first }))._unsafeUnwrap();
    expect(page.items).toHaveLength(first);
    expect(await computedRows()).toBeLessThanOrEqual(first + 1);
  }
});
