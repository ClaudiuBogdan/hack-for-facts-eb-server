import { ok } from 'neverthrow';
import { describe, expect, it } from 'vitest';
import { z } from 'zod';

import { makeCommitmentDashboardTool } from '@/modules/budget/shell/mcp/commitment-dashboard.js';
import { makeCommitmentPeriodTool } from '@/modules/budget/shell/mcp/commitment-periods.js';
import { makeBudgetMcpTools } from '@/modules/budget/shell/mcp/tools.js';
import { makeBudgetRepo } from '@/modules/budget/shell/repo/budget-repo.js';
import { makeBudgetDiscoveryRepo } from '@/modules/budget/shell/repo/discovery-repo.js';
import { kernelToolInputSchema } from '@/modules/shared/index.js';

import { everyCodeIsPublic } from '../../fixtures/budget-codes.js';
import { makeCapturingDb, type CapturedQuery } from '../../fixtures/capturing-db.js';
const setup = () => {
  const calls: CapturedQuery[] = [];
  const db = makeCapturingDb(calls, { respond: everyCodeIsPublic });
  const repo = makeBudgetRepo(db);
  const tools = makeBudgetMcpTools({
    repo,
    discovery: makeBudgetDiscoveryRepo(db),
    clientBaseUrl: 'https://example.test',
  });
  const tool = tools.find((t) => t.name === 'aggregate_budget_by_classification')!;
  return {
    input: kernelToolInputSchema(tool),
    calls,
    repo,
    tools,
    run: (input: Record<string, unknown>) =>
      tool.handler({ year: 2025, entityCui: '871001', ...input }),
  };
};
describe('execution transfer scope', () => {
  it.each([
    ['EXPENSE', ['51.01%', '51.02%'], ['36.02.05%', '37.02.03%', '37.02.04%', '47.02.04%']],
    ['INCOME', ['36.02.05%', '37.02.03%', '37.02.04%', '47.02.04%'], ['51.01%', '51.02%']],
  ] as const)(
    'uses the %s prefix set for both the page and aggregate',
    async (accountCategory, required, absent) => {
      const { calls, repo, run } = setup();
      const value = await run({ accountCategory, excludeTransfers: true, groupBy: 'total' });
      expect(value).toMatchObject({
        ok: true,
        value: null,
        query: { excludeTransfers: true, accountCategory },
        coverage: { valueScope: 'matching_lines' },
        meta: { linkPurpose: 'navigation' },
      });
      const link = new URL(value.link!);
      expect(link.pathname).toBe('/entity-analytics');
      expect(link.searchParams.get('view')).toBe('line-items');
      const key = accountCategory === 'EXPENSE' ? 'economic_prefixes' : 'functional_prefixes';
      expect(link.searchParams.get('filter')).toContain(
        JSON.stringify({
          [key]: required.map((code) => code.slice(0, -1)),
        })
      );
      const lines = await repo.listExecutionLineItems({
        filter: {
          reportingYear: { eq: 2025 },
          accountCategory: { eq: accountCategory },
          excludeTransfers: { eq: true },
        },
        page: { first: 3 },
        sort: 'LINE_ORDER',
      });
      expect(lines.isOk()).toBe(true);
      const facts = calls.filter((c) => c.sql.includes('execution_line_items'));
      expect(facts).toHaveLength(2);
      for (const stmt of facts) {
        for (const code of required) expect(stmt.parameters).toContain(code);
        for (const code of absent) expect(stmt.parameters).not.toContain(code);
        expect(stmt.sql).toContain('not coalesce(');
      }
      expect(facts[0]?.sql).not.toContain('group by');
      expect(facts[0]?.sql).toContain('count(*) > 0');
    }
  );
  it.each([undefined, false])('keeps reported amounts by default or with %s', async (flag) => {
    const { calls, run } = setup();
    const out = await run({ ...(flag === false && { excludeTransfers: flag }) });
    expect(out).toMatchObject({ ok: true, coverage: { valueScope: 'returned_buckets' } });
    expect(calls.at(-1)?.sql).not.toContain('not coalesce(');
    expect(new URL(out.link!).searchParams.get('filter')).not.toContain('exclude_transfers');
  });
  it.each([
    { excludeTransfers: 'true' },
    { excludeTransfers: null },
    { entityCui: ' ' },
    { groupBy: 'total', minAmount: '100' },
  ])('avoids broader or misleading reads for %o', async (input) => {
    const { calls, run } = setup();
    expect(await run(input)).toMatchObject({ ok: false });
    expect(calls).toHaveLength(0);
  });
  it.each([
    ['pair', '85000000.00', '85000000'],
    ['pair', '0.05', '0.05'],
    ['pair', '9007199254740992.01', null],
    ['functional', '85000000', null],
    ['economic', '0', null],
  ] as const)('links %s groups with a minimum of %s honestly', async (groupBy, minAmount, sent) => {
    const { run } = setup();
    const out = await run({
      groupBy,
      minAmount,
      functionalPrefix: '65.',
      economicCodes: ['60.01.00', '71.01.30'],
      reportType: 'EXECUTION_AGG_PRINCIPAL',
    });
    expect(out).toMatchObject({
      query: { minAmount },
      meta: {
        linkScope: sent === null ? 'classification_before_minimum' : 'classification_selection',
        linkPurpose: 'navigation',
      },
    });
    const url = new URL(out.link!);
    expect(url.searchParams.get('treemapPrimary')).toBe(groupBy === 'economic' ? 'ec' : 'fn');
    const filter = url.searchParams.get('filter')!;
    expect(filter).toContain('"entity_cuis":["871001"]');
    expect(filter).toContain('ordonator principal');
    expect(filter).toContain('"functional_prefixes":["65."]');
    expect(filter).toContain('"economic_codes":["60.01.00","71.01.30"]');
    if (sent === null) {
      expect(filter).not.toContain('aggregate_min_amount');
      expect(out).toMatchObject({
        caveats: expect.arrayContaining([
          'The link shows underlying lines before the group minimum and row limit.',
        ]),
      });
    } else {
      expect(filter).toContain(`"aggregate_min_amount":${sent}`);
    }
  });

  it.each([
    { cui: '831011' },
    { entityCuis: ['831011'] },
    { countyCodes: ['CJ'] },
    { functionalCode: '65.01.01' },
    { month: 3 },
    { offset: 100 },
    { exclude_transfers: true },
    { currency: 'EUR' },
    { inflationAdjusted: true },
    { normalization: 'PER_CAPITA' },
    { frequency: 'QUARTER' },
    { reportType: 'ALL' },
    { accountCategory: 'BALANCE' },
    { year: 2025.9 },
    { minAmount: 25 },
    { limit: 0 },
  ])('refuses unsupported direct and advertised scope %o before reading facts', async (extra) => {
    const { input, run, calls } = setup();
    const args = { year: 2025, entityCui: '871001', groupBy: 'total', ...extra };
    expect(input.safeParse(args).success).toBe(false);
    expect(await run(args)).toMatchObject({ ok: false, errorCode: 'INVALID_INPUT' });
    expect(calls).toHaveLength(0);
  });

  it.each([
    { currency: 'RON', normalization: 'TOTAL', inflationAdjusted: false, frequency: 'YEAR' },
    { currency: null, normalization: null, inflationAdjusted: null, frequency: null },
  ])(
    'accepts redundant fixed defaults %o without changing the amount or evidence',
    async (extra) => {
      const { input, run, calls } = setup();
      const base = { year: 2025, entityCui: '871001', groupBy: 'total' };
      const control = setup();
      const expected = await control.run(base);
      expect(expected.ok).toBe(true);
      expect(control.calls.length).toBeGreaterThan(0);
      expect(input.safeParse({ ...base, ...extra }).success).toBe(true);
      expect(await run({ ...base, ...extra })).toEqual(expected);
      expect(calls).toEqual(control.calls);
    }
  );

  it('publishes the income and expense exclusions in the tool definition', () => {
    const { tools } = setup();
    const tool = tools.find((t) => t.name === 'aggregate_budget_by_classification');
    const field = tool?.inputShape?.['excludeTransfers'];
    const explanation = field instanceof z.ZodType ? field.description : undefined;
    expect(explanation).toMatch(/economic.*51\.01.*51\.02/iu);
    expect(explanation).toMatch(/functional.*36\.02\.05.*37\.02\.03.*37\.02\.04.*47\.02\.04/iu);
  });

  it('never drops a request for transfer exclusion on reported views', () => {
    const { tools } = setup();
    const fail = () => {
      throw new Error('schema only');
    };
    const reported = [
      ...tools.filter((t) =>
        ['get_budget_entity_snapshot', 'get_budget_timeseries', 'rank_budget_entities'].includes(
          t.name
        )
      ),
      makeCommitmentDashboardTool({ read: fail }),
      makeCommitmentPeriodTool({ listCommitmentPeriods: fail }),
    ];
    expect(reported).toHaveLength(5);
    for (const tool of reported) {
      const field = tool.inputShape?.['excludeTransfers'];
      expect(field).toBeDefined();
      const flag = z.object({ excludeTransfers: field! });
      expect(flag.safeParse({ excludeTransfers: true }).success).toBe(false);
      for (const v of [undefined, false, null])
        expect(flag.safeParse({ excludeTransfers: v }).success).toBe(true);
    }
  });
});

describe('Reported-only scope at the handler boundary', () => {
  it('refuses exclusions before any financial read, just like both transport parsers', async () => {
    const { calls, tools } = setup();
    const fail = () => {
      throw new Error('an unsupported exclusion must not reach a repository');
    };
    const dashboard = makeCommitmentDashboardTool({ read: fail });
    const periods = makeCommitmentPeriodTool({ listCommitmentPeriods: fail });
    const institution = { cui: '111', year: 2025 };
    const reporting = { ...institution, reportType: 'COMMITMENT_DETAILED' };
    const requests = [
      [tools.find((x) => x.name === 'get_budget_entity_snapshot')!, institution],
      [tools.find((x) => x.name === 'rank_budget_entities')!, { year: 2025 }],
      [tools.find((x) => x.name === 'get_budget_timeseries')!, institution],
      [periods, reporting],
      [
        dashboard,
        { ...reporting, frequency: 'YEAR', detailYear: 2025, yearFrom: 2025, yearTo: 2025 },
      ],
    ] as const;
    for (const [tool, args] of requests) {
      expect(kernelToolInputSchema(tool).safeParse(args).success).toBe(true);
      const input = { ...args, excludeTransfers: true };
      expect(kernelToolInputSchema(tool).safeParse(input).success).toBe(false);
      expect(await tool.handler(input)).toMatchObject({ ok: false, errorCode: 'INVALID_INPUT' });
    }
    expect(calls).toHaveLength(0);
  });
  it('preserves reported transfers and keeps the optional assertion out of both repository queries', async () => {
    const reads: unknown[] = [];
    const dashboard = makeCommitmentDashboardTool({
      read: async (q) => {
        reads.push(q);
        return ok({ rows: [], unavailableYears: [] });
      },
    });
    const periods = makeCommitmentPeriodTool({
      listCommitmentPeriods: async (q) => {
        reads.push(q);
        return ok({
          metadataAvailable: true,
          total: 0,
          items: [],
          earliestTerminalMonth: null,
          latestTerminalMonth: null,
        });
      },
    });
    const reporting = { cui: '111', reportType: 'COMMITMENT_DETAILED' };
    for (const flag of [{}, { excludeTransfers: false }, { excludeTransfers: null }]) {
      expect((await periods.handler({ ...reporting, year: 2025, ...flag })).ok).toBe(true);
      expect(
        (
          await dashboard.handler({
            ...reporting,
            detailYear: 2025,
            frequency: 'YEAR',
            yearFrom: 2025,
            yearTo: 2025,
            ...flag,
          })
        ).ok
      ).toBe(true);
    }
    expect(reads).toHaveLength(6);
    for (const [i, r] of reads.entries()) {
      expect(r).not.toHaveProperty('excludeTransfers');
      expect(r).toEqual(reads[i % 2]);
    }
  });
});

describe('Time-series transfer assertion in both date forms', () => {
  it.each([
    { cui: '111', year: 2025 },
    { cui: '111', yearFrom: 2025, yearTo: 2025 },
  ])('changes only the transfer option for %j', async (base) => {
    const { tools, calls } = setup();
    const series = tools.find((t) => t.name === 'get_budget_timeseries')!;
    const parser = kernelToolInputSchema(series);
    for (const flag of [{}, { excludeTransfers: false }, { excludeTransfers: null }]) {
      const control = { ...base, ...flag };
      const reads = calls.length;
      expect(parser.safeParse(control).success).toBe(true);
      expect(await series.handler(control)).toMatchObject({
        ok: true,
        query: { cui: '111', yearFrom: 2025, yearTo: 2025 },
      });
      expect(calls.length).toBeGreaterThan(reads);
    }
    const reads = calls.length;
    for (const unsupported of [{ excludeTransfers: true }, { currency: 'USD' }]) {
      const args = { ...base, ...unsupported };
      expect(parser.safeParse(args).success).toBe(false);
      expect(await series.handler(args)).toMatchObject({ ok: false, errorCode: 'INVALID_INPUT' });
      expect(calls).toHaveLength(reads);
    }
  });
});
