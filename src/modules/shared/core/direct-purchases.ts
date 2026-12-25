/**
 * Direct purchases among the money flows.
 *
 * They come from the reviewed purchase release, not from `flows.money_flows`: its monthly sums per
 * supplier and per buyer (`DirectPurchasesPort`), from `DIRECT_PURCHASES_FROM` on. A record of this
 * kind is a purchase the release counts: accepted, with a confirmed value. A refused or expired offer
 * is no purchase, and one whose value is not confirmed is in neither the count nor the sum.
 *
 * The functions here put that kind beside the others of a flow answer. Kinds are never added.
 */

import { Decimal } from 'decimal.js';

import { byYearThenAmount, kindsByAmount, oneKindTotal, summaryOfYears } from './flow-totals.js';

import type { Counterparty, DirectPurchaseYear, FlowSummary, FlowYearBreakdown } from './types.js';

/** The flow kind of a direct purchase. */
export const DIRECT_PURCHASE_FLOW = 'direct_acquisition';

/** The first day of the purchase release: no earlier purchase is counted anywhere. */
export const DIRECT_PURCHASES_FROM = '2018-01-01';

/** A counted purchase has an amount: as many amounts are known as there are records. */
const yearRowOf = ({ year, count, totalAmountRon }: DirectPurchaseYear): FlowYearBreakdown => ({
  year,
  flowType: DIRECT_PURCHASE_FLOW,
  count,
  knownAmountCount: count,
  totalAmountRon,
});

const least = (a: number | null, b: number | null): number | null =>
  a === null ? b : b === null ? a : Math.min(a, b);
const most = (a: number | null, b: number | null): number | null =>
  a === null ? b : b === null ? a : Math.max(a, b);

/**
 * A summary of the other kinds with the direct purchases beside them. `withYears`: the summary was
 * asked for its yearly rows.
 */
export const withPurchaseYears = (
  summary: FlowSummary,
  purchases: readonly DirectPurchaseYear[],
  withYears: boolean
): FlowSummary => {
  if (purchases.length === 0) return summary;
  const own = summaryOfYears(summary.direction, purchases.map(yearRowOf), withYears);
  const byFlowType = kindsByAmount([...summary.byFlowType, ...own.byFlowType]);
  return {
    direction: summary.direction,
    count: summary.count + own.count,
    knownAmountCount: summary.knownAmountCount + own.knownAmountCount,
    totalAmountRon: oneKindTotal(byFlowType),
    minYear: least(summary.minYear, own.minYear),
    maxYear: most(summary.maxYear, own.maxYear),
    byFlowType,
    byYear: byYearThenAmount([...summary.byYear, ...own.byYear]),
  };
};

/**
 * Two lists of counterparties, each largest sum first, as one of at most `limit` rows. Equal sums
 * are taken in code order, then by kind; within one list its own order stands.
 */
export const mergeCounterparties = (
  others: readonly Counterparty[],
  purchases: readonly Counterparty[],
  limit: number
): readonly Counterparty[] => {
  const merged: Counterparty[] = [];
  let [i, j] = [0, 0];
  while (merged.length < limit) {
    const [a, b] = [others[i], purchases[j]];
    if (a === undefined && b === undefined) break;
    if (b === undefined || (a !== undefined && comesFirst(a, b))) {
      if (a !== undefined) merged.push(a);
      i += 1;
    } else {
      merged.push(b);
      j += 1;
    }
  }
  return merged;
};

const comesFirst = (a: Counterparty, b: Counterparty): boolean => {
  const amount = new Decimal(a.totalAmountRon).comparedTo(b.totalAmountRon);
  if (amount !== 0) return amount > 0;
  return a.cui !== b.cui ? a.cui < b.cui : a.flowType < b.flowType;
};
