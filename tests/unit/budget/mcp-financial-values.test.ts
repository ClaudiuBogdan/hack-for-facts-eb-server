import { err, ok } from 'neverthrow';
import { describe, expect, it } from 'vitest';

import { makeBudgetMcpTools } from '@/modules/budget/shell/mcp/tools.js';
import {
  kernelToolInputSchema,
  withCnpMaskedOutput,
  type ApiError,
} from '@/modules/shared/index.js';

import type { BudgetDiscoveryRepo, BudgetRepo } from '@/modules/budget/core/ports.js';
import type {
  AggregatedBudgetRow,
  BudgetEntitySummary,
  RankedEntity,
} from '@/modules/budget/core/types.js';

const toolFor = (repo: Partial<BudgetRepo>, name: string) =>
  makeBudgetMcpTools({
    repo: repo as BudgetRepo,
    discovery: {} as BudgetDiscoveryRepo,
    clientBaseUrl: 'https://transparenta.eu',
  }).find((tool) => tool.name === name)!;

const call = (repo: Partial<BudgetRepo>, name: string, args: Record<string, unknown>) =>
  withCnpMaskedOutput(toolFor(repo, name)).handler(args);

const bucket = (amount: string): AggregatedBudgetRow => ({
  amount,
  functionalCode: '65',
  economicCode: null,
  functionalName: 'Education',
  economicName: null,
  lineCount: 1,
});

const entity: RankedEntity = {
  entityCui: '1234',
  entityName: 'Example',
  reportType: 'EXECUTION_DETAILED',
  year: 2025,
  amount: '3500.25',
  perCapita: '35.0025',
  population: 100,
  countyCode: null,
  countyName: null,
  territoryId: null,
  entityType: null,
};

describe('budget MCP financial results', () => {
  it.each([
    [['9007199254740992.01', '0.02'], '9007199254740992.03'],
    [['0.10', '0.20'], '0.3'],
    [['0.00'], '0'],
    [[], null],
  ] as const)('sums returned classification amounts %j exactly', async (amounts, expected) => {
    const result = await call(
      { aggregateByClassification: async () => ok(amounts.map(bucket)) },
      'aggregate_budget_by_classification',
      { year: 2025, limit: 2, minAmount: '0' }
    );
    expect(result).toMatchObject({
      value: expected,
      coverage: { buckets: amounts.length, valueScope: 'returned_buckets', limit: 2 },
      query: { minAmount: '0', limit: 2 },
    });
    const url = new URL(result.link!);
    expect(url.pathname).toBe('/budget-explorer');
    const filter = url.searchParams.get('filter')!;
    expect(filter).toContain('"dates":["2025"]');
    expect(filter).toContain('"account_category":"ch"');
    expect(filter).toContain('"aggregate_min_amount":0');
  });

  it.each([
    ['TOTAL', 'amount', '3500.25', 'RON'],
    ['TOTAL_EURO', 'amount', '3500.25', 'EUR'],
    ['PER_CAPITA', 'perCapita', '35.0025', 'RON per inhabitant (domicile on 1 January)'],
    ['PER_CAPITA_EURO', 'perCapita', '35.0025', 'EUR per inhabitant (domicile on 1 January)'],
    ['PERCENT_GDP', 'amount', '3500.25', '% of GDP'],
  ])('uses the ranking field and unit for %s', async (normalization, rankField, amount, unit) => {
    const result = await call({ rankEntities: async () => ok([entity]) }, 'rank_budget_entities', {
      year: 2025,
      normalization,
      ascending: true,
      frequency: 'QUARTER',
      quarter: 2,
    });
    expect(result.summary).toContain('smallest first, 2025 Q2');
    expect(result).toMatchObject({
      meta: { rankField, unit },
    });
    const url = new URL(result.link!);
    expect(url.pathname).toBe('/public-institutions');
    expect(url.searchParams.get('sortOrder')).toBe('asc');
    expect(url.searchParams.get('filter')).toContain('"dates":["2025-Q2"]');
    expect(url.searchParams.get('sortBy')).toBe(
      rankField === 'perCapita' ? 'per_capita_amount' : 'total_amount'
    );
    expect(result.summary).toContain(`Example = ${amount} ${unit}.`);
  });

  it.each([
    ['Database', 'INTERNAL_SERVER_ERROR', 'Internal server error'],
    ['Upstream', 'BAD_GATEWAY', 'Upstream service failed'],
  ] as const)(
    'redacts typed %s failures from budget reads',
    async (type, errorCode, publicMessage) => {
      const error: ApiError = {
        type,
        message: 'Internal connection detail',
        cause: 'Internal driver cause',
      };
      const out = await call({ rankEntities: async () => err(error) }, 'rank_budget_entities', {
        year: 2025,
      });
      expect(out).toEqual({
        ok: false,
        kind: 'ranking',
        errorType: type,
        errorCode,
        error: publicMessage,
      });
    }
  );

  it('keeps balance rankings out of the income and expense page', async () => {
    const result = await call({ rankEntities: async () => ok([entity]) }, 'rank_budget_entities', {
      year: 2025,
      metric: 'BALANCE',
    });
    expect(result.items).toEqual([entity]);
    expect(result.link).toBeUndefined();
  });
  it('passes inclusive year bounds and an unambiguous EUR unit through the same query', async () => {
    const seen: unknown[] = [];
    const repo: Partial<BudgetRepo> = {
      executionTimeseries: async (q) => {
        seen.push(q);
        return ok([]);
      },
    };
    const args = { cui: '831011', year: 2024, normalization: 'PER_CAPITA', currency: 'EUR' };
    const out = await call(repo, 'get_budget_timeseries', args);
    const expected = { yearFrom: 2024, yearTo: 2024, normalization: 'PER_CAPITA_EURO' };
    expect(seen).toMatchObject([expected]);
    expect(out).toMatchObject({
      query: expected,
      items: [],
      meta: { unit: 'EUR per inhabitant (domicile on 1 January)' },
    });
    expect(out.link).toBeUndefined();
  });

  it.each([
    { yearFrom: 2025, yearTo: 2024 },
    { year: 2024, yearTo: 2025 },
    { normalization: 'TOTAL_EURO', currency: 'RON' },
    { normalization: 'PERCENT_GDP', currency: 'EUR' },
  ])('refuses contradictory series options before a read %j', async (extra) => {
    const out = await call({}, 'get_budget_timeseries', { cui: '831011', ...extra });
    expect(out).toMatchObject({ ok: false, errorCode: 'INVALID_INPUT' });
  });

  it('does not drop unsupported time series arguments', () => {
    const input = kernelToolInputSchema(toolFor({}, 'get_budget_timeseries'));
    for (const extra of [
      { month: 2 },
      { economicPrefix: '51.01' },
      { yearFrom: 0 },
      { yearTo: 2147483648 },
      { inflationAdjusted: true },
      { currency: 'USD' },
      { excludeTransfers: true },
    ]) {
      expect(input.safeParse({ cui: '831011', ...extra }).success).toBe(false);
    }
    expect(
      input.safeParse({ cui: '831011', currency: 'RON', inflationAdjusted: false }).success
    ).toBe(true);
  });

  it('opens the latest timeseries period with the report, creditor, currency and denominator', async () => {
    const repo: Partial<BudgetRepo> = {
      executionTimeseries: async () =>
        ok([
          { period: { year: 2024, quarter: null, month: 7 }, periodLabel: '2024-07', amount: '10' },
        ]),
    };
    const args = {
      cui: 'RO01234',
      mainCreditorCui: 'RO4321',
      frequency: 'MONTH',
      normalization: 'PER_CAPITA_EURO',
    };
    const out = await call(repo, 'get_budget_timeseries', args);
    const url = new URL(out.link!);
    expect(url.pathname).toBe('/entities/1234');
    expect(Object.fromEntries(url.searchParams)).toMatchObject({
      report_type: 'DETAILED',
      period: 'MONTH',
      year: '2024',
      month: '07',
      main_creditor_cui: '4321',
      currency: 'EUR',
      normalization: 'per_capita',
    });
    expect(
      (await call(repo, 'get_budget_timeseries', { ...args, normalization: 'PERCENT_GDP' })).link
    ).toBeUndefined();
  });
  it('keeps a missing annual snapshot scoped to the request', async () => {
    const result = await call(
      { getEntitySummary: async () => ok([]), getCommitmentSummary: async () => ok([]) },
      'get_budget_entity_snapshot',
      { cui: '1234', year: 2099 }
    );
    expect(result).toMatchObject({
      item: { execution: null, commitments: null },
      query: { year: 2099, reportType: 'EXECUTION_DETAILED' },
    });
    expect(result.summary).toContain('in 2099');
    expect(result.meta?.['executionSource']).toBeUndefined();
  });

  it('identifies a single creditor row as a sample in a multi-creditor snapshot', async () => {
    const row: BudgetEntitySummary = {
      entityCui: '1234',
      mainCreditorCui: '111',
      reportType: 'EXECUTION_DETAILED',
      period: { year: 2025, quarter: null, month: null },
      totalIncome: '185.77',
      totalExpense: '0',
      budgetBalance: '185.77',
    };
    const result = await call(
      {
        getEntitySummary: async () => ok([row, { ...row, mainCreditorCui: '222' }]),
        getCommitmentSummary: async () => ok([]),
      },
      'get_budget_entity_snapshot',
      { cui: '1234', year: 2025 }
    );
    expect(result).toMatchObject({
      meta: {
        executionRowsRead: 2,
        commitmentRowsRead: 0,
        executionSource: {
          publisher: 'Ministerul Finanțelor',
          kind: 'reports-portal',
          url: 'https://extranet.anaf.mfinante.gov.ro/anaf/extranet/EXECUTIEBUGETARA/Rapoarte_Forexe/',
        },
      },
      item: { execution: row },
    });
    const link = new URL(result.link!);
    expect(link.pathname).toBe('/entities/1234');
    expect(Object.fromEntries(link.searchParams)).toMatchObject({
      year: '2025',
      report_type: 'DETAILED',
      main_creditor_cui: '111',
      currency: 'RON',
      inflation_adjusted: 'false',
    });
    expect(result.summary).toContain('one row shown');
    expect(result.summary).not.toContain('185.77');
  });
});
