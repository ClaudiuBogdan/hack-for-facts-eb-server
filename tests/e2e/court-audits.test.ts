/**
 * E2E — the list of audit reports (docs/server-redesign/17-court-audits.md) against a REAL Postgres: two pages follow
 * each other without a gap, the filters are SQL that holds, and a login without the view gets an error, not an empty
 * list. The view here has the columns of the scraper's; every row is invented. Docker-guarded like the other e2e suites.
 */
import { Kysely, PostgresDialect } from 'kysely';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it as vitestIt } from 'vitest';

import { makeCourtAuditRepo } from '@/modules/court-audits/shell/repo/court-audit-repo.js';

import { startDisposablePostgres, teardownDisposablePostgres } from './disposable-postgres.js';

import type { CourtAuditReportRequest } from '@/modules/court-audits/core/types.js';
import type { ProdDatabase } from '@/modules/shared/index.js';

let container: Awaited<ReturnType<typeof startDisposablePostgres>>;
const open: Kysely<ProdDatabase>[] = [];
const connect = (user?: string): Kysely<ProdDatabase> => {
  const url = new URL(container?.getConnectionUri() ?? '');
  if (user !== undefined) url.username = user;
  const db = new Kysely<ProdDatabase>({
    dialect: new PostgresDialect({ pool: new pg.Pool({ connectionString: url.toString() }) }),
  });
  open.push(db);
  return db;
};

/** Report a missing runtime as SKIPPED rather than PASSED. */
const it = (name: string, test: () => unknown): void => {
  vitestIt(name, async ({ skip }) => {
    if (container === undefined) skip();
    await test();
  });
};

// Seven reports, two of them on one day, the last of 2024 and the first of 2025 on neighbouring days. The oldest has the
// highest id: ids do not follow dates.
const SETUP = `
  create schema court_of_accounts;
  create table court_of_accounts.reports as
    select id as report_id, id % 2 = 0 as is_follow_up, kind as audit_type, id::text as report_number, day::date as report_date,
           'report'::text as date_kind, null::text as followed_report_number, null::date as followed_report_date,
           'Report ' || id as title, 'Body ' || id as audited_body, county, cui as entity_cui,
           '[{"role": "main_report", "url": "https://example.org/a.pdf"}]'::jsonb as documents,
           'https://example.org/' || id as source_url, date '2026-06-25' as catalogue_read_on
      from (values (9, 'financial', '2023-05-01', 'North', '1001'), (2, 'compliance', '2024-01-01', 'North', '1001'),
                   (3, 'financial', '2024-06-30', 'South', null), (4, 'financial', '2024-06-30', 'South', '1002'),
                   (5, 'performance', '2024-12-31', 'North', '1001'), (6, 'financial', '2025-01-01', 'North', '1001'),
                   (7, 'other', '2025-03-01', 'South', null)) r (id, kind, day, county, cui);
  create view court_of_accounts.public_audit_reports as select * from court_of_accounts.reports where report_id < 100;
  create schema core;
  create table core.public_entities (cui text primary key, name text not null);
  insert into core.public_entities values ('1001', 'Comuna Lunca'), ('1002', 'Judetul South');
  create role reader login password 'test';
  create role stranger login password 'test';
  grant usage on schema court_of_accounts to reader;
  grant select on court_of_accounts.public_audit_reports to reader;
  grant usage on schema core to reader;
  grant select on core.public_entities to reader;
`;

beforeAll(async () => {
  container = await startDisposablePostgres('court_audits');
  if (container === undefined) {
    if (process.env['TEST_E2E_REQUIRED'] === '1')
      throw new Error('TEST_E2E_REQUIRED=1, but no disposable PostgreSQL could be started.');
    return;
  }
  const setup = new pg.Client({ connectionString: container.getConnectionUri() });
  await setup.connect();
  try {
    await setup.query(SETUP);
  } finally {
    await setup.end();
  }
});
afterAll(() => teardownDisposablePostgres(container, ...open.map((db) => () => db.destroy())));

describe('the list of audit reports', () => {
  const list = async (request: Partial<CourtAuditReportRequest>, user = 'reader') =>
    makeCourtAuditRepo(connect(user)).list({ filter: {}, page: 1, pageSize: 20, ...request });
  const ids = async (request: Partial<CourtAuditReportRequest>) => {
    const page = (await list(request))._unsafeUnwrap();
    return [page.total, page.items.map(({ id }) => id).join(' ')];
  };

  it('pages newest first, without a gap or a repeat, as a login that may read only the view and the register', async () => {
    expect(await ids({ pageSize: 4 })).toEqual([7, '7 6 5 4']);
    expect(await ids({ pageSize: 4, page: 2 })).toEqual([7, '3 2 9']);
    expect(await ids({ pageSize: 4, page: 3 })).toEqual([7, '']);
  });
  it('filters by year at its two ends, by institution, and by several at once', async () => {
    expect(await ids({ filter: { year: { eq: 2024 } } })).toEqual([4, '5 4 3 2']);
    expect(await ids({ filter: { entityCui: { eq: '1001' }, year: { eq: 2024 } } })).toEqual([
      2,
      '5 2',
    ]);
    expect(
      await ids({
        filter: {
          county: { eq: 'South' },
          auditType: { eq: 'financial' },
          followUp: { eq: false },
        },
      })
    ).toEqual([1, '3']);
  });
  it('says the day of the reading also when nothing matches, and gives days as they are stored', async () => {
    const none = await list({ filter: { entityCui: { eq: '9999' } } });
    expect(none._unsafeUnwrap()).toMatchObject({ total: 0, catalogueReadOn: '2026-06-25' });
    const first = (await list({ pageSize: 1 }))._unsafeUnwrap().items[0];
    expect(first).toMatchObject({ id: '7', date: '2025-03-01', followedReportDate: null });
  });
  it('counts every kind under the other filters, whatever kind is asked for', async () => {
    const kinds = { all: 7, financial: 2, compliance: 0, performance: 1, other: 1, followUp: 3 };
    expect((await list({}))._unsafeUnwrap()).toMatchObject({ total: 7, counts: kinds });
    const followUps = await list({ filter: { followUp: { eq: true } }, pageSize: 1 });
    expect(followUps._unsafeUnwrap()).toMatchObject({ total: 3, counts: kinds });
    const north = await list({ filter: { county: { eq: 'North' }, auditType: { eq: 'other' } } });
    expect(north._unsafeUnwrap()).toMatchObject({
      total: 0,
      counts: { all: 4, financial: 1, performance: 1, followUp: 2, other: 0 },
    });
  });
  it('gives the institution its name in the register, and none to a report without one', async () => {
    const page = (await list({ filter: { auditType: { eq: 'financial' } } }))._unsafeUnwrap();
    expect(page.items.map(({ id, entityName }) => [id, entityName])).toEqual([
      ['6', 'Comuna Lunca'],
      ['4', 'Judetul South'],
      ['3', null],
      ['9', 'Comuna Lunca'],
    ]);
  });
  it('fails for a login without the right, and never shows an empty list instead', async () => {
    expect((await list({}, 'stranger'))._unsafeUnwrapErr()).toMatchObject({
      type: 'Database',
      cause: { code: '42501' },
    });
  });
});

describe('the search in the names a report shows', () => {
  // [id, audited body, title, institution]; an id from 100 on is not in the view.
  const NAMES = [
    [21, 'UATC Lunca', 'Report 77, Zorile', '21'],
    [22, 'Sector 1', 'T', '22'],
    [23, 'Școala „Ștefan cel Mare" nr.24, Lunca', 'T', null],
    [24, null, 'Report of U.A.T.J. Vâlcea', null],
    [25, 'S.C. Apă-Canal S.A.', 'T', null],
    [26, 'UATM Lunca Mare', 'T', null],
    [27, 'CONSILIUL JUDEȚEAN DELTA', 'T', '27'],
    [28, 'C.J.R.A.E. Delta', 'T', null],
    [29, 'Consiliul Județean Omega', 'T', null],
    [30, 'Sector 5', 'T', null],
    [31, 'Liceul_T.Áron', 'T', null],
    [32, 'Primăria Municipiului București', 'T', null],
    [33, 'Sectorul Poliției de Frontieră Gama', 'T', null],
    [34, 'C.J. Sigma', 'T', null],
    [101, 'Primăria Muntele', 'Muntele', '21'],
  ] as const;
  const read = async (contains: string) => {
    const filter = { q: { contains }, year: { eq: 2020 } };
    return (
      await makeCourtAuditRepo(connect('reader')).list({ filter, page: 1, pageSize: 20 })
    )._unsafeUnwrap();
  };
  const found = async (contains: string) => {
    const { items, total, counts } = await read(contains);
    expect([total, counts.all]).toEqual([items.length, items.length]);
    return items.map(({ id }) => id).join(' ');
  };
  beforeAll(async () => {
    if (container === undefined) return;
    const setup = new pg.Client({ connectionString: container.getConnectionUri() });
    await setup.connect();
    try {
      await setup.query(`insert into core.public_entities values
        ('21', 'COMUNA LUNCA'), ('22', 'SECTORUL1 AL MUNICIPIULUI BUCURESTI'), ('27', 'JUDETUL DELTA')`);
      for (const row of NAMES)
        await setup.query(
          `insert into court_of_accounts.reports
           select $1::int, false, 'financial', null, '2020-01-01', 'report', null, null, $3, $2, null, $4, '[]', 'https://example.org/', '2026-06-25'`,
          [...row]
        );
    } finally {
      await setup.end();
    }
  });

  it('finds the beginning of every word, in any order, with or without accents', async () => {
    expect(await found('lunca')).toBe('26 23 21');
    expect(await found('ȘTEFAN scoala')).toBe('23');
    expect(await found('apa canal')).toBe('25');
    expect(await found('sc apa')).toBe('25');
    expect(await found('Liceul_T.Áron')).toBe('31');
    expect(await found('aron')).toBe('31');
    expect(await found('unca')).toBe('');
  });
  it('finds a place by the names on its letterhead', async () => {
    expect(await found('Primăria Lunca')).toBe('26 21');
    expect(await found('primăria comunei Lunca')).toBe('21');
    expect(await found('primaria sectorului 1')).toBe('22');
    expect(await found('Consiliul Județean Vâlcea')).toBe('');
    expect(await found('CJ Delta')).toBe('27');
    expect(await found('cjrae delta')).toBe('28');
    expect(await found('CJ Omega')).toBe('29');
    expect(await found('Consiliul Județean Sigma')).toBe('34');
    expect(await found('Primăria Gama')).toBe('');
    expect(await found('Primăria Sector 5')).toBe('30');
    expect(await found('Consiliul General')).toBe('32');
    expect(await found('primaria delta')).toBe('');
  });
  it('reads a number as a whole one', async () => {
    expect(await found('scoala 24')).toBe('23');
    expect(await found('scoala 2')).toBe('');
  });
  it('reads the title only where it is the only name, and nothing that the view does not hold', async () => {
    expect(await found('valcea')).toBe('24');
    expect(await found('zorile')).toBe('');
    expect(await read('muntele')).toMatchObject({ total: 0, counts: { all: 0, financial: 0 } });
  });
});
