/** `parliamentVotes(filter.groupVote)` over the counts per vote, member chamber and group. */
import { Kysely, PostgresDialect } from 'kysely';
import pg from 'pg';
import { afterAll, beforeAll, expect, it as vitestIt } from 'vitest';

import { compareParliamentGroups } from '@/modules/parliament/core/group-comparison.js';
import { makeParliamentRepo } from '@/modules/parliament/shell/repo/parliament-repo.js';

import { startDisposablePostgres, teardownDisposablePostgres } from './disposable-postgres.js';

import type { ProdDatabase } from '@/modules/shared/index.js';
import type { StartedPostgreSqlContainer } from '@testcontainers/postgresql';

let container: StartedPostgreSqlContainer | undefined;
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

beforeAll(async () => {
  container = await startDisposablePostgres('parliament_group_votes');
  if (container === undefined) return;
  const pool = new pg.Pool({ connectionString: container.getConnectionUri(), max: 2 });
  await pool.query(`
    create schema parliament;
    create table parliament.votes (
      vote_key text primary key, chamber text not null, vote_date date, title text,
      pentru int, impotriva int, abtinere int, nu_a_votat int, present int, outcome text,
      division_number text, bill_key text, law_reference text, source_url text,
      resolution_status text, resolution_method text, resolved_display_bill_key text,
      privacy_class text not null default 'public', attrs jsonb not null default '{}');
    create table parliament.bills (
      bill_key text primary key, privacy_class text not null default 'public');
    create table parliament.vote_group_counts (
      vote_key text not null, member_chamber text not null, group_name text not null,
      pentru integer not null default 0, impotriva integer not null default 0,
      abtinere integer not null default 0, nu_a_votat integer not null default 0,
      conflicting_choice integer not null default 0, unknown_marker integer not null default 0,
      identity_conflict integer not null default 0,
      positions integer not null generated always as (pentru + impotriva + abtinere + nu_a_votat
        + conflicting_choice + unknown_marker + identity_conflict) stored,
      derived_at timestamptz not null default now(),
      primary key (vote_key, member_chamber, group_name));
    insert into parliament.votes (vote_key, chamber, vote_date, privacy_class) values
      ('t:for',      'camera_deputatilor', '2026-01-01', 'public'),
      ('t:tie',      'camera_deputatilor', '2026-01-02', 'public'),
      ('t:absent',   'camera_deputatilor', '2026-01-03', 'public'),
      ('t:joint',    'comun',              '2026-01-04', 'public'),
      ('t:conflict', 'senat',              '2026-01-05', 'public'),
      ('t:gone',     'senat',              '2026-01-06', 'public'),
      ('t:other',    'senat',              '2026-01-07', 'public'),
      ('t:hidden',   'senat',              '2026-01-08', 'restricted');
    create table parliament.vote_observations (
      observation_key text primary key, vote_key text, group_name text, privacy_class text);
    create table parliament.vote_positions (
      representative_observation_key text primary key, vote_key text, position_status text,
      effective_choice text, is_current boolean, privacy_class text, group_name_variant_count int);
    insert into parliament.bills values ('withheld', 'restricted');
    insert into parliament.votes(vote_key,chamber,vote_date,bill_key)
      select 'd:'||i, 'senat', date '2026-03-01', 'withheld' from generate_series(1,3)i;
    insert into parliament.vote_observations
      select v.vote_key||':'||i, v.vote_key, case when i<=2 then 'Alfa' else 'Delta' end,
        case when i in(5,6) then 'restricted' else 'public' end
      from parliament.votes v cross join generate_series(1,11)i where v.vote_key like 'd:%';
    insert into parliament.vote_positions
      select v.vote_key||':'||i, v.vote_key,
        case when v.vote_key='d:3' and i=10 then 'unknown_marker' else 'confirmed' end,
        case when v.vote_key='d:3' and i=10 then null when i<=2 then 'pentru' else 'impotriva' end,
        i<>9, case when i in(7,8) then 'restricted' else 'public' end,
        case when i>4 then 2 else 1 end
      from parliament.votes v cross join generate_series(1,11)i where v.vote_key like 'd:%'
        and (i<=9 or v.vote_key='d:2' or (i=10 and v.vote_key='d:3'));

    insert into parliament.vote_group_counts
      (vote_key, member_chamber, group_name, pentru, impotriva, abtinere, nu_a_votat,
       conflicting_choice) values
      ('t:for',      'camera_deputatilor', 'G1', 5, 2, 1, 4, 0),
      ('t:tie',      'camera_deputatilor', 'G1', 4, 0, 0, 4, 0),
      ('t:absent',   'camera_deputatilor', 'G1', 3, 0, 0, 4, 0),
      -- The deputies were for and the senators against; together against.
      ('t:joint',    'camera_deputatilor', 'G1', 5, 4, 0, 0, 0),
      ('t:joint',    'senat',              'G1', 0, 3, 0, 0, 0),
      ('t:conflict', 'senat',              'G1', 0, 0, 0, 0, 2),
      ('t:gone',     'senat',              'G1', 0, 0, 0, 0, 0),
      ('t:other',    'senat',              'G2', 9, 0, 0, 0, 0),
      ('t:hidden',   'senat',              'G1', 9, 0, 0, 0, 0);`);
  db = new Kysely<ProdDatabase>({ dialect: new PostgresDialect({ pool }) });
}, 120_000);

afterAll(async () => teardownDisposablePostgres(container, () => db?.destroy()));

const read = async (groupVote: Record<string, string>, first = 20, after?: string) => {
  const page = await makeParliamentRepo(db!).listVotes({ groupVote }, 'voteDate', 'asc', {
    first,
    ...(after === undefined ? {} : { after }),
  });
  const { items, total, next } = page._unsafeUnwrap();
  return { keys: items.map((vote) => vote.voteKey), total, next };
};

it('gives each vote the stance that most of the group took, and a tie to nobody', async () => {
  const votes = async (choice: string) => (await read({ group: 'G1', choice })).keys;
  expect(await votes('pentru')).toEqual(['t:for']);
  expect(await votes('nu_a_votat')).toEqual(['t:absent']);
  expect(await votes('impotriva')).toEqual(['t:joint']);
  expect(await votes('abtinere')).toEqual([]);
});

it('without a stance gives every vote the group took part in, each once', async () => {
  const all = ['t:for', 't:tie', 't:absent', 't:joint', 't:conflict'];
  expect(await read({ group: 'G1' })).toEqual({ keys: all, total: 5, next: null });
  // The total is the whole answer, whatever the page holds.
  const first = await read({ group: 'G1' }, 3);
  expect(first).toMatchObject({ keys: all.slice(0, 3), total: 5 });
  expect(await read({ group: 'G1' }, 3, first.next!)).toEqual({
    keys: all.slice(3),
    total: 5,
    next: null,
  });
});

it('takes the name of the group exactly', async () => {
  expect((await read({ group: 'G2' })).keys).toEqual(['t:other']);
  expect((await read({ group: 'g1' })).keys).toEqual([]);
});

it('counts only joined public evidence and masks the bill independently from the vote', async () => {
  const repo = makeParliamentRepo(db!);
  const result = await compareParliamentGroups(repo, {
    chamber: 'senat',
    from: '2026-03-01',
    to: '2026-03-01',
    groups: ['Alfa', 'Delta'],
  });
  expect(result).toMatchObject({
    value: {
      publicDivisions: 3,
      comparable: 1,
      samePercent: '0.00',
      examples: [{ voteKey: 'd:1', same: false }],
      excluded: { uncertainAttribution: 1, unresolved: 1 },
    },
  });
  expect(await repo.findVote('d:1')).toMatchObject({ value: { voteKey: 'd:1', billKey: null } });
  const detail = await repo.voteGroupBreakdown('d:1');
  expect(detail._unsafeUnwrap()).toHaveLength(2);
  const batch = (
    await repo.voteGroupBreakdowns(['d:2', 'd:1', 'd:1', 'no-such-vote'])
  )._unsafeUnwrap();
  expect(batch.size).toBe(2);
  expect(batch.has('no-such-vote')).toBe(false);
  expect(batch.get('d:1')).toEqual(detail._unsafeUnwrap());
  // Equal-size groups have the same stable order on list and detail paths.
  expect(batch.get('d:1')?.map((row) => row.groupName)).toEqual(['Alfa', 'Delta']);
  expect(batch.get('d:2')).toEqual((await repo.voteGroupBreakdown('d:2'))._unsafeUnwrap());
  expect((await repo.voteGroupBreakdowns([]))._unsafeUnwrap().size).toBe(0);

  expect(detail._unsafeUnwrap()).toEqual(
    expect.arrayContaining([
      expect.objectContaining({ groupName: 'Alfa', pentru: 2 }),
      expect.objectContaining({ groupName: 'Delta', impotriva: 2 }),
    ])
  );
});
