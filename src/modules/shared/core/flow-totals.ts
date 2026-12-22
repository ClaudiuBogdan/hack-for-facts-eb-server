/**
 * Totals over money flows.
 *
 * Each `flow_type` is a kind of money of its own: a commitment is not a payment, and a contract is
 * not a direct purchase. The same money can stand in two kinds (a commitment and the payments made
 * under it), so a sum over several kinds means nothing. A total is served for flows of one kind
 * only; with more, the sums per kind stand on their own.
 */

import { Decimal } from 'decimal.js';

import type { FlowTypeBreakdown, Money } from './types.js';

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
