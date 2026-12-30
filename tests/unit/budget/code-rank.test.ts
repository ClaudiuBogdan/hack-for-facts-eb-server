import { ok } from 'neverthrow';
import { describe, expect, it } from 'vitest';

import { makeBudgetMcpTools } from '@/modules/budget/shell/mcp/tools.js';
import { makeBudgetRepo } from '@/modules/budget/shell/repo/budget-repo.js';
import { makeBudgetDiscoveryRepo } from '@/modules/budget/shell/repo/discovery-repo.js';

import { everyCodeIsPublic } from '../../fixtures/budget-codes.js';
import { makeCapturingDb, type CapturedQuery } from '../../fixtures/capturing-db.js';

const setup = () => {
  const calls: CapturedQuery[] = [];
  const db = makeCapturingDb(calls, { respond: everyCodeIsPublic });
  const discovery = makeBudgetDiscoveryRepo(db);
  const tools = makeBudgetMcpTools({
    repo: makeBudgetRepo(db),
    discovery,
    clientBaseUrl: 'https://example.test',
  });
  const aggregate = tools.find((t) => t.name === 'aggregate_budget_by_classification')!;
  return {
    calls,
    discovery,
    run: (input: Record<string, unknown>) =>
      aggregate.handler({ year: 2025, entityCui: '810001', ...input }),
  };
};
describe('budget code lookup and top execution groups', () => {
  it.each([
    'BUNURI ŞI SERVICII',
    'bunuri și servicii',
    'bunuri si servicii',
    'bunuri s\u0326i servicii',
  ])('binds the same normalized words for %s', async (term) => {
    const { calls, discovery } = setup();
    expect((await discovery.resolve('economic', term, 5)).isOk()).toBe(true);
    expect(calls).toHaveLength(1);
    expect(calls[0]?.parameters).toContainEqual(['%bunuri%', '%si%', '%servicii%']);
    expect(calls[0]?.sql).not.toContain('execution_line_items');
  });
  it('keeps the code prefix on the dimension table', async () => {
    const { calls, discovery } = setup();
    await discovery.resolve('functional', '65.02', 4);
    expect(calls[0]?.parameters).toContain('65.02%');
    expect(calls[0]?.sql).not.toContain('translate(');
  });
  it.each([
    ['pair', '"eli"."functional_code", "eli"."economic_code"'],
    ['functional', '"eli"."functional_code"'],
    ['economic', '"eli"."economic_code"'],
  ] as const)('groups by %s before applying a minimum or a limit', async (groupBy, columns) => {
    const { calls, run } = setup();
    const out = await run({
      groupBy,
      functionalPrefix: '65',
      economicCodes: ['20.01.01'],
      limit: 3,
      minAmount: '12.01',
    });
    expect(out).toMatchObject({
      ok: true,
      query: { groupBy },
      value: null,
      coverage: { buckets: 0 },
    });
    const statement = calls.at(-1)!;
    expect(statement.sql).toContain('group by ' + columns + ' having');
    expect(statement.parameters).toEqual(
      expect.arrayContaining(['65%', '20.01.01', 2025, '810001', '12.01', 3])
    );
    const link = new URL(out.link!).searchParams.get('filter')!;
    expect(link).toContain('"functional_prefixes":["65"]');
    expect(link).toContain('"economic_codes":["20.01.01"]');
    expect(link.includes('aggregate_min_amount')).toBe(groupBy === 'pair');
  });
  it.each([
    { functionalCodes: [] },
    { economicCodes: [' '] },
    { functionalPrefix: '%' },
    { groupBy: 'expense' },
    { functionalPrefix: '65', functionalCodes: ['65.01.00'] },
  ])('refuses invalid scopes before reading facts', async (input) => {
    const { calls, run } = setup();
    expect(await run(input)).toMatchObject({ ok: false });
    expect(calls).toHaveLength(0);
  });
});

it('keeps homonymous codes ambiguous even below the limit', async () => {
  const name = 'Cheltuieli neeligibile';
  const db = makeCapturingDb([], {
    respond: () => [
      { code: '56.10.03', name },
      { code: '56.20.03', name },
    ],
  });
  const result = await makeBudgetDiscoveryRepo(db).resolve('economic', name, 10);
  expect(result._unsafeUnwrap().map((row) => [row.value, row.ambiguous])).toEqual([
    ['56.10.03', true],
    ['56.20.03', true],
  ]);
});

describe('Padded budget headings', () => {
  it.each([
    ['economic', 'Existing classification context'],
    ['functional', 'Existing classification context'],
    ['entity', null],
    ['territory', null],
  ] as const)('does not replace an existing hint or alter a %s lookup', async (dim, hint) => {
    const row = { dim, value: '20.00.00', label: 'Fixture', hint, score: null, ambiguous: false };
    const tools = makeBudgetMcpTools({
      repo: makeBudgetRepo(makeCapturingDb([])),
      discovery: { resolve: async () => ok([row]) },
      clientBaseUrl: 'https://fixture.invalid',
    });
    const reply = await tools
      .find((t) => t.name === 'resolve_budget_filter')!
      .handler({ dim, q: 'Fixture' });
    expect(reply.items).toEqual([row]);
  });

  it.each([
    ['economic', '20.00.00', '20'],
    ['functional', '65.00.00', '65'],
    ['functional', '55.00.00', '55'],
  ] as const)('keeps the original %s heading %s beside its prefix', async (dim, code, prefix) => {
    const calls: CapturedQuery[] = [];
    const db = makeCapturingDb(calls, {
      respond: () => [
        { code, name: 'Heading' },
        { code: prefix + '.02.00', name: 'Other' },
      ],
    });
    const tools = makeBudgetMcpTools({
      repo: makeBudgetRepo(db),
      discovery: makeBudgetDiscoveryRepo(db),
      clientBaseUrl: 'https://fixture.invalid',
    });
    const lookup = tools.find((t) => t.name === 'resolve_budget_filter')!;
    const reply = await lookup.handler({ dim, q: prefix });
    expect(reply).toMatchObject({
      ok: true,
      items: [
        {
          value: code,
          label: 'Heading',
          ambiguous: true,
          hint: expect.stringContaining(`${dim}Prefix="${prefix}"`),
        },
        { value: prefix + '.02.00', label: 'Other', ambiguous: true, hint: null },
      ],
    });
    expect(reply.items?.[0]).toMatchObject({
      hint: expect.stringContaining(`${dim}Codes=["${code}"]`),
    });
    expect(calls).toHaveLength(1);
    expect(calls[0]?.sql).not.toContain('execution_line_items');
  });
  it.each(['00.00.00', '20.02.00', '20.01.01', '20.00', '20', '20.00.00.01'])(
    'preserves %s without inferring an unsupported family',
    async (code) => {
      const db = makeCapturingDb([], { respond: () => [{ code, name: 'Fixture' }] });
      const tools = makeBudgetMcpTools({
        repo: makeBudgetRepo(db),
        discovery: makeBudgetDiscoveryRepo(db),
        clientBaseUrl: 'https://fixture.invalid',
      });
      const reply = await tools
        .find((t) => t.name === 'resolve_budget_filter')!
        .handler({ dim: 'economic', q: code });
      expect(reply).toMatchObject({ items: [{ value: code, hint: null }] });
    }
  );
});
