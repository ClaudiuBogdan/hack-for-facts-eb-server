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
  type SpeechDayCountFailure,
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
  const failures: SpeechDayCountFailure[] = [];
  let started = 0;
  const store = makeSpeechDayCounts({
    count: () => {
      started += 1;
      return new Promise<Count>((resolve) => answers.push(resolve));
    },
    onFailure: (failure) => failures.push(failure),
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
    expect(h.store.get()).toBe(COUNTS);
    await h.advance(HOUR - 1);
    expect(h.started()).toBe(1);
    await h.advance(1);
    expect(h.started()).toBe(2);
    // The old counts answer while the new ones are read.
    expect(h.store.get()).toBe(COUNTS);
    const newer = [...COUNTS, { date: '2026-12-16', chamber: 'senat', total: 1 }];
    await h.answer(ok(newer));
    expect(h.store.get()).toBe(newer);
  });

  it('gives nothing before the first count is done, and no visitor starts or waits for one', async () => {
    const h = harness();
    h.store.start();
    expect(h.store.get()).toBeNull();
    expect(h.started()).toBe(0);
    await h.advance(10_000);
    expect(h.store.get()).toBeNull();
    expect(h.started()).toBe(1);
    await h.answer(ok(COUNTS));
    expect(h.store.get()).toBe(COUNTS);
  });

  it('waits one to two minutes before the first count', () => {
    const waits: number[] = [];
    for (let i = 0; i < 200; i += 1) {
      const store = makeSpeechDayCounts({
        count: () => Promise.resolve(ok(COUNTS)),
        timers: { set: (_run, ms) => waits.push(ms), clear: () => undefined },
      });
      store.start();
      store.close();
    }
    expect(waits).toHaveLength(200);
    expect(Math.min(...waits)).toBeGreaterThanOrEqual(MINUTE);
    expect(Math.max(...waits)).toBeLessThanOrEqual(2 * MINUTE);
  });

  it('keeps the old counts when later ones fail or find nothing: again after 75 s, then 5 minutes', async () => {
    const h = harness();
    h.store.start();
    await h.advance(10_000);
    await h.answer(ok(COUNTS));
    await h.advance(HOUR);
    await h.answer(failure);
    expect(h.store.get()).toBe(COUNTS);
    await h.advance(75_000 - 1);
    expect(h.started()).toBe(2);
    await h.advance(1);
    expect(h.started()).toBe(3);
    await h.answer(ok([]));
    expect(h.store.get()).toBe(COUNTS);
    await h.advance(5 * MINUTE - 1);
    expect(h.started()).toBe(3);
    await h.advance(1);
    expect(h.started()).toBe(4);
    await h.answer(ok(COUNTS));
    await h.advance(HOUR);
    expect(h.started()).toBe(5);
  });

  it('tells once while counts keep failing, and again only after one has worked', async () => {
    const h = harness();
    h.store.start();
    await h.advance(10_000);
    await h.advance(15_000);
    await h.answer(err(databaseError('count failed', { code: '57014', message: 'private words' })));
    expect(h.failures).toEqual([{ reason: 'Database', ms: 15_000, code: '57014' }]);
    await h.advance(75_000);
    await h.answer(failure);
    await h.advance(5 * MINUTE);
    await h.answer(ok(COUNTS));
    expect(h.failures).toHaveLength(1);
    await h.advance(HOUR);
    await h.answer(ok([]));
    expect(h.failures.slice(1)).toEqual([{ reason: 'empty', ms: 0 }]);
  });

  it('goes on counting when telling about a failure throws', async () => {
    let counts = 0;
    let run: (() => void) | undefined;
    const store = makeSpeechDayCounts({
      count: () => {
        counts += 1;
        return Promise.resolve(counts === 1 ? failure : ok(COUNTS));
      },
      onFailure: () => {
        throw new Error('the log is gone');
      },
      timers: {
        set: (next) => {
          run = next;
          return 1;
        },
        clear: () => undefined,
      },
      startWaitMs: 1,
    });
    store.start();
    for (let i = 0; i < 2; i += 1) {
      run?.();
      for (let j = 0; j < 10; j += 1) await Promise.resolve();
    }
    expect(store.get()).toBe(COUNTS);
    store.close();
  });

  it('tells nothing about a count that fails after the close', async () => {
    const h = harness();
    h.store.start();
    await h.advance(10_000);
    h.store.close();
    await h.answer(failure);
    expect(h.failures).toEqual([]);
    expect(h.timersLeft()).toBe(0);
  });

  it('takes a count that throws as a failed one', async () => {
    const failures: SpeechDayCountFailure[] = [];
    const waits: number[] = [];
    let run: (() => void) | undefined;
    const store = makeSpeechDayCounts({
      count: () =>
        Promise.reject(Object.assign(new Error('private words'), { code: 'not a code' })),
      onFailure: (told) => failures.push(told),
      now: () => 0,
      timers: {
        set: (next, ms) => {
          run = next;
          return waits.push(ms);
        },
        clear: () => undefined,
      },
      startWaitMs: 1,
    });
    store.start();
    run?.();
    for (let i = 0; i < 10; i += 1) await Promise.resolve();
    expect(failures).toEqual([{ reason: 'thrown', ms: 0 }]);
    expect(waits).toEqual([1, 75_000]);
    expect(store.get()).toBeNull();
    store.close();
  });

  it('does not use counts older than a day', async () => {
    const h = harness();
    h.store.start();
    await h.advance(10_000);
    await h.answer(ok(COUNTS));
    await h.advance(HOUR);
    await h.answer(failure);
    await h.advance(75_000);
    const failFor = async (ms: number) => {
      for (let passed = 0; passed < ms; passed += 5 * MINUTE) {
        await h.answer(failure);
        await h.advance(5 * MINUTE);
      }
    };
    await failFor(23 * HOUR - 5 * MINUTE);
    expect(h.store.get()).toBe(COUNTS);
    await failFor(10 * MINUTE);
    expect(h.store.get()).toBeNull();
  });

  it('stops counting when it is closed', async () => {
    const h = harness();
    h.store.start();
    h.store.close();
    await h.advance(HOUR);
    expect(h.started()).toBe(0);
    expect(h.timersLeft()).toBe(0);
    expect(h.store.get()).toBeNull();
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
        ...(counts !== undefined && { speechDayCounts: { get: () => counts } }),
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
