/**
 * Procurement — SEAP's cutoff as the buyer page reads it (owner, 2 Dec 2026: the sitemap's buyer
 * list counts records only through the month the page counts). The rule is the client's
 * (`home-model` `cutoffMonth`, `profile-period` `pageCutoff` and `throughMonth`); the first cases
 * below are the client's own, with the same inputs and answers. Change both together.
 */
import { describe, expect, it } from 'vitest';

import {
  dayAfterMonth,
  monthCounts,
  pageCountedThrough,
  pageCutoffMonth,
  seapCutoffMonth,
} from '@/modules/procurement/core/page-cutoff.js';

const months = (counts: Record<string, number>) =>
  Object.entries(counts).map(([month, count]) => ({ month, count }));

describe('SEAP cutoff of one population (the client cutoffMonth)', () => {
  it('stops at the last month holding at least half a typical month of the year', () => {
    const points = months({
      '2025-01': 100,
      '2025-02': 110,
      '2025-03': 90,
      '2026-01': 95,
      '2026-02': 60,
      '2026-03': 20,
      '2026-04': 5,
    });
    expect(seapCutoffMonth(points, 2025)).toBe('2026-02');
  });

  it('reads the points in any order', () => {
    // The newest full month comes first and the median month last.
    const points = months({ '2026-02': 50, '2025-01': 100, '2025-02': 110, '2025-03': 90 });
    expect(seapCutoffMonth(points, 2025)).toBe('2026-02');
  });

  it('has no cutoff when the year has no records', () => {
    expect(seapCutoffMonth(months({ '2026-01': 10 }), 2025)).toBeNull();
    expect(seapCutoffMonth([], 2025)).toBeNull();
  });

  it('keeps a month at exactly half the median, and not one just under it', () => {
    // The median of 2025 is 100 (the upper middle of four): 50 is half, 49 is under.
    const base = { '2025-01': 60, '2025-02': 80, '2025-03': 100, '2025-04': 140 };
    expect(seapCutoffMonth(months({ ...base, '2026-01': 50 }), 2025)).toBe('2026-01');
    expect(seapCutoffMonth(months({ ...base, '2026-01': 49 }), 2025)).toBe('2025-04');
  });

  it('has no cutoff when the median month of the year is empty', () => {
    expect(seapCutoffMonth(months({ '2025-01': 0, '2025-02': 0, '2025-03': 7 }), 2025)).toBeNull();
  });
});

describe('the page cutoff and the last month it counts (the client pageCutoff and throughMonth)', () => {
  const CUTOFF = { direct: '2026-06', contract: '2026-05' };

  it('is the earlier population month, so one date covers the page', () => {
    expect(pageCutoffMonth(CUTOFF.direct, CUTOFF.contract)).toBe('2026-05');
    expect(pageCutoffMonth('2026-06', null)).toBe('2026-06');
    expect(pageCutoffMonth(null, null)).toBeNull();
  });

  it('counts the year in progress through it only when it falls in that year', () => {
    expect(pageCountedThrough('2026-05', 2025)).toBe('2026-05');
    // January: either population still in the year before; the year in progress is not counted,
    // and the last complete year is counted whole, whatever its own month.
    expect(pageCountedThrough(pageCutoffMonth('2026-05', '2025-12'), 2025)).toBe('2025-12');
    expect(pageCountedThrough(pageCutoffMonth('2026-05', '2025-11'), 2025)).toBe('2025-12');
    expect(pageCountedThrough(null, 2025)).toBe('2025-12');
  });

  it('bounds by the first day after the last month counted', () => {
    expect(dayAfterMonth('2026-10')).toBe('2026-11-01');
    expect(dayAfterMonth('2025-12')).toBe('2026-01-01');
    expect(dayAfterMonth('2026-09')).toBe('2026-10-01');
  });
});

describe('the national monthly series as month counts', () => {
  it('reads each point, a missing value as 0', () => {
    expect(
      monthCounts([
        { bucket: '2025-01', value: '142904' },
        { bucket: '2025-02', value: null },
      ])._unsafeUnwrap()
    ).toEqual([
      { month: '2025-01', count: 142_904 },
      { month: '2025-02', count: 0 },
    ]);
  });

  it('refuses a point that is not a month and a count', () => {
    for (const point of [
      { bucket: '2025-1', value: '1' },
      { bucket: '2025-01', value: '1.5' },
      { bucket: '2025-01', value: '-1' },
      { bucket: '2025-01', value: '99999999999999999999' },
    ]) {
      expect(monthCounts([point]).isErr(), JSON.stringify(point)).toBe(true);
    }
  });
});
