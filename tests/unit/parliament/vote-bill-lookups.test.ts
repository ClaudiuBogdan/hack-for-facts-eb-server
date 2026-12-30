import { expect, it } from 'vitest';

import { makeParliamentRepo } from '@/modules/parliament/shell/repo/parliament-repo.js';

import { makeCapturingDb } from '../../fixtures/capturing-db.js';

import type { FilterInput } from '@/modules/shared/index.js';

const statements = async (filter: FilterInput) => {
  const captured: { readonly sql: string; readonly parameters: readonly unknown[] }[] = [];
  const repo = makeParliamentRepo(makeCapturingDb(captured));
  (await repo.listVotes(filter, 'voteDate', 'desc', { first: 20 }))._unsafeUnwrap();
  const flat = captured.map((query) => query.sql.replace(/\s+/gu, ' '));
  const page = flat.find((sql) => sql.includes('join')) ?? '';
  const count = flat.find((sql) => sql.includes('count(*)')) ?? '';
  return { page, count };
};

const LOOK_UP = '(select named.privacy_class from parliament.bills named';

it('looks up a bill by its key, one at a time', async () => {
  // As `exists (…)` PostgreSQL chose to read the whole table of bills, once for each condition.
  const { page, count } = await statements({ q: { contains: 'final' } });
  for (const sql of [page, count]) {
    expect(sql).toContain(LOOK_UP);
    // One look-up is enough when both keys of a vote name the same bill.
    expect(sql).toContain('v.resolved_display_bill_key is not distinct from v.bill_key');
    expect(sql).not.toMatch(/exists \(select 1 from parliament\.bills/u);
  }
});

it('sorts the matching votes by date and key, then looks up bills in that order until the page is full', async () => {
  const { page } = await statements({ q: { contains: 'final' } });
  const start = page.indexOf(' from (select "v"."vote_key", ');
  const end = page.indexOf(') as "m" inner join "parliament"."votes" as "v"');
  expect(start).toBeGreaterThan(0);
  expect(end).toBeGreaterThan(start);
  expect(page.slice(start, end)).not.toContain('parliament.bills');
  expect(page.slice(end)).toContain(LOOK_UP);
  // The short label is asked before the bills: most votes need no look-up.
  const perVote = page.slice(page.indexOf(' where ', end));
  expect(perVote.indexOf("(v.attrs->>'vote_action') ~")).toBeGreaterThan(0);
  expect(perVote.indexOf("(v.attrs->>'vote_action') ~")).toBeLessThan(perVote.indexOf(LOOK_UP));
  expect(page).toMatch(/ order by m\.sort_date desc, m\.vote_key desc limit \$\d+$/u);
});
