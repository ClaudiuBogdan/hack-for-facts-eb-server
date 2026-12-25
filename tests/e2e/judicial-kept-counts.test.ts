/** The case counts: one statement gives groups and totals, and each answer is kept until the next load. */
import { Kysely, PostgresDialect } from 'kysely';
import pg from 'pg';
import { afterAll, beforeAll, beforeEach, expect, it as vitestIt } from 'vitest';

import { makeJudicialCaseRepo } from '@/modules/judicial/shell/repo/cases-repo.js';

import { startDisposablePostgres, teardownDisposablePostgres } from './disposable-postgres.js';

import type { CaseAggregateOptions, JudicialCaseRepo } from '@/modules/judicial/core/ports.js';
import type { ProdDatabase } from '@/modules/shared/index.js';
import type { StartedPostgreSqlContainer } from '@testcontainers/postgresql';

let container: StartedPostgreSqlContainer | undefined;
let pool: pg.Pool | undefined;
let db: Kysely<ProdDatabase> | undefined;
let repo: JudicialCaseRepo;

const it = (name: string, test: () => Promise<void>): void => {
  vitestIt(name, async ({ skip }) => {
    if (db === undefined) {
      if (process.env['TEST_E2E_REQUIRED'] === '1') throw new Error('container runtime required');
      skip();
    }
    await test();
  });
};

beforeAll(async () => {
  container = await startDisposablePostgres('judicial_kept_counts');
  if (container === undefined) return;
  pool = new pg.Pool({ connectionString: container.getConnectionUri(), max: 2 });
  await pool.query(`
    create schema justice;
    create schema etl;
    create table justice.courts (institution_code text primary key, court_level text);
    create table justice.cases (
      case_id bigint generated always as identity primary key, institution_code text,
      category text, category_name text, stage text, source_opened_at timestamptz,
      latest_source_modified_at timestamptz);
    create table etl.load_runs (
      run_id bigint generated always as identity primary key, source_id text not null,
      target_table text not null, status text not null);
    insert into justice.courts values ('C1', 'tribunal'), ('C2', 'judecatorie');`);
  db = new Kysely<ProdDatabase>({ dialect: new PostgresDialect({ pool }) });
}, 120_000);

afterAll(async () => teardownDisposablePostgres(container, () => db?.destroy()));

const load = async (table = 'justice.cases', status = 'succeeded'): Promise<void> => {
  await pool!.query(
    `insert into etl.load_runs (source_id, target_table, status) values ('test', $1, $2)`,
    [table, status]
  );
};
const addCases = async (
  court: string,
  category: string | null,
  n = 1,
  openedOn = '2025-06-01'
): Promise<void> => {
  await pool!.query(
    `insert into justice.cases (institution_code, category, category_name, source_opened_at)
     select $1, $2, $2, $4::timestamptz from generate_series(1, $3::int)`,
    [court, category, n, openedOn]
  );
};

beforeEach(async () => {
  if (pool === undefined) return;
  await pool.query('truncate justice.cases, etl.load_runs restart identity');
  await addCases('C1', 'Civil', 3);
  await addCases('C2', 'Penal', 2);
  await addCases('C9', null);
  await load();
  repo = makeJudicialCaseRepo(db!);
});

const of = async (groupBy: CaseAggregateOptions['groupBy'], year = 2025) =>
  (await repo.aggregate({ groupBy, filter: { year: { eq: year } } }))._unsafeUnwrap();
const total = async () => (await of('courtLevel')).denominator;

it('counts the groups, the total and the share with a name', async () => {
  // C9 is not in the list of courts, and its case has no category.
  expect(await of('courtLevel')).toEqual({
    groups: [
      { key: 'tribunal', label: null, caseCount: 3 },
      { key: 'judecatorie', label: null, caseCount: 2 },
      { key: '(none)', label: null, caseCount: 1 },
    ],
    denominator: 6,
    coverage: 5 / 6,
  });
  expect((await of('category')).groups[0]).toEqual({ key: 'Civil', label: 'Civil', caseCount: 3 });
  expect(await of('court', 2024)).toEqual({ groups: [], denominator: 0, coverage: 0 });
});

it('gives the total of all groups when there are more than it lists', async () => {
  await pool!.query(`insert into justice.cases (institution_code, category, source_opened_at)
    select 'C1', 'K' || n, '2025-06-01' from generate_series(1, 600) n`);
  const counted = await of('category');
  expect(counted.groups).toHaveLength(500);
  expect(counted.denominator).toBe(606);
  expect(counted.coverage).toBe(605 / 606);
});

it('keeps an answer until the next load of cases, each question by itself', async () => {
  const in2024 = async () => (await of('courtLevel', 2024)).denominator;
  expect([await total(), await in2024()]).toEqual([6, 0]);
  await addCases('C1', 'Civil');
  await addCases('C1', 'Civil', 1, '2024-06-01');
  await load('justice.case_hearings');
  await load('justice.cases', 'failed');
  expect([await total(), await in2024()]).toEqual([6, 0]);
  // Another question is counted now, and is no answer to the first.
  expect((await of('court')).denominator).toBe(7);
  await load();
  expect([await total(), await in2024()]).toEqual([7, 1]);
});

it('counts again when the question has a bound in words, whose meaning moves', async () => {
  await pool!.query('update justice.cases set latest_source_modified_at = now()');
  const today = async () =>
    (
      await repo.aggregate({ groupBy: 'court', filter: { modified: { gte: 'today' } } })
    )._unsafeUnwrap().denominator;
  expect(await today()).toBe(6);
  await pool!.query(`update justice.cases set latest_source_modified_at = '2025-06-01'`);
  expect(await today()).toBe(0);
});

it('keeps nothing without a receipt or without the log', async () => {
  await pool!.query('truncate etl.load_runs');
  expect(await total()).toBe(6);
  await addCases('C1', 'Civil');
  expect(await total()).toBe(7);
  await pool!.query('alter table etl.load_runs rename to load_runs_away');
  try {
    await addCases('C1', 'Civil');
    expect(await total()).toBe(8);
  } finally {
    await pool!.query('alter table etl.load_runs_away rename to load_runs');
  }
});
