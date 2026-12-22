import { describe, expect, it } from 'vitest';

import { flowStat } from '../../../widgets/src/entity-snapshot/coverage.js';

describe('snapshot widget coverage across saved result versions', () => {
  it('marks legacy flow coverage as unknown', () => {
    // Previous get_entity_snapshot payload: no knownAmountCount.
    const item = {
      flowsIn: { count: 2, totalAmountRon: '0', minYear: 2024, maxYear: 2024 },
    };
    expect(flowStat('Încasări', item.flowsIn).detail).toContain(
      'Acoperirea sumelor este necunoscută'
    );
  });
  it('distinguishes a partial subtotal, rows with no known amounts, and a confirmed zero', () => {
    expect(
      flowStat('Plăți', {
        count: 3,
        knownAmountCount: 1,
        totalAmountRon: null,
        knownAmountRon: '0',
      })
    ).toMatchObject({
      label: 'Plăți · subtotal cunoscut',
      detail: 'Valori cunoscute pentru 1 din 3 fluxuri',
      value: expect.stringMatching(/^0/),
    });
    expect(
      flowStat('Plăți', {
        count: 3,
        knownAmountCount: 0,
        totalAmountRon: null,
        knownAmountRon: null,
      }).value
    ).toBe('N/A');
  });
});
