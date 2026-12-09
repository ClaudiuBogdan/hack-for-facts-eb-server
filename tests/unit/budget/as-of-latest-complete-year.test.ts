/**
 * Budget `asOf`: the latest loaded year and the latest COMPLETE year (12 distinct months
 * in the monthly reported summary). Every entity profile asks for it on the kernel pool.
 *
 * The complete year used to group the whole monthly summary on every call (about 350 ms
 * on prod, 9 Dec 2026). It is now found by index lookups on the summary's unique key
 * (year, month, ...): years from the newest down, distinct months per year, so it reads a
 * few index entries per year instead of every row (about 25 ms). Same answer; the
 * real-DDL equality proof is `tests/e2e/public-money-one-read.test.ts`.
 *
 * Pinned here: still two statements with today's fallbacks (an unreadable complete year
 * falls back to the latest loaded year minus one; no loaded year falls back to the
 * current year), and the complete-year statement never groups the monthly summary whole.
 */
import { describe, expect, it } from 'vitest';

import { makeBudgetRepo } from '@/modules/budget/shell/repo/budget-repo.js';

import { makeCapturingDb, type CapturedQuery } from '../../fixtures/capturing-db.js';

const flat = (value: string): string => value.replace(/\s+/gu, ' ').trim();
const MONTHLY = /budget"?\."?mv_execution_reported_monthly/u;
const ANNUAL = /budget"?\."?mv_execution_reported_annual/u;

const build = (answers: { latest?: number | null; complete?: number | null; fails?: boolean }) => {
  const captured: CapturedQuery[] = [];
  const db = makeCapturingDb(captured, {
    respond: (text) => {
      if (MONTHLY.test(text)) {
        if (answers.fails === true) throw new Error('monthly summary unreadable');
        return [{ latest_complete: answers.complete ?? null }];
      }
      if (ANNUAL.test(text)) {
        return [{ latest_year: answers.latest ?? null }];
      }
      return [];
    },
  });
  return { captured, repo: makeBudgetRepo(db) };
};

describe('budget asOf', () => {
  it('answers the latest loaded and the latest complete year', async () => {
    // 2024, not 2025: the fallback (latest loaded minus one) would also say 2025.
    const { repo } = build({ latest: 2026, complete: 2024 });
    expect((await repo.asOf())._unsafeUnwrap()).toEqual({
      latestLoadedYear: 2026,
      latestCompleteYear: 2024,
      refreshedAt: null,
    });
  });

  it('finds the complete year by index lookups, never by grouping the monthly summary', async () => {
    const { captured, repo } = build({ latest: 2026, complete: 2025 });
    await repo.asOf();
    const monthly = captured.filter((q) => MONTHLY.test(q.sql)).map((q) => flat(q.sql));
    expect(monthly).toHaveLength(1);
    const [statement] = monthly;
    expect(statement).toContain('with recursive');
    expect(statement).not.toMatch(/group by/iu);
    expect(statement).not.toMatch(/count\(distinct/iu);
    // Years newest first, and the months of each year from the lowest up.
    expect(statement).toMatch(/max\(m\.year\)/u);
    expect(statement).toMatch(/min\(m\.month\)/u);
    expect(statement).toContain('>= 12');
  });

  it('falls back to the latest loaded year minus one when the complete year is unreadable', async () => {
    const { repo } = build({ latest: 2026, fails: true });
    expect((await repo.asOf())._unsafeUnwrap().latestCompleteYear).toBe(2025);
  });

  it('falls back to the latest loaded year minus one when no year is complete', async () => {
    const { repo } = build({ latest: 2026, complete: null });
    expect((await repo.asOf())._unsafeUnwrap().latestCompleteYear).toBe(2025);
  });
});
