import { readFileSync } from 'node:fs';
import path from 'node:path';

import { Kysely, PostgresDialect } from 'kysely';
import pg from 'pg';
import { afterAll, beforeAll, expect, it as vitestIt } from 'vitest';

import { makeParliamentRepo } from '@/modules/parliament/shell/repo/parliament-repo.js';

import { startDisposablePostgres, teardownDisposablePostgres } from './disposable-postgres.js';

import type { ParliamentRepo } from '@/modules/parliament/core/ports.js';
import type { FilterInput, ProdDatabase } from '@/modules/shared/index.js';
import type { StartedPostgreSqlContainer } from '@testcontainers/postgresql';

let container: StartedPostgreSqlContainer | undefined;
let pool: pg.Pool | undefined;
let db: Kysely<ProdDatabase> | undefined;

const it = (name: string, test: () => Promise<void>): void => {
  vitestIt(name, async ({ skip }) => {
    if (db === undefined) {
      if (process.env['TEST_E2E_REQUIRED'] === '1') throw new Error('container runtime required');
      skip();
    }
    await test();
  });
};

type Class = 'public' | 'restricted';
/** key, law number, law year, stage, date, basis, canonical, class of the bill, class of its stage. */
const BILLS: readonly (readonly [
  string,
  string | null,
  number | null,
  string,
  string | null,
  string | null,
  boolean,
  Class,
  Class,
])[] = [
  // One law on two bills, with two dates.
  ['t:1', '10', 2025, 'enacted', '2025-06-10', 'decree_event', true, 'public', 'public'],
  ['t:2', '10', 2025, 'enacted', '2025-06-12', 'twin_decree_event', true, 'public', 'public'],
  ['t:3', '11', 2025, 'enacted', null, 'no_decree', true, 'public', 'public'],
  // One law on two bills, one of them without a date.
  ['t:4', '12', 2025, 'enacted', null, 'undated_decree', true, 'public', 'public'],
  ['t:5', '12', 2025, 'enacted', '2025-07-01', 'decree_event', true, 'public', 'public'],
  // Numbered in the year after its date.
  ['t:6', '1', 2026, 'enacted', '2025-12-30', 'decree_event', true, 'public', 'public'],
  ['t:7', '2', 2026, 'enacted', null, 'no_decree', true, 'public', 'public'],
  // Placed between its dated neighbours, by number and not as text: 9 comes before 10 and 80.
  ['t:n9', '9', 2024, 'enacted', '2024-02-01', 'decree_event', true, 'public', 'public'],
  ['t:n10', '10', 2024, 'enacted', null, 'no_decree', true, 'public', 'public'],
  ['t:n11', '11', 2024, 'enacted', null, 'no_decree', true, 'public', 'public'],
  ['t:n80', '80', 2024, 'enacted', '2024-05-01', 'decree_event', true, 'public', 'public'],
  ['t:n81', '81', 2024, 'enacted', null, 'no_decree', true, 'public', 'public'],
  // Without a number: a dated one is nobody's neighbour, an undated one can lie anywhere in its year.
  ['t:u1', null, 2024, 'enacted', '2024-02-10', 'decree_event', true, 'public', 'public'],
  ['t:u2', null, 2022, 'enacted', null, 'no_decree', true, 'public', 'public'],
  // Neighbours with swapped dates, and a neighbour with two dates.
  ['t:s5', '5', 2021, 'enacted', '2021-03-10', 'decree_event', true, 'public', 'public'],
  ['t:s6', '6', 2021, 'enacted', null, 'no_decree', true, 'public', 'public'],
  ['t:s7', '7', 2021, 'enacted', '2021-02-20', 'decree_event', true, 'public', 'public'],
  ['t:d11', '11', 2020, 'enacted', null, 'no_decree', true, 'public', 'public'],
  ['t:d12', '12', 2020, 'enacted', '2020-07-01', 'decree_event', true, 'public', 'public'],
  ['t:d13', '12', 2020, 'enacted', '2020-07-08', 'decree_event', true, 'public', 'public'],
  ['t:8', null, null, 'enacted', '2025-08-01', 'decree_event', true, 'public', 'public'],
  ['t:9', null, null, 'rejected', null, null, true, 'public', 'public'],
  // Never listed or counted.
  ['t:x1', '90', 2025, 'enacted', '2025-06-10', 'decree_event', false, 'public', 'public'],
  ['t:x2', '91', 2025, 'enacted', '2025-06-10', 'decree_event', true, 'restricted', 'public'],
  ['t:x3', '92', 2025, 'enacted', '2025-06-10', 'decree_event', true, 'public', 'restricted'],
];

beforeAll(async () => {
  container = await startDisposablePostgres('parliament_promulgation');
  if (container === undefined) return;
  pool = new pg.Pool({ connectionString: container.getConnectionUri(), max: 2 });
  await pool.query('create schema parliament');
  await pool.query(
    readFileSync(path.resolve(__dirname, '../fixtures/parliament/parliament-lists-ddl.sql'), 'utf8')
  );
  for (const [key, number, year, status, , , canonical, billClass, stageClass] of BILLS) {
    await pool.query(
      `insert into parliament.bills
         (bill_key, title, final_law_number, final_law_year, is_canonical, privacy_class,
          canonical_bill_key, dup_group_id)
       values ($1, 'Test', $2, $3, $4, $5, $6, $7)`,
      [key, number, year, canonical, billClass, canonical ? null : 't:1', canonical ? null : 1]
    );
    await pool.query(
      `insert into parliament.bill_lifecycle_current
         (bill_key, lifecycle_phase, lifecycle_status, classification_method, classification_version,
          review_required, source_url, privacy_class)
       values ($1, 'terminal', $2, 'fixture', 'v1', false, 'https://example.invalid/b', $3)`,
      [key, status, stageClass]
    );
  }
  db = new Kysely<ProdDatabase>({ dialect: new PostgresDialect({ pool }) });
}, 120_000);

afterAll(async () => teardownDisposablePostgres(container, () => db?.destroy()));

const list = (repo: ParliamentRepo, filter: FilterInput) =>
  repo.listBills(filter, 'title_asc', { page: 1, pageSize: 50 });
const YEAR = { promulgatedAt: { gte: '2025-01-01', lte: '2025-12-31' } };

/** A bill still reads, and every question about dates is refused: none is answered with nothing. */
const expectNoDates = async (): Promise<void> => {
  const repo = makeParliamentRepo(db!);
  expect((await list(repo, {}))._unsafeUnwrap().rows[0]).toMatchObject({
    promulgatedAt: null,
    promulgatedAtBasis: null,
  });
  for (const result of [
    await list(repo, YEAR),
    await repo.billStatusCounts(YEAR),
    await repo.billActivity(2025, YEAR),
    await repo.promulgatedLaws('2025-01-01', '2025-12-31'),
  ]) {
    expect(result._unsafeUnwrapErr()).toMatchObject({
      type: 'ServiceUnavailable',
      reason: 'no_data',
    });
  }
};

// The three states a database goes through, in order.
it('serves bills on a database without the columns', expectNoDates);

it('does the same while the columns are empty', async () => {
  await pool!.query(`
    alter table parliament.bill_lifecycle_current
      add column promulgated_on date, add column promulgated_on_basis text`);
  await expectNoDates();
});

it('serves, filters and counts the dates once they are loaded', async () => {
  for (const [key, , , , date, basis] of BILLS) {
    await pool!.query(
      `update parliament.bill_lifecycle_current
          set promulgated_on = $2, promulgated_on_basis = $3 where bill_key = $1`,
      [key, date, basis]
    );
  }
  const repo = makeParliamentRepo(db!);
  const all = new Map(
    (await list(repo, {}))
      ._unsafeUnwrap()
      .rows.map((b) => [b.billKey, [b.promulgatedAt, b.promulgatedAtBasis]])
  );
  expect(all.get('t:1')).toEqual(['2025-06-10', 'decree_event']);
  expect(all.get('t:3')).toEqual([null, 'no_decree']);
  expect(all.get('t:9')).toEqual([null, null]);
  expect(all.get('t:x3')).toEqual([null, null]);

  const keys = async (filter: FilterInput) =>
    (await list(repo, filter))
      ._unsafeUnwrap()
      .rows.map((b) => b.billKey)
      .sort();
  expect(await keys({ promulgatedAt: { gte: '2025-06-10', lte: '2025-06-12' } })).toEqual([
    't:1',
    't:2',
  ]);
  expect(
    await keys({ promulgatedAt: { between: { from: '2025-06-11', to: '2025-07-01' } } })
  ).toEqual(['t:2', 't:5']);
  expect(await keys(YEAR)).toEqual(['t:1', 't:2', 't:5', 't:6', 't:8']);
  expect((await repo.billStatusCounts(YEAR))._unsafeUnwrap()).toMatchObject({
    promulgated: 5,
    total: 5,
  });

  const laws = async (from: string, to: string) =>
    (await repo.promulgatedLaws(from, to))._unsafeUnwrap();
  // 10/2025 once, 12/2025, 1/2026 and the law without a number; 11/2025 has no date.
  expect(await laws('2025-01-01', '2025-12-31')).toEqual({ laws: 4, withoutDate: 1 });
  // Bounds included; a second year brings its own law without a date.
  expect(await laws('2025-06-12', '2026-01-31')).toEqual({ laws: 4, withoutDate: 2 });
  // 11/2025 lies between 10 June and 1 July.
  expect(await laws('2025-06-11', '2025-06-11')).toEqual({ laws: 0, withoutDate: 1 });
  expect(await laws('2025-01-01', '2025-06-09')).toEqual({ laws: 0, withoutDate: 0 });
  expect(await laws('2025-07-02', '2025-07-31')).toEqual({ laws: 0, withoutDate: 0 });
  // 10 and 11 of 2024 lie between 1 February and 1 May; 81 lies after 1 May, without a later one.
  expect(await laws('2024-01-01', '2024-01-31')).toEqual({ laws: 0, withoutDate: 0 });
  expect(await laws('2024-03-01', '2024-03-31')).toEqual({ laws: 0, withoutDate: 2 });
  expect(await laws('2024-05-02', '2024-12-31')).toEqual({ laws: 0, withoutDate: 1 });
  expect(await laws('2024-02-10', '2024-02-10')).toEqual({ laws: 1, withoutDate: 2 });
  expect(await laws('2023-01-01', '2023-12-31')).toEqual({ laws: 0, withoutDate: 0 });
  expect(await laws('2022-03-01', '2022-03-31')).toEqual({ laws: 0, withoutDate: 1 });
  expect(await laws('2021-02-25', '2021-03-01')).toEqual({ laws: 0, withoutDate: 1 });
  expect(await laws('2021-03-11', '2021-03-31')).toEqual({ laws: 0, withoutDate: 0 });
  expect(await laws('2020-07-02', '2020-07-07')).toEqual({ laws: 0, withoutDate: 1 });
});
