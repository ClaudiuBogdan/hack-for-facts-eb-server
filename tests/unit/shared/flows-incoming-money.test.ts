/**
 * `FlowsRepo.getIncomingMoney`: a payee's incoming money (Company.publicMoney), read one
 * statement after the other on one held pool connection. It replaces the summary +
 * counterparty pair, which ran four statements over the same flows at once, each on its
 * own pool connection.
 *
 * Pinned here over a capturing database: two `money_flows` statements (the per-(year,
 * type) totals with their roll-ups, then the top payers), the flow-type exclusion in both,
 * the served-code rule and the payer-code tiebreak on the payers, the capped limit, the
 * row mapping and the canonical-name overlay, and the refusal of a long code before any
 * statement. The real-DDL proof that its figures equal the pair's is
 * `tests/e2e/public-money-one-read.test.ts`; that it holds one connection at a time is
 * `tests/unit/companies/public-money-one-connection.test.ts`.
 */
import { describe, expect, it } from 'vitest';

import { makeFlowsRepo } from '@/modules/shared/shell/repo/flows-repo.js';

import { makeCapturingDb, type CapturedQuery } from '../../fixtures/capturing-db.js';

const PAYEE = '9920001';
/** Synthetic: 13 digits with month 99. */
const LONG = '9999999999999';
const PAYER_A = '9920002';
const PAYER_B = '9920003';
const PAYER_PLACEHOLDER = '9920004';

const FLOWS = /flows"?\."?money_flows/u;
const ORGS = /core"?\."?organizations/u;
const PAYER_RULE = '("payer_cui" is null or length("payer_cui") <= 10)';

const TOTALS = 'group by flow_year, flow_type';
const PAYERS = 'group by payer_cui, flow_type';

const total = (over: Record<string, unknown>) => ({
  part: 1,
  flow_year: null,
  flow_type: null,
  count: '0',
  known: null,
  total: '0',
  sort_total: null,
  min_year: null,
  max_year: null,
  ...over,
});

/** The totals statement's rows, in its own order: summary, per type, per (year, type). */
const TOTAL_ROWS = [
  total({ part: 1, count: '5', known: '4', total: null, min_year: 2019, max_year: 2024 }),
  total({ part: 2, flow_type: 'procurement_contract', count: '3', known: '3', total: '600.00' }),
  total({ part: 2, flow_type: 'direct_acquisition', count: '2', known: '1', total: '100.50' }),
  total({
    part: 3,
    flow_year: 2024,
    flow_type: 'procurement_contract',
    count: '2',
    known: '2',
    total: '400.00',
  }),
  total({
    part: 3,
    flow_year: 2019,
    flow_type: 'direct_acquisition',
    count: '2',
    known: '1',
    total: '100.50',
  }),
  total({
    part: 3,
    flow_year: null,
    flow_type: 'procurement_contract',
    count: '1',
    known: '1',
    total: '200.00',
  }),
];

/** The payers statement's rows, ranked: one per payer and flow type. */
const PAYER_ROWS = [
  {
    ...{ cui: PAYER_A, name: 'COMUNA EXEMPLU', flow_type: 'procurement_contract' },
    ...{ total: '600.00', count: '3' },
  },
  {
    ...{ cui: PAYER_A, name: 'COMUNA EXEMPLU', flow_type: 'direct_acquisition' },
    ...{ total: '100.50', count: '1' },
  },
  {
    ...{ cui: PAYER_PLACEHOLDER, name: 'SPITALUL EXEMPLU', flow_type: 'procurement_contract' },
    ...{ total: '50.00', count: '1' },
  },
  { cui: PAYER_B, name: null, flow_type: 'direct_acquisition', total: '0', count: '1' },
];

const build = (
  totals: readonly unknown[] = TOTAL_ROWS,
  payers: readonly unknown[] = PAYER_ROWS
) => {
  const captured: CapturedQuery[] = [];
  const db = makeCapturingDb(captured, {
    respond: (text) => {
      if (FLOWS.test(text) && text.includes(TOTALS)) return totals;
      if (FLOWS.test(text) && text.includes(PAYERS)) return payers;
      if (ORGS.test(text)) {
        return [
          { cui: PAYER_A, name: 'COMUNA EXEMPLU CANONIC' },
          // A minted placeholder (name = own code) never replaces a flows-side name.
          { cui: PAYER_PLACEHOLDER, name: PAYER_PLACEHOLDER },
        ];
      }
      return [];
    },
  });
  return { captured, repo: makeFlowsRepo(db) };
};

const flowStatements = (captured: readonly CapturedQuery[]) =>
  captured.filter((q) => FLOWS.test(q.sql));

describe('getIncomingMoney', () => {
  it('reads the totals, then the top payers: two statements, one after the other', async () => {
    const { captured, repo } = build();
    const money = (await repo.getIncomingMoney(PAYEE, 50))._unsafeUnwrap();
    const statements = flowStatements(captured);
    expect(statements).toHaveLength(2);
    expect(statements[0]?.sql).toContain(TOTALS);
    expect(statements[1]?.sql).toContain(PAYERS);
    expect(money.summary).toEqual({
      direction: 'in',
      count: 5,
      knownAmountCount: 4,
      // Contracts and direct purchases are different kinds: no total over both.
      totalAmountRon: null,
      minYear: 2019,
      maxYear: 2024,
      byFlowType: [
        {
          flowType: 'procurement_contract',
          count: 3,
          knownAmountCount: 3,
          totalAmountRon: '600.00',
        },
        { flowType: 'direct_acquisition', count: 2, knownAmountCount: 1, totalAmountRon: '100.50' },
      ],
      byYear: [
        {
          ...{ year: 2024, flowType: 'procurement_contract', count: 2, knownAmountCount: 2 },
          totalAmountRon: '400.00',
        },
        {
          ...{ year: 2019, flowType: 'direct_acquisition', count: 2, knownAmountCount: 1 },
          totalAmountRon: '100.50',
        },
        {
          ...{ year: null, flowType: 'procurement_contract', count: 1, knownAmountCount: 1 },
          totalAmountRon: '200.00',
        },
      ],
    });
    expect(money.topPayers).toEqual([
      {
        ...{ cui: PAYER_A, name: 'COMUNA EXEMPLU CANONIC', flowType: 'procurement_contract' },
        ...{ totalAmountRon: '600.00', flowCount: 3 },
      },
      {
        ...{ cui: PAYER_A, name: 'COMUNA EXEMPLU CANONIC', flowType: 'direct_acquisition' },
        ...{ totalAmountRon: '100.50', flowCount: 1 },
      },
      {
        ...{ cui: PAYER_PLACEHOLDER, name: 'SPITALUL EXEMPLU', flowType: 'procurement_contract' },
        ...{ totalAmountRon: '50.00', flowCount: 1 },
      },
      {
        ...{ cui: PAYER_B, name: null, flowType: 'direct_acquisition' },
        ...{ totalAmountRon: '0', flowCount: 1 },
      },
    ]);
  });

  it('gives the total of flows that are all of one kind', async () => {
    const { repo } = build([
      total({ part: 1, count: '3', known: '3', total: null, min_year: 2023, max_year: 2024 }),
      total({ part: 2, flow_type: 'pnrr_payment', count: '3', known: '3', total: '600.00' }),
    ]);
    const money = (await repo.getIncomingMoney(PAYEE, 50))._unsafeUnwrap();
    expect(money.summary.totalAmountRon).toBe('600.00');
  });

  it('asks the database for no sum over several kinds', async () => {
    const { captured, repo } = build();
    await repo.getIncomingMoney(PAYEE, 50);
    const totals = flowStatements(captured)[0]?.sql ?? '';
    // The summary part (1) counts records; only the parts per type and per (year, type) sum.
    expect(totals.slice(0, totals.indexOf('union all'))).toMatch(/select 1 as part/u);
    expect(
      totals.slice(totals.indexOf('select 1 as part'), totals.indexOf('union all'))
    ).not.toMatch(/sum\(total\)/u);
  });

  it('binds the payee in both statements and reads it as payee only', async () => {
    const { captured, repo } = build();
    await repo.getIncomingMoney(PAYEE, 50);
    for (const statement of flowStatements(captured)) {
      expect(statement.parameters).toContain(PAYEE);
      expect(statement.sql).toMatch(/payee_cui"? = \$\d+/u);
      expect(statement.sql).not.toMatch(/payer_cui"? = \$\d+/u);
    }
  });

  it('applies a flow-type exclusion to both statements', async () => {
    const { captured, repo } = build();
    await repo.getIncomingMoney(PAYEE, 50, { excludeFlowTypes: ['pnrr_payment'] });
    const statements = flowStatements(captured);
    expect(statements).toHaveLength(2);
    for (const statement of statements) {
      expect(statement.sql.match(/flow_type"? not in \(/gu)).toHaveLength(1);
      expect(statement.parameters.filter((p) => p === 'pnrr_payment')).toHaveLength(1);
    }
  });

  it('excludes nothing more when no flow type is excluded', async () => {
    const { captured, repo } = build();
    await repo.getIncomingMoney(PAYEE, 50, { excludeFlowTypes: [] });
    const statements = flowStatements(captured);
    expect(statements).toHaveLength(2);
    // The two kinds that no read of the table returns (`flows-unallocated-types.test.ts`).
    for (const statement of statements)
      expect(statement.sql).toMatch(/flow_type"? not in \(\$\d+, \$\d+\)/u);
  });

  it('ranks payer and kind by sum, ties by payer code and kind, and leaves out codes it does not serve', async () => {
    const { captured, repo } = build();
    await repo.getIncomingMoney(PAYEE, 50);
    const sql = flowStatements(captured)[1]?.sql ?? '';
    expect(sql).toContain(PAYER_RULE);
    expect(sql).toMatch(
      /order by sum\(amount_ron\) desc nulls last, payer_cui, flow_type limit \$\d+/u
    );
  });

  it.each([
    [50, 50],
    [500, 100],
    [0, 1],
  ])('asks for %i payers as %i', async (asked, bound) => {
    const { captured, repo } = build();
    await repo.getIncomingMoney(PAYEE, asked);
    expect(flowStatements(captured)[1]?.parameters.at(-1)).toBe(bound);
  });

  it('answers a payee without flows with zeros and empty lists, and names no one', async () => {
    const { captured, repo } = build([total({ part: 1, count: '0', known: '0', total: '0' })], []);
    const money = (await repo.getIncomingMoney(PAYEE, 50))._unsafeUnwrap();
    expect(money.summary).toMatchObject({
      count: 0,
      knownAmountCount: 0,
      totalAmountRon: '0',
      minYear: null,
      maxYear: null,
      byFlowType: [],
      byYear: [],
    });
    expect(money.topPayers).toEqual([]);
    expect(captured.filter((q) => ORGS.test(q.sql))).toHaveLength(0);
  });

  it('refuses a payee code longer than 10 characters before any statement', async () => {
    const { captured, repo } = build();
    const refused = await repo.getIncomingMoney(LONG, 50);
    expect(refused._unsafeUnwrapErr()).toEqual({
      type: 'InvalidInput',
      message: 'identifiers longer than 10 digits are not served',
      field: 'cui',
    });
    expect(captured).toHaveLength(0);
  });

  it('answers a database failure as a typed error', async () => {
    const captured: CapturedQuery[] = [];
    const db = makeCapturingDb(captured, {
      respond: () => {
        throw new Error('connection lost');
      },
    });
    const failed = await makeFlowsRepo(db).getIncomingMoney(PAYEE, 50);
    expect(failed._unsafeUnwrapErr()).toMatchObject({
      type: 'Database',
      message: 'getIncomingMoney failed',
    });
  });
});
