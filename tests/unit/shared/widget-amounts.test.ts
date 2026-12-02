import { describe, expect, it } from 'vitest';

import {
  decimalAmount,
  formatBudgetAmount,
  magnitudeScale,
  magnitudeWidth,
} from '../../../widgets/src/lib/budget.js';

describe('widget budget amounts', () => {
  it('keeps decimal precision, per-resident units, and very small GDP shares', () => {
    expect(formatBudgetAmount('9007199254740993.12', 'TOTAL')).toMatch(
      /9\.007\.199\.254\.740\.993,12/
    );
    expect(formatBudgetAmount('0.0000081', 'PERCENT_GDP')).toBe('0,0000081% PIB');
    expect(formatBudgetAmount('12', 'PER_CAPITA_EURO')).toMatch(/12.*EUR \/ loc\./);
  });

  it('keeps zero and unavailable data distinct, and scales negative bars by magnitude', () => {
    expect(formatBudgetAmount(null, 'TOTAL')).toBe('N/A');
    expect(formatBudgetAmount('0', 'TOTAL')).toMatch(/^0/);
    const amounts = ['-50', '0', '20', 'bad', null].map(decimalAmount);
    const max = magnitudeScale(amounts);
    expect(amounts.map((amount) => magnitudeWidth(amount, max))).toEqual([
      '100.0',
      '0.0',
      '40.0',
      '0',
      '0',
    ]);
  });
});
