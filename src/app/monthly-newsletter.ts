import { Decimal } from 'decimal.js';
import { err, ok } from 'neverthrow';

import { formatPeriodLabel } from '../common/utils/format-period-label.js';
import {
  EXECUTION_REPORT_TYPE_FROM_LABEL,
  type BudgetEntitySummary,
  type BudgetRepo,
} from '../modules/budget/index.js';
import {
  createDatabaseError,
  createValidationError,
  type DataFetcher,
} from '../modules/notification-delivery/index.js';

import type { PublicEntityRepo } from '../modules/reference/index.js';

function totals(rows: readonly BudgetEntitySummary[]) {
  let totalIncome = new Decimal(0);
  let totalExpenses = new Decimal(0);
  for (const row of rows) {
    totalIncome = totalIncome.plus(row.totalIncome);
    totalExpenses = totalExpenses.plus(row.totalExpense);
  }
  return { totalIncome, totalExpenses, budgetBalance: totalIncome.minus(totalExpenses) };
}

export function makeMonthlyNewsletterReader(
  budget: Pick<BudgetRepo, 'getEntitySummary'>,
  entities: Pick<PublicEntityRepo, 'findByCui'>
): DataFetcher['fetchNewsletterData'] {
  return async (cui, period, frequency) => {
    if (frequency !== 'monthly' || !/^\d{4}-(0[1-9]|1[0-2])$/u.test(period))
      return err(createValidationError('Expected a monthly execution period'));
    const year = Number(period.slice(0, 4));
    const month = Number(period.slice(5));
    const entity = await entities.findByCui(cui, false);
    if (entity.isErr()) return err(createDatabaseError('Unable to read the public entity'));
    const reportType = EXECUTION_REPORT_TYPE_FROM_LABEL.get(entity.value?.defaultReportType ?? '');
    if (entity.value === null || reportType === undefined)
      return err(createValidationError('Missing default execution report type'));

    const result = await budget.getEntitySummary(cui, {
      frequency: 'MONTH',
      reportType,
      yearFrom: month === 1 ? year - 1 : year,
      yearTo: year,
    });
    if (result.isErr()) return err(createDatabaseError('Unable to read monthly execution'));

    // The reported monthly view contains movements, including transfers. A
    // declared zero has a row. A gap or a truncated response cannot give YTD.
    const rows = result.value.filter(
      (r) => r.period.year === year && r.period.month !== null && r.period.month <= month
    );
    if (result.value.length >= 500 || new Set(rows.map((r) => r.period.month)).size !== month)
      return err(createValidationError('Incomplete monthly execution series'));
    const monthly = totals(rows.filter((r) => r.period.month === month));
    const prior = result.value.filter((r) =>
      month === 1
        ? r.period.year === year - 1 && r.period.month === 12
        : r.period.year === year && r.period.month === month - 1
    );
    const previous = totals(prior);
    const balanceChangeAmount = monthly.budgetBalance.minus(previous.budgetBalance);

    return ok({
      entityCui: cui,
      entityName: entity.value.name,
      periodLabel: formatPeriodLabel(period, 'monthly'),
      ...monthly,
      currency: 'RON',
      monthlyDelta: monthly,
      ytdSummary: totals(rows),
      ...(prior.length > 0 && {
        previousPeriodComparison: {
          ...(!previous.totalIncome.isZero() && {
            incomeChangePercent: monthly.totalIncome
              .minus(previous.totalIncome)
              .div(previous.totalIncome)
              .mul(100),
          }),
          ...(!previous.totalExpenses.isZero() && {
            expensesChangePercent: monthly.totalExpenses
              .minus(previous.totalExpenses)
              .div(previous.totalExpenses)
              .mul(100),
          }),
          balanceChangeAmount,
          ...(!previous.budgetBalance.isZero() && {
            balanceChangePercent: balanceChangeAmount.div(previous.budgetBalance.abs()).mul(100),
          }),
        },
      }),
    });
  };
}
