import { BUDGET_TRANSFER_EXCLUSIONS } from '../constants.js';

/**
 * The client's "exclude transfers" option on a stored execution filter (saved
 * advanced maps, analytics alerts). Transfers are included by default
 * (BUD-1WE7, 2 Dec 2026); `exclude_transfers: true` adds the category's
 * transfer prefixes to the filter's exclusions (expenses: economic 51.01/51.02;
 * income: the four functional codes). The flag itself is removed.
 */
export const withExecutionTransferFlag = <T extends Record<string, unknown>>(filter: T): T => {
  const { exclude_transfers: flag, ...rest } = filter;
  if (flag !== true) return rest as T;
  const income = (filter['account_category'] ?? 'ch') === 'vn';
  const key = income ? 'functional_prefixes' : 'economic_prefixes';
  const prefixes = income
    ? BUDGET_TRANSFER_EXCLUSIONS.functionalPrefixes
    : BUDGET_TRANSFER_EXCLUSIONS.economicPrefixes;
  const exclude = { ...((filter['exclude'] ?? {}) as Record<string, unknown>) };
  const current = Array.isArray(exclude[key]) ? (exclude[key] as string[]) : [];
  exclude[key] = Array.from(new Set([...current, ...prefixes]));
  return { ...rest, exclude } as unknown as T;
};
