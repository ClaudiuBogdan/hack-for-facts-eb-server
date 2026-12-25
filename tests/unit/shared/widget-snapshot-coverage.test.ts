import { describe, expect, it } from 'vitest';

import {
  flowFigures,
  flowPeriod,
  flowStat,
} from '../../../widgets/src/entity-snapshot/coverage.js';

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
      detail: 'Valori cunoscute pentru 1 din 3 înregistrări',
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
  it('shows one figure per kind of money and never one over several kinds', () => {
    const kinds = [
      {
        ...{ flowType: 'pnrr_commitment', count: 3, knownAmountCount: 3 },
        ...{ totalAmountRon: '512', knownAmountRon: '512' },
      },
      {
        ...{ flowType: 'pnrr_payment', count: 5, knownAmountCount: 4 },
        ...{ totalAmountRon: null, knownAmountRon: '305' },
      },
      { flowType: 'a_new_kind', count: 1, knownAmountCount: 0, totalAmountRon: null },
    ];
    const current = { count: 9, knownAmountCount: 7, totalAmountRon: null, knownAmountRon: null };
    // A result saved before the correction still carries the sum over all kinds.
    const saved = { ...current, totalAmountRon: '817', knownAmountRon: '817' };
    for (const flow of [current, saved]) {
      const figures = flowFigures({ ...flow, byFlowType: kinds });
      expect(figures.map((figure) => figure.label)).toEqual([
        'angajamente PNRR',
        'plăți PNRR · subtotal cunoscut',
        'a_new_kind',
      ]);
      expect(figures[0]?.value).toMatch(/^512/u);
      expect(figures[1]).toMatchObject({ detail: 'Valori cunoscute pentru 4 din 5 înregistrări' });
      expect(figures[2]?.value).toBe('N/A');
      expect(JSON.stringify(figures)).not.toContain('817');
    }
  });

  it('keeps the years of a direction whose kinds stand apart', () => {
    const kinds = ['pnrr_commitment', 'pnrr_payment'].map((flowType) => ({ flowType }));
    expect(flowPeriod({ minYear: 2021, maxYear: 2026, byFlowType: kinds })).toBe('2021–2026');
    expect(flowPeriod({ minYear: 2024, maxYear: 2024 })).toBe('2024');
    expect(flowPeriod({ minYear: null, maxYear: null })).toBe('');
    expect(flowPeriod(undefined)).toBe('');
  });

  it('names the only kind, and shows a result without kinds as it is', () => {
    const flow = {
      ...{ count: 1, knownAmountCount: 1, totalAmountRon: '5', knownAmountRon: '5' },
      ...{ minYear: 2024, maxYear: 2025 },
    };
    const only = { ...flow, byFlowType: [{ flowType: 'pnrr_commitment', ...flow }] };
    expect(flowFigures(only)).toEqual([flowStat('angajamente PNRR', flow)]);
    expect(flowFigures(only)[0]?.detail).toBe('1 înregistrare · 2024–2025');
    for (const none of [flow, { ...flow, byFlowType: [] }]) {
      expect(flowFigures(none)).toEqual([flowStat('', flow)]);
    }
    expect(flowFigures(undefined)).toEqual([flowStat('', undefined)]);
  });
});
