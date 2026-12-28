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
  create view court_of_accounts.public_audit_reports as select * from court_of_accounts.reports;
  create role reader login password 'test';
  create role stranger login password 'test';
  grant usage on schema court_of_accounts to reader;
  grant select on court_of_accounts.public_audit_reports to reader;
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

  it('pages newest first, without a gap or a repeat, as a login that may read only the view', async () => {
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
  it('fails for a login without the right, and never shows an empty list instead', async () => {
    expect((await list({}, 'stranger'))._unsafeUnwrapErr()).toMatchObject({
      type: 'Database',
      cause: { code: '42501' },
    });
  });
});
