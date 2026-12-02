import { describe, expect, it } from 'vitest';

import { documentStat, flowStat } from '../../../widgets/src/entity-snapshot/coverage.js';

describe('snapshot widget coverage across saved result versions', () => {
  it('marks legacy flow coverage and an ambiguous zero document count as unknown', () => {
    // Previous get_entity_snapshot payload: no knownAmountCount or documentCountScope.
    const item = {
      flowsIn: { count: 2, totalAmountRon: '0', minYear: 2024, maxYear: 2024 },
      documentCount: 0,
    };
    expect(flowStat('Încasări', item.flowsIn).detail).toContain(
      'Acoperirea sumelor este necunoscută'
    );
    expect(documentStat(item.documentCount, undefined)).toMatchObject({
      value: 'N/A',
      detail: 'Număr neverificat în rezultatul salvat',
    });
    expect(documentStat(12, undefined).value).toBe('12');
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
    expect(documentStat(0, 'Partial public search index').value).toBe('0');
  });
});
