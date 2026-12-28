/**
 * Direct purchases among the money flows, on real table definitions and through two logins, as in
 * production: the kernel's, which has no right on the purchase release, and the procurement one, which
 * has the rights the API holds there and no other. So a read on the wrong connection, or of a relation
 * or a column without a right, fails here.
 *
 * The purchases of a flow answer come from the release alone: the flow table still holds its old rows
 * of that kind, with sums that would show in any figure.
 */
import { readFileSync } from 'node:fs';

import { Kysely, PostgresDialect, sql } from 'kysely';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it as vitestIt } from 'vitest';

import { makeDirectPurchasesRepo } from '@/modules/shared/shell/repo/direct-purchases-repo.js';
import { makeDisclosedReadRepos } from '@/modules/shared/shell/repo/supplier-disclosure-repo.js';

import { startDisposablePostgres, teardownDisposablePostgres } from './disposable-postgres.js';

import type { ProdDatabase } from '@/modules/shared/index.js';
import type { StartedPostgreSqlContainer } from '@testcontainers/postgresql';

const read = (name: string): string =>
  readFileSync(new URL(`../fixtures/flows/${name}`, import.meta.url), 'utf8');

/** A company with purchases, contracts and old rows of the flow table. */
const SHOWN = '9940001';
/** The same purchases, of a supplier that is not disclosed. */
const HIDDEN = '9940002';
/** Disclosed, but the names view does not show its code. */
const NOT_CLEARED = '9940003';
/** Disclosed, without a row in the names view. */
const NO_NAME_ROW = '9940004';
/** Disclosed, and none of its offers was accepted. */
const REFUSED = '9940005';
/** Never a supplier. */
const NEVER = '9940006';
/** Disclosed; its purchases add up to nothing. */
const ZERO = '9940007';
const BUYER = '9950001';
const OTHER_BUYER = '9950002';
/** Longer than a served code. */
const LONG_BUYER = '99500030009';
const THROUGH = '2026-11-28';

const SUPPLIERS = [SHOWN, HIDDEN, NOT_CLEARED, NO_NAME_ROW, REFUSED, ZERO];
const refOf = (cui: string) =>
  `(select supplier_id from procurement_v3.supplier_privacy where fiscal_code_clean = '${cui}')`;
/** What HIDDEN and the two uncleared codes have too: they must not differ from NEVER. */
const purchasesOf = (cui: string) => `
insert into procurement_v3.da_rollup_supplier_month values
  (${refOf(cui)}, '2025-03-01', 5, 3, 300.10, 0),
  (${refOf(cui)}, '2025-07-01', 1, 1, 0.20, 1),
  (${refOf(cui)}, '2018-01-01', 2, 2, 50.00, 0),
  (${refOf(cui)}, '2017-12-01', 4, 4, 7777.00, 0),
  (${refOf(cui)}, '2024-01-01', 9, 0, 0, 0),
  (${refOf(cui)}, null, 2, 1, 1.05, 0);
insert into procurement_v3.da_rollup_authority_supplier_month values
  (${refOf(cui)}, '${BUYER}', '2025-03-01', 'CJ', 'Nord-Vest', 5, 3, 300.10, 0),
  (${refOf(cui)}, '${OTHER_BUYER}', '2025-07-01', null, null, 1, 1, 0.20, 1),
  (${refOf(cui)}, '${OTHER_BUYER}', '2018-01-01', null, null, 2, 2, 50.00, 0),
  (${refOf(cui)}, '${BUYER}', '2017-12-01', 'CJ', 'Nord-Vest', 4, 4, 7777.00, 0),
  (${refOf(cui)}, '${LONG_BUYER}', '2025-03-01', null, null, 1, 1, 8888.00, 0),
  (${refOf(cui)}, null, null, null, null, 2, 1, 1.05, 0);`;

const SEED = `
insert into procurement_v3.supplier_privacy (fiscal_code_clean, supplier_kind, public) values
  ${SUPPLIERS.map((cui) =>
    cui === HIDDEN ? `('${cui}', 'sole_trader', false)` : `('${cui}', 'company', true)`
  ).join(', ')};
insert into procurement_v3.supplier_name_rows values
  ('${SHOWN}', true), ('${HIDDEN}', true), ('${NOT_CLEARED}', true), ('${NOT_CLEARED}', null),
  ('${REFUSED}', true), ('${ZERO}', true);
${[SHOWN, HIDDEN, NOT_CLEARED, NO_NAME_ROW].map(purchasesOf).join('\n')}
insert into procurement_v3.da_rollup_supplier_month values
  (${refOf(REFUSED)}, '2025-03-01', 7, 0, 0, 0),
  (${refOf(ZERO)}, '2025-03-01', 2, 2, 0, 2),
  -- the suppliers without a number of their own: every withheld one, and none
  (0, '2025-03-01', 1000, 1000, 123456.00, 0),
  (null, '2025-03-01', 1000, 1000, 654321.00, 0);
insert into procurement_v3.da_rollup_authority_month values
  ('${BUYER}', '2025-03-01', 1005, 1003, 123756.10, 0),
  ('${BUYER}', '2017-12-01', 4, 4, 7777.00, 0),
  ('${BUYER}', null, 3, 0, 0, 0);
insert into procurement_v3.da_purchases values
  ('p1', 'elicitatie_api_pub', '${THROUGH}', true), ('p2', 'elicitatie_api_pub', '2026-12-05', false),
  ('p3', 'elicitatie_api_pub', null, true), ('p4', 'elicitatie_api_pub', '2025-03-04', true);
insert into procurement_v3.da_release values ('2026-12-06T03:40:00Z');
insert into flows.money_flows (flow_type, source_id, source_ref, payer_cui, payer_name, payee_cui, payee_name,
                               amount_ron, flow_date, flow_year) values
  ${[SHOWN, HIDDEN, NEVER]
    .map(
      (cui) => `
  ('procurement_contract', 'test', 'c-${cui}', '${BUYER}', 'CUMPARATOR', '${cui}', 'FIRMA', 40.00, '2025-02-01', 2025),
  ('direct_acquisition', 'test', 'o-${cui}', '${BUYER}', 'CUMPARATOR', '${cui}', 'FIRMA', 999000.00, '2011-02-01', 2011),
  ('direct_acquisition', 'test', 'n-${cui}', '${BUYER}', 'CUMPARATOR', '${cui}', 'FIRMA', 888000.00, '2025-02-01', 2025)`
    )
    .join(',')};
insert into core.organizations (cui, name, kind, privacy_class, first_seen_source) values
  ('${BUYER}', 'COMUNA EXEMPLU', 'public_entity', 'public', 'test');
`;

/** The kernel's login reads the flows and the directory; the other what the API may read there. */
const LOGINS = `
create role kernel_reader login password 'kernel_reader';
grant usage on schema flows, core to kernel_reader;
grant select on all tables in schema flows, core to kernel_reader;
create role procurement_reader login password 'procurement_reader';
grant usage on schema procurement_v3, core to procurement_reader;
grant select (data_as_of) on procurement_v3.da_release to procurement_reader;
grant select (purchase_id, source_name, finalization_day, counted) on procurement_v3.da_purchases to procurement_reader;
grant select on procurement_v3.da_rollup_supplier_month, procurement_v3.da_rollup_authority_month,
  procurement_v3.da_rollup_authority_supplier_month, procurement_v3.supplier_disclosure,
  procurement_v3.supplier_names_public to procurement_reader;`;

let container: StartedPostgreSqlContainer | undefined;
let owner: Kysely<ProdDatabase> | undefined;
let kernelDb: Kysely<ProdDatabase> | undefined;
let procurementDb: Kysely<ProdDatabase> | undefined;

const it = (name: string, test: () => unknown): void => {
  vitestIt(name, async ({ skip }) => {
    if (container === undefined) skip();
    await test();
  });
};

const open = (uri: string, login?: string): Kysely<ProdDatabase> => {
  const url = new URL(uri);
  if (login !== undefined) {
    url.username = login;
    url.password = login;
  }
  return new Kysely<ProdDatabase>({
    dialect: new PostgresDialect({ pool: new pg.Pool({ connectionString: url.href, max: 4 }) }),
  });
};

beforeAll(async () => {
  container = await startDisposablePostgres('direct_purchases');
  if (container === undefined) return;
  const uri = container.getConnectionUri();
  const client = new pg.Client({ connectionString: uri });
  await client.connect();
  try {
    await client.query('create schema core; create schema flows;');
    await client.query(read('public-money-ddl.sql'));
    await client.query(read('direct-purchases-ddl.sql'));
    await client.query(SEED);
    await client.query(LOGINS);
    await client.query('analyze;');
  } finally {
    await client.end();
  }
  owner = open(uri);
  kernelDb = open(uri, 'kernel_reader');
  procurementDb = open(uri, 'procurement_reader');
}, 120_000);

afterAll(async () => {
  await teardownDisposablePostgres(
    container,
    () => owner?.destroy(),
    () => kernelDb?.destroy(),
    () => procurementDb?.destroy()
  );
});

const dbs = () => {
  if (owner === undefined || kernelDb === undefined || procurementDb === undefined)
    throw new Error('no database');
  return { owner, kernelDb, procurementDb };
};
/** The kernel's own composition: the flow table, the release beside it, the disclosure gate. */
const flows = (enforced = true, grant = dbs().procurementDb) =>
  makeDisclosedReadRepos(dbs().kernelDb, enforced, { warn: () => undefined }, grant).flowsRepo;
const moneyOf = async (cui: string) => (await flows().getIncomingMoney(cui, 50))._unsafeUnwrap();

const CONTRACTS = {
  ...{ flowType: 'procurement_contract', count: 1, knownAmountCount: 1, totalAmountRon: '40.00' },
};

describe('direct purchases among the money flows, on two logins', () => {
  it('the logins hold what the test says: neither reads the other side', async () => {
    const denied = (db: Kysely<ProdDatabase>, table: string) =>
      expect(sql`select count(*) from ${sql.table(table)}`.execute(db)).rejects.toThrow(
        /permission denied/u
      );
    await denied(dbs().kernelDb, 'procurement_v3.da_rollup_supplier_month');
    await denied(dbs().procurementDb, 'flows.money_flows');
    await denied(dbs().procurementDb, 'core.organizations');
    await denied(dbs().procurementDb, 'procurement_v3.supplier_privacy');
  });

  it('gives a supplier its counted purchases since 2018 by year, beside its contracts', async () => {
    const { summary, topPayers, directPurchasesThrough } = await moneyOf(SHOWN);
    expect(summary).toEqual({
      ...{ direction: 'in', count: 8, knownAmountCount: 8, totalAmountRon: null },
      ...{ minYear: 2018, maxYear: 2025 },
      byFlowType: [
        {
          ...{ flowType: 'direct_acquisition', count: 7, knownAmountCount: 7 },
          totalAmountRon: '351.35',
        },
        CONTRACTS,
      ],
      byYear: [
        {
          ...{ year: 2025, flowType: 'direct_acquisition', count: 4, knownAmountCount: 4 },
          totalAmountRon: '300.30',
        },
        { year: 2025, ...CONTRACTS },
        {
          ...{ year: 2018, flowType: 'direct_acquisition', count: 2, knownAmountCount: 2 },
          totalAmountRon: '50.00',
        },
        {
          ...{ year: null, flowType: 'direct_acquisition', count: 1, knownAmountCount: 1 },
          totalAmountRon: '1.05',
        },
      ],
    });
    expect(topPayers).toEqual([
      {
        ...{ cui: BUYER, name: 'COMUNA EXEMPLU', flowType: 'direct_acquisition' },
        ...{ totalAmountRon: '300.10', flowCount: 3 },
      },
      {
        ...{ cui: OTHER_BUYER, name: null, flowType: 'direct_acquisition' },
        ...{ totalAmountRon: '50.20', flowCount: 3 },
      },
      {
        ...{ cui: BUYER, name: 'COMUNA EXEMPLU', flowType: 'procurement_contract' },
        ...{ totalAmountRon: '40.00', flowCount: 1 },
      },
    ]);
    // The newest counted purchase: neither a later one that is not counted nor the last write.
    expect(directPurchasesThrough).toBe(THROUGH);
  });

  it('gives the summary of an entity the same purchases, in both directions', async () => {
    const received = (await flows().getFlowSummary(`00${SHOWN}`, 'in', true))._unsafeUnwrap();
    // The flow table knows the code without the zeros only.
    expect(received.byFlowType.map((row) => row.totalAmountRon)).toEqual(['351.35']);
    const paid = (await flows().getFlowSummary(BUYER, 'out', true))._unsafeUnwrap();
    // The buyer's sum keeps the purchases from suppliers that are not shown, and names none.
    expect(paid.byFlowType).toEqual([
      {
        ...{ flowType: 'direct_acquisition', count: 1003, knownAmountCount: 1003 },
        totalAmountRon: '123756.10',
      },
      { ...CONTRACTS, count: 3, knownAmountCount: 3, totalAmountRon: '120.00' },
    ]);
    expect(paid).toMatchObject({ minYear: 2025, maxYear: 2025, totalAmountRon: null });
    const payees = (await flows().getTopCounterparties(BUYER, 'out', 50))._unsafeUnwrap();
    expect(payees.every((party) => party.flowType === 'procurement_contract')).toBe(true);
  });

  it('gives a supplier that is not shown the answer of a company that never sold', async () => {
    const never = await moneyOf(NEVER);
    expect(never.summary.byFlowType).toEqual([CONTRACTS]);
    expect(never.directPurchasesThrough).toBe(THROUGH);
    expect(await moneyOf(HIDDEN)).toEqual(never);
    // Without contracts, the same for a code the names view does not clear.
    for (const cui of [NOT_CLEARED, NO_NAME_ROW, REFUSED]) {
      const money = await moneyOf(cui);
      expect(money.summary, cui).toMatchObject({ count: 0, byFlowType: [], byYear: [] });
      expect(money.directPurchasesThrough, cui).toBe(THROUGH);
      expect(money.topPayers, cui).toEqual([]);
    }
    for (const read of [
      flows().getFlowSummary(HIDDEN, 'in', true),
      flows().getTopCounterparties(HIDDEN, 'in', 50),
    ]) {
      expect(JSON.stringify((await read)._unsafeUnwrap())).not.toContain('direct_acquisition');
    }
    // The reader holds the gates itself, also where the gate around it is off.
    const open = (await flows(false).getIncomingMoney(HIDDEN, 50))._unsafeUnwrap();
    expect(open).toEqual(never);
  });

  it('never returns a direct purchase of the flow table, whatever it is asked', async () => {
    const stored = await sql<{ n: string }>`select count(*) as n from flows.money_flows
      where flow_type = 'direct_acquisition'`.execute(dbs().owner);
    expect(Number(stored.rows[0]?.n)).toBe(6);
    for (const enforced of [true, false]) {
      const repo = flows(enforced);
      for (const flowType of [undefined, 'direct_acquisition']) {
        const listed = await repo.listFlows(SHOWN, {
          ...{ direction: 'in' as const, limit: 50 },
          ...(flowType !== undefined && { flowType }),
        });
        const kinds = listed._unsafeUnwrap().items.map((flow) => flow.flowType);
        expect(kinds).toEqual(flowType === undefined ? ['procurement_contract'] : []);
      }
      const network = (await repo.getCounterpartyNetwork(SHOWN, 2, 50))._unsafeUnwrap();
      // The one contract: an old row would be added to its amount.
      expect(network.edges.map((edge) => [edge.payerCui, edge.payeeCui])).toContainEqual([
        BUYER,
        SHOWN,
      ]);
      for (const edge of network.edges) {
        expect(edge).toMatchObject({ totalAmount: '40.00', flowCount: 1 });
      }
      const kinds = (await repo.aggregateFlows('flow_type', {}))._unsafeUnwrap();
      expect(kinds.map((group) => group.key)).toEqual(['procurement_contract']);
    }
  });

  it('begins with the first served day of the release, once this login may read it', async () => {
    const { owner: db } = dbs();
    const yearsOf = async () => {
      const received = (await flows().getFlowSummary(SHOWN, 'in', true))._unsafeUnwrap();
      const paid = (await flows().getFlowSummary(BUYER, 'out', true))._unsafeUnwrap();
      return { received: received.byYear, paid: paid.byYear };
    };
    const before = await yearsOf();
    expect(JSON.stringify(before)).not.toContain('7777');
    try {
      await sql`alter table procurement_v3.da_release add column da_day_from date`.execute(db);
      expect(await yearsOf()).toEqual(before);
      await sql`update procurement_v3.da_release set da_day_from = '2017-01-01'`.execute(db);
      expect(await yearsOf()).toEqual(before);
      await sql`grant select (da_day_from) on procurement_v3.da_release to procurement_reader`.execute(
        db
      );
      const row = {
        year: 2017,
        flowType: 'direct_acquisition',
        count: 4,
        totalAmountRon: '7777.00',
      };
      const after = await yearsOf();
      expect(after.received).toContainEqual({ ...row, knownAmountCount: 4 });
      expect(after.paid).toContainEqual({ ...row, knownAmountCount: 4 });
      const payers = (await flows().getTopCounterparties(SHOWN, 'in', 50))._unsafeUnwrap();
      expect(payers[0]).toMatchObject({ cui: BUYER, totalAmountRon: '8077.10', flowCount: 7 });

      // A purchase that is not served yet is no newest day either.
      await sql`update procurement_v3.da_purchases set counted = false`.execute(db);
      await sql`insert into procurement_v3.da_purchases
        values ('old', 'elicitatie_istoric_api_pub', '2017-06-01', true)`.execute(db);
      const purchases = makeDirectPurchasesRepo(dbs().procurementDb);
      expect((await purchases.through())._unsafeUnwrap()).toBe('2017-06-01');
      await sql`update procurement_v3.da_release set da_day_from = null`.execute(db);
      expect((await purchases.through())._unsafeUnwrap()).toBeNull();
    } finally {
      await sql`delete from procurement_v3.da_purchases where purchase_id = 'old'`.execute(db);
      await sql`update procurement_v3.da_purchases set counted = purchase_id <> 'p2'`.execute(db);
      await sql`alter table procurement_v3.da_release drop column if exists da_day_from`.execute(
        db
      );
    }
  });

  it('lists the suppliers with money, and clears codes as the reads do', async () => {
    const purchases = makeDirectPurchasesRepo(dbs().procurementDb);
    const codes = (await purchases.suppliersWithMoney())._unsafeUnwrap();
    // Disclosed codes with a sum: which of them are shown is the next read's answer.
    expect([...codes].sort()).toEqual([SHOWN, NOT_CLEARED, NO_NAME_ROW]);
    const shown = (await purchases.shownSuppliers([...codes, ZERO, NEVER]))._unsafeUnwrap();
    expect([...shown].sort()).toEqual([SHOWN, ZERO]);
  });

  it('fails when only the disclosure cannot be read: a failure never looks like none shown', async () => {
    const { owner: db } = dbs();
    const view = sql.table('procurement_v3.supplier_disclosure');
    await sql`revoke select on ${view} from procurement_reader`.execute(db);
    try {
      for (const enforced of [true, false]) {
        const read = await flows(enforced).getIncomingMoney(SHOWN, 50);
        expect(read.isErr(), String(enforced)).toBe(true);
      }
      // A buyer's own sum does not need it.
      const paid = (await flows().getFlowSummary(BUYER, 'out'))._unsafeUnwrap();
      expect(paid.byFlowType[0]).toMatchObject({ count: 1003 });
    } finally {
      await sql`grant select on ${view} to procurement_reader`.execute(db);
    }
  });

  it('fails on a login without the rights: never the other kinds as if they were all', async () => {
    for (const enforced of [true, false]) {
      const repo = flows(enforced, dbs().kernelDb);
      for (const read of [
        repo.getIncomingMoney(SHOWN, 50),
        repo.getFlowSummary(SHOWN, 'in'),
        repo.getFlowSummary(BUYER, 'out'),
      ]) {
        expect((await read).isErr()).toBe(true);
      }
    }
  });
});
