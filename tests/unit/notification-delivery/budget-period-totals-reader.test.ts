/**
 * Notification delivery — the legacy newsletter's budget totals (owner decision, 2 Dec 2026): plain
 * line-item sums over the budget database, every line counted, transfers included. The period
 * rules are the former summaries' (a year: the yearly rows' YTD amounts; a quarter: the quarterly
 * rows' quarterly amounts; a month: its monthly amounts), with no exclusion.
 *
 * A capturing database: the SQL and its parameters are asserted, and `respond` answers the sums.
 */
import pinoLogger from 'pino';
import { describe, expect, it } from 'vitest';

import {
  makeBudgetMonthlyYtdTotalsReader,
  makeBudgetPeriodTotalsReader,
} from '@/modules/notification-delivery/shell/data/budget-data-fetcher.js';

import { makeCapturingDb, type CapturedQuery } from '../../fixtures/capturing-db.js';

import type { BudgetDbClient } from '@/infra/database/client.js';

const logger = pinoLogger({ level: 'silent' });
const REPORT_TYPE = 'Executie bugetara detaliata';
const TRANSFER_CODES = ['51.01', '51.02', '36.02.05', '37.02.03', '37.02.04', '47.02.04'];

const flat = (value: string): string => value.replace(/\s+/gu, ' ').trim();

const capturing = (captured: CapturedQuery[], failing = false): BudgetDbClient =>
  makeCapturingDb(captured, {
    respond: () => {
      if (failing) throw new Error('down');
      return [{ total_income: '125.00', total_expense: '100.50', budget_balance: '24.50' }];
    },
  }) as unknown as BudgetDbClient;

describe('the newsletter period totals', () => {
  it.each([
    ['yearly', '2025', 'eli.ytd_amount', 'and eli.is_yearly = true', [2025]],
    [
      'quarterly',
      '2025-Q3',
      'coalesce(eli.quarterly_amount, 0)',
      'and eli.is_quarterly = true and eli.quarter = $4',
      [2025, 3],
    ],
    ['monthly', '2025-07', 'eli.monthly_amount', 'and eli.month = $4', [2025, 7]],
  ] as const)(
    'sums every %s line of the period, transfers included',
    async (periodType, periodKey, amount, period, numbers) => {
      const captured: CapturedQuery[] = [];
      const reader = makeBudgetPeriodTotalsReader({ budgetDb: capturing(captured), logger });
      const totals = await reader.getPeriodTotals({
        entityCui: '9921004',
        periodKey,
        periodType,
        reportType: REPORT_TYPE,
      });
      const value = totals._unsafeUnwrap();
      expect([value.totalIncome, value.totalExpenses, value.budgetBalance].map(String)).toEqual([
        '125',
        '100.5',
        '24.5',
      ]);
      expect(captured).toHaveLength(1);
      const sql = flat(captured[0]?.sql ?? '').toLowerCase();
      expect(sql).toContain('from executionlineitems eli');
      expect(sql).toContain(`when eli.account_category = 'vn' then ${amount} else 0`);
      expect(sql).toContain(`when eli.account_category = 'ch' then ${amount} else 0`);
      expect(sql).toContain(`then ${amount} else -${amount} end`);
      expect(sql).toContain(`and eli.year = $3 ${period}`.trim());
      // No exclusion of any kind: every line of the period counts.
      expect(sql).not.toContain(' not ');
      for (const code of TRANSFER_CODES) expect(sql).not.toContain(code);
      expect(captured[0]?.parameters).toEqual(['9921004', REPORT_TYPE, ...numbers]);
    }
  );

  it('refuses a period key of the wrong shape, and reads nothing', async () => {
    for (const [periodType, periodKey] of [
      ['yearly', '2025-07'],
      ['quarterly', '2025-Q5'],
      ['quarterly', '2025'],
      ['monthly', '2025-13'],
      ['monthly', '2025-Q1'],
    ] as const) {
      const captured: CapturedQuery[] = [];
      const reader = makeBudgetPeriodTotalsReader({ budgetDb: capturing(captured), logger });
      const totals = await reader.getPeriodTotals({
        entityCui: '9921004',
        periodKey,
        periodType,
        reportType: REPORT_TYPE,
      });
      expect(totals.isErr(), `${periodType} ${periodKey}`).toBe(true);
      expect(captured).toEqual([]);
    }
  });

  it('fails as a database error when the read fails', async () => {
    const reader = makeBudgetPeriodTotalsReader({ budgetDb: capturing([], true), logger });
    const totals = await reader.getPeriodTotals({
      entityCui: '9921004',
      periodKey: '2025',
      periodType: 'yearly',
      reportType: REPORT_TYPE,
    });
    expect(totals._unsafeUnwrapErr().type).toBe('DatabaseError');
  });
});

describe('the newsletter year-to-date totals', () => {
  it('sums every line of the month, transfers included', async () => {
    const captured: CapturedQuery[] = [];
    const reader = makeBudgetMonthlyYtdTotalsReader({ budgetDb: capturing(captured), logger });
    const totals = await reader.getMonthlyYtdTotals({
      entityCui: '9921004',
      periodKey: '2025-07',
      reportType: REPORT_TYPE,
    });
    expect(String(totals._unsafeUnwrap().totalExpenses)).toBe('100.5');
    const sql = flat(captured[0]?.sql ?? '').toLowerCase();
    expect(sql).toContain('eli.ytd_amount');
    expect(sql).not.toContain(' not ');
    for (const code of TRANSFER_CODES) expect(sql).not.toContain(code);
  });
});
