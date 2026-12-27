import { describe, expect, it } from 'vitest';

import { cleanFilter } from '@/modules/budget/core/legacy-analytics/clean.js';
import { canReadTotals } from '@/modules/budget/shell/repo/map-analytics-repo.js';

import type { LegacyAnalyticsFilter } from '@/modules/budget/core/legacy-analytics/types.js';

const DETAILED = 'Executie bugetara detaliata';
const PRINCIPAL = 'Executie bugetara agregata la nivel de ordonator principal';
const years = (start: string, end: string): Partial<LegacyAnalyticsFilter> => ({
  report_period: { type: 'YEAR', selection: { interval: { start, end } } },
});
const query = (over: Partial<LegacyAnalyticsFilter> = {}) =>
  cleanFilter({
    account_category: 'ch',
    report_period: { type: 'YEAR', selection: { interval: { start: '2016', end: '2025' } } },
    ...over,
  })._unsafeUnwrap();

describe('budget maps: stored totals or lines', () => {
  it.each<[string, Partial<LegacyAnalyticsFilter>]>([
    ['nothing else', {}],
    ['income of the main reports', { account_category: 'vn', report_type: PRINCIPAL }],
    ['spending of the detailed reports', { report_type: DETAILED }],
    ['single years', { report_period: { type: 'YEAR', selection: { dates: ['2018', '2020'] } } }],
    ['a creditor', { main_creditor_cui: '111' }],
    ['institutions', { entity_cuis: ['111'], is_territorial_executive: true, search: 'primaria' }],
    ['territory and population', { county_codes: ['CJ'], min_population: 1000 }],
    ['limits on the result', { aggregate_min_amount: 5, aggregate_max_amount: 10 }],
  ])('can use the totals with %s', (_name, over) => {
    expect(canReadTotals(query(over))).toBe(true);
  });

  it.each<[string, Partial<LegacyAnalyticsFilter>]>([
    ['a year after the compared ones', years('2016', '2026')],
    ['income of the detailed reports', { account_category: 'vn', report_type: DETAILED }],
    ['income of every report type', { account_category: 'vn' }],
    ['a year before the compared ones', years('2015', '2025')],
    ['months', { report_period: { type: 'MONTH', selection: { dates: ['2024-12'] } } }],
    ['quarters', { report_period: { type: 'QUARTER', selection: { dates: ['2024-Q4'] } } }],
    ['reports', { report_ids: ['r1'] }],
    ['functional codes', { functional_codes: ['68.05.02'] }],
    ['functional prefixes', { functional_prefixes: ['68'] }],
    ['economic codes', { economic_codes: ['10.01.01'] }],
    ['economic prefixes', { economic_prefixes: ['10'] }],
    ['funding sources', { funding_source_ids: ['1'] }],
    ['budget sectors', { budget_sector_ids: ['2'] }],
    ['expense types', { expense_types: ['dezvoltare'] }],
    ['programs', { program_codes: ['P1'] }],
    ['limits on a line', { item_min_amount: 5 }],
    ['an exclusion', { exclude: { county_codes: ['CJ'] } }],
  ])('reads the lines with %s', (_name, over) => {
    expect(canReadTotals(query(over))).toBe(false);
  });

  it('reads the lines with a filter it does not know', () => {
    expect(canReadTotals({ ...query(), somethingNew: ['x'] } as ReturnType<typeof query>)).toBe(
      false
    );
  });
});
