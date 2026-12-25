/**
 * Totals over money flows.
 *
 * Each `flow_type` is a kind of money of its own: a commitment is not a payment, and a contract is
 * not a direct purchase. The same money can stand in two kinds (a commitment and the payments made
 * under it), so a sum over several kinds means nothing. A total is served for flows of one kind
 * only; with more, the sums per kind stand on their own.
 */

import { Decimal } from 'decimal.js';

import type {
  FlowDirection,
  FlowSummary,
  FlowTypeBreakdown,
  FlowYearBreakdown,
  Money,
} from './types.js';

/** The sum of flows of one kind; `'0'` without any flow; null for flows of more than one kind. */
export const oneKindTotal = (
  kinds: readonly Pick<FlowTypeBreakdown, 'totalAmountRon'>[]
): Money | null => (kinds.length > 1 ? null : (kinds[0]?.totalAmountRon ?? '0'));

/** The kinds by their sum, largest first; a kind without any known amount last; ties by name. */
export const kindsByAmount = <T extends Omit<FlowTypeBreakdown, 'count'>>(
  kinds: readonly T[]
): readonly T[] =>
  [...kinds].sort((a, b) => {
    const known = Number(b.knownAmountCount > 0) - Number(a.knownAmountCount > 0);
    if (known !== 0) return known;
    const amount = new Decimal(b.totalAmountRon).comparedTo(a.totalAmountRon);
    return amount !== 0 ? amount : a.flowType < b.flowType ? -1 : 1;
  });

/** Newest year first, records without a year last; in a year as the kinds themselves. */
export const byYearThenAmount = (
  rows: readonly FlowYearBreakdown[]
): readonly FlowYearBreakdown[] => {
  const years = [...new Set(rows.map((row) => row.year))].sort(
    (a, b) => (b ?? -Infinity) - (a ?? -Infinity)
  );
  return years.flatMap((year) => kindsByAmount(rows.filter((row) => row.year === year)));
};

const sumOf = (rows: readonly FlowYearBreakdown[], field: 'count' | 'knownAmountCount'): number =>
  rows.reduce((sum, row) => sum + row[field], 0);

/**
 * The flows of one party, one row per year and kind, as its summary: records and years of all, a sum
 * per kind. `withYears`: the rows stay in it.
 */
export const summaryOfYears = (
  direction: FlowDirection,
  rows: readonly FlowYearBreakdown[],
  withYears: boolean
): FlowSummary => {
  const kinds = [...new Set(rows.map((row) => row.flowType))].map((flowType): FlowTypeBreakdown => {
    const own = rows.filter((row) => row.flowType === flowType);
    const knownAmountCount = sumOf(own, 'knownAmountCount');
    const total = own.reduce((sum, row) => sum.plus(row.totalAmountRon), new Decimal(0));
    return {
      flowType,
      count: sumOf(own, 'count'),
      knownAmountCount,
      totalAmountRon: knownAmountCount === 0 ? '0' : total.toFixed(2),
    };
  });
  const byFlowType = kindsByAmount(kinds);
  const years = rows.flatMap((row) => (row.year === null ? [] : [row.year]));
  return {
    direction,
    count: sumOf(rows, 'count'),
    knownAmountCount: sumOf(rows, 'knownAmountCount'),
    totalAmountRon: oneKindTotal(byFlowType),
    minYear: years.length === 0 ? null : Math.min(...years),
    maxYear: years.length === 0 ? null : Math.max(...years),
    byFlowType,
    byYear: withYears ? byYearThenAmount(rows) : [],
  };
};

type KnownSum = Pick<FlowTypeBreakdown, 'count' | 'knownAmountCount' | 'totalAmountRon'>;

/**
 * A sum as a sentence says it. Records without an amount make it a part of the whole, and without
 * any known amount there is no sum: the stored `'0'` is then no zero.
 */
export const describeSum = ({ count, knownAmountCount, totalAmountRon }: KnownSum): string => {
  if (knownAmountCount === count) return `${totalAmountRon} RON`;
  if (knownAmountCount === 0) return 'RON amounts unavailable';
  return `known subtotal ${totalAmountRon} RON for ${String(knownAmountCount)} of ${String(count)}`;
};

export const describeKind = (kind: FlowTypeBreakdown): string =>
  `${kind.flowType}: ${describeSum(kind)}`;

const LISTED_KINDS = 3;

/** For a sentence: the first three of the kinds as given, and how many more there are. */
export const listKinds = (kinds: readonly string[]): string => {
  const listed = kinds.slice(0, LISTED_KINDS).join(', ');
  const more = kinds.length - LISTED_KINDS;
  if (more <= 0) return listed;
  return `${listed} and ${String(more)} more ${more === 1 ? 'kind' : 'kinds'}`;
};
