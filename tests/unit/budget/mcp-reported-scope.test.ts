import { ok } from 'neverthrow';
import { describe, expect, it } from 'vitest';

import { makeCommitmentDashboardTool } from '@/modules/budget/shell/mcp/commitment-dashboard.js';
import { makeCommitmentPeriodTool } from '@/modules/budget/shell/mcp/commitment-periods.js';
import { makeBudgetMcpTools } from '@/modules/budget/shell/mcp/tools.js';
import { makeBudgetRepo } from '@/modules/budget/shell/repo/budget-repo.js';
import { makeCommitmentDashboardRepo } from '@/modules/budget/shell/repo/commitment-dashboard-repo.js';
import { makeBudgetPeriodRepo } from '@/modules/budget/shell/repo/commitment-periods-repo.js';
import { makeBudgetDiscoveryRepo } from '@/modules/budget/shell/repo/discovery-repo.js';
import { createMcpHttpDispatcher, kernelToolInputSchema } from '@/modules/shared/index.js';
import { createKernelMcpServer } from '@/modules/shared/shell/mcp/server.js';

import { makeCapturingDb, type CapturedQuery } from '../../fixtures/capturing-db.js';

const rank = 'rank_budget_entities';
const series = 'get_budget_timeseries';
const snapshot = 'get_budget_entity_snapshot';
const filings = 'get_budget_commitment_periods';
const dashboard = 'get_budget_commitment_dashboard';
const institution = { cui: '810001', year: 2025 };
const commitment = { cui: institution.cui, reportType: 'COMMITMENT_DETAILED' };
const requests = {
  [rank]: { year: 2025 },
  [snapshot]: institution,
  [series]: institution,
  [filings]: { ...commitment, year: 2025 },
  [dashboard]: { ...commitment, frequency: 'YEAR', detailYear: 2025, yearFrom: 2024, yearTo: 2025 },
};
const setup = () => {
  const reads: CapturedQuery[] = [];
  const db = makeCapturingDb(reads);
  const tools = [
    ...makeBudgetMcpTools({
      repo: makeBudgetRepo(db),
      discovery: makeBudgetDiscoveryRepo(db),
      clientBaseUrl: 'https://fixture.invalid',
    }),
    makeCommitmentPeriodTool(makeBudgetPeriodRepo(db)),
    makeCommitmentDashboardTool(
      makeCommitmentDashboardRepo({ db, factors: { yearly: async () => ok(new Map()) } })
    ),
  ];
  const get = (name: keyof typeof requests) => tools.find((t) => t.name === name)!;
  return { reads, get };
};
const extras = {
  [series]: [{ economicPrefix: '51' }, { frequency: 'HALF' }, { year: '2025' }],
  [rank]: [{ countyCode: 'AB' }, { entityCui: '810002' }, { offset: 1 }, { currency: 'USD' }],
  [snapshot]: [{ mainCreditorCui: '10' }, { month: 3 }, { year: '2025' }, { reportType: 'ALL' }],
  [filings]: [{ mainCreditorCui: '10' }, { limit: 1 }, { frequency: 'YEAR' }],
  [dashboard]: [{ month: 2 }, { economicCodes: ['20.01'] }, { page: 2 }],
};
describe('reported budget selections', () => {
  it.each([rank, snapshot, filings, dashboard, series] as const)(
    'rejects unsupported filters on %s before reading the wider selection',
    async (name) => {
      const { get, reads } = setup();
      const tool = get(name);
      const rpc = createMcpHttpDispatcher(() => createKernelMcpServer([tool]));
      const schema = kernelToolInputSchema(tool);
      try {
        expect(schema.safeParse(requests[name]).success).toBe(true);
        for (const extra of [
          ...extras[name],
          { includeTransfers: false },
          { filter: { year: 2025 } },
        ]) {
          const input = { ...requests[name], ...extra };
          expect(schema.safeParse(input).success).toBe(false);
          expect(
            await rpc.dispatch({
              jsonrpc: '2.0',
              method: 'tools/call',
              params: { name, arguments: input },
              id: 1,
            })
          ).toMatchObject({ result: { isError: true } });
          expect(await tool.handler(input)).toMatchObject({
            ok: false,
            errorCode: 'INVALID_INPUT',
          });
        }
        expect(reads).toHaveLength(0);
      } finally {
        await rpc.close();
      }
    }
  );

  it.each([rank, snapshot, filings, dashboard, series] as const)(
    'keeps explicit defaults out of the %s query and response',
    async (name) => {
      const { get, reads } = setup();
      const tool = get(name);
      const schema = kernelToolInputSchema(tool);
      const defaults = {
        includeTransfers: true,
        ...(name !== dashboard && { currency: 'RON', inflationAdjusted: false }),
        ...((name === snapshot || name === filings) && { normalization: 'TOTAL' }),
        ...(name === snapshot && { frequency: 'YEAR' }),
      };
      const before = await tool.handler(schema.parse(requests[name]));
      expect(before.ok).toBe(true);
      const expected = reads.splice(0);
      expect(expected.length).toBeGreaterThan(0);
      const empty = Object.fromEntries(Object.keys(defaults).map((key) => [key, null]));
      for (const fields of [defaults, empty]) {
        expect(await tool.handler(schema.parse({ ...requests[name], ...fields }))).toEqual(before);
        expect(reads.splice(0)).toEqual(expected);
      }
    }
  );

  it('explains invalid declared fields without disclosing supplied keys or values', async () => {
    const { get, reads } = setup();
    const tool = get(rank);
    expect((await tool.handler({ year: 'invalid-value' })).error).toBe(
      'Invalid budget field year.'
    );
    expect((await tool.handler({ year: 2025, includeTransfers: false })).error).toContain(
      'includes transfers'
    );
    const invalid = await tool.handler({ year: 2025, 'private-key': 'sensitive-value' });
    expect(invalid).toMatchObject({ ok: false, errorCode: 'INVALID_INPUT' });
    expect(JSON.stringify(invalid)).not.toMatch(/private-key|sensitive-value/u);
    expect(reads).toHaveLength(0);
  });

  it('only accepts an asserted dashboard year matching the whole selection', async () => {
    const { get, reads } = setup();
    const tool = get(dashboard);
    const input = { ...requests[dashboard], year: 2025 };
    expect(await tool.handler(input)).toMatchObject({ ok: false, errorCode: 'INVALID_INPUT' });
    expect(reads).toHaveLength(0);
    const one = { ...requests[dashboard], yearFrom: 2025 };
    expect(await tool.handler({ ...one, year: 2025 })).toEqual(await tool.handler(one));
  });

  it.each([
    ['TOTAL', 'TOTAL_EURO'],
    ['PER_CAPITA', 'PER_CAPITA_EURO'],
  ])('preserves money handling for %s in euros', async (mode, euroMode) => {
    const { get, reads } = setup();
    const tool = get(rank);
    const expected = await tool.handler({ year: 2025, normalization: euroMode });
    expect(expected.ok).toBe(true);
    const sql = reads.splice(0);
    expect(sql.length).toBeGreaterThan(0);
    for (const normalization of [mode, euroMode]) {
      const input = { year: 2025, normalization, currency: 'EUR', inflationAdjusted: false };
      expect(await tool.handler(kernelToolInputSchema(tool).parse(input))).toEqual(expected);
      expect(reads.splice(0)).toEqual(sql);
    }
  });

  it.each([
    { normalization: 'TOTAL_EURO', currency: 'RON' },
    { normalization: 'PERCENT_GDP', currency: 'EUR' },
    { frequency: 'MONTH' },
    { frequency: 'YEAR', month: 4 },
    { frequency: 'QUARTER', month: 4, quarter: 2 },
    { minPopulation: 10, maxPopulation: 0 },
  ])('refuses inconsistent ranking arguments %j before a read', async (extra) => {
    const { get, reads } = setup();
    expect(await get(rank).handler({ year: 2025, ...extra })).toMatchObject({
      ok: false,
      errorCode: 'INVALID_INPUT',
    });
    expect(reads).toHaveLength(0);
  });
});
