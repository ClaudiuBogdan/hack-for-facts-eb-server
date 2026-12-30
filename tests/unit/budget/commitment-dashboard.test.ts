import { makeExecutableSchema } from '@graphql-tools/schema';
import { graphql } from 'graphql';
import { ok } from 'neverthrow';
import { describe, expect, it, vi } from 'vitest';

import {
  commitmentDashboard,
  type CommitmentDashboardQuery,
} from '@/modules/budget/core/commitment-dashboard.js';
import {
  commitmentDashboardTypeDefs,
  makeCommitmentDashboardResolvers,
} from '@/modules/budget/shell/graphql/commitment-dashboard.js';
import { makeCommitmentDashboardTool } from '@/modules/budget/shell/mcp/commitment-dashboard.js';
import { makeCommitmentDashboardRepo } from '@/modules/budget/shell/repo/commitment-dashboard-repo.js';

import { makeCapturingDb, type CapturedQuery } from '../../fixtures/capturing-db.js';
const args: CommitmentDashboardQuery = {
  cui: '123',
  detailYear: 2025,
  yearFrom: 2016,
  yearTo: 2026,
  frequency: 'YEAR',
  reportType: 'COMMITMENT_DETAILED',
  normalization: 'TOTAL',
};
describe('entity commitment dashboard contract', () => {
  it.each([
    { yearFrom: 2000, yearTo: 2026 },
    { yearFrom: 2026, yearTo: 2025 },
    { detailYear: 2027 },
    { mainCreditorCui: 'bad' },
    { cui: '123 OR TRUE' },
  ])('rejects invalid or unbounded inputs before SQL: %j', async (extra) => {
    const read = vi.fn();
    const result = await commitmentDashboard({ read }, { ...args, ...extra });
    expect(result.isErr()).toBe(true);
    expect(read).not.toHaveBeenCalled();
  });
  it('shares defaults and exact nullable amounts between GraphQL and MCP', async () => {
    const data = {
      rows: [
        {
          year: 2025,
          period: 1,
          functionalCode: '65',
          economicCode: null,
          firstReportMonth: 7,
          lastReportMonth: 12,
          budget: '90071992547409.91',
          authority: null,
          committed: '0',
          paidTreasury: '-1.25',
          paidNonTreasury: null,
        },
      ],
      unavailableYears: [],
    };
    const read = vi.fn().mockResolvedValue(ok(data));
    const schema = makeExecutableSchema({
      typeDefs: `scalar CUI\nscalar Money\nenum BudgetCommitmentReportType {COMMITMENT_DETAILED}\nenum BudgetFrequency {YEAR}\nenum BudgetNormalization {TOTAL}\nenum BudgetCurrency {RON EUR USD}\ntype Query {ping:Boolean}\n${commitmentDashboardTypeDefs}`,
      resolvers: makeCommitmentDashboardResolvers({ read }),
    });
    const result = await graphql({
      schema,
      source:
        '{budgetCommitmentDashboard(cui:"123",detailYear:2025,yearFrom:2016,yearTo:2026,frequency:YEAR,reportType:COMMITMENT_DETAILED){rows{budget authority committed paidTreasury paidNonTreasury}}}',
    });
    expect(result.errors).toBeUndefined();
    expect(read).toHaveBeenCalledWith(args);
    expect(result.data).toMatchObject({
      budgetCommitmentDashboard: {
        rows: [
          {
            budget: '90071992547409.91',
            authority: null,
            committed: '0',
            paidTreasury: '-1.25',
            paidNonTreasury: null,
          },
        ],
      },
    });
    expect(
      await makeCommitmentDashboardTool({ read }).handler({ ...args, mainCreditorCui: '456' })
    ).toMatchObject({ ok: true, item: data });
    expect(read).toHaveBeenLastCalledWith({
      ...args,
      mainCreditorCui: '456',
      includePeriodEvidence: true,
    });
  });
});

describe('MCP dashboard endpoint evidence', () => {
  const request = { ...args, yearFrom: 2025, yearTo: 2025 };
  const row = {
    year: 2025,
    period: 1,
    firstReportMonth: 12,
    lastReportMonth: 12,
    functionalCode: '65.02',
    economicCode: '10.01',
    budget: '1000',
    authority: null,
    committed: null,
    paidTreasury: '700',
    paidNonTreasury: '100',
  };
  it('distinguishes known sectors from contributing sectors despite a December cutoff', async () => {
    const item = { rows: [row], unavailableYears: [] };
    const tool = makeCommitmentDashboardTool({
      read: async () =>
        ok({ ...item, endpointCounts: [{ year: 2025, knownSectors: 2, sectorsWithEndpoint: 1 }] }),
    });
    const result = await tool.handler(request);
    expect(result.item).toEqual(item);
    expect(result.meta).toMatchObject({
      annualCoverage: [
        { year: 2025, cutoff: 'december_observed', knownSectors: 2, sectorsWithEndpoint: 1 },
      ],
    });
  });
  it('leaves absent years and missing count evidence explicit', async () => {
    const tool = makeCommitmentDashboardTool({
      read: async () => ok({ rows: [row], unavailableYears: [] }),
    });
    const result = await tool.handler({ ...request, yearFrom: 2024 });
    expect(result.meta).toMatchObject({
      annualCoverage: [
        { year: 2024, cutoff: 'no_rows', knownSectors: null, sectorsWithEndpoint: null },
        { year: 2025, cutoff: 'december_observed', knownSectors: null, sectorsWithEndpoint: null },
      ],
    });
  });
  it.each([
    [9, 9, 'before_december'],
    [9, 12, 'mixed'],
    [null, null, 'unknown'],
  ] as const)(
    'describes the observed endpoints %s to %s without guaranteeing a full year',
    async (firstReportMonth, lastReportMonth, cutoff) => {
      const tool = makeCommitmentDashboardTool({
        read: async () =>
          ok({ rows: [{ ...row, firstReportMonth, lastReportMonth }], unavailableYears: [] }),
      });
      expect((await tool.handler(request)).meta).toMatchObject({
        annualCoverage: [{ year: 2025, cutoff }],
      });
    }
  );
  it('does not describe monthly movements as yearly totals', async () => {
    const tool = makeCommitmentDashboardTool({
      read: async () => ok({ rows: [row], unavailableYears: [] }),
    });
    expect(
      (await tool.handler({ ...request, frequency: 'MONTH' })).meta?.['annualCoverage']
    ).toBeUndefined();
  });
});

describe('effective dashboard units and filing attribution', () => {
  const tool = makeCommitmentDashboardTool({
    read: async () => ok({ rows: [], unavailableYears: [] }),
  });
  it.each([
    ['TOTAL', 'USD', true, 'USD', true],
    ['TOTAL_EURO', 'RON', false, 'EUR', false],
    ['PER_CAPITA', 'USD', false, 'USD per inhabitant (domicile on 1 January)', false],
    ['PER_CAPITA_EURO', 'USD', true, 'EUR per inhabitant (domicile on 1 January)', true],
    ['PERCENT_GDP', 'USD', true, '% of GDP', false],
  ] as const)(
    'reports %s in the effective units for %s',
    async (normalization, currency, inflationAdjusted, unit, effective) => {
      const value = await tool.handler({
        ...args,
        normalization,
        currency,
        inflationAdjusted,
        frequency: 'QUARTER',
      });
      expect(value.meta).toMatchObject({ unit, inflationAdjusted: effective });
      expect(value.meta).not.toHaveProperty('creditorScope');
      expect(value.meta).not.toHaveProperty('annualCoverage');
    }
  );
  it('distinguishes the creditor on a filing from payments during a tenure', async () => {
    const value = await tool.handler({ ...args, mainCreditorCui: '999' });
    expect(value.meta).toMatchObject({ unit: 'RON', inflationAdjusted: false });
    expect(value.meta?.['creditorScope']).toContain('earlier creditors');
  });
});

describe('observed payment intervals', () => {
  it.each(['MONTH', 'QUARTER'] as const)(
    'separates an irregular %s span from financial rows',
    async (frequency) => {
      const start = 7;
      const period = frequency === 'MONTH' ? 12 : 4;
      const movement = { year: 2025, period, fromMonth: start, throughMonth: 12 };
      const tool = makeCommitmentDashboardTool({
        read: async (request) => {
          expect(request.includePeriodEvidence).toBe(true);
          return ok({ rows: [], unavailableYears: [], movementExceptions: [movement] });
        },
      });
      const result = await tool.handler({ ...args, frequency });
      expect(result.meta?.['movementExceptions']).toEqual([movement]);
      expect(result.item).not.toHaveProperty('movementExceptions');
      expect(result.meta).not.toHaveProperty('annualCoverage');
    }
  );
});
describe('payment coverage read', () => {
  it.each([
    ['MONTH', 12, 7, 12, true],
    ['QUARTER', 4, 7, 12, true],
    ['MONTH', 12, 12, 12, false],
    ['QUARTER', 4, 10, 12, false],
    ['QUARTER', 4, null, 12, true],
    ['QUARTER', 4, 10, 11, true],
  ] as const)(
    'handles %s period %i, starting %s and ending %s',
    async (frequency, period, fromMonth, lastReportMonth, exception) => {
      const queries: CapturedQuery[] = [];
      const row = {
        year: 2025,
        period,
        fromMonth,
        firstReportMonth: lastReportMonth,
        lastReportMonth,
        economicCode: null,
        budget: '1000',
        authority: '20',
        committed: '40',
        paidTreasury: '30',
        paidNonTreasury: '2',
      };
      const db = makeCapturingDb(queries, {
        respond: () => ['a', 'b'].map((functionalCode) => ({ ...row, functionalCode })),
      });
      const repo = makeCommitmentDashboardRepo({
        db,
        factors: { yearly: async () => ok(new Map()) },
      });
      const value = (
        await repo.read({ ...args, frequency, includePeriodEvidence: true })
      )._unsafeUnwrap();
      expect(value.movementExceptions).toEqual(
        exception ? [{ year: 2025, period, fromMonth, throughMonth: lastReportMonth }] : undefined
      );
      expect(value.rows).toHaveLength(2);
      expect(value.rows[0]).not.toHaveProperty('fromMonth');
      expect(queries).toHaveLength(1);
      expect(queries[0]?.sql).toContain(
        frequency === 'MONTH' ? 'p.interval_start_month' : 'p.quarter_span_months'
      );
    }
  );
});
