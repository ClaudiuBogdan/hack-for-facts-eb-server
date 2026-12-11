import { ok } from 'neverthrow';
import { describe, expect, it } from 'vitest';

import { makeMonthlyNewsletterReader } from '@/app/monthly-newsletter.js';

import type { BudgetEntitySummary } from '@/modules/budget/index.js';
import type { ReferencePublicEntity } from '@/modules/reference/index.js';

const makeEntity = (overrides: Partial<ReferencePublicEntity> = {}): ReferencePublicEntity => ({
  cui: '4305857',
  name: 'Municipiul Cluj-Napoca',
  address: null,
  entityType: 'admin_municipality',
  category: null,
  tags: [],
  isUat: true,
  isTerritorialExecutive: true,
  territorialSirutaCode: null,
  uatMapping: { method: null, confidence: null, unresolvedReason: null },
  parents: { cui1: null, cui2: null },
  mainCreditors: [],
  defaultReportType: 'Executie bugetara agregata la nivel de ordonator principal',
  issues: [],
  updatedAt: '2026-04-01T00:00:00Z',
  territory: null,
  fieldTrace: null,
  ...overrides,
});

const makeSummary = (overrides: Partial<BudgetEntitySummary> = {}): BudgetEntitySummary => ({
  entityCui: '4305857',
  mainCreditorCui: '4305857',
  reportType: 'EXECUTION_AGG_PRINCIPAL',
  period: { year: 2026, month: 3, quarter: null },
  totalIncome: '100.25',
  totalExpense: '40.10',
  budgetBalance: '60.15',
  ...overrides,
});

const entity = makeEntity();
const read = (rows: BudgetEntitySummary[]) =>
  makeMonthlyNewsletterReader(
    {
      getEntitySummary: async (cui, query) => {
        expect(cui).toBe(entity.cui);
        expect(query).toMatchObject({ frequency: 'MONTH', reportType: 'EXECUTION_AGG_PRINCIPAL' });
        return ok(rows);
      },
    },
    { findByCui: async () => ok(entity) }
  )(entity.cui, '2026-03', 'monthly');

describe('monthly ANAF entity reports', () => {
  const january = makeSummary({ period: { year: 2026, month: 1, quarter: null } });
  const zero = makeSummary({
    period: { year: 2026, month: 2, quarter: null },
    totalIncome: '0',
    totalExpense: '0',
    budgetBalance: '0',
  });
  it('adds creditors once, keeps declared zeroes and excludes later months', async () => {
    const other = makeSummary({
      mainCreditorCui: '1234',
      totalIncome: '0.20',
      totalExpense: '1.03',
      budgetBalance: '-0.83',
    });
    const later = makeSummary({ period: { year: 2026, month: 4, quarter: null } });
    const report = (await read([january, zero, makeSummary(), other, later]))._unsafeUnwrap();
    expect(report.monthlyDelta?.totalIncome.toString()).toBe('100.45');
    expect(report.monthlyDelta?.totalExpenses.toString()).toBe('41.13');
    expect(report.ytdSummary?.budgetBalance.toString()).toBe('119.47');
    expect(report.previousPeriodComparison?.incomeChangePercent).toBeUndefined();
  });

  it('refuses to publish incomplete year-to-date or absent monthly data', async () => {
    expect((await read([january, makeSummary()])).isErr()).toBe(true);
    expect((await read([january, zero])).isErr()).toBe(true);
  });
});
