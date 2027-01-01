/**
 * E2E — Company.publicMoney's single read and the budget asOf complete year, against a
 * REAL Postgres carrying the serving DB's REAL DDL (`tests/fixtures/flows/public-money-ddl.sql`
 * and `tests/fixtures/budget/reported-execution-mvs-ddl.sql`, dumped from the data repo's
 * own migrations), with synthetic rows built to discriminate.
 *
 * `FlowsRepo.getIncomingMoney` (two statements, one after the other on one held
 * connection) replaced the pair `getFlowSummary(cui, 'in', true)` +
 * `getTopCounterparties(cui, 'in', 50)` (four statements at once on four pool connections).
 * Proven here on the actual DDL, with and without the D6 flow-type exclusion: the new read
 * answers the pair's figures exactly (strings compared as served), including null amounts,
 * null years, codes it does not serve, canonical names and an empty payee. Two orders the
 * pair left open are fixed on purpose: payers with equal sums at the cut are taken in
 * payer-code text order, and the per-type rows come largest total first.
 *
 * Budget asOf: the latest complete year by index lookups equals the old grouping of the
 * whole monthly summary, also when the newest year is incomplete and when a middle month
 * is missing.
 *
 * The day of the list the PNRR commitments were taken from: by the last receipt of their loader, and
 * none wherever that receipt does not speak for the rows.
 *
 * Docker-guarded: skips when no container runtime is reachable (fails under
 * TEST_E2E_REQUIRED=1, as the other disposable-Postgres suites).
 */
import { readFileSync } from 'node:fs';
import path from 'node:path';

import { Kysely, PostgresDialect, sql } from 'kysely';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it as vitestIt } from 'vitest';

import { makeBudgetRepo } from '@/modules/budget/shell/repo/budget-repo.js';
import { makeFlowsRepo } from '@/modules/shared/shell/repo/flows-repo.js';

import { startDisposablePostgres, teardownDisposablePostgres } from './disposable-postgres.js';

import type { FlowReadOptions, FlowsRepo } from '@/modules/shared/core/ports.js';
import type { Counterparty, FlowSummary } from '@/modules/shared/core/types.js';
import type { ProdDatabase } from '@/modules/shared/shell/db/types.js';
import type { StartedPostgreSqlContainer } from '@testcontainers/postgresql';

const FLOWS_DDL = readFileSync(
  path.resolve(__dirname, '../fixtures/flows/public-money-ddl.sql'),
  'utf8'
);
const BUDGET_DDL = readFileSync(
  path.resolve(__dirname, '../fixtures/budget/reported-execution-mvs-ddl.sql'),
  'utf8'
);

// ── fixture (synthetic codes) ─────────────────────────────────────────────────

/** Many payers: 47 with distinct sums, 6 tied around the 50th place, 4 with no known amount. */
const BIG = '9940001';
/** No flows at all. */
const EMPTY = '9940002';
/** Fewer than 50 payers: no cut, so the lists must be identical. */
const SMALL = '9940003';
/** One payer with the same sum in two kinds. */
const TWO_KINDS = '9940004';
/** Money of the left-out kind only, received and paid. */
const LEFT_OUT = '9940005';
/** Payment flows that stand for several records, beside a contract. */
const RECORDS = '9940006';
/** Payment flows whose number of records is none. */
const NO_NUMBER = '9940007';
/** Synthetic: 13 digits with month 99 (never served). */
const LONG = '9999999999999';
/** Exactly 10 characters (served). */
const TEN = '9940000010';

/** Commitments of the release's list. */
const LISTED = '9940021';
/** Commitments of the list before it. */
const OLD_LIST = '9940022';
/** Both. */
const BOTH_LISTS = '9940023';

/**
 * The loader's receipts and the releases' dates: the data repo's own statements
 * (20260611T220000 companies_domain, 20260726T150000 pnrr_release_project_resolution).
 */
const RECEIPTS_DDL = `
create table etl.load_runs (
  run_id       bigint generated always as identity primary key,
  source_id    text not null,
  target_table text not null,
  started_at   timestamptz not null default now(),
  finished_at  timestamptz,
  rows_loaded  bigint,
  status       text not null default 'running',
  notes        text
);
create table etl.pnrr_releases (
  release_id text primary key
    check (release_id ~ '^pnrr-release-v1:pnrr-v2-[0-9]{8}T[0-9]{6}Z-[a-z0-9]+$'),
  release_kind text not null check (
    release_kind in ('operational_snapshot', 'backfill', 'corrective')
  ),
  source_run_id text not null unique,
  release_state text not null default 'draft' check (
    release_state in ('draft', 'validated', 'active', 'superseded', 'rejected')
  ),
  manifest_digest text not null,
  source_snapshot_at timestamptz not null,
  validated_at timestamptz,
  activated_at timestamptz,
  superseded_at timestamptz,
  warnings jsonb not null default '[]'::jsonb,
  created_at timestamptz not null default now()
);
create table etl.pnrr_release_lanes (
  release_id text not null references etl.pnrr_releases (release_id),
  lane text not null,
  lane_epoch text not null,
  row_count bigint not null check (row_count >= 0),
  key_digest text not null,
  content_digest text not null,
  derived_generation text,
  capability_state text not null check (
    capability_state in ('served', 'degraded', 'abstained')
  ),
  as_of timestamptz,
  suspended boolean not null default false,
  warnings jsonb not null default '[]'::jsonb,
  primary key (release_id, lane)
);`;
const RELEASE_A = 'pnrr-release-v1:pnrr-v2-20260302T100000Z-aaaa';
const RELEASE_B = 'pnrr-release-v1:pnrr-v2-20260316T100000Z-bbbb';
const LISTS_SEED = `
insert into etl.pnrr_releases (release_id, release_kind, source_run_id, release_state, manifest_digest,
                               source_snapshot_at, activated_at) values
  ('${RELEASE_A}', 'operational_snapshot', 'a', 'superseded', 'a', '2026-03-01T00:00:00Z', '2026-03-02T11:00:00Z'),
  ('${RELEASE_B}', 'operational_snapshot', 'b', 'active', 'b', '2026-03-15T00:00:00Z', '2026-03-16T11:00:00Z');
insert into etl.pnrr_release_lanes (release_id, lane, lane_epoch, row_count, key_digest, content_digest,
                                    capability_state, as_of) values
  ('${RELEASE_A}', 'mipe_projects', '1', 1, 'k', 'c', 'served', '2026-03-01T22:30:00Z'),
  ('${RELEASE_A}', 'mipe_indicators', '1', 1, 'k', 'c', 'served', '2026-02-01T00:00:00Z'),
  ('${RELEASE_B}', 'mipe_projects', '2', 1, 'k', 'c', 'served', '2026-03-15T00:00:00Z');
insert into flows.money_flows (flow_type, source_id, source_ref, payer_name, payee_cui, amount_ron, flow_year) values
  ('pnrr_commitment', 'pnrr_release_projects', 'pnrr_project:l1', 'PNRR', '${LISTED}', 100.00, 2024),
  ('pnrr_commitment', 'pnrr_release_projects', 'pnrr_project:l2', 'PNRR', '${LISTED}', 50.00, 2023),
  ('pnrr_commitment', 'pnrr', 'pnrr_commitment:o1', 'PNRR', '${OLD_LIST}', 70.00, 2024),
  ('pnrr_commitment', 'pnrr_release_projects', 'pnrr_project:b1', 'PNRR', '${BOTH_LISTS}', 10.00, 2024),
  ('pnrr_commitment', 'pnrr', 'pnrr_commitment:b2', 'PNRR', '${BOTH_LISTS}', 10.00, 2024);`;

const payer = (i: number) => String(9950000 + i);
/** The tied payers: equal sums, placed so the tie straddles the 50th place. */
const TIED = [48, 49, 50, 51, 52, 53].map(payer);

const SEED = `
-- BIG: 47 payers with distinct contract sums (payer i: two flows, i*1000 + 1 and 0.50),
-- flow years 2019-2024 and one year-less row each third payer.
insert into flows.money_flows (flow_type, source_id, source_ref, payer_cui, payer_name, payee_cui,
                               payee_name, amount_ron, flow_year)
select 'procurement_contract', 'test', 'c' || i || '-' || k, (9950000 + i)::text,
       case when k = 1 then 'PLATITOR ' || i else 'PLATITOR ' || i || ' (B)' end,
       '${BIG}', 'BENEFICIAR', case when k = 1 then i * 1000 + 1 else 0.50 end,
       case when k = 2 and i % 3 = 0 then null else 2019 + (i % 6) end
  from generate_series(1, 47) i, generate_series(1, 2) k;
-- six tied payers (the same sum, 500.00), so the cut at 50 falls inside the tie
insert into flows.money_flows (flow_type, source_id, source_ref, payer_cui, payer_name, payee_cui,
                               payee_name, amount_ron, flow_year)
select 'procurement_contract', 'test', 't' || i, (9950000 + i)::text, 'EGAL ' || i, '${BIG}',
       'BENEFICIAR', 500.00, 2023
  from generate_series(48, 53) i;
-- four payers with no known amount (null sums sort last)
insert into flows.money_flows (flow_type, source_id, source_ref, payer_cui, payer_name, payee_cui,
                               payee_name, amount_ron, flow_year)
select 'pnrr_payment', 'test', 'n' || i, (9950000 + i)::text, 'NECUNOSCUT ' || i, '${BIG}',
       'BENEFICIAR', null, null
  from generate_series(54, 57) i;
-- direct acquisitions of the old source: no read of this table returns them
insert into flows.money_flows (flow_type, source_id, source_ref, payer_cui, payer_name, payee_cui,
                               payee_name, amount_ron, flow_year)
select 'direct_acquisition', 'test', 'd' || g, (9950000 + (g % 5) + 1)::text, 'PLATITOR DA',
       '${BIG}', 'BENEFICIAR', case when g % 4 = 0 then null else g * 3.25 end, 2020 + (g % 5)
  from generate_series(1, 40) g;
-- parties the top list never shows (no code, a 13-digit code) and a 10-character one it does
insert into flows.money_flows (flow_type, source_id, source_ref, payer_cui, payer_name, payee_cui,
                               payee_name, amount_ron, flow_year) values
  ('procurement_contract', 'test', 'x1', null, 'FARA COD', '${BIG}', 'BENEFICIAR', 9999999.99, 2024),
  ('procurement_contract', 'test', 'x2', '${LONG}', 'COD LUNG', '${BIG}', 'BENEFICIAR', 8888888.88, 2024),
  ('procurement_contract', 'test', 'x3', '${TEN}', 'ZECE', '${BIG}', 'BENEFICIAR', 7777777.77, 2022);
-- SMALL: three payers, one of them also with direct acquisitions
insert into flows.money_flows (flow_type, source_id, source_ref, payer_cui, payer_name, payee_cui,
                               payee_name, amount_ron, flow_year) values
  ('procurement_contract', 'test', 's1', '${payer(1)}', 'PLATITOR 1', '${SMALL}', 'MIC', 120.00, 2024),
  ('procurement_contract', 'test', 's2', '${payer(2)}', 'PLATITOR 2', '${SMALL}', 'MIC', 80.25, 2023),
  ('direct_acquisition', 'test', 's3', '${payer(2)}', 'PLATITOR 2', '${SMALL}', 'MIC', 10.00, 2023),
  ('pnrr_commitment', 'test', 's4', '${payer(3)}', 'PLATITOR 3', '${SMALL}', 'MIC', null, null),
  ('procurement_contract', 'test', 'k1', '${payer(4)}', 'PLATITOR 4', '${TWO_KINDS}', 'DOI', 25.00, 2024),
  ('pnrr_payment', 'test', 'k2', '${payer(4)}', 'PLATITOR 4', '${TWO_KINDS}', 'DOI', 25.00, 2024);
-- a kind without allocated amounts: beside the others, and alone. It changes no figure below.
insert into flows.money_flows (flow_type, source_id, source_ref, payer_cui, payer_name, payee_cui,
                               payee_name, amount_ron, flow_date, flow_year) values
  ('pnrr_subcontract', 'test', 'u1', '${payer(1)}', 'PLATITOR 1', '${BIG}', 'BENEFICIAR', 5555555.55, '2031-01-01', 2031),
  ('pnrr_subcontract', 'test', 'u2', '${payer(9)}', 'PLATITOR 9', '${SMALL}', 'MIC', 4444444.44, '2031-01-01', 2031),
  ('pnrr_subcontract', 'test', 'u3', '${payer(1)}', 'PLATITOR 1', '${LEFT_OUT}', 'DOAR', 1000.00, '2031-01-01', 2031),
  ('pnrr_subcontract', 'test', 'u4', '${LEFT_OUT}', 'DOAR', '${payer(2)}', 'PLATITOR 2', 2000.00, '2031-01-01', 2031);
-- payment flows: three records, one, and two that add up to nothing
insert into flows.money_flows (flow_type, source_id, source_ref, payee_cui, payee_name, amount_ron, flow_year, attrs) values
  ('pnrr_payment', 'test', 'r1', '${RECORDS}', 'RIND', 30.50, 2024, '{"record_count": 3}'),
  ('pnrr_payment', 'test', 'r2', '${RECORDS}', 'RIND', 9.50, 2024, '{}'),
  ('pnrr_payment', 'test', 'r3', '${RECORDS}', 'RIND', 0.00, 2023, '{"record_count": 2}'),
  ('procurement_contract', 'test', 'r4', '${RECORDS}', 'RIND', 5.00, 2024, '{"record_count": 7}'),
  ('pnrr_payment', 'test', 'n1', '${NO_NUMBER}', 'RIND', 1.00, 2024, '{"record_count": 0}'),
  ('pnrr_payment', 'test', 'n2', '${NO_NUMBER}', 'RIND', 1.00, 2024, '{"record_count": -1}'),
  ('pnrr_payment', 'test', 'n3', '${NO_NUMBER}', 'RIND', 1.00, 2024, '{"record_count": "x"}'),
  ('pnrr_payment', 'test', 'n4', '${NO_NUMBER}', 'RIND', 1.00, 2024, '{"record_count": 2.5}'),
  ('pnrr_payment', 'test', 'n5', '${NO_NUMBER}', 'RIND', 1.00, 2024, '{"record_count": null}'),
  ('pnrr_payment', 'test', 'n6', '${NO_NUMBER}', 'RIND', 1.00, 2024, '{"record_count": 99999999999}');
-- Projection shape, including a zero net with two counted lines. Fresh payee for every condition.
insert into flows.money_flows (flow_type, source_id, source_ref, payee_cui, amount_ron, flow_year, attrs) values
  ('pnrr_payment','pnrr_payment_groups','pnrr_payment_group:00000000000000000000000000000001','9940011',0,2025,'{"record_count":2}'),
  ('pnrr_payment','pnrr_payment_groups','pnrr_payment_group:00000000000000000000000000000002','9940011',270.42,2025,'{"record_count":3}'),
  ('pnrr_payment','pnrr','pnrr_payment:ref-a','9940011',-12.14,2024,'{}'),
  ('pnrr_payment','pnrr','pnrr_payment:ref-b','9940012',23.22,2025,'{}'),
  ('pnrr_payment','pnrr_payment_groups','pnrr_payment_group:00000000000000000000000000000003','9940012',23.22,2025,'{"record_count":1}'),
  ('pnrr_payment','pnrr_payment_groups','pnrr_payment_group:00000000000000000000000000000004','9940013',21.00,2025,'{"record_count":0}'),
  ('pnrr_payment','pnrr','pnrr_payment_group:00000000000000000000000000000005','9940013',19.00,2024,'{}'),
  ('pnrr_payment','pnrr','pnrr_payment:ref-c','9940013',10.00,2023,'{"record_count":2}'),
  ('pnrr_payment','pnrr','pnrr_payment:ref-d','9940013',7.05,null,'{}');
-- The flows table permits a missing amount. It cannot cover any of a group's records.
insert into flows.money_flows (flow_type,source_id,source_ref,payee_cui,amount_ron,flow_year,attrs) values
  ('pnrr_payment','pnrr_payment_groups','pnrr_payment_group:00000000000000000000000000000006','9940014',null,2025,'{"record_count":3}'),
  ('pnrr_payment','pnrr_payment_groups','pnrr_payment_group:00000000000000000000000000000007','9940014',null,2024,'{"record_count":4}'),
  ('pnrr_payment','pnrr_payment_groups','pnrr_payment_group:00000000000000000000000000000008','9940014',16.35,2024,'{"record_count":2}'),
  ('pnrr_payment','pnrr_payment_groups','pnrr_payment_group:00000000000000000000000000000009','9940014',1,2023,'{}'),
  ('pnrr_payment','pnrr_payment_groups','pnrr_payment_group:00000000000000000000000000000010','9940014',2,2023,'{"record_count":2}');
-- canonical names: a public row replaces the flows-side name, a restricted row never does,
-- and a minted placeholder (name = own code) never does
insert into core.organizations (cui, name, kind, privacy_class, first_seen_source) values
  ('${payer(47)}', 'PRIMARIA CANONICA', 'public_entity', 'public', 'test'),
  ('${payer(46)}', 'NUME RESTRANS', 'company', 'restricted', 'test'),
  ('${payer(45)}', '${payer(45)}', 'unknown', 'public', 'test'),
  ('${payer(1)}', 'PRIMARIA UNU', 'public_entity', 'public', 'test');
`;

/** Months per year in the monthly summary: 2026 is incomplete, 2024 misses May; 2027 is annual only. */
const BUDGET_SEED = `
insert into budget.execution_line_items (reporting_year, reporting_month, entity_cui,
  main_creditor_cui, report_type, account_category, ytd_amount, monthly_amount, is_monthly, is_yearly)
select y, m, '99600' || e, null, 'r', case when e % 2 = 0 then 'vn' else 'ch' end, 10, 1, true, m = 12
  from generate_series(2022, 2026) y, generate_series(1, 12) m, generate_series(1, 3) e
 where not (y = 2026 and m > 10) and not (y = 2024 and m = 5);
insert into budget.execution_line_items (reporting_year, reporting_month, entity_cui,
  main_creditor_cui, report_type, account_category, ytd_amount, monthly_amount, is_monthly, is_yearly)
values (2026, 10, '9960001', null, 'r', 'vn', 10, 0, false, true),
-- a loaded 2027 in the annual summary only, so the latest complete year (2025) is not the
-- fallback (latest loaded minus one, 2026)
       (2027, 1, '9960001', null, 'r', 'vn', 10, 0, false, true);
refresh materialized view budget.mv_execution_reported_monthly;
refresh materialized view budget.mv_execution_reported_annual;
`;

let container: StartedPostgreSqlContainer | undefined;
let db: Kysely<ProdDatabase> | undefined;
let flows: FlowsRepo | undefined;

const it = (name: string, test: () => unknown): void => {
  vitestIt(name, async ({ skip }) => {
    if (flows === undefined) {
      if (process.env['TEST_E2E_REQUIRED'] === '1') throw new Error('container runtime required');
      skip();
    }
    await test();
  });
};

beforeAll(async () => {
  container = await startDisposablePostgres('public_money');
  if (container === undefined) return;
  const client = new pg.Client({ connectionString: container.getConnectionUri() });
  await client.connect();
  try {
    await client.query(
      'create schema core; create schema flows; create schema budget; create schema etl;'
    );
    await client.query(FLOWS_DDL);
    await client.query(BUDGET_DDL);
    await client.query(RECEIPTS_DDL);
    await client.query(SEED);
    await client.query(LISTS_SEED);
    await client.query(BUDGET_SEED);
    await client.query('analyze;');
  } finally {
    await client.end();
  }
  db = new Kysely<ProdDatabase>({
    dialect: new PostgresDialect({
      pool: new pg.Pool({ connectionString: container.getConnectionUri(), max: 4 }),
    }),
  });
  flows = makeFlowsRepo(db, { warn: (...line) => warned.push(line) });
}, 120_000);

afterAll(async () => {
  await teardownDisposablePostgres(container, () => db?.destroy());
});

/** What the repository logged. */
const warned: unknown[][] = [];

// ── helpers ───────────────────────────────────────────────────────────────────

const repo = (): FlowsRepo => {
  if (flows === undefined) throw new Error('no database');
  return flows;
};

/** The pair the single read replaced, exactly as Company.publicMoney called it. */
const pair = async (cui: string, options?: FlowReadOptions) => {
  const [summary, payers] = await Promise.all([
    repo().getFlowSummary(cui, 'in', true, options),
    repo().getTopCounterparties(cui, 'in', 50, options),
  ]);
  return { summary: summary._unsafeUnwrap(), topPayers: payers._unsafeUnwrap() };
};

const single = async (cui: string, options?: FlowReadOptions) =>
  (await repo().getIncomingMoney(cui, 50, options))._unsafeUnwrap();

/** The pair's per-type rows had no order; compare them by type. */
const byType = (summary: FlowSummary) =>
  [...summary.byFlowType].sort((a, b) => a.flowType.localeCompare(b.flowType));

const scalars = (summary: FlowSummary) => ({
  direction: summary.direction,
  count: summary.count,
  knownAmountCount: summary.knownAmountCount,
  totalAmountRon: summary.totalAmountRon,
  minYear: summary.minYear,
  maxYear: summary.maxYear,
});

/** Direct acquisitions stand in the table, and in no answer: left out or not, all is the same. */
const OPTIONS: readonly [string, FlowReadOptions | undefined][] = [
  ['every flow type', undefined],
  ['the D6 exclusion', { excludeFlowTypes: ['direct_acquisition'] }],
];

// ── publicMoney ───────────────────────────────────────────────────────────────

describe('getIncomingMoney on real DDL: the pair figures, on one connection', () => {
  for (const [label, options] of OPTIONS) {
    it(`summary, per type and per year equal the pair (${label})`, async () => {
      const before = await pair(BIG, options);
      const after = await single(BIG, options);
      expect(scalars(after.summary)).toEqual(scalars(before.summary));
      expect(byType(after.summary)).toEqual(byType(before.summary));
      // Both reads share their totals statement, so the figures of the fixture stand here too.
      expect(scalars(after.summary)).toEqual({
        ...{ direction: 'in', count: 107, knownAmountCount: 103, totalAmountRon: null },
        ...{ minYear: 2019, maxYear: 2024 },
      });
      expect(after.summary.byYear.map((row) => [row.year, row.count, row.totalAmountRon])).toEqual([
        [2024, 18, '19096900.87'],
        [2023, 22, '203012.00'],
        [2022, 9, '7969785.77'],
        [2021, 16, '184012.00'],
        [2020, 16, '176012.00'],
        [2019, 7, '168007.00'],
        [null, 15, '7.50'],
        [null, 4, '0'],
      ]);
      // The pair ordered the per-year rows (year desc, then sum desc); the fixture has no
      // equal sums within a year, so the order must match too.
      expect(after.summary.byYear).toEqual(before.summary.byYear);
      expect(after.summary.knownAmountCount).toBeLessThan(after.summary.count);
      // The years hold every record once, with its amount or without one.
      const inYears = (field: 'count' | 'knownAmountCount') =>
        after.summary.byYear.reduce((sum, row) => sum + row[field], 0);
      expect(inYears('count')).toBe(after.summary.count);
      expect(inYears('knownAmountCount')).toBe(after.summary.knownAmountCount);
      // The per-type rows come largest total first; a type with no known amount (a null
      // sum, served as '0') comes last. The pair had no order here.
      expect(after.summary.byFlowType.map((row) => row.flowType)).toEqual([
        ...['procurement_contract', 'pnrr_payment'],
      ]);
      expect(after.summary.byYear.some((row) => row.year === null)).toBe(true);
    });

    it(`top payers equal the pair above the tie, and take the tied places by code (${label})`, async () => {
      const before = (await pair(BIG, options)).topPayers;
      const after = (await single(BIG, options)).topPayers;
      expect(after).toHaveLength(50);
      expect(before).toHaveLength(50);
      const untied = (list: readonly Counterparty[]) =>
        list.filter((party) => !TIED.includes(party.cui));
      expect(untied(after)).toEqual(untied(before));
      // The tied payers fill the last places; the new read takes the lowest codes.
      const tiedAfter = after.filter((party) => TIED.includes(party.cui));
      const tiedBefore = before.filter((party) => TIED.includes(party.cui));
      expect(tiedAfter.map((party) => party.cui)).toEqual(
        [...TIED].sort().slice(0, tiedAfter.length)
      );
      expect(tiedAfter.length).toBe(tiedBefore.length);
      expect(new Set(tiedAfter.map((p) => p.totalAmountRon))).toEqual(new Set(['500.00']));
    });
  }

  it('has no total over several kinds of money, and the sum of the only one', async () => {
    expect((await single(SMALL)).summary.totalAmountRon).toBeNull();
    const oneKind = { excludeFlowTypes: ['pnrr_commitment'] };
    const after = (await single(SMALL, oneKind)).summary;
    expect(after.byFlowType.map((row) => row.flowType)).toEqual(['procurement_contract']);
    expect(after.totalAmountRon).toBe('200.25');
    expect((await pair(SMALL, oneKind)).summary.totalAmountRon).toBe('200.25');
  });

  it('ranks a payer once per kind of money, never with a sum over its kinds', async () => {
    const rows = (await single(SMALL)).topPayers;
    expect(rows.map((row) => [row.cui, row.flowType, row.totalAmountRon])).toEqual([
      [payer(1), 'procurement_contract', '120.00'],
      [payer(2), 'procurement_contract', '80.25'],
      [payer(3), 'pnrr_commitment', '0'],
    ]);
    // Equal sums of one payer: by the name of the kind.
    expect((await single(TWO_KINDS)).topPayers.map((row) => row.flowType)).toEqual([
      ...['pnrr_payment', 'procurement_contract'],
    ]);
  });

  it('leaves out a party without a code or with a 13-digit code, keeps a 10-character one', async () => {
    const after = (await single(BIG)).topPayers.map((party) => party.cui);
    expect(after).not.toContain(LONG);
    expect(after).toContain(TEN);
    expect(after.every((cui) => cui !== null)).toBe(true);
  });

  it('names a payer canonically from a public row only, never from a placeholder', async () => {
    const after = (await single(BIG)).topPayers;
    const name = (cui: string) => after.find((party) => party.cui === cui)?.name;
    expect(name(payer(47))).toBe('PRIMARIA CANONICA');
    expect(name(payer(46))).toBe('PLATITOR 46 (B)');
    expect(name(payer(45))).toBe('PLATITOR 45 (B)');
  });

  for (const [label, options] of OPTIONS) {
    it(`a payee with fewer payers than the cut answers exactly as the pair (${label})`, async () => {
      const before = await pair(SMALL, options);
      const after = await single(SMALL, options);
      expect(scalars(after.summary)).toEqual(scalars(before.summary));
      expect(byType(after.summary)).toEqual(byType(before.summary));
      expect(after.summary.byYear).toEqual(before.summary.byYear);
      expect(after.topPayers).toEqual(before.topPayers);
      expect(after.topPayers[0]?.name).toBe('PRIMARIA UNU');
    });
  }

  it('a kind without allocated amounts stands in no read, alone or beside others', async () => {
    const KIND = 'pnrr_subcontract';
    const stored = await sql<{ n: string }>`select count(*) as n from flows.money_flows
      where flow_type = ${KIND}`.execute(db!);
    expect(Number(stored.rows[0]?.n)).toBe(4);
    // Alone: as a code without any flow, in both directions.
    expect(await single(LEFT_OUT)).toEqual(await single(EMPTY));
    for (const direction of ['in', 'out'] as const) {
      const summary = (await repo().getFlowSummary(LEFT_OUT, direction, true))._unsafeUnwrap();
      expect(summary).toEqual(
        (await repo().getFlowSummary(EMPTY, direction, true))._unsafeUnwrap()
      );
      expect((await repo().getTopCounterparties(LEFT_OUT, direction, 10))._unsafeUnwrap()).toEqual(
        []
      );
      const listed = await repo().listFlows(LEFT_OUT, { direction, limit: 10 });
      expect(listed._unsafeUnwrap().items).toEqual([]);
    }
    expect((await repo().getCounterpartyNetwork(LEFT_OUT, 2, 10))._unsafeUnwrap().edges).toEqual(
      []
    );
    // Beside others: no year of it, no amount of it, also when it is asked for.
    for (const cui of [BIG, SMALL]) {
      const { summary, topPayers } = await single(cui);
      expect(summary.maxYear).toBe(2024);
      expect(JSON.stringify([summary, topPayers])).not.toMatch(/pnrr_subcontract|5555555|4444444/u);
    }
    const kinds = (await repo().aggregateFlows('flow_type', {}))._unsafeUnwrap();
    expect(kinds.map(({ key }) => key)).not.toContain(KIND);
    expect((await repo().aggregateFlows('year', { flowType: KIND }))._unsafeUnwrap()).toEqual([]);
    const asked = await repo().listFlows(BIG, { direction: 'in', limit: 10, flowType: KIND });
    expect(asked._unsafeUnwrap().items).toEqual([]);
  });

  it('counts a payment flow as the records it stands for, and adds its amount once', async () => {
    const row = (flowType: string, count: number, totalAmountRon: string) => ({
      ...{ flowType, count, knownAmountCount: count, totalAmountRon },
    });
    const { summary } = await single(RECORDS);
    expect(summary).toEqual({
      ...{ direction: 'in', count: 7, knownAmountCount: 7, totalAmountRon: null },
      ...{ minYear: 2023, maxYear: 2024 },
      byFlowType: [row('pnrr_payment', 6, '40.00'), row('procurement_contract', 1, '5.00')],
      byYear: [
        {
          year: 2024,
          ...row('pnrr_payment', 4, '40.00'),
          pnrrPayment: { flowRows: 2, countBasis: 'unknown' },
        },
        { year: 2024, ...row('procurement_contract', 1, '5.00') },
        {
          year: 2023,
          ...row('pnrr_payment', 2, '0.00'),
          pnrrPayment: { flowRows: 1, countBasis: 'unknown' },
        },
      ],
    });
    expect((await pair(RECORDS)).summary).toEqual(summary);
    expect((await repo().getFlowSummary(RECORDS, 'in'))._unsafeUnwrap()).toEqual({
      ...summary,
      byYear: [],
    });
  });

  it('distinguishes stored groups from counted lines without doubling their net', async () => {
    const { summary } = await single('9940011');
    expect(summary.byYear).toEqual([
      {
        year: 2025,
        flowType: 'pnrr_payment',
        count: 5,
        knownAmountCount: 5,
        totalAmountRon: '270.42',
        pnrrPayment: { flowRows: 2, countBasis: 'nonzero_grouped_lines' },
      },
      {
        year: 2024,
        flowType: 'pnrr_payment',
        count: 1,
        knownAmountCount: 1,
        totalAmountRon: '-12.14',
        pnrrPayment: { flowRows: 1, countBasis: 'nonzero_payment_references' },
      },
    ]);
    expect(summary.totalAmountRon).toBe('258.28');
    expect((await pair('9940011')).summary).toEqual(summary);
    expect(
      (await single('9940011', { excludeFlowTypes: ['pnrr_payment'] })).summary.byYear
    ).toEqual([]);
  });

  it('identifies mixed projections and leaves malformed or undated evidence unresolved', async () => {
    const mixed = await single('9940012');
    expect(mixed.summary.byYear[0]).toMatchObject({
      pnrrPayment: { countBasis: 'mixed', flowRows: 2 },
    });
    const unknown = await single('9940013');
    expect(unknown.summary.byYear.map((row) => row.pnrrPayment?.countBasis)).toEqual([
      'unknown',
      'unknown',
      'unknown',
      'unknown',
    ]);
    expect(JSON.stringify([mixed, unknown])).not.toMatch(
      /ref-b|pnrr_payment_group:|source_ref|source_id/u
    );
  });

  it('does not count missing group amounts as known or turn them into a reported zero', async () => {
    const { summary } = await single('9940014');
    expect(summary.byYear).toMatchObject([
      {
        year: 2025,
        count: 3,
        knownAmountCount: 0,
        totalAmountRon: '0',
        pnrrPayment: { countBasis: 'unknown' },
      },
      {
        year: 2024,
        count: 6,
        knownAmountCount: 2,
        totalAmountRon: '16.35',
        pnrrPayment: { countBasis: 'unknown' },
      },
      {
        year: 2023,
        count: 3,
        knownAmountCount: 3,
        totalAmountRon: '3.00',
        pnrrPayment: { countBasis: 'unknown' },
      },
    ]);
    expect((await pair('9940014')).summary).toEqual(summary);
    expect(summary).toMatchObject({ count: 12, knownAmountCount: 5, totalAmountRon: '19.35' });
  });

  it('counts a payment flow once where its number of records is none', async () => {
    const { summary } = await single(NO_NUMBER);
    expect(summary).toMatchObject({ count: 6, knownAmountCount: 6, totalAmountRon: '6.00' });
    expect((await pair(NO_NUMBER)).summary).toEqual(summary);
  });

  it('a payee without flows answers as the pair: zeros, no breakdown, no payer', async () => {
    const before = await pair(EMPTY);
    const after = await single(EMPTY);
    // The table alone knows nothing of the direct purchases (`withDirectPurchases`).
    expect(after).toEqual({ ...before, directPurchasesThrough: null });
    expect(after.summary.count).toBe(0);
    expect(after.summary.totalAmountRon).toBe('0');
  });
});

// ── the day of the commitments' list ──────────────────────────────────────────

describe("the day of the list a party's PNRR commitments were taken from", () => {
  interface Receipt {
    readonly release?: string;
    readonly outcome?: string;
    readonly mode?: string;
    readonly status?: string;
    readonly endedAt?: string;
    readonly source?: string;
    readonly notes?: string;
  }
  /** The loader's receipts, oldest first: one day after the other unless it says when it ended. */
  const receipts = async (...list: readonly Receipt[]) => {
    await sql`truncate etl.load_runs`.execute(db!);
    for (const [index, one] of list.entries()) {
      const notes =
        one.notes ??
        JSON.stringify({
          ...{ outcome: one.outcome ?? 'ok', mode: one.mode ?? 'sync' },
          ...{ release: one.release ?? RELEASE_A, plan: 'p', reason: null },
        });
      await sql`insert into etl.load_runs (source_id, target_table, status, finished_at, notes)
        values (${one.source ?? 'pnrr_release_projects'}, 'flows.money_flows', ${one.status ?? 'succeeded'},
                ${one.endedAt ?? `2026-04-${String(index + 1).padStart(2, '0')}T08:00:00Z`}, ${notes})`.execute(
        db!
      );
    }
  };
  const ASKED: FlowReadOptions = { commitmentsDay: true };
  const dayOf = async (cui: string) => (await single(cui, ASKED)).commitmentsAsOf;

  it("is the ministry's own day of the list, from the release the last run names", async () => {
    await receipts({ release: RELEASE_A });
    expect(await dayOf(LISTED)).toBe('2026-03-01');
    await receipts({ release: RELEASE_A }, { release: RELEASE_B });
    expect(await dayOf(LISTED)).toBe('2026-03-15');
  });

  it('is the same day when the last run found nothing to write', async () => {
    await receipts({ release: RELEASE_A }, { release: RELEASE_B, outcome: 'nothing' });
    expect(await dayOf(LISTED)).toBe('2026-03-15');
  });

  it('stays the day of the rows while a newer list waits', async () => {
    const later = { release: RELEASE_B };
    await receipts(
      { release: RELEASE_A },
      { ...later, outcome: 'stopped', status: 'failed' },
      { ...later, outcome: 'dry run', status: 'dry_run' },
      { ...later, outcome: 'not switched' },
      { ...later, status: 'running' },
      { ...later, source: 'pnrr' },
      { notes: 'closed by hand' },
      { notes: '{closed by hand' }
    );
    expect(await dayOf(LISTED)).toBe('2026-03-01');
  });

  it('goes by the end of a run, not by its number', async () => {
    await receipts({ release: RELEASE_B, endedAt: '2026-04-09T08:00:00Z' }, { release: RELEASE_A });
    expect(await dayOf(LISTED)).toBe('2026-03-15');
  });

  it('is none after the way back, without a receipt, and for a release nobody knows', async () => {
    await receipts({ release: RELEASE_A }, { release: RELEASE_A, mode: 'switch-back' });
    expect(await dayOf(LISTED)).toBeNull();
    await receipts();
    expect(await dayOf(LISTED)).toBeNull();
    await receipts({ release: 'another' });
    expect(await dayOf(LISTED)).toBeNull();
  });

  it('is none for a release whose list has no day', async () => {
    await receipts({ release: RELEASE_A });
    const set = (day: string | null) =>
      sql`update etl.pnrr_release_lanes set as_of = ${day}::timestamptz
           where release_id = ${RELEASE_A} and lane = 'mipe_projects'`.execute(db!);
    try {
      for (const day of [null, 'infinity', '-infinity']) {
        await set(day);
        expect(await dayOf(LISTED)).toBeNull();
      }
    } finally {
      await set('2026-03-01T22:30:00Z');
    }
    expect(await dayOf(LISTED)).toBe('2026-03-01');
  });

  it('is none for rows of the list before it, alone or beside new ones, and without commitments', async () => {
    await receipts({ release: RELEASE_A, mode: 'switch' });
    expect(await dayOf(LISTED)).toBe('2026-03-01');
    for (const cui of [OLD_LIST, BOTH_LISTS, TWO_KINDS, EMPTY]) expect(await dayOf(cui)).toBeNull();
  });

  it('changes nothing else of the answer, and is read only when asked for', async () => {
    await receipts({ release: RELEASE_A });
    const without = await single(LISTED);
    expect(without).not.toHaveProperty('commitmentsAsOf');
    expect(await single(LISTED, ASKED)).toEqual({ ...without, commitmentsAsOf: '2026-03-01' });
    expect(without.summary.totalAmountRon).toBe('150.00');
  });

  it('is none, with a line in the log, when it alone cannot be read: the sums stay', async () => {
    await receipts({ release: RELEASE_A });
    const without = await single(LISTED);
    expect(warned).toEqual([]);
    await sql`alter table etl.load_runs rename to load_runs_away`.execute(db!);
    try {
      expect(await single(LISTED, ASKED)).toEqual({ ...without, commitmentsAsOf: null });
      expect(warned).toEqual([[{ code: '42P01' }, expect.stringContaining('commitments')]]);
      // Not asked for, or a party without commitments: no read, so nothing fails.
      expect(await single(LISTED)).toEqual(without);
      expect(await dayOf(TWO_KINDS)).toBeNull();
      expect(warned).toHaveLength(1);
    } finally {
      await sql`alter table etl.load_runs_away rename to load_runs`.execute(db!);
    }
    expect(await dayOf(LISTED)).toBe('2026-03-01');
  });
});

// ── budget asOf ───────────────────────────────────────────────────────────────

/** The complete-year statement asOf used before (it grouped the whole monthly summary). */
const oldCompleteYear = async (): Promise<number | null> => {
  if (db === undefined) throw new Error('no database');
  const { rows } = await sql<{ latest_complete: number | null }>`
    select max(year) as latest_complete from (
      select year, count(distinct month) as mc
      from budget.mv_execution_reported_monthly group by year
    ) y where y.mc >= 12
  `.execute(db);
  return rows[0]?.latest_complete ?? null;
};

describe('budget asOf on the real reported-execution summaries', () => {
  it('finds the same latest complete year as the old grouping, past an incomplete newest year', async () => {
    if (db === undefined) throw new Error('no database');
    const asOf = (await makeBudgetRepo(db).asOf())._unsafeUnwrap();
    expect(await oldCompleteYear()).toBe(2025);
    expect(asOf.latestCompleteYear).toBe(2025);
    expect(asOf.latestLoadedYear).toBe(2027);
  });

  it('skips a year with a missing month, as the old grouping did', async () => {
    if (db === undefined) throw new Error('no database');
    await sql`delete from budget.execution_line_items where reporting_year = 2025 and reporting_month = 7`.execute(
      db
    );
    await sql`refresh materialized view budget.mv_execution_reported_monthly`.execute(db);
    const asOf = (await makeBudgetRepo(db).asOf())._unsafeUnwrap();
    // 2026 incomplete, 2025 now misses July, 2024 misses May: 2023 (not the fallback, 2026).
    expect(await oldCompleteYear()).toBe(2023);
    expect(asOf.latestCompleteYear).toBe(2023);
  });
});
