/**
 * Direct purchases beside the other kinds of a flow answer: they come from the reviewed release only,
 * they are one more kind (never added to another), and a caller that leaves the kind out gets the
 * answer of a code without purchases.
 */
import { err } from 'neverthrow';
import { describe, expect, it } from 'vitest';

import {
  DIRECT_PURCHASES_FROM,
  mergeCounterparties,
  withPurchaseYears,
} from '@/modules/shared/core/direct-purchases.js';
import { databaseError } from '@/modules/shared/core/errors.js';
import {
  makeDirectPurchasesRepo,
  withDirectPurchases,
} from '@/modules/shared/shell/repo/direct-purchases-repo.js';
import { makeFlowsRepo } from '@/modules/shared/shell/repo/flows-repo.js';

import { makeCapturingDb, type CapturedQuery } from '../../fixtures/capturing-db.js';
import { directPurchasesOf, PURCHASES_THROUGH } from '../../fixtures/flows/direct-purchases.js';

import type {
  Counterparty,
  DirectPurchasesPort,
  FlowSummary,
  FlowTypeBreakdown,
} from '@/modules/shared/index.js';

const SUPPLIER = '9920001';
const BUYER = '9920002';
const OTHER_BUYER = '9920004';

const kind = (flowType: string, count: number, totalAmountRon: string): FlowTypeBreakdown => ({
  flowType,
  count,
  knownAmountCount: count,
  totalAmountRon,
});
const summary = (over: Partial<FlowSummary> = {}): FlowSummary => ({
  direction: 'in',
  count: 0,
  knownAmountCount: 0,
  totalAmountRon: '0',
  minYear: null,
  maxYear: null,
  byFlowType: [],
  byYear: [],
  ...over,
});
const YEARS = [
  { year: 2025, count: 2, totalAmountRon: '0.20' },
  { year: 2019, count: 1, totalAmountRon: '0.10' },
  { year: null, count: 1, totalAmountRon: '1000.00' },
];

describe('withPurchaseYears', () => {
  it('is the summary itself without a purchase', () => {
    const contracts = summary({ count: 1, byFlowType: [kind('procurement_contract', 1, '5.00')] });
    expect(withPurchaseYears(contracts, [], true)).toBe(contracts);
  });

  it('is one kind with its exact sum when there is no other', () => {
    expect(withPurchaseYears(summary(), YEARS, false)).toEqual({
      direction: 'in',
      count: 4,
      knownAmountCount: 4,
      totalAmountRon: '1000.30',
      minYear: 2019,
      maxYear: 2025,
      byFlowType: [kind('direct_acquisition', 4, '1000.30')],
      byYear: [],
    });
  });

  it('stands beside another kind, never added to it, in the order of the kinds', () => {
    const contracts = summary({
      ...{ count: 3, knownAmountCount: 2, totalAmountRon: '700.00', minYear: 2021, maxYear: 2026 },
      byFlowType: [{ ...kind('procurement_contract', 3, '700.00'), knownAmountCount: 2 }],
      byYear: [
        { year: 2026, ...kind('procurement_contract', 1, '500.00') },
        { year: 2025, ...kind('procurement_contract', 1, '200.00') },
        { year: null, ...kind('procurement_contract', 1, '0'), knownAmountCount: 0 },
      ],
    });
    const both = withPurchaseYears(contracts, YEARS, true);
    expect(both).toMatchObject({
      ...{ count: 7, knownAmountCount: 6, totalAmountRon: null, minYear: 2019, maxYear: 2026 },
    });
    expect(both.byFlowType.map((row) => row.flowType)).toEqual([
      'direct_acquisition',
      'procurement_contract',
    ]);
    // Newest first, records without a year last; in a year the larger sum first.
    expect(both.byYear.map((row) => [row.year, row.flowType, row.totalAmountRon])).toEqual([
      [2026, 'procurement_contract', '500.00'],
      [2025, 'procurement_contract', '200.00'],
      [2025, 'direct_acquisition', '0.20'],
      [2019, 'direct_acquisition', '0.10'],
      [null, 'direct_acquisition', '1000.00'],
      [null, 'procurement_contract', '0'],
    ]);
  });
});

describe('the years of a summary', () => {
  it('reach to purchases newer and older than every other record', () => {
    const contracts = summary({ count: 1, minYear: 2020, maxYear: 2021 });
    const years = (...at: number[]) =>
      at.map((year) => ({ year, count: 1, totalAmountRon: '1.00' }));
    expect(withPurchaseYears(contracts, years(2024), false)).toMatchObject({
      ...{ minYear: 2020, maxYear: 2024 },
    });
    expect(withPurchaseYears(contracts, years(2018), false)).toMatchObject({
      ...{ minYear: 2018, maxYear: 2021 },
    });
  });
});

describe('mergeCounterparties', () => {
  const party = (cui: string, flowType: string, totalAmountRon: string): Counterparty => ({
    ...{ cui, name: null, flowType, totalAmountRon, flowCount: 1 },
  });
  const contract = (cui: string, total: string) => party(cui, 'procurement_contract', total);
  const purchase = (cui: string, total: string) => party(cui, 'direct_acquisition', total);

  it('takes the larger sum first, equal sums by code and then by kind, up to the limit', () => {
    const contracts = [contract('9', '10.00'), contract('5', '3.00'), contract('2', '3.00')];
    const purchases = [purchase('7', '9.50'), purchase('5', '3.00'), purchase('1', '1.00')];
    const rows = mergeCounterparties(contracts, purchases, 5);
    expect(rows.map((row) => [row.cui, row.flowType, row.totalAmountRon])).toEqual([
      ['9', 'procurement_contract', '10.00'],
      ['7', 'direct_acquisition', '9.50'],
      ['5', 'direct_acquisition', '3.00'],
      ['5', 'procurement_contract', '3.00'],
      ['2', 'procurement_contract', '3.00'],
    ]);
  });

  it('keeps the order of a list where the other is empty', () => {
    const rows = [contract('9', '-4.00'), contract('1', '0')];
    expect(mergeCounterparties(rows, [], 50)).toEqual(rows);
    expect(mergeCounterparties([], rows, 50)).toEqual(rows);
  });
});

describe('withDirectPurchases', () => {
  const table = () => makeFlowsRepo(makeCapturingDb([]));
  const NAMES = new Map([[BUYER, 'COMUNA EXEMPLU']]);
  const world = (over: Partial<DirectPurchasesPort> = {}) => {
    const { port, asked } = directPurchasesOf({
      received: { [SUPPLIER]: YEARS },
      paid: { [BUYER]: [{ year: 2024, count: 5, totalAmountRon: '50.00' }] },
      buyers: {
        [SUPPLIER]: [
          { cui: BUYER, totalAmountRon: '900.00', count: 3 },
          { cui: OTHER_BUYER, totalAmountRon: '100.30', count: 1 },
        ],
      },
    });
    const flows = withDirectPurchases(table(), { ...port, ...over }, async () => NAMES);
    return { flows, asked };
  };
  const failing = async () => err(databaseError('the release could not be read'));

  it('gives a supplier its purchases, their buyers and how far they go', async () => {
    const { flows } = world();
    const money = (await flows.getIncomingMoney(SUPPLIER, 50))._unsafeUnwrap();
    expect(money.summary).toMatchObject({ count: 4, totalAmountRon: '1000.30' });
    expect(money.summary.byYear).toHaveLength(3);
    expect(money.topPayers).toEqual([
      {
        ...{ cui: BUYER, name: 'COMUNA EXEMPLU', flowType: 'direct_acquisition' },
        ...{ totalAmountRon: '900.00', flowCount: 3 },
      },
      {
        ...{ cui: OTHER_BUYER, name: null, flowType: 'direct_acquisition' },
        ...{ totalAmountRon: '100.30', flowCount: 1 },
      },
    ]);
    expect(money.directPurchasesThrough).toBe(PURCHASES_THROUGH);
    // The pair it replaces gives the same.
    const pair = (await flows.getFlowSummary(SUPPLIER, 'in', true))._unsafeUnwrap();
    expect(pair).toEqual(money.summary);
    expect((await flows.getTopCounterparties(SUPPLIER, 'in', 50))._unsafeUnwrap()).toEqual(
      money.topPayers
    );
  });

  it('gives a buyer what it paid, and never lists whom', async () => {
    const { flows, asked } = world();
    const paid = (await flows.getFlowSummary(BUYER, 'out'))._unsafeUnwrap();
    expect(paid).toMatchObject({ count: 5, totalAmountRon: '50.00', byYear: [] });
    expect((await flows.getTopCounterparties(BUYER, 'out', 10))._unsafeUnwrap()).toEqual([]);
    expect(asked).toEqual(['yearsOf out']);
  });

  it('answers a caller that leaves the kind out as for a code without purchases', async () => {
    const { flows, asked } = world();
    const options = { excludeFlowTypes: ['direct_acquisition'] };
    const without = (await flows.getIncomingMoney(SUPPLIER, 50, options))._unsafeUnwrap();
    expect(without).toEqual((await flows.getIncomingMoney('9920009', 50))._unsafeUnwrap());
    expect(without.directPurchasesThrough).toBe(PURCHASES_THROUGH);
    await flows.getFlowSummary(SUPPLIER, 'in', true, options);
    await flows.getTopCounterparties(SUPPLIER, 'in', 10, options);
    expect(asked).toEqual(['through', 'yearsOf in']);
  });

  it("keeps the day of the commitments' list beside the purchases, and asks for it only when asked", async () => {
    const asked: unknown[] = [];
    const inner = table();
    const { port } = directPurchasesOf({ received: { [SUPPLIER]: YEARS } });
    const flows = withDirectPurchases(
      {
        ...inner,
        getIncomingMoney: async (cui, limit, options) => {
          asked.push(options);
          const read = await inner.getIncomingMoney(cui, limit, options);
          return read.map((money) => ({ ...money, commitmentsAsOf: '2026-03-01' }));
        },
      },
      port,
      async () => NAMES
    );
    const options = { commitmentsDay: true };
    const money = (await flows.getIncomingMoney(SUPPLIER, 50, options))._unsafeUnwrap();
    expect(money.commitmentsAsOf).toBe('2026-03-01');
    expect(money.directPurchasesThrough).toBe(PURCHASES_THROUGH);
    await flows.getIncomingMoney(SUPPLIER, 50);
    expect(asked).toEqual([options, undefined]);
  });

  it('reads no buyers when only the totals are asked', async () => {
    const { flows, asked } = world();
    const money = await flows.getIncomingMoney(SUPPLIER, 50, { omitTopPayers: true });
    expect(money._unsafeUnwrap().topPayers).toEqual([]);
    expect(asked).toEqual(['yearsOf in']);
  });

  it('serves the other kinds alone, and no period, while the release counts nothing', async () => {
    const { port } = directPurchasesOf({ through: null });
    const flows = withDirectPurchases(table(), port, async () => NAMES);
    const money = (await flows.getIncomingMoney(SUPPLIER, 50))._unsafeUnwrap();
    expect(money).toMatchObject({ summary: { count: 0 }, directPurchasesThrough: null });
    const options = { excludeFlowTypes: ['direct_acquisition'] };
    expect((await flows.getIncomingMoney(SUPPLIER, 50, options))._unsafeUnwrap()).toEqual(money);
  });

  it('fails the answer when the purchases fail: never the other kinds as if they were all', async () => {
    const years = world({ yearsOf: failing }).flows;
    expect((await years.getIncomingMoney(SUPPLIER, 50)).isErr()).toBe(true);
    expect((await years.getFlowSummary(SUPPLIER, 'in')).isErr()).toBe(true);
    const buyers = world({ buyersOf: failing }).flows;
    expect((await buyers.getIncomingMoney(SUPPLIER, 50)).isErr()).toBe(true);
    const options = { excludeFlowTypes: ['direct_acquisition'] };
    const through = world({ through: failing }).flows;
    expect((await through.getIncomingMoney(SUPPLIER, 50, options)).isErr()).toBe(true);
  });

  it('asks a code longer than 10 characters nothing', async () => {
    const { flows, asked } = world();
    expect((await flows.getIncomingMoney('9999999999999', 50)).isErr()).toBe(true);
    expect((await flows.getTopCounterparties('9999999999999', 'in', 50)).isErr()).toBe(true);
    expect(asked).toEqual([]);
  });
});

describe('makeDirectPurchasesRepo', () => {
  const failWith = (code: string) =>
    makeDirectPurchasesRepo(
      makeCapturingDb([], {
        respond: () => {
          throw Object.assign(new Error('refused'), { code });
        },
      })
    );
  const reads = (repo: DirectPurchasesPort) => [
    repo.yearsOf(SUPPLIER, 'in'),
    repo.yearsOf(BUYER, 'out'),
    repo.buyersOf(SUPPLIER, 50),
    repo.through(),
    repo.suppliersWithMoney(),
    repo.shownSuppliers([SUPPLIER]),
  ];

  it.each(['42501', '42P01', '57014'])(
    'is a typed error when a read fails, never no purchases: %s',
    async (code) => {
      for (const answer of await Promise.all(reads(failWith(code)))) {
        expect(answer._unsafeUnwrapErr()).toMatchObject({ type: 'Database' });
      }
    }
  );

  it('reads counted purchases from the first served day on, and never the other measure', async () => {
    const captured: CapturedQuery[] = [];
    const repo = makeDirectPurchasesRepo(
      makeCapturingDb(captured, { respond: () => [{ through: PURCHASES_THROUGH }] })
    );
    await repo.yearsOf('0009920001', 'in');
    await repo.yearsOf('09920002', 'out');
    await repo.buyersOf('9920001', 500);
    await repo.suppliersWithMoney();
    const sums = captured.filter(
      ({ sql }) => sql.includes('da_rollup') && !sql.includes('readable')
    );
    expect(sums).toHaveLength(4);
    for (const { sql } of sums) {
      expect(sql).toContain('m.counted_purchases > 0');
      expect(sql).toContain(`m.month is null or m.month >= '${DIRECT_PURCHASES_FROM}'::date`);
      expect(sql).not.toMatch(/(?<!counted_)purchases\b(?=\)| )/u);
    }
    // A code is asked without its leading zeros, and a supplier only under both gates.
    expect(sums[0]?.parameters).toEqual(['9920001', '9920001']);
    expect(sums[1]?.parameters).toEqual(['9920002']);
    for (const { sql } of [sums[0], sums[2]].flatMap((query) => query ?? [])) {
      expect(sql).toMatch(/supplier_disclosure[\s\S]*bool_and\(n\.code_shown is true\)/u);
    }
    expect(sums[2]?.parameters.at(-1)).toBe(100);
  });
});
