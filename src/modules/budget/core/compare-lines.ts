import { legacyDecimal, ZERO } from './legacy-analytics/decimal.js';

import type { ComparisonAxis, ComparisonGroup } from './types.js';

type Order = 'absolute' | 'increase' | 'decrease';

const sum = (rows: readonly ComparisonGroup[]) =>
  rows.reduce((acc, row) => acc.plus(row.amount), ZERO);

const observation = (groups: readonly ComparisonGroup[]) => {
  const starts = groups.map((g) => g.firstEndMonth ?? 0);
  const ends = groups.map((g) => g.lastEndMonth ?? 0);
  const first = groups.length > 0 ? Math.min(...starts) : 0;
  const last = groups.length > 0 ? Math.max(...ends) : 0;
  return {
    groups: groups.length,
    totalRon: groups.length === 0 ? null : sum(groups).toFixed(),
    earliestEndMonth: first >= 1 && first <= 12 ? first : null,
    latestEndMonth: last >= 1 && last <= 12 ? last : null,
  };
};

const keyOf = (row: ComparisonGroup, axis: ComparisonAxis) => {
  if (axis !== 'functional' && (row.economicCode === null || row.economicCode.trim() === ''))
    return null;
  if (axis !== 'economic' && (row.functionalCode === null || row.functionalCode.trim() === ''))
    return null;
  return JSON.stringify([row.functionalCode, row.economicCode]);
};

const sameLabel = (a: string | null, b: string | null) =>
  a !== null && a.trim() !== '' && a.trim() === b?.trim();

/** A difference needs two reported values at one cutoff. One-sided groups are not zeroes. */
export const compareBudgetLines = (
  from: readonly ComparisonGroup[],
  to: readonly ComparisonGroup[],
  axis: ComparisonAxis,
  order: Order,
  limit: number
) => {
  const a = observation(from);
  const b = observation(to);
  const reason =
    a.groups === 0 || b.groups === 0
      ? 'missing_rows'
      : a.earliestEndMonth === null ||
          b.earliestEndMonth === null ||
          a.latestEndMonth === null ||
          b.latestEndMonth === null
        ? 'unknown_cutoff'
        : a.earliestEndMonth !== a.latestEndMonth || b.earliestEndMonth !== b.latestEndMonth
          ? 'mixed_cutoffs'
          : a.latestEndMonth !== b.latestEndMonth
            ? 'different_cutoffs'
            : null;

  const leftKeys = new Set(from.map((row) => keyOf(row, axis)));
  const right = new Map(to.map((row) => [keyOf(row, axis), row]));
  // A changed label or a missing code is not an appearance on only one side.
  // Return at most three examples per side in the reader's existing amount order.
  const only = (rows: readonly ComparisonGroup[], other: { has(k: string): boolean }) => {
    const oneSided = rows.filter((row) => {
      const key = keyOf(row, axis);
      return key !== null && !other.has(key);
    });
    return {
      count: oneSided.length,
      examples: oneSided.slice(0, 3).map((row) => ({
        ...(axis !== 'economic' && { functionalCode: row.functionalCode }),
        ...(axis !== 'functional' && { economicCode: row.economicCode }),
        amountRon: row.amount,
      })),
    };
  };
  let uncertainLabels = 0;
  const paired = from.flatMap((row) => {
    if (reason !== null) return [];
    const key = keyOf(row, axis);
    if (key === null) return [];
    const other = right.get(key);
    if (other === undefined) return [];
    if (
      row.uncertainLabel !== false ||
      other.uncertainLabel !== false ||
      (axis !== 'economic' && !sameLabel(row.functionalName, other.functionalName)) ||
      (axis !== 'functional' && !sameLabel(row.economicName, other.economicName))
    ) {
      uncertainLabels++;
      return [];
    }
    const start = legacyDecimal(row.amount);
    const difference = legacyDecimal(other.amount).minus(start);
    return [
      {
        key,
        difference,
        item: {
          ...(axis !== 'economic' && {
            functionalCode: row.functionalCode,
            functionalName: row.functionalName,
          }),
          ...(axis !== 'functional' && {
            economicCode: row.economicCode,
            economicName: row.economicName,
          }),
          fromRon: row.amount,
          toRon: other.amount,
          changeRon: difference.toFixed(),
          changePct: start.gt(0) ? difference.times(100).div(start).toFixed(2) : null,
        },
      },
    ];
  });
  const matching = paired.filter(
    ({ difference }) =>
      order === 'absolute' || (order === 'increase' ? difference.gt(0) : difference.lt(0))
  );
  const magnitude = (entry: (typeof matching)[number]) => entry.difference.abs();
  matching.sort((x, y) => {
    const byChange = magnitude(y).cmp(magnitude(x));
    return byChange !== 0 ? byChange : x.key < y.key ? -1 : x.key > y.key ? 1 : 0;
  });
  const shown = matching.slice(0, limit);
  const last = shown.at(-1),
    next = matching[limit];
  const complete = reason === null && paired.length === from.length && paired.length === to.length;
  return {
    items: shown.map((x) => x.item),
    meta: {
      from: a,
      to: b,
      reason: reason ?? (paired.length === 0 ? 'no_matching_codes' : null),
      comparedGroups: paired.length,
      uncertainLabels: reason === null ? uncertainLabels : null,
      ...(reason === null &&
        !complete && {
          fromOnly: only(from, right),
          toOnly: only(to, leftKeys),
          withoutCodeFrom: from.filter((row) => keyOf(row, axis) === null).length,
          withoutCodeTo: to.filter((row) => keyOf(row, axis) === null).length,
        }),
      allGroupsPaired: complete,
      matchedChangeRon:
        paired.length === 0
          ? null
          : paired.reduce((total, x) => total.plus(x.difference), ZERO).toFixed(),
      eligibleGroups: matching.length,
      more: matching.length > limit,
      tiedAtLimit: last !== undefined && next !== undefined && magnitude(last).eq(magnitude(next)),
    },
  };
};
