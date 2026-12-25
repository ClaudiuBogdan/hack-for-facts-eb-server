/** Kernel — whether a requested rebuild of the search index is overdue. Pinned on the compiled SQL. */
import { describe, expect, it } from 'vitest';

import { makeReadSearchRefreshOverdue } from '@/modules/shared/shell/repo/search-refresh-repo.js';

import { makeCapturingDb, type CapturedQuery } from '../../fixtures/capturing-db.js';

const read = (respond: () => readonly unknown[]) => {
  const captured: CapturedQuery[] = [];
  return { captured, run: makeReadSearchRefreshOverdue(makeCapturingDb(captured, { respond })) };
};

describe('overdue rebuild of the search index', () => {
  it('counts every open request older than 90 minutes that is not marked ordinary', async () => {
    const { captured, run } = read(() => [{ overdue: true }]);
    expect(await run()).toBe(true);
    expect(captured).toHaveLength(1);
    const text = (captured[0]?.sql ?? '').replace(/\s+/gu, ' ');
    expect(text).toContain('from search.palette_refresh_requests where published_at is null');
    // A request without a mark counts: only `ordinary` may wait.
    expect(text).toContain("kind is distinct from 'ordinary'");
    expect(text).toContain('requested_at < clock_timestamp() - make_interval(mins => $1::int)');
    expect(captured[0]?.parameters).toEqual([90]);
  });

  it('says false when nothing waits, and null when the requests cannot be read', async () => {
    expect(await read(() => [{ overdue: false }]).run()).toBe(false);
    expect(await read(() => []).run()).toBeNull();
    const failing = read(() => {
      throw new Error('relation does not exist');
    });
    expect(await failing.run()).toBeNull();
  });
});
