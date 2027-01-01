/**
 * PNRR — the project list against a real PostgreSQL: the pages hold the same rows in the same order
 * as the projects read one by one, and the columns are computed for the rows of the page only. A
 * project with several rows is one project with the money of all of them. The relations are
 * stand-ins with the columns the reader names; every row is invented.
 */
import { Kysely, PostgresDialect, sql } from 'kysely';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it as vitestIt } from 'vitest';

import { makePnrrRepo, type PnrrProject, type PnrrRepository } from '@/modules/pnrr/index.js';
import { REPEATED_ROWS } from '@/modules/pnrr/shell/repo/project-rows.js';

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
  release_id, release_lane, record_kind, commitment_envelope_key_v1`
    .split(',')
    .map((column) => `${column.trim()} text`)
    .join(', ');

const SETUP = `
  create schema pnrr; create schema etl;
  create table pnrr.components (component_code text, component_name text);
  create schema core;
  create table core.territories (county_siruta_code text, county_name text);
  insert into core.territories values ('0', 'Alba'), ('1', 'Arad'), ('1', 'Arad'), ('2', 'Bihor');
  create table pnrr.stored (${TEXT_COLUMNS}, snapshot_date date, total_value numeric,
    eu_value numeric, national_public_value numeric, vat_value numeric, ineligible_value numeric,
    financial_progress numeric, physical_progress numeric, retrieved_at timestamptz,
    is_current_observation boolean not null default true, is_canonical boolean not null default true);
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
  create view pnrr.api_projects_v1 as select * from pnrr.stored
    where is_current_observation and is_canonical;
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
      `select project_key_v1 as key from pnrr.api_projects_v1
       where record_kind = 'project_progress' and ${where}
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

it('prefers the exact county in legacy payments and scoped MIPE progress', async () => {
  const trx = await new Kysely<ProdDatabase>({ dialect: new PostgresDialect({ pool: pool! }) })
    .startTransaction()
    .execute();
  try {
    const countyRepo = makePnrrRepo(trx);
    const matches = async (term: string, limit: number) =>
      (await countyRepo.resolveDimension('county', term, limit))._unsafeUnwrap();
    await sql`create table pnrr.api_payments (county_siruta text, county_name text)`.execute(trx);
    await sql`insert into pnrr.api_payments values ('243', 'Maramureș'), ('261', 'Mureş')`.execute(
      trx
    );
    await sql`insert into pnrr.stored (county_siruta, county_name, release_id, release_lane, record_kind)
      values ('243','MARAMUREȘ',${RELEASE},'mipe_projects','project_progress'),
             ('261','MUREȘ',${RELEASE},'mipe_projects','project_progress'),
             ('001','MUREȘ','another','mipe_projects','project_progress')`.execute(trx);
    for (const scoped of [false, true]) {
      if (scoped) await sql.raw(activate).execute(trx);
      for (const term of ['Mures', 'Mureș', 'Mureş'])
        expect(await matches(term, 1)).toMatchObject([
          { value: '261', label: scoped ? 'MUREȘ' : 'Mureş' },
        ]);
      expect((await matches('Mures', 2)).map((hit) => hit.value)).toEqual(['261', '243']);
    }
  } finally {
    await trx.rollback().execute();
  }
});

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

/**
 * Projects with several rows, as the source lists them: one row per measure or funding source, each
 * with its own part of the money. 'many-1' also has a row of an earlier date and rows of another
 * release, which are not part of the sums.
 */
const SEVERAL_ROWS = `
  insert into pnrr.stored (project_key_v1, project_key_version, observation_id, snapshot_id,
      snapshot_date, endpoint_name, item_key, commitment_business_id, contract_title,
      beneficiary_cui, component_code, measure_raw, submeasure_raw, financing_source, status_raw,
      county_siruta, locality_name, end_date, total_value, eu_value, national_public_value, vat_value,
      ineligible_value, financial_progress, physical_progress, release_id, is_current_observation,
      is_canonical, source_system, source_url, retrieved_at, record_kind)
    select k, 'project_key_v1', o, 'snapshot', d::date, 'projects', k, 'ang-' || k, title, '9921004',
      component, measure, sub, source, status, '901', case when is_canonical then 'Comuna Exemplu' end, ends, total, eu, national, vat, ineligible,
      financial, physical, release, is_current, is_canonical, 'mipe', 'https://example.ro',
      timestamptz '2026-11-01 06:00:00+00', 'project_progress'
    from (values
      ('many-1', 'many-1a', '2026-11-01', 'Drum', 'C4', 'I3', 'a', 'grant', 'ÎN IMPLEMENTARE', '2026-08-31',
        100.10, 80.05, 0, 19.00, null, 0.5, 0.4, '${RELEASE}', true, false),
      ('many-1', 'many-1b', '2026-11-01', 'Drum', 'C4', 'I5', null, 'loan', 'ÎN IMPLEMENTARE', '2026-08-31',
        200.20, 160.00, 0, 38.00, 5.25, null, 0.9, '${RELEASE}', true, true),
      ('many-1', 'many-1c', '2026-11-01', 'Drum', 'C4', 'I5', 'b', 'loan', 'FINALIZAT', '2026-08-31',
        0.03, 0.02, 0, 0, null, 0.5, 0.4, '${RELEASE}', true, false),
      ('many-1', 'many-1-old', '2026-10-01', 'Drum', 'C4', 'I9', null, 'loan', 'FINALIZAT', '2026-08-31',
        999999, 999999, 0, 0, null, 1, 1, '${RELEASE}', false, false),
      ('many-1', 'many-1-other', '2026-11-01', 'Drum', 'C4', 'I9', null, 'loan', 'FINALIZAT', '2026-08-31',
        888888, 888888, 0, 0, null, 1, 1, 'another', true, false),
      ('many-2', 'many-2a', '2026-11-01', 'Scoala', 'C4', 'I3', null, 'grant', 'ÎN IMPLEMENTARE', '2026-08-31',
        10, 8, null, 2, null, 0.25, 0.5, '${RELEASE}', true, true),
      ('many-2', 'many-2b', '2026-11-01', 'Scoala', 'C4', 'I3', null, 'grant', 'ÎN IMPLEMENTARE', '2026-08-31',
        10, 8, null, 2, null, 0.25, 0.5, '${RELEASE}', true, false),
      ('single', 'single-1', '2026-11-01', 'Pod', 'C4', 'I3', null, 'grant', 'FINALIZAT', '2026-09-30',
        7, 6, 0, 1, 0, 1, 1, '${RELEASE}', true, true)
    ) v(k, o, d, title, component, measure, sub, source, status, ends, total, eu, national, vat,
      ineligible, financial, physical, release, is_current, is_canonical)`;

const SEVERAL = { beneficiaryCui: { eq: '9921004' } } as const;
const keysOf = async (filter: FilterInput): Promise<string[]> =>
  (await walk({ ...SEVERAL, ...filter }, 2)).map(({ projectKey }) => projectKey);

it('gives a project with several rows once, with the money of all its rows', async () => {
  await pool!.query(SEVERAL_ROWS);
  const listed = await walk(SEVERAL, 2);
  expect(listed.map(({ projectKey }) => projectKey)).toEqual(['single', 'many-2', 'many-1']);
  const [single, two, three] = listed;
  expect(three).toMatchObject({
    sourceObservationId: 'many-1b',
    sourceRowCount: 3,
    totalValueRon: '300.33',
    euContributionRon: '240.07',
    nationalPublicValueRon: '0',
    vatRon: '57.00',
    ineligibleValueRon: '5.25',
  });
  // Two equal rows are two parts, and no value in any row stays no value.
  expect(two).toMatchObject({
    sourceRowCount: 2,
    totalValueRon: '20',
    vatRon: '4',
    nationalPublicValueRon: null,
    ineligibleValueRon: null,
  });
  expect(single).toMatchObject({ sourceRowCount: 1, totalValueRon: '7', ineligibleValueRon: '0' });
  for (const project of listed) {
    const alone = await reader().getProject(project.projectKey);
    expect(alone._unsafeUnwrap()).toEqual(project);
    const byEngagement = await reader().getProject(`mipe-engagement:ang-${project.projectKey}`);
    expect(byEngagement._unsafeUnwrap()).toEqual(project);
  }
});

it('gives any other value only when all rows of the project agree on it', async () => {
  const [single, two, three] = await walk(SEVERAL, 10);
  expect(three).toMatchObject({
    // The canonical row's, whatever the other rows say: the name mask reads both.
    contractTitle: 'Drum',
    localityName: 'Comuna Exemplu',
    componentCode: 'C4',
    endDate: '2026-08-31',
    countySiruta: '901',
    measureCode: null,
    // One row with a value and one without do not agree.
    submeasureCode: null,
    financingSource: null,
    status: null,
    financialProgressRatio: null,
    physicalProgressRatio: null,
  });
  expect(two).toMatchObject({
    measureCode: 'I3',
    financingSource: 'grant',
    status: 'ÎN IMPLEMENTARE',
    financialProgressRatio: 0.25,
    physicalProgressRatio: 0.5,
  });
  expect(single).toMatchObject({
    measureCode: 'I3',
    status: 'FINALIZAT',
    physicalProgressRatio: 1,
  });
});

it('finds a project by any of its rows, when one row matches the whole filter', async () => {
  expect(await keysOf({ measureCode: { eq: 'I3' } })).toEqual(['single', 'many-2', 'many-1']);
  expect(await keysOf({ measureCode: { eq: 'I5' } })).toEqual(['many-1']);
  expect(await keysOf({ status: { eq: 'FINALIZAT' } })).toEqual(['single', 'many-1']);
  // Its finished row is of I5, not of I3.
  expect(await keysOf({ measureCode: { eq: 'I3' }, status: { eq: 'FINALIZAT' } })).toEqual([
    'single',
  ]);
  // Only a row of an earlier date and a row of another release have I9.
  expect(await keysOf({ measureCode: { eq: 'I9' } })).toEqual([]);
  // The filter chooses the project, not the rows that are added up.
  const [found] = await walk({ ...SEVERAL, measureCode: { eq: 'I5' } }, 1);
  expect(found?.totalValueRon).toBe('300.33');
});

it('counts projects, each under every value that one of its rows has', async () => {
  const facets = (await reader().getProjectFacets(SEVERAL))._unsafeUnwrap();
  const counts = (values: readonly { value: string; count: number }[]) =>
    values.map(({ value, count }) => [value, count]);
  expect(facets.totalCount).toBe(3);
  expect(counts(facets.components)).toEqual([['C4', 3]]);
  expect(counts(facets.measures)).toEqual([
    ['I3', 3],
    ['I5', 1],
  ]);
  expect(counts(facets.statuses)).toEqual([
    ['FINALIZAT', 2],
    ['ÎN IMPLEMENTARE', 2],
  ]);
  for (const { value, count } of facets.measures) {
    expect(await keysOf({ measureCode: { eq: value } })).toHaveLength(count);
  }
  const all = (await reader().getProjectFacets({}))._unsafeUnwrap();
  expect(all.totalCount).toBe((await walk({}, 100)).length);
});

it('keeps every row of a project in its history', async () => {
  const history = (await reader().getProjectHistory('many-1'))._unsafeUnwrap();
  expect(
    history.map((row) => [
      row.sourceObservationId,
      row.sourceRowCount,
      row.totalValueRon,
      row.measureCode,
      row.physicalProgressRatio,
    ])
  ).toEqual([
    ['many-1-old', 1, '999999', 'I9', 1],
    ['many-1a', 1, '100.10', 'I3', 0.4],
    ['many-1b', 1, '200.20', 'I5', 0.9],
    ['many-1c', 1, '0.03', 'I5', 0.4],
  ]);
});

it('counts among the matching rows only, like the list with that value added', async () => {
  const filter = { ...SEVERAL, measureCode: { eq: 'I3' } } as const;
  const { statuses } = (await reader().getProjectFacets(filter))._unsafeUnwrap();
  // The finished row of 'many-1' is of I5.
  expect(statuses.map(({ value, count }) => [value, count])).toEqual([
    ['ÎN IMPLEMENTARE', 2],
    ['FINALIZAT', 1],
  ]);
  for (const { value, count } of statuses) {
    expect(await walk({ ...filter, status: { eq: value } }, 5)).toHaveLength(count);
  }
});

describe('a row that repeats the money of another row of its project', () => {
  const REPEATED = { beneficiaryCui: { eq: '9921005' } } as const;
  const [{ engagement, submeasure }] = REPEATED_ROWS;
  const project = async () => (await walk(REPEATED, 5))[0];
  const marks = async () => {
    const read = (await reader().getDashboardSnapshot())._unsafeUnwrap();
    if (read.kind !== 'snapshot') throw new Error('no snapshot');
    return read.snapshot.observations
      .filter((row) => row.beneficiaryCui === '9921005')
      .map((row) => [row.sourceObservationId, row.repeatsObservationId ?? null]);
  };

  it('is left out of the values, stays in the history and is marked in the snapshot', async () => {
    await pool!.query(
      `insert into pnrr.stored (project_key_v1, project_key_version, observation_id, snapshot_id,
         snapshot_date, endpoint_name, contract_title, commitment_business_id, beneficiary_cui,
         component_code, measure_raw, submeasure_raw, status_raw, total_value, eu_value,
         physical_progress, release_id, is_canonical, source_system, source_url, retrieved_at,
         record_kind)
       select 'twice', 'project_key_v1', o, 'snapshot', date '2026-11-01', 'projects', 'Autostrada', $1,
         '9921005', 'C4', 'I3', sub, status, total, eu, physical, '${RELEASE}', is_canonical, 'mipe',
         'https://example.ro', timestamptz '2026-11-01 06:00:00+00', 'project_progress'
       from (values ('twice-old', $2::text, 'ÎN IMPLEMENTARE', 700, 200, 0.1, true),
         ('twice-new', null, 'FINALIZAT', 700.5, 500, 0.9, false))
         v(o, sub, status, total, eu, physical, is_canonical)`,
      [engagement, submeasure]
    );
    await pool!.query(`update etl.pnrr_release_lanes set as_of = '2026-11-01'`);
    expect(await project()).toMatchObject({
      sourceObservationId: 'twice-old',
      sourceRowCount: 1,
      totalValueRon: '700.5',
      euContributionRon: '500',
      submeasureCode: null,
      status: 'FINALIZAT',
      physicalProgressRatio: 0.9,
    });
    expect((await reader().getProject('twice'))._unsafeUnwrap()).toEqual(await project());
    expect((await reader().getProjectHistory('twice'))._unsafeUnwrap()).toHaveLength(2);
    // It still finds its project, which keeps its values, and the counts agree with the list.
    const byItsStatus = { ...REPEATED, status: { eq: 'ÎN IMPLEMENTARE' } } as const;
    expect(await walk(byItsStatus, 5)).toEqual([await project()]);
    const facets = (await reader().getProjectFacets(byItsStatus))._unsafeUnwrap();
    expect([facets.totalCount, facets.statuses.map(({ count }) => count)]).toEqual([1, [1]]);
    expect(await marks()).toEqual([
      ['twice-new', null],
      ['twice-old', 'twice-new'],
    ]);
  });

  it('counts again once the two totals are more than one percent apart', async () => {
    await pool!.query(
      `update pnrr.stored set total_value = 693.4 where observation_id = 'twice-old'`
    );
    expect(await project()).toMatchObject({ sourceRowCount: 2, totalValueRon: '1393.9' });
    expect(await marks()).toEqual([
      ['twice-new', null],
      ['twice-old', null],
    ]);
  });
});

it('gives the one county that the scope asks for, else every county', async () => {
  await pool!.query(`update pnrr.stored set release_lane = 'mipe_projects'`);
  const counties = async (countySiruta: string | null) =>
    (
      await reader().listPlaces({
        grain: 'place',
        measure: 'amount',
        componentCode: null,
        beneficiaryCui: null,
        countySiruta,
        from: null,
        to: null,
        timeRole: 'snapshot_date',
        geographyRole: 'implementation_county',
        currency: null,
        resolutionPolicyVersion: 'pnrr-resolution-v1',
      })
    )
      ._unsafeUnwrap()
      .map((row) => [row.countyName, row.projectObservationCount]);
  // 300 projects, one in five for each code from 0 to 4.
  expect(await counties(null)).toEqual([
    ['Alba', 60],
    ['Arad', 60],
    ['Bihor', 60],
  ]);
  expect(await counties('1')).toEqual([['Arad', 60]]);
  expect(await counties('99')).toEqual([]);
});
