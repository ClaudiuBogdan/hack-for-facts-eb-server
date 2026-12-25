/** The counts of the justice analysis page are asked before a reader does. */
import { err, ok } from 'neverthrow';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

import { makeUsualCounts } from '@/modules/judicial/index.js';
import { databaseError } from '@/modules/shared/index.js';

import { makeCapturingDb } from '../../fixtures/capturing-db.js';

import type { CaseAggregateOptions, JudicialCaseRepo } from '@/modules/judicial/core/ports.js';

const FIVE_MINUTES = 5 * 60_000;
const counted: JudicialCaseRepo['aggregate'] = () =>
  Promise.resolve(ok({ groups: [], denominator: 0, coverage: 0 }));

/** What the page opens with (website, `analysis-plans.ts`), and the newest year. */
const USUAL: CaseAggregateOptions[] = [
  ...[2025, 2024, 2026].flatMap((year) =>
    (['courtLevel', 'court', 'category'] as const).map((groupBy) => ({
      groupBy,
      filter: { year: { eq: year } },
    }))
  ),
  { groupBy: 'year', filter: { year: { gte: 1956 } } },
];
const sorted = (questions: readonly CaseAggregateOptions[]) =>
  questions.map((question) => JSON.stringify(question)).sort();

let asked: CaseAggregateOptions[];
let failures: string[];
let answer: JudicialCaseRepo['aggregate'];
let state: string | null;

const usual = () =>
  makeUsualCounts({
    db: makeCapturingDb([], { respond: () => [{ state }] }),
    cases: {
      aggregate: (question) => {
        asked.push(question);
        return answer(question);
      },
    },
    onFailure: (reason) => failures.push(reason),
  });

beforeEach(() => {
  vi.useFakeTimers();
  asked = [];
  failures = [];
  answer = counted;
  state = '7';
});
afterEach(() => {
  vi.useRealTimers();
});

it('asks them all at the start and again every five minutes, until closed', async () => {
  const counts = usual();
  counts.start();
  await vi.advanceTimersByTimeAsync(0);
  expect(sorted(asked)).toEqual(sorted(USUAL));
  await vi.advanceTimersByTimeAsync(FIVE_MINUTES);
  expect(sorted(asked.slice(10))).toEqual(sorted(USUAL));
  counts.close();
  await vi.advanceTimersByTimeAsync(FIVE_MINUTES);
  expect(asked).toHaveLength(20);
  expect(failures).toEqual([]);
});

it.each([
  ['Database', () => Promise.resolve(err(databaseError('test', new Error('test'))))],
  ['thrown', () => Promise.reject(new Error('test'))],
] as const)(
  'ends a round at the first error (%s), says so, and tries again',
  async (reason, fail) => {
    answer = fail;
    const counts = usual();
    counts.start();
    await vi.advanceTimersByTimeAsync(0);
    expect(asked).toHaveLength(1);
    expect(failures).toEqual([reason]);
    answer = counted;
    await vi.advanceTimersByTimeAsync(FIVE_MINUTES);
    expect(asked).toHaveLength(11);
    counts.close();
  }
);

it('counts nothing that would not be kept', async () => {
  state = null;
  const counts = usual();
  counts.start();
  await vi.advanceTimersByTimeAsync(0);
  expect(asked).toEqual([]);
  expect(failures).toEqual(['no receipt of a load']);
  state = '7';
  await vi.advanceTimersByTimeAsync(FIVE_MINUTES);
  expect(asked).toHaveLength(10);
  counts.close();
});

it('stops when closed while a count runs', async () => {
  const counts = usual();
  answer = (question) => {
    counts.close();
    return counted(question);
  };
  counts.start();
  await vi.advanceTimersByTimeAsync(FIVE_MINUTES);
  expect(asked).toHaveLength(1);
});
