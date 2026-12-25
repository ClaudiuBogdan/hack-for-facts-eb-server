/**
 * E2E: `getGazetteLinksForActs` against a REAL Postgres.
 *
 * The schema below is a MINIMAL SHAPE: the two tables this read touches, typed as
 * `src/modules/legal/mo/db-schema.ts` declares them. `legal.mo_act_publications`
 * does not exist here, so the read is proven to stand on the link table and the
 * issues alone.
 *
 * Docker-guarded: skips cleanly when no container runtime is reachable.
 */

import { Kysely, PostgresDialect } from 'kysely';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it as vitestIt } from 'vitest';

import { makeMonitorulRepo } from '@/modules/legal/mo/repo.js';

import { startDisposablePostgres, teardownDisposablePostgres } from './disposable-postgres.js';

import type { MonitorulRepo } from '@/modules/legal/mo/ports.js';
import type { ProdDatabase } from '@/modules/shared/index.js';
import type { StartedPostgreSqlContainer } from '@testcontainers/postgresql';

let container: StartedPostgreSqlContainer | undefined;
let db: Kysely<ProdDatabase> | undefined;
let repo: MonitorulRepo | undefined;
let dockerAvailable = false;

/** Report a missing runtime as SKIPPED rather than PASSED. */
const it = (name: string, test: () => unknown): void => {
  vitestIt(name, async ({ skip }) => {
    if (!dockerAvailable) skip();
    await test();
  });
};

const DDL = `
  create schema legal;
  create table legal.mo_issues (
    mo_issue_id bigint primary key,
    part_code text not null,
    mo_part smallint,
    issue_label text not null,
    issue_number integer,
    issue_suffix text not null default '',
    issue_year smallint not null,
    issue_date date,
    pdf_url text,
    pdf_bytes bigint,
    has_archive_index boolean not null default false,
    has_emonitor_link boolean not null default false,
    first_seen_at timestamptz not null default now(),
    last_seen_at timestamptz not null default now(),
    privacy_class text not null default 'public'
  );
  create table legal.act_gazette_links (
    act_id bigint primary key,
    mo_issue_id bigint references legal.mo_issues (mo_issue_id),
    proof text check (proof in ('archive', 'portal_line')),
    changed_at timestamptz not null default now(),
    check ((mo_issue_id is null) = (proof is null))
  );
`;

const SEED = `
  insert into legal.mo_issues
    (mo_issue_id, part_code, mo_part, issue_label, issue_number, issue_year, issue_date, pdf_url)
  values
    (501, 'PI', 1, '14', 14, 2015, '2015-01-08', 'https://example.test/14.pdf'),
    (502, 'PI', 1, '900', 900, 2026, '2026-09-30', 'https://example.test/900.pdf');

  insert into legal.act_gazette_links (act_id, mo_issue_id, proof) values
    (10, 501, 'archive'),
    (11, 501, 'archive'),
    (12, 502, 'portal_line'),
    -- A link that was taken back: the row stays, emptied.
    (13, null, null);
`;

beforeAll(async () => {
  container = await startDisposablePostgres('gazette_link');
  if (container === undefined) return;
  const connectionString = container.getConnectionUri();
  const client = new pg.Client({ connectionString });
  await client.connect();
  await client.query(DDL);
  await client.query(SEED);
  await client.end();

  db = new Kysely<ProdDatabase>({
    dialect: new PostgresDialect({ pool: new pg.Pool({ connectionString }) }),
  });
  repo = makeMonitorulRepo(db);
  dockerAvailable = true;
}, 120_000);

afterAll(async () => {
  await teardownDisposablePostgres(container, () => db?.destroy());
});

describe('getGazetteLinksForActs', () => {
  it('returns the issue and the proof of each linked act, and nothing for the others', async () => {
    // 14 has no row; 13 has an emptied one.
    const res = await repo!.getGazetteLinksForActs(['10', '11', '12', '13', '14']);
    expect(res.isOk()).toBe(true);
    const links = res._unsafeUnwrap();

    expect([...links.keys()].sort()).toEqual(['10', '11', '12']);
    expect(links.get('10')).toMatchObject({
      proof: 'archive',
      issue: {
        moIssueId: '501',
        partCode: 'PI',
        issueNumber: 14,
        issueYear: 2015,
        issueDate: '2015-01-08',
        pdfUrl: 'https://example.test/14.pdf',
      },
    });
    // Two acts of one issue each get it.
    expect(links.get('11')?.issue.moIssueId).toBe('501');
    expect(links.get('12')).toMatchObject({ proof: 'portal_line', issue: { moIssueId: '502' } });
  });

  it('asks nothing of the database for an empty or malformed list', async () => {
    expect((await repo!.getGazetteLinksForActs([]))._unsafeUnwrap().size).toBe(0);
    expect((await repo!.getGazetteLinksForActs(['x']))._unsafeUnwrap().size).toBe(0);
  });
});
