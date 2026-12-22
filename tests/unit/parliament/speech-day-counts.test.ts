/**
 * The speech calendar from kept counts: the same answer as the database read, one count at a time,
 * and never an empty calendar because a count failed.
 */
import { err, ok, type Result } from 'neverthrow';
import { describe, expect, it } from 'vitest';

import {
  countedChambers,
  speechActivityFromCounts,
} from '@/modules/parliament/core/speech-day-counts.js';
import { getParliamentSpeechActivity } from '@/modules/parliament/core/usecases.js';
import {
  makeSpeechDayCounts,
  type SpeechDayCountsTimers,
} from '@/modules/parliament/shell/speech-day-counts.js';
import { databaseError, type ApiError, type FilterInput } from '@/modules/shared/index.js';

import type { ParliamentRepo } from '@/modules/parliament/core/ports.js';
import type {
  ParliamentSpeechActivity,
  ParliamentSpeechDayCount,
} from '@/modules/parliament/core/types.js';

const COUNTS: readonly ParliamentSpeechDayCount[] = [
  { date: '2026-12-15', chamber: 'senat', total: 4 },
  { date: '2026-02-03', chamber: 'camera_deputatilor', total: 7 },
  { date: '2026-02-03', chamber: 'comun', total: 2 },
  { date: '2025-06-10', chamber: 'senat', total: 9 },
  { date: '1996-11-01', chamber: 'comun', total: 1 },
];

describe('speechActivityFromCounts', () => {
  it('gives the days of one year in order and every year', () => {
    expect(speechActivityFromCounts(2026, 'all', COUNTS)).toEqual({
      year: 2026,
      days: [
        { date: '2026-02-03', total: 9, proprie: 7, comun: 2 },
        { date: '2026-12-15', total: 4, proprie: 4, comun: 0 },
      ],
      availableYears: [1996, 2025, 2026],
      searchDepth: null,
    });
  });

  it('counts only the chosen chambers, for the days and for the years', () => {
    expect(speechActivityFromCounts(2026, new Set(['senat']), COUNTS)).toMatchObject({
      days: [{ date: '2026-12-15', total: 4, proprie: 4, comun: 0 }],
      availableYears: [2025, 2026],
    });
    expect(speechActivityFromCounts(2026, new Set(['comun', 'senat']), COUNTS)).toMatchObject({
      days: [
        { date: '2026-02-03', total: 2, proprie: 0, comun: 2 },
        { date: '2026-12-15', total: 4, proprie: 4, comun: 0 },
      ],
      availableYears: [1996, 2025, 2026],
    });
  });

  it('answers a year without speeches, as in early January, with no days and all the years', () => {
    expect(speechActivityFromCounts(2027, 'all', COUNTS)).toMatchObject({
      year: 2027,
      days: [],
      availableYears: [1996, 2025, 2026],
    });
  });
});

describe('countedChambers', () => {
  it('knows no filter and one plain chamber choice', () => {
    expect(countedChambers({})).toBe('all');
    expect(countedChambers({ chamber: null } as unknown as FilterInput)).toBe('all');
    expect(countedChambers({ chamber: { eq: 'senat' } })).toEqual(new Set(['senat']));
    expect(countedChambers({ chamber: { in: ['senat', 'comun'] } })).toEqual(
      new Set(['senat', 'comun'])
    );
  });

  it('leaves everything else to the database', () => {
    for (const filter of [
      { mandateKey: { eq: '1:2024:7' } },
      { chamber: { eq: 'senat' }, mandateKey: { eq: '1:2024:7' } },
      { chamber: { eq: 'senat', in: ['comun'] } },
      { chamber: { eq: 'senat', in: null } },
      { chamber: { eq: null, in: ['senat'] } },
      { chamber: { eq: null } },
      { chamber: { in: [] } },
      { chamber: { eq: 'unknown' } },
      { chamber: { in: ['senat', 'unknown'] } },
      { chamber: { eq: ['senat'] } },
      { chamber: { in: 'senat' } },
      { chamber: {} },
    ]) {
      expect(
        countedChambers(filter as unknown as FilterInput),
        JSON.stringify(filter)
      ).toBeUndefined();
    }
  });
});

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;

type Count = Result<readonly ParliamentSpeechDayCount[], ApiError>;

/** A clock and timers moved by hand, and counts answered by hand. */
const harness = () => {
  let time = 0;
  let next = 0;
  const pending = new Map<number, { readonly at: number; readonly run: () => void }>();
  const timers: SpeechDayCountsTimers = {
    set: (run, ms) => {
      next += 1;
      pending.set(next, { at: time + ms, run });
      return next;
    },
    clear: (handle) => {
      pending.delete(handle as number);
    },
  };
  const answers: ((count: Count) => void)[] = [];
  const failures: string[] = [];
  let started = 0;
  const store = makeSpeechDayCounts({
    count: () => {
      started += 1;
      return new Promise<Count>((resolve) => answers.push(resolve));
    },
    onFailure: (reason) => failures.push(reason),
    now: () => time,
    timers,
    startWaitMs: 10_000,
  });
  const settle = async (): Promise<void> => {
    for (let i = 0; i < 10; i += 1) await Promise.resolve();
  };
  return {
    store,
    failures,
    started: () => started,
    timersLeft: () => pending.size,
    answer: async (count: Count) => {
      answers.shift()?.(count);
      await settle();
    },
    advance: async (ms: number) => {
      time += ms;
      for (const [handle, { at, run }] of pending) {
        if (at > time) continue;
        pending.delete(handle);
        run();
      }
      await settle();
    },
  };
};

const failure: Count = err(databaseError('count failed'));

describe('makeSpeechDayCounts', () => {
  it('counts after the start wait, then every hour, and answers from memory', async () => {
    const h = harness();
    h.store.start();
    expect(h.started()).toBe(0);
    await h.advance(10_000);
    expect(h.started()).toBe(1);
    await h.answer(ok(COUNTS));
    expect(await h.store.get()).toBe(COUNTS);
    await h.advance(HOUR - 1);
    expect(h.started()).toBe(1);
    await h.advance(1);
    expect(h.started()).toBe(2);
    // The old counts answer while the new ones are read.
    expect(await h.store.get()).toBe(COUNTS);
    const newer = [...COUNTS, { date: '2026-12-16', chamber: 'senat', total: 1 }];
    await h.answer(ok(newer));
    expect(await h.store.get()).toBe(newer);
  });

  it('runs one count for all visitors who come before the first one is done', async () => {
    const h = harness();
    h.store.start();
    const visitors = Promise.all([h.store.get(), h.store.get(), h.store.get()]);
    await h.advance(10_000);
    expect(h.started()).toBe(1);
    await h.answer(ok(COUNTS));
    expect(await visitors).toEqual([COUNTS, COUNTS, COUNTS]);
    await h.advance(HOUR - 1);
    expect(h.started()).toBe(1);
  });

  it('keeps the old counts when a later count fails or finds nothing, and tries again', async () => {
    const h = harness();
    h.store.start();
    await h.advance(10_000);
    await h.answer(ok(COUNTS));
    await h.advance(HOUR);
    await h.answer(failure);
    expect(await h.store.get()).toBe(COUNTS);
    await h.advance(5 * MINUTE);
    expect(h.started()).toBe(3);
    await h.answer(ok([]));
    expect(await h.store.get()).toBe(COUNTS);
    // Told once while counts keep failing, and again only after one has worked.
    expect(h.failures).toEqual(['Database']);
    await h.advance(5 * MINUTE);
    await h.answer(ok(COUNTS));
    await h.advance(HOUR);
    await h.answer(ok([]));
    expect(h.failures).toEqual(['Database', 'empty']);
  });

  it('takes a count that throws as a failed one', async () => {
    let calls = 0;
    const store = makeSpeechDayCounts({
      count: () => {
        calls += 1;
        return Promise.reject(new Error('unexpected'));
      },
    });
    expect(await store.get()).toBeNull();
    expect(await store.get()).toBeNull();
    expect(calls).toBe(1);
    store.close();
  });

  it('gives nothing after a failed first count, and does not count again for each visitor', async () => {
    const h = harness();
    h.store.start();
    await h.advance(10_000);
    await h.answer(failure);
    expect(await h.store.get()).toBeNull();
    expect(await h.store.get()).toBeNull();
    expect(h.started()).toBe(1);
    await h.advance(5 * MINUTE);
    expect(h.started()).toBe(2);
    // A visitor during a retry is sent to the database at once.
    expect(await h.store.get()).toBeNull();
    await h.answer(ok(COUNTS));
    expect(await h.store.get()).toBe(COUNTS);
  });

  it('does not use counts older than a day', async () => {
    const h = harness();
    h.store.start();
    await h.advance(10_000);
    await h.answer(ok(COUNTS));
    await h.advance(HOUR);
    const failFor = async (ms: number) => {
      for (let passed = 0; passed < ms; passed += 5 * MINUTE) {
        await h.answer(failure);
        await h.advance(5 * MINUTE);
      }
    };
    await failFor(23 * HOUR);
    expect(await h.store.get()).toBe(COUNTS);
    await failFor(5 * MINUTE);
    expect(await h.store.get()).toBeNull();
  });

  it('stops counting when it is closed', async () => {
    const h = harness();
    h.store.start();
    h.store.close();
    await h.advance(HOUR);
    expect(h.started()).toBe(0);
    expect(h.timersLeft()).toBe(0);
    expect(await h.store.get()).toBeNull();
  });

  it('plans no further count when it is closed during one', async () => {
    const h = harness();
    h.store.start();
    await h.advance(10_000);
    h.store.close();
    await h.answer(ok(COUNTS));
    expect(h.timersLeft()).toBe(0);
    await h.advance(2 * HOUR);
    expect(h.started()).toBe(1);
  });
});

describe('getParliamentSpeechActivity', () => {
  const fromDatabase: ParliamentSpeechActivity = {
    year: 2026,
    days: [{ date: '2026-01-01', total: 1, proprie: 1, comun: 0 }],
    availableYears: [2026],
    searchDepth: null,
  };
  const ask = async (
    counts: readonly ParliamentSpeechDayCount[] | null | undefined,
    filter: FilterInput = {},
    q?: string
  ) => {
    let reads = 0;
    const repo = {
      speechActivity: () => {
        reads += 1;
        return Promise.resolve(ok(fromDatabase));
      },
    } as unknown as ParliamentRepo;
    const result = await getParliamentSpeechActivity(
      {
        repo,
        meili: null,
        ...(counts !== undefined && { speechDayCounts: { get: () => Promise.resolve(counts) } }),
      },
      2026,
      filter,
      q
    );
    return { activity: result._unsafeUnwrap(), reads };
  };

  it('answers from the kept counts without a database read', async () => {
    const { activity, reads } = await ask(COUNTS, { chamber: { eq: 'senat' } });
    expect(reads).toBe(0);
    expect(activity.availableYears).toEqual([2025, 2026]);
  });

  it('reads the database without counts, with a search word and for a speaker', async () => {
    for (const [counts, filter, q] of [
      [null, {}, undefined],
      [undefined, {}, undefined],
      [COUNTS, {}, 'buget'],
      [COUNTS, { mandateKey: { eq: '1:2024:7' } }, undefined],
    ] as const) {
      expect(await ask(counts, filter, q)).toEqual({ activity: fromDatabase, reads: 1 });
    }
  });
});
