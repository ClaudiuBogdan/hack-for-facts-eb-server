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

import { kindsByAmount, oneKindTotal } from './flow-totals.js';

import type {
  Counterparty,
  DirectPurchaseYear,
  FlowSummary,
  FlowTypeBreakdown,
  FlowYearBreakdown,
} from './types.js';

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

/** The years of one party's purchases as one kind; null without a purchase. */
const kindOf = (years: readonly DirectPurchaseYear[]): FlowTypeBreakdown | null => {
  const count = years.reduce((sum, year) => sum + year.count, 0);
  if (count === 0) return null;
  const total = years.reduce((sum, year) => sum.plus(year.totalAmountRon), new Decimal(0));
  return {
    flowType: DIRECT_PURCHASE_FLOW,
    count,
    knownAmountCount: count,
    totalAmountRon: total.toFixed(2),
  };
};

/** Newest year first, records without a year last; in a year as the kinds themselves. */
const byYearThenAmount = (rows: readonly FlowYearBreakdown[]): readonly FlowYearBreakdown[] => {
  const years = [...new Set(rows.map((row) => row.year))].sort(
    (a, b) => (b ?? -Infinity) - (a ?? -Infinity)
  );
  return years.flatMap((year) => kindsByAmount(rows.filter((row) => row.year === year)));
};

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
  const kind = kindOf(purchases);
  if (kind === null) return summary;
  const byFlowType = kindsByAmount([...summary.byFlowType, kind]);
  const dated = purchases.flatMap((row) => (row.year === null ? [] : [row.year]));
  return {
    direction: summary.direction,
    count: summary.count + kind.count,
    knownAmountCount: summary.knownAmountCount + kind.knownAmountCount,
    totalAmountRon: oneKindTotal(byFlowType),
    minYear: least(summary.minYear, dated.length === 0 ? null : Math.min(...dated)),
    maxYear: most(summary.maxYear, dated.length === 0 ? null : Math.max(...dated)),
    byFlowType,
    byYear: withYears
      ? byYearThenAmount([...summary.byYear, ...purchases.map(yearRowOf)])
      : summary.byYear,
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
