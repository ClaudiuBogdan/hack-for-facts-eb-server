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

  it('keeps an exact annual ranking address even with punctuation in a region', async () => {
    const regions = ['Șes + Vale & Deal, Iași: 2% #? / ()', 'A%3AB%2CC "q" [x] =y'];
    const result = await call({ rankEntities: async () => ok([]) }, 'rank_budget_entities', {
      year: 2024,
      regions,
      countyCodes: ['BV'],
      normalization: 'PER_CAPITA',
      excludeEntityCuis: ['8300122'],
      isTerritorialExecutive: true,
      minPopulation: 4100,
      maxPopulation: 7185,
      excludeTransfers: false,
    });
    const url = new URL(result.link!);
    expect(url.hash).toBe('');
    expect([...url.searchParams.keys()]).toEqual(['filter', 'sortBy', 'sortOrder', 'pageSize']);
    expect(url.searchParams.get('sortBy')).toBe('per_capita_amount');
    expect(url.searchParams.get('sortOrder')).toBe('desc');
    expect(url.searchParams.get('pageSize')).toBe('20');
    expect(url.searchParams.get('filter')).toBe(
      JSON.stringify({
        report_period: { type: 'YEAR', selection: { dates: ['2024'] } },
        report_type: 'Executie bugetara detaliata',
        account_category: 'ch',
        currency: 'RON',
        inflation_adjusted: false,
        normalization: 'per_capita',
        county_codes: ['BV'],
        regions,
        is_territorial_executive: true,
        min_population: 4100,
        max_population: 7185,
        exclude: { entity_cuis: ['8300122'] },
      })
    );
    expect(result.link).toContain('%22type%22:%22YEAR%22,');
    expect(result.link).toContain('A%253AB%252CC%20%5C%22q%5C%22%20%5Bx%5D%20%3Dy');
    expect(result.link).not.toMatch(/["'<>[\]{}+()\s]/u);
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
  it('requests report endpoints internally and only for annual results', async () => {
    const seen: (true | undefined)[] = [];
    const repo: Partial<BudgetRepo> = {
      rankEntities: async (q) => {
        seen.push(q.includeAnnualEvidence);
        return ok([]);
      },
      executionTimeseries: async (q) => {
        seen.push(q.includeAnnualEvidence);
        return ok([]);
      },
    };
    for (const [name, args] of [
      ['get_budget_timeseries', { cui: '1234' }],
      ['rank_budget_entities', {}],
    ] as const) {
      const input = kernelToolInputSchema(toolFor(repo, name));
      expect(input.safeParse({ ...args, year: 2024, includeAnnualEvidence: true }).success).toBe(
        false
      );
      for (const period of [
        {},
        { frequency: 'MONTH', ...(name === 'rank_budget_entities' && { month: 6 }) },
        { frequency: 'QUARTER', ...(name === 'rank_budget_entities' && { quarter: 2 }) },
      ]) {
        const result = await call(repo, name, { ...args, year: 2024, ...period });
        expect(result).toMatchObject({ ok: true, items: [] });
        expect(result.query).not.toHaveProperty('includeAnnualEvidence');
        expect(result.meta).not.toHaveProperty('annualScope');
      }
    }
    expect(seen).toEqual([true, undefined, undefined, true, undefined, undefined]);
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

  it.each([
    ['2024-02', 'MONTH', 2, null, '0', 'month', '02'],
    ['2024-Q2', 'QUARTER', null, 2, '-4.25', 'quarter', 'Q2'],
  ] as const)(
    'links one reported period %s and keeps the selected amount',
    async (period, frequency, month, quarter, amount, key, part) => {
      const seen: unknown[] = [];
      const match = { period: { year: 2024, month, quarter }, periodLabel: period, amount };
      const tool = toolFor(
        {
          executionTimeseries: async (q) => {
            seen.push(q);
            return ok([
              match,
              {
                period: {
                  year: 2024,
                  month: month === null ? null : 12,
                  quarter: quarter === null ? null : 4,
                },
                periodLabel: month === null ? '2024-Q4' : '2024-12',
                amount: '930',
              },
            ]);
          },
        },
        'get_budget_timeseries'
      );
      const input = kernelToolInputSchema(tool).parse({
        cui: 'RO 831011',
        mainCreditorCui: 'RO 810001',
        period,
        currency: 'EUR',
        metric: 'INCOME',
      });
      const out = await tool.handler(input);
      expect(seen).toEqual([
        {
          yearFrom: 2024,
          yearTo: 2024,
          entityCui: '831011',
          mainCreditorCui: '810001',
          frequency,
          metric: 'INCOME',
          normalization: 'TOTAL_EURO',
          reportType: 'EXECUTION_DETAILED',
        },
      ]);
      expect(out).toMatchObject({
        query: { period, frequency },
        items: [match],
        meta: {
          unit: 'EUR',
          linkPeriod: period,
          linkScope: 'latest_returned_period',
          linkPurpose: 'navigation',
          movementScope: expect.stringContaining('change'),
        },
      });
      expect(out.summary).not.toContain('930');
      const url = new URL(out.link!);
      expect(url.pathname).toBe('/entities/831011');
      expect(Object.fromEntries(url.searchParams)).toMatchObject({
        period: frequency,
        year: '2024',
        [key]: part,
        main_creditor_cui: '810001',
        currency: 'EUR',
        report_type: 'DETAILED',
      });
    }
  );

  it('keeps an absent endpoint empty without borrowing the nearest link', async () => {
    const out = await call(
      {
        executionTimeseries: async () =>
          ok([
            {
              period: { year: 2024, month: null, quarter: 4 },
              periodLabel: '2024-Q4',
              amount: '90',
            },
          ]),
      },
      'get_budget_timeseries',
      { cui: '831011', year: 2024, period: '2024-Q3', frequency: 'QUARTER' }
    );
    expect(out).toMatchObject({ ok: true, items: [], query: { period: '2024-Q3' } });
    expect(out.summary).toContain('2024-Q3');
    expect(out.meta?.['otherPeriodsInYear']).toEqual(['2024-Q4']);
    expect(out.link).toBeUndefined();
    expect(out.meta).not.toHaveProperty('linkPeriod');
  });

  it.each([
    { period: '2025-00' },
    { period: '2025-13' },
    { period: '2025-Q5' },
    { period: '2025-02', year: 2024 },
    { period: '2025-02', yearFrom: 2024 },
    { period: '2025-Q2', yearTo: 2026 },
    { period: '2025-Q1', frequency: 'MONTH' },
    { period: '2025-02', frequency: 'YEAR' },
    { period: '2025-02', includeTransfers: false },
  ])('refuses invalid endpoint scope %j without a read', async (extra) => {
    const out = await call({}, 'get_budget_timeseries', { cui: '831011', ...extra });
    expect(out).toMatchObject({ ok: false, errorCode: 'INVALID_INPUT' });
  });

  it.each([
    [{ yearFrom: 2022, yearTo: 2025 }, true],
    [{ yearFrom: 2021, yearTo: 2025 }, false],
    [{ yearFrom: 2022, yearTo: 2026 }, false],
    [{ yearFrom: 2022 }, false],
    [{ yearFrom: 2022, yearTo: 2025, normalization: 'PERCENT_GDP' }, false],
  ] as const)(
    'only provides two annual destinations for observed bounds %j',
    async (selection, pair) => {
      const rows = [2022, 2023, 2025].map((year) => ({
        period: { year, month: null, quarter: null },
        periodLabel: String(year),
        amount: '14',
      }));
      let calls = 0;
      const out = await call(
        {
          executionTimeseries: async () => {
            calls++;
            return ok(rows);
          },
        },
        'get_budget_timeseries',
        { ...selection, cui: '835004', mainCreditorCui: '77' }
      );
      expect(calls).toBe(1);
      expect(out.items).toEqual(rows);
      if (pair) {
        const first = new URL(String(out.meta?.['fromLink']));
        expect(first.searchParams.get('year')).toBe('2022');
        expect(first.searchParams.get('main_creditor_cui')).toBe('77');
        first.searchParams.set('year', '2025');
        expect(first.href).toBe(out.link);
        expect(out.meta?.['linkPeriod']).toBe('2025');
      } else expect(out.meta).not.toHaveProperty('fromLink');
    }
  );

  it('keeps an empty fiscal year and a GDP-share balance out of monetary links', async () => {
    const args = {
      cui: '831011',
      period: '2023-Q3',
      metric: 'BALANCE',
      normalization: 'PERCENT_GDP',
    };
    const empty = await call(
      { executionTimeseries: async () => ok([]) },
      'get_budget_timeseries',
      args
    );
    expect(empty.items).toEqual([]);
    expect(empty.meta).not.toHaveProperty('otherPeriodsInYear');
    const share = await call(
      {
        executionTimeseries: async () =>
          ok([
            {
              period: { year: 2023, month: null, quarter: 3 },
              periodLabel: '2023-Q3',
              amount: '-0.1',
            },
          ]),
      },
      'get_budget_timeseries',
      args
    );
    expect(share.meta).toMatchObject({
      unit: '% of GDP',
      balanceScope: expect.stringContaining('debt'),
    });
    expect(share.link).toBeUndefined();
    expect(share.meta).not.toHaveProperty('linkPeriod');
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
