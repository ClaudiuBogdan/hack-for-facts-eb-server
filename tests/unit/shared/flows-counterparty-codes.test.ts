/**
 * The kernel's served-identifier rule on the flows repository (PRJ-NY8D): a
 * party code longer than `MAX_SERVED_CUI_DIGITS` characters is never returned
 * by the counterparty list, the per-flow list or the counterparty network, none
 * of the three issues a statement for such a code, and a canonical name is read
 * from public organization rows only.
 *
 * The repository is built as the kernel builds it (`makeDisclosedReadRepos`),
 * with the supplier gate on and off, over a capturing database that answers as
 * Postgres would: a row comes back only from a statement that does not carry
 * the rule that leaves it out. The real-DDL proof is
 * `tests/integration/shared/flows-counterparty-codes.pg.test.ts`.
 */
import { describe, expect, it } from 'vitest';

import { makeFlowsRepo } from '@/modules/shared/shell/repo/flows-repo.js';
import { makeDisclosedReadRepos } from '@/modules/shared/shell/repo/supplier-disclosure-repo.js';

import { makeCapturingDb, type CapturedQuery } from '../../fixtures/capturing-db.js';

/** Synthetic: 13 digits with month 99. */
const LONG = '9999999999999';
const LONG_NAME = 'LONG CODE PARTY';
const TEN = '9920000010';
/** Synthetic: 11 digits. */
const ELEVEN = '99200000011';
const BUYER = '9920012';
const SUPPLIER = '30254716';
/** The canonical name of a restricted organization row. */
const RESTRICTED_NAME = 'RESTRICTED CANONICAL NAME';

const RULE = {
  payer: '("payer_cui" is null or length("payer_cui") <= 10)',
  payee: '("payee_cui" is null or length("payee_cui") <= 10)',
} as const;
const PUBLIC_ROW = /"privacy_class" = \$\d+/u;

const REFUSAL = {
  type: 'InvalidInput',
  message: 'identifiers longer than 10 digits are not served',
  field: 'cui',
};

const flow = (id: string, payer: string | null, payee: string | null, payeeName: string) => ({
  flow_id: id,
  flow_type: 'procurement_contract',
  source_id: `test:${id}`,
  source_ref: id,
  payer_cui: payer,
  payer_name: payer === LONG ? LONG_NAME : 'COMUNA EXEMPLU',
  payer_org_id: null,
  payee_cui: payee,
  payee_name: payeeName,
  payee_org_id: null,
  amount_ron: '100.00',
  amount_eur: null,
  currency: 'RON',
  flow_date: '2025-06-02',
  flow_year: 2025,
  title: 'contract',
  classification_system: null,
  classification_code: null,
  county_name: null,
});

const grouped = (cui: string, name: string, direction?: 'in' | 'out') => ({
  cp_cui: cui,
  cp_name: name,
  total: '100.00',
  flow_count: '1',
  ...(direction !== undefined && { direction }),
});

/** Rows of a `money_flows` statement, as Postgres would return them. */
const flowRows = (text: string): readonly unknown[] => {
  const keepsLongPayee = !text.includes(RULE.payee);
  const keepsLongPayer = !text.includes(RULE.payer);
  if (text.includes('union all')) {
    return [
      grouped(SUPPLIER, 'SC EXEMPLU SRL', 'out'),
      ...(keepsLongPayee ? [grouped(LONG, LONG_NAME, 'out')] : []),
      ...(keepsLongPayer ? [grouped(LONG, LONG_NAME, 'in')] : []),
    ];
  }
  if (text.includes('as "cp_cui"')) {
    const payees = text.includes('"payee_cui" as "cp_cui"');
    const keepsLong = payees ? keepsLongPayee : keepsLongPayer;
    return [
      ...(keepsLong ? [grouped(LONG, LONG_NAME)] : []),
      grouped(payees ? SUPPLIER : BUYER, 'PARTE EXEMPLU'),
      grouped(TEN, 'TEN CHARACTER PARTY'),
    ];
  }
  if (text.includes('"flow_id"')) {
    return [
      flow('3', BUYER, SUPPLIER, 'SC EXEMPLU SRL'),
      ...(keepsLongPayee ? [flow('2', BUYER, LONG, LONG_NAME)] : []),
      ...(keepsLongPayer ? [flow('1', LONG, SUPPLIER, 'SC EXEMPLU SRL')] : []),
    ];
  }
  return [];
};

/** Rows of a `core.organizations` name read: every row here is restricted. */
const organizationRows = (text: string): readonly unknown[] =>
  PUBLIC_ROW.test(text)
    ? []
    : [BUYER, SUPPLIER, TEN].map((cui) => ({ cui, name: RESTRICTED_NAME }));

const build = (enforced: boolean) => {
  const captured: CapturedQuery[] = [];
  const db = makeCapturingDb(captured, {
    respond: (text) => {
      if (text.includes('money_flows')) return flowRows(text);
      if (text.includes('"core"."organizations"')) return organizationRows(text);
      // A published disclosure that lists no one: an unreadable one would fail the incoming reads.
      if (text.includes('to_regclass')) return [{ release: true, privacy: true }];
      if (text.includes('max(data_as_of)')) return [{ as_of: '2026-12-01T03:00:00.000000Z' }];
      return [];
    },
  });
  const flowStatements = () => captured.filter((q) => q.sql.includes('money_flows'));
  const nameReads = () => captured.filter((q) => q.sql.includes('"core"."organizations"'));
  return {
    captured,
    flows: makeDisclosedReadRepos(db, enforced).flowsRepo,
    flowStatements,
    nameReads,
  };
};

describe.each([
  ['supplier gate on', true],
  ['supplier gate off', false],
])('a party code longer than 10 characters on the flows repository (%s)', (_label, enforced) => {
  it.each(['out', 'in'] as const)(
    'the counterparty list (%s) leaves it out before ranking and keeps a 10-character code',
    async (direction) => {
      const { flows, flowStatements } = build(enforced);
      const self = direction === 'out' ? BUYER : SUPPLIER;
      const top = await flows.getTopCounterparties(self, direction, 5);

      expect(top.isOk()).toBe(true);
      expect(JSON.stringify(top)).not.toContain(LONG);
      expect(JSON.stringify(top)).not.toContain(LONG_NAME);
      expect(top._unsafeUnwrap().map((party) => party.cui)).toEqual([
        direction === 'out' ? SUPPLIER : BUYER,
        TEN,
      ]);
      const statements = flowStatements();
      expect(statements.length).toBeGreaterThanOrEqual(1);
      for (const { sql } of statements) {
        const rule = direction === 'out' ? RULE.payee : RULE.payer;
        expect(sql).toContain(rule);
        expect(sql.indexOf(rule)).toBeLessThan(sql.indexOf('group by'));
      }
    }
  );

  it.each(['out', 'in'] as const)(
    'the flow list (%s) leaves out a flow with one on either side, before the page is cut',
    async (direction) => {
      const { flows, flowStatements } = build(enforced);
      const self = direction === 'out' ? BUYER : SUPPLIER;
      const page = await flows.listFlows(self, { direction, limit: 10 });

      expect(page.isOk()).toBe(true);
      expect(JSON.stringify(page)).not.toContain(LONG);
      expect(JSON.stringify(page)).not.toContain(LONG_NAME);
      expect(page._unsafeUnwrap().items.map((item) => item.flowId)).toEqual(['3']);
      const statements = flowStatements();
      expect(statements.length).toBe(1);
      for (const { sql } of statements) {
        expect(sql).toContain(RULE.payer);
        expect(sql).toContain(RULE.payee);
        expect(sql.indexOf(RULE.payer)).toBeLessThan(sql.indexOf('order by'));
        expect(sql.indexOf(RULE.payee)).toBeLessThan(sql.indexOf('order by'));
      }
    }
  );

  it('the counterparty network has no such node or edge, at either depth', async () => {
    const { flows, flowStatements } = build(enforced);
    const network = await flows.getCounterpartyNetwork(BUYER, 2, 10);

    expect(network.isOk()).toBe(true);
    expect(JSON.stringify(network)).not.toContain(LONG);
    expect(JSON.stringify(network)).not.toContain(LONG_NAME);
    const { nodes, edges } = network._unsafeUnwrap();
    expect(nodes.map((node) => node.cui).sort()).toEqual([SUPPLIER, BUYER].sort());
    expect(edges.every((edge) => edge.payerCui !== LONG && edge.payeeCui !== LONG)).toBe(true);
    const statements = flowStatements();
    // The root and its one counterparty are each read once.
    expect(statements.length).toBe(2);
    for (const { sql } of statements) {
      // Each side ranks and limits inside its own subquery: an ORDER BY or LIMIT of
      // one side after the UNION is not a statement Postgres accepts.
      expect(sql).toMatch(
        /^select \* from \(select .+ limit \$\d+\) as "paid" union all select \* from \(select .+ limit \$\d+\) as "received"$/u
      );
      const [outArm = '', inArm = ''] = sql.split('union all');
      expect(outArm).toContain(RULE.payee);
      expect(outArm.indexOf(RULE.payee)).toBeLessThan(outArm.indexOf('group by'));
      expect(inArm).toContain(RULE.payer);
      expect(inArm.indexOf(RULE.payer)).toBeLessThan(inArm.indexOf('group by'));
    }
  });

  it('a read asked for such a code is refused before any statement at all', async () => {
    const { captured, flows } = build(enforced);
    const refusals = [
      await flows.getTopCounterparties(LONG, 'out', 5),
      await flows.getTopCounterparties(LONG, 'in', 5),
      await flows.listFlows(LONG, { direction: 'out', limit: 10 }),
      await flows.listFlows(LONG, { direction: 'in', limit: 10 }),
      // The gate answers a direct-acquisition page itself: the refusal comes first.
      await flows.listFlows(LONG, { direction: 'in', limit: 10, flowType: 'direct_acquisition' }),
      // The refusal comes before the cursor is read.
      await flows.listFlows(LONG, { direction: 'out', limit: 10, cursor: 'not-a-cursor' }),
      await flows.getCounterpartyNetwork(LONG, 2, 10),
    ];

    for (const refusal of refusals) {
      expect(refusal.isErr()).toBe(true);
      expect(refusal._unsafeUnwrapErr()).toEqual(REFUSAL);
      expect(JSON.stringify(refusal)).not.toContain(LONG);
    }
    expect(captured).toEqual([]);
  });

  it('the line is at 10 characters on the queried code too', async () => {
    const { flows, flowStatements } = build(enforced);
    const reads = [
      (code: string) => flows.getTopCounterparties(code, 'out', 5),
      (code: string) => flows.getTopCounterparties(code, 'in', 5),
      (code: string) => flows.listFlows(code, { direction: 'out', limit: 10 }),
      (code: string) => flows.getCounterpartyNetwork(code, 1, 10),
    ];

    for (const read of reads) {
      const before = flowStatements().length;
      expect((await read(TEN)).isOk()).toBe(true);
      const served = flowStatements().length;
      expect(served).toBeGreaterThan(before);
      expect((await read(ELEVEN))._unsafeUnwrapErr()).toEqual(REFUSAL);
      expect(flowStatements().length).toBe(served);
    }
  });

  it('a canonical name is read from public organization rows only', async () => {
    const { flows, nameReads } = build(enforced);
    const answers = [
      await flows.getTopCounterparties(BUYER, 'out', 5),
      await flows.getTopCounterparties(SUPPLIER, 'in', 5),
      await flows.getCounterpartyNetwork(BUYER, 2, 10),
    ];

    for (const answer of answers) {
      expect(answer.isOk()).toBe(true);
      expect(JSON.stringify(answer)).not.toContain(RESTRICTED_NAME);
    }
    // The flows-side name stays, and the network's root falls back to its own code.
    expect(answers[0]?._unsafeUnwrap()).toMatchObject([{ name: 'PARTE EXEMPLU' }, {}]);
    expect(
      (await flows.getCounterpartyNetwork(BUYER, 1, 10))._unsafeUnwrap().nodes[0]
    ).toMatchObject({ cui: BUYER, name: BUYER });
    const reads = nameReads();
    expect(reads.length).toBe(4);
    for (const { sql, parameters } of reads) {
      expect(sql).toMatch(PUBLIC_ROW);
      expect(parameters).toContain('public');
    }
  });

  it('the summary and the aggregates keep every flow: the rule is on party lists only', async () => {
    const { flows, flowStatements } = build(enforced);
    await flows.getFlowSummary(BUYER, 'out', true);
    await flows.aggregateFlows('year', {});

    const statements = flowStatements();
    expect(statements.length).toBeGreaterThanOrEqual(4);
    for (const { sql } of statements) expect(sql).not.toContain('length(');
  });
});

describe('the flows repository built on its own', () => {
  it('refuses a party code longer than 10 characters before any statement', async () => {
    const captured: CapturedQuery[] = [];
    const flows = makeFlowsRepo(makeCapturingDb(captured));
    const refusals = [
      await flows.getTopCounterparties(LONG, 'out', 5),
      await flows.getTopCounterparties(LONG, 'in', 5),
      await flows.listFlows(LONG, { direction: 'out', limit: 10 }),
      await flows.listFlows(LONG, { direction: 'in', limit: 10, cursor: 'not-a-cursor' }),
      await flows.getCounterpartyNetwork(LONG, 2, 10),
    ];

    for (const refusal of refusals) {
      expect(refusal.isErr()).toBe(true);
      expect(refusal._unsafeUnwrapErr()).toEqual(REFUSAL);
    }
    expect(captured).toEqual([]);
  });
});
