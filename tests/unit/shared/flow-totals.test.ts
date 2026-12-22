/**
 * Money of different kinds is never added: a total exists for flows of one kind only.
 */
import { describe, expect, it } from 'vitest';

import {
  describeKind,
  describeSum,
  kindsByAmount,
  listKinds,
  oneKindTotal,
} from '@/modules/shared/core/flow-totals.js';

const kind = (flowType: string, totalAmountRon: string, knownAmountCount = 1) => ({
  flowType,
  count: Math.max(knownAmountCount, 1),
  knownAmountCount,
  totalAmountRon,
});

describe('oneKindTotal', () => {
  it('is the sum of the only kind, and zero without any flow', () => {
    expect(oneKindTotal([kind('pnrr_payment', '10.25')])).toBe('10.25');
    expect(oneKindTotal([])).toBe('0');
  });

  it.each([
    ['a commitment and its payments', ['pnrr_commitment', 'pnrr_payment']],
    ['contracts and direct purchases', ['procurement_contract', 'direct_acquisition']],
  ])('is null for %s', (_label, [a = '', b = '']) => {
    expect(oneKindTotal([kind(a, '10.00'), kind(b, '5.00')])).toBeNull();
  });

  it('is null for two kinds even when one of them sums to zero or has no known amount', () => {
    expect(oneKindTotal([kind('a', '10.00'), kind('b', '0.00')])).toBeNull();
    expect(oneKindTotal([kind('a', '10.00'), kind('b', '0', 0)])).toBeNull();
  });
});

describe('kindsByAmount', () => {
  it('puts the largest sum first by value, kinds without a known amount last, ties by name', () => {
    const rows = [
      kind('unknown', '0', 0),
      kind('b_tie', '9.00'),
      kind('refund', '-3.00'),
      kind('zero', '0.00'),
      kind('large', '10000000000000000.02'),
      kind('a_tie', '9.0'),
      kind('largest', '10000000000000000.03'),
    ];
    expect(kindsByAmount(rows).map((row) => row.flowType)).toEqual([
      ...['largest', 'large', 'a_tie', 'b_tie', 'zero', 'refund', 'unknown'],
    ]);
  });
});

describe('describeSum', () => {
  it('says a sum, a part of one, or that no amount is known, never 0 for the last', () => {
    const sum = (count: number, knownAmountCount: number, totalAmountRon: string) =>
      describeSum({ count, knownAmountCount, totalAmountRon });
    expect(sum(3, 3, '10.25')).toBe('10.25 RON');
    expect(sum(1, 1, '0.00')).toBe('0.00 RON');
    expect(sum(0, 0, '0')).toBe('0 RON');
    expect(sum(3, 2, '10.25')).toBe('known subtotal 10.25 RON for 2 of 3');
    expect(sum(3, 0, '0')).toBe('RON amounts unavailable');
  });

  it('is preceded by the kind it is of', () => {
    expect(describeKind(kind('pnrr_payment', '10.25'))).toBe('pnrr_payment: 10.25 RON');
  });
});

describe('listKinds', () => {
  it('lists at most three and counts the rest', () => {
    expect(listKinds(['a 1 RON', 'b 2 RON', 'c 3 RON'])).toBe('a 1 RON, b 2 RON, c 3 RON');
    expect(listKinds(['a', 'b', 'c', 'd'])).toBe('a, b, c and 1 more kind');
    expect(listKinds(['a', 'b', 'c', 'd', 'e'])).toBe('a, b, c and 2 more kinds');
  });
});
