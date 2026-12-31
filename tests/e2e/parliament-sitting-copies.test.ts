/** Which copy of a sitting held twice the speech counts and lists read, on a real PostgreSQL with invented rows. */
import { readFileSync } from 'node:fs';
import path from 'node:path';

import { Kysely, PostgresDialect } from 'kysely';
import pg from 'pg';
import { afterAll, beforeAll, expect, it as vitestIt } from 'vitest';

import { makeParliamentRepo } from '@/modules/parliament/shell/repo/parliament-repo.js';

import { startDisposablePostgres, teardownDisposablePostgres } from './disposable-postgres.js';

import type { ParliamentRepo } from '@/modules/parliament/core/ports.js';
import type { ProdDatabase } from '@/modules/shared/index.js';
import type { StartedPostgreSqlContainer } from '@testcontainers/postgresql';

let container: StartedPostgreSqlContainer | undefined;
let pool: pg.Pool | undefined;
let db: Kysely<ProdDatabase> | undefined;
let repo: ParliamentRepo;

const it = (name: string, test: () => Promise<void>): void => {
  vitestIt(name, async ({ skip }) => {
    if (db === undefined) {
      if (process.env['TEST_E2E_REQUIRED'] === '1') throw new Error('container runtime required');
      skip();
    }
    await test();
  });
};

const DDL = ['parliament-lists-ddl.sql', 'parliament-links-ddl.sql']
  .map((file) => readFileSync(path.resolve(__dirname, '../fixtures/parliament', file), 'utf8'))
  .join(';\n');

/** Sittings with one speech each of the same member: key, chamber, day, group, leading. */
const ROWS = `
  insert into parliament.members (mandate_key, chamber, legislature, full_name, is_current) values
    ('c:m', 'senat', '2024', 'Invented', true);
  create table held (key text, chamber text, day date, grp text, leads boolean);
  insert into held values
    ('single',     'senat', '2026-05-04', null,                     null),
    ('twice',      'senat', '2026-05-05', 'senat:2026-05-05:16.16', true),
    ('twice:copy', 'senat', '2026-05-05', 'senat:2026-05-05:16.16', false),
    ('twice:more', 'senat', '2026-05-05', 'senat:2026-05-05:16.16', false),
    ('joint',      'comun', '2026-05-06', 'joint:2026-05-06',       true),
    ('joint:copy', 'comun', '2026-05-06', 'joint:2026-05-06',       false);
  insert into parliament.stenogram_sessions
    (session_key, chamber, session_date, source_system, availability, source_url, source_url_kind,
     segment_count, speech_count, canonical_digest, duplicate_group_key, is_preferred_capture)
    select key, chamber, day, 'senat_stenogram', 'COMPLETE', 'https://example.invalid/s', 'exact',
      1, 1, 'invented', grp, leads from held;
  insert into parliament.speeches
    (speech_key, mandate_key, chamber, spoken_at, title, privacy_class, is_canonical, stenogram_session_key)
    select 'canon:' || key, 'c:m', chamber, day, 'Invented', 'public', true, key from held;
  -- A row from before the sittings were read whole, without a sitting of its own.
  insert into parliament.speeches
    (speech_key, mandate_key, chamber, spoken_at, title, privacy_class, is_canonical) values
    ('senat:old', 'c:m', 'senat', '2026-05-03', 'Invented', 'public', false);`;

beforeAll(async () => {
  container = await startDisposablePostgres('parliament_sitting_copies');
  if (container === undefined) return;
  pool = new pg.Pool({ connectionString: container.getConnectionUri(), max: 4 });
  await pool.query(`create schema parliament; ${DDL}; ${ROWS}`);
  db = new Kysely<ProdDatabase>({ dialect: new PostgresDialect({ pool }) });
  repo = makeParliamentRepo(db);
}, 120_000);

afterAll(async () => teardownDisposablePostgres(container, () => db?.destroy()));

const PAGE = { first: 20 };

/** Every count and list of speeches; each names the same speeches, newest first. */
const read = async (q?: string) => {
  const mine = (await repo.listMemberSpeechesCursor('c:m', PAGE, {}, q))._unsafeUnwrap();
  const all = (await repo.listSpeeches(PAGE, {}, q, false))._unsafeUnwrap();
  const offset = (await repo.listMemberSpeeches('c:m', { page: 1, pageSize: 20 }))._unsafeUnwrap();
  const days = (activity: { readonly days: readonly { readonly total: number }[] }) =>
    activity.days.reduce((sum, day) => sum + day.total, 0);
  return {
    keys: mine.items.map((speech) => speech.speechKey),
    allKeys: all.items.map((speech) => speech.speechKey),
    offsetKeys: offset.rows.map((speech) => speech.speechKey),
    counts: [
      mine.total,
      all.total,
      offset.total,
      (await repo.membersActivityCounts(['c:m']))._unsafeUnwrap().get('c:m')?.speeches,
      days((await repo.memberSpeechActivity('c:m', 2026, {}, q))._unsafeUnwrap()),
      days((await repo.speechActivity(2026, {}, q, false))._unsafeUnwrap()),
      (await repo.speechDayCounts())._unsafeUnwrap().reduce((sum, day) => sum + day.total, 0),
    ],
  };
};
const same = (keys: readonly string[]) => ({
  keys,
  allKeys: keys,
  offsetKeys: keys,
  counts: Array.from({ length: 7 }, () => keys.length),
});
const ONCE = ['canon:joint:copy', 'canon:joint', 'canon:twice', 'canon:single', 'senat:old'];
const EVERY = [...ONCE.slice(0, 2), 'canon:twice:more', 'canon:twice:copy', ...ONCE.slice(2)];

it('reads a sitting of the Senate from its leading copy, a joint one from every copy', async () => {
  expect(await read()).toEqual(same(ONCE));
  expect(await read('invented')).toEqual(same(ONCE));
  // The other copies still open by their key.
  expect((await repo.findSpeech('canon:twice:copy'))._unsafeUnwrap()?.speechKey).toBe(
    'canon:twice:copy'
  );
});

it('reads every copy while none is marked, none leads or the leading one is not public', async () => {
  for (const change of [
    "duplicate_group_key = null, is_preferred_capture = null where session_key like 'twice%'",
    "is_preferred_capture = null where session_key = 'twice'",
    "privacy_class = 'restricted' where session_key = 'twice'",
  ]) {
    await pool?.query(`update parliament.stenogram_sessions set ${change}`);
    expect(await read()).toEqual(same(EVERY));
    await pool?.query(`update parliament.stenogram_sessions ss set privacy_class = 'public',
      duplicate_group_key = grp, is_preferred_capture = leads from held where held.key = ss.session_key`);
  }
  expect(await read()).toEqual(same(ONCE));
});
