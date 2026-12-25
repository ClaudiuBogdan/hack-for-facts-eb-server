import { Kysely, PostgresDialect } from 'kysely';
import pg from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it as vitestIt } from 'vitest';

import { makeParliamentRepo } from '@/modules/parliament/shell/repo/parliament-repo.js';

import { startDisposablePostgres, teardownDisposablePostgres } from './disposable-postgres.js';

import type { ProdDatabase } from '@/modules/shared/index.js';
import type { StartedPostgreSqlContainer } from '@testcontainers/postgresql';

let container: StartedPostgreSqlContainer | undefined;
let owner: pg.Pool | undefined;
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

/** In the order in which a refresh loads them. */
const TABLES = [
  'parliament.parliamentary_groups',
  'parliament.members',
  'parliament.votes',
  'parliament.control_items',
  'parliament.speeches',
  'parliament.sittings',
  'parliament.stenogram_sessions',
  'parliament.bills',
  'parliament.bill_events',
  'parliament.committees',
];
const GRANT = `grant select (run_id, source_id, target_table, status, finished_at)
  on etl.load_runs to test_reader`;

const run = async (statement: string, values: unknown[] = []): Promise<void> => {
  if (owner === undefined) throw new Error('no database');
  await owner.query(statement, values);
};

const load = (
  table: string,
  finishedAt: string | null,
  { status = 'succeeded', source = 'parliament' } = {}
): Promise<void> =>
  run(
    `insert into etl.load_runs (source_id, target_table, started_at, finished_at, rows_loaded, status)
     values ($1, $2, coalesce($3::timestamptz, now()), $3, 0, $4)`,
    [source, table, finishedAt, status]
  );

/** The entry that closes a refresh, whatever the refresh did. */
const close = (finishedAt: string): Promise<void> =>
  load('parliament:gate', finishedAt, { status: 'failed' });

/** Every table in turn, a minute apart, from the full hour on; then the closing entry. */
const refresh = async (day: string, hour: string, tables = TABLES): Promise<void> => {
  for (const [index, table] of tables.entries()) {
    await load(table, `${day}T${hour}:0${String(index)}:00Z`);
  }
  await close(`${day}T${hour}:30:00Z`);
};

const freshness = async (): Promise<{ vote: string | null; loaded: string | null }> => {
  if (db === undefined) throw new Error('no database');
  const { latestVoteDate, lastLoadedAt } = (
    await makeParliamentRepo(db).dataFreshness()
  )._unsafeUnwrap();
  return {
    vote: latestVoteDate,
    loaded: lastLoadedAt === null ? null : new Date(lastLoadedAt).toISOString(),
  };
};

beforeAll(async () => {
  container = await startDisposablePostgres('parliament_last_loaded');
  if (container === undefined) return;
  const connectionString = container.getConnectionUri();
  owner = new pg.Pool({ connectionString, max: 2 });
  await run(`
    create schema parliament;
    create schema etl;
    create table parliament.votes (
      vote_key text primary key, vote_date date, privacy_class text not null,
      updated_at timestamptz not null);
    insert into parliament.votes values
      ('t:1', '2026-03-10', 'public', '2026-03-11T05:00:00Z'),
      ('t:2', '2026-03-12', 'restricted', '2026-03-13T05:00:00Z');
    create table etl.load_runs (
      run_id bigint generated always as identity primary key, source_id text not null,
      target_table text not null, started_at timestamptz not null default now(),
      finished_at timestamptz, rows_loaded bigint, status text not null default 'running',
      notes text);
    create role test_reader;
    grant usage on schema parliament, etl to test_reader;
    grant select on parliament.votes to test_reader;
    ${GRANT};`);
  // Reads with these five columns of the log and no other.
  const pool = new pg.Pool({
    connectionString,
    max: 2,
    options: '-c role=test_reader -c lock_timeout=200',
  });
  db = new Kysely<ProdDatabase>({ dialect: new PostgresDialect({ pool }) });
}, 120_000);

beforeEach(async () => {
  if (owner !== undefined) await run('truncate etl.load_runs');
});

afterAll(async () =>
  teardownDisposablePostgres(container, async () => {
    await db?.destroy();
    await owner?.end();
  })
);

describe('when the Parliament data was last loaded', () => {
  it('is the first table of the last whole refresh, also when no vote changed', async () => {
    await refresh('2026-03-20', '04');
    await refresh('2026-03-20', '22');
    expect(await freshness()).toEqual({ vote: '2026-03-10', loaded: '2026-03-20T22:00:00.000Z' });
  });

  it('counts neither failed nor open loads nor those of another source', async () => {
    await refresh('2026-03-20', '04');
    // Each kind in a refresh of its own, so that none hides behind another.
    for (const [finishedAt, entry] of [
      ['2026-03-21T04:00:00Z', { status: 'failed' }],
      [null, { status: 'running' }],
      [null, { status: 'succeeded' }],
      ['2026-03-21T05:00:00Z', { source: 'parliament_raw' }],
    ] as const) {
      for (const table of TABLES) await load(table, finishedAt, entry);
      await close('2026-03-21T06:00:00Z');
      expect({ entry, loaded: (await freshness()).loaded }).toEqual({
        entry,
        loaded: '2026-03-20T04:00:00.000Z',
      });
    }
  });

  it('moves only when a refresh has closed', async () => {
    await refresh('2026-03-20', '04');
    for (const table of TABLES) await load(table, '2026-03-20T22:00:00Z');
    expect((await freshness()).loaded).toBe('2026-03-20T04:00:00.000Z');
    await close('2026-03-20T22:30:00Z');
    expect((await freshness()).loaded).toBe('2026-03-20T22:00:00.000Z');
  });

  it('is the last whole refresh also after one that died without closing', async () => {
    await refresh('2026-03-20', '04');
    for (const table of TABLES.slice(0, 5)) await load(table, '2026-03-20T22:00:00Z');
    expect((await freshness()).loaded).toBe('2026-03-20T04:00:00.000Z');
    await refresh('2026-03-21', '04');
    expect((await freshness()).loaded).toBe('2026-03-21T04:00:00.000Z');
  });

  it('stays at the last whole refresh when the next one leaves a table out', async () => {
    await refresh('2026-03-20', '04');
    await refresh('2026-03-20', '22', TABLES.slice(0, 5));
    expect((await freshness()).loaded).toBe('2026-03-20T04:00:00.000Z');
  });

  it('does not count a refresh in which a part of one table failed or never ended', async () => {
    await refresh('2026-03-20', '04');
    // The two chambers of a table load one after the other, each with an entry; either can fail.
    for (const parts of [
      ['succeeded', 'failed'],
      ['failed', 'succeeded'],
      ['succeeded', 'running'],
      ['running', 'succeeded'],
    ]) {
      for (const table of TABLES) {
        for (const status of table === 'parliament.stenogram_sessions' ? parts : ['succeeded']) {
          await load(table, status === 'running' ? null : '2026-03-20T22:00:00Z', { status });
        }
      }
      await close('2026-03-20T22:30:00Z');
      expect({ parts, loaded: (await freshness()).loaded }).toEqual({
        parts,
        loaded: '2026-03-20T04:00:00.000Z',
      });
    }
    await refresh('2026-03-21', '04');
    expect((await freshness()).loaded).toBe('2026-03-21T04:00:00.000Z');
  });

  it('does not move with a load of some tables alone after a whole refresh', async () => {
    await refresh('2026-03-20', '04');
    for (const table of ['parliament.sittings', 'parliament.bills', 'parliament.votes']) {
      await load(table, '2026-03-20T10:00:00Z');
    }
    await close('2026-03-20T10:30:00Z');
    expect((await freshness()).loaded).toBe('2026-03-20T04:00:00.000Z');
  });

  it('is not known while any one of the tables has no entry', async () => {
    expect(await freshness()).toEqual({ vote: '2026-03-10', loaded: null });
    for (const missing of TABLES) {
      await run('truncate etl.load_runs');
      await refresh(
        '2026-03-20',
        '04',
        TABLES.filter((table) => table !== missing)
      );
      expect({ missing, ...(await freshness()) }).toEqual({
        missing,
        vote: '2026-03-10',
        loaded: null,
      });
    }
  });

  it('is not known without the log or the right to read it, and the vote date stays', async () => {
    await refresh('2026-03-20', '04');
    await run('revoke all on etl.load_runs from test_reader');
    try {
      expect(await freshness()).toEqual({ vote: '2026-03-10', loaded: null });
    } finally {
      await run(GRANT);
    }
    await run('alter table etl.load_runs rename to load_runs_away');
    try {
      expect(await freshness()).toEqual({ vote: '2026-03-10', loaded: null });
    } finally {
      await run('alter table etl.load_runs_away rename to load_runs');
    }
  });

  it('fails when the log cannot be read for another reason', async () => {
    await refresh('2026-03-20', '04');
    if (owner === undefined || db === undefined) throw new Error('no database');
    const client = await owner.connect();
    try {
      await client.query('begin; lock table etl.load_runs in access exclusive mode');
      expect((await makeParliamentRepo(db).dataFreshness()).isErr()).toBe(true);
    } finally {
      await client.query('rollback');
      client.release();
    }
  });
});
