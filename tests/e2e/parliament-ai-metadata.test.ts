/**
 * Which AI metadata row of a bill or a control item is served, on Postgres: the newest valid one,
 * and nothing when that one is not public.
 */
import { Kysely, PostgresDialect, sql } from 'kysely';
import pg from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it as vitestIt } from 'vitest';

import { makeParliamentRepo } from '@/modules/parliament/shell/repo/parliament-repo.js';

import { startDisposablePostgres, teardownDisposablePostgres } from './disposable-postgres.js';

import type { ParliamentRepo } from '@/modules/parliament/core/ports.js';
import type { ProdDatabase } from '@/modules/shared/shell/db/types.js';
import type { StartedPostgreSqlContainer } from '@testcontainers/postgresql';

const COMMON = `
  config_key text not null, prompt_version text not null, schema_version integer not null,
  model text not null, input_text_sha256 text not null, validation_status text not null,
  privacy_class text not null, summary text, keywords text[], confidence numeric,
  source_updated_at timestamptz, loaded_at timestamptz not null`;
const DDL = `
  create schema parliament;
  create table parliament.bill_metadata (
    bill_key text not null, topic text, domains text[], value_class text, ${COMMON},
    primary key (bill_key, config_key, prompt_version, schema_version, model, input_text_sha256));
  create table parliament.control_item_metadata (
    item_key text not null, policy_domains text[], issue_types text[], urgency text, ${COMMON},
    primary key (item_key, config_key, prompt_version, schema_version, model, input_text_sha256));`;

let container: StartedPostgreSqlContainer | undefined;
let db: Kysely<ProdDatabase> | undefined;
let repo: ParliamentRepo | undefined;

beforeAll(async () => {
  container = await startDisposablePostgres('parliament_ai_metadata');
  if (container === undefined) return;
  db = new Kysely<ProdDatabase>({
    dialect: new PostgresDialect({
      pool: new pg.Pool({ connectionString: container.getConnectionUri(), max: 2 }),
    }),
  });
  await sql.raw(DDL).execute(db);
  repo = makeParliamentRepo(db);
}, 120_000);

afterAll(async () => {
  await teardownDisposablePostgres(container, () => db?.destroy());
});

const it = (name: string, test: () => Promise<void>): void => {
  vitestIt(name, async ({ skip }) => {
    if (repo === undefined) {
      if (process.env['TEST_E2E_REQUIRED'] === '1') throw new Error('container runtime required');
      skip();
    }
    await test();
  });
};

interface Row {
  readonly summary: string;
  readonly made: string | null;
  readonly loaded?: string;
  readonly schema?: number;
  readonly privacy?: 'public' | 'restricted';
  readonly status?: 'valid' | 'invalid';
}

const LOADED = '2026-12-24T04:00:00Z';
const JUNE = '2026-06-21T10:00:00Z';
const DECEMBER = '2026-12-23T10:00:00Z';

describe.each([
  {
    kind: 'a bill',
    insert: async (row: Row) => {
      await sql`insert into parliament.bill_metadata
        (bill_key, value_class, config_key, prompt_version, schema_version, model, input_text_sha256,
         validation_status, privacy_class, summary, source_updated_at, loaded_at)
        values ('item', 'standard', 'c', 'p', ${row.schema ?? 1}, 'm', ${row.summary}, ${row.status ?? 'valid'},
         ${row.privacy ?? 'public'}, ${row.summary}, ${row.made}, ${row.loaded ?? LOADED})`.execute(
        db!
      );
    },
    served: async () => (await repo!.findBillAiMetadata('item'))._unsafeUnwrap()?.summary ?? null,
  },
  {
    kind: 'a control item',
    insert: async (row: Row) => {
      await sql`insert into parliament.control_item_metadata
        (item_key, config_key, prompt_version, schema_version, model, input_text_sha256,
         validation_status, privacy_class, summary, source_updated_at, loaded_at)
        values ('item', 'c', 'p', ${row.schema ?? 1}, 'm', ${row.summary}, ${row.status ?? 'valid'},
         ${row.privacy ?? 'public'}, ${row.summary}, ${row.made}, ${row.loaded ?? LOADED})`.execute(
        db!
      );
    },
    served: async () =>
      (await repo!.findControlItemAiMetadata('item'))._unsafeUnwrap()?.summary ?? null,
  },
])('the AI metadata served for $kind', ({ insert, served }) => {
  beforeEach(async () => {
    if (db === undefined) return;
    await sql`truncate parliament.bill_metadata, parliament.control_item_metadata`.execute(db);
  });

  /** Both insertion orders, so that the answer cannot rest on where a row lies. */
  const servedOf = async (rows: readonly Row[]): Promise<readonly (string | null)[]> => {
    const answers: (string | null)[] = [];
    for (const order of [rows, [...rows].reverse()]) {
      await sql`truncate parliament.bill_metadata, parliament.control_item_metadata`.execute(db!);
      for (const row of order) await insert(row);
      answers.push(await served());
    }
    return answers;
  };

  it('is the only row, as before', async () => {
    expect(await servedOf([{ summary: 'one', made: JUNE }])).toEqual(['one', 'one']);
    expect(await servedOf([{ summary: 'one', made: JUNE, privacy: 'restricted' }])).toEqual([
      null,
      null,
    ]);
    expect(await servedOf([])).toEqual([null, null]);
  });

  it('is the newer of two public rows that were loaded together', async () => {
    expect(
      await servedOf([
        { summary: 'z new', made: DECEMBER },
        { summary: 'a old', made: JUNE },
      ])
    ).toEqual(['z new', 'z new']);
    // The key order and the schema version speak for the old one: the time of the source decides.
    expect(
      await servedOf([
        { summary: 'a new', made: DECEMBER, schema: 1 },
        { summary: 'z old', made: JUNE, schema: 2 },
      ])
    ).toEqual(['a new', 'a new']);
    expect(
      await servedOf([
        { summary: 'a dated', made: JUNE },
        { summary: 'z undated', made: null, schema: 2 },
      ])
    ).toEqual(['a dated', 'a dated']);
    // Of rows equally old at the source, the one loaded later.
    expect(
      await servedOf([
        { summary: 'a later', made: JUNE },
        { summary: 'z earlier', made: JUNE, loaded: '2026-12-23T04:00:00Z', schema: 2 },
      ])
    ).toEqual(['a later', 'a later']);
  });

  it('is nothing when the newest valid row is not public', async () => {
    expect(
      await servedOf([
        { summary: 'new', made: DECEMBER, privacy: 'restricted' },
        { summary: 'old', made: JUNE },
      ])
    ).toEqual([null, null]);
    expect(
      await servedOf([
        { summary: 'a', made: JUNE, privacy: 'restricted' },
        { summary: 'z', made: JUNE, schema: 2 },
      ])
    ).toEqual([null, null]);
  });

  it('is the older valid row when the newer one is invalid', async () => {
    expect(
      await servedOf([
        { summary: 'new', made: DECEMBER, status: 'invalid' },
        { summary: 'old', made: JUNE },
      ])
    ).toEqual(['old', 'old']);
    expect(
      await servedOf([
        { summary: 'new', made: DECEMBER, status: 'invalid', privacy: 'restricted' },
        { summary: 'old', made: JUNE },
      ])
    ).toEqual(['old', 'old']);
  });
});
