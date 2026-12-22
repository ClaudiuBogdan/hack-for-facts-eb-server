/**
 * Speeches per day and chamber, over all years, counted once an hour by each process.
 *
 * The table has no index that starts with the date, so the calendar and its list of years read all of
 * it. A process counts once shortly after its start (after a random wait, so that several do not count
 * together; a visitor who comes earlier starts it) and then every hour. A failed or empty count changes
 * nothing: the last good counts stay for at most a day, and without any the caller reads the database
 * as before.
 */

import { randomInt } from 'node:crypto';

import type { ParliamentSpeechDayCountsPort } from '../core/ports.js';
import type { ParliamentSpeechDayCount } from '../core/types.js';
import type { ApiError } from '@/modules/shared/index.js';
import type { Result } from 'neverthrow';

/** The longest random wait before the first count. */
const START_WAIT_MAX_MS = 30_000;
const RECOUNT_MS = 60 * 60_000;
/** The wait after a count that failed. */
const RETRY_MS = 5 * 60_000;
/** Counts older than this are not used: a day of failures must not pass for today's calendar. */
const MAX_AGE_MS = 24 * 60 * 60_000;

export interface SpeechDayCountsTimers {
  set(run: () => void, ms: number): unknown;
  clear(handle: unknown): void;
}

const defaultTimers: SpeechDayCountsTimers = {
  set: (run, ms) => {
    const handle = setTimeout(run, ms);
    handle.unref();
    return handle;
  },
  clear: (handle) => {
    clearTimeout(handle as ReturnType<typeof setTimeout>);
  },
};

export interface SpeechDayCountsDeps {
  readonly count: () => Promise<Result<readonly ParliamentSpeechDayCount[], ApiError>>;
  /** Told once when counts begin to fail, not about every further try. */
  readonly onFailure?: (reason: string) => void;
  readonly now?: () => number;
  readonly timers?: SpeechDayCountsTimers;
  readonly startWaitMs?: number;
}

export interface SpeechDayCounts extends ParliamentSpeechDayCountsPort {
  /** Schedule the first count. Returns at once: a start never waits for the database. */
  start(): void;
  close(): void;
}

export const makeSpeechDayCounts = (deps: SpeechDayCountsDeps): SpeechDayCounts => {
  const now = deps.now ?? (() => Date.now());
  const timers = deps.timers ?? defaultTimers;
  let kept: { readonly rows: readonly ParliamentSpeechDayCount[]; readonly at: number } | undefined;
  let running: Promise<void> | undefined;
  let failing = false;
  let timer: unknown;
  let closed = false;

  const schedule = (ms: number): void => {
    if (closed) return;
    if (timer !== undefined) timers.clear(timer);
    timer = timers.set(() => {
      timer = undefined;
      void count();
    }, ms);
  };

  const runCount = async (): Promise<void> => {
    let reason: string | undefined;
    try {
      const result = await deps.count();
      if (result.isErr()) reason = result.error.type;
      else if (result.value.length === 0) reason = 'empty';
      else kept = { rows: result.value, at: now() };
    } catch {
      reason = 'thrown';
    }
    const firstFailure = reason !== undefined && !failing;
    failing = reason !== undefined;
    schedule(failing ? RETRY_MS : RECOUNT_MS);
    if (firstFailure && reason !== undefined) deps.onFailure?.(reason);
  };

  /** One count at a time; whoever asks meanwhile waits for the same one. */
  const count = (): Promise<void> => {
    running ??= runCount().finally(() => {
      running = undefined;
    });
    return running;
  };

  const fresh = (): readonly ParliamentSpeechDayCount[] | null =>
    kept !== undefined && now() - kept.at <= MAX_AGE_MS ? kept.rows : null;

  return {
    start: () => {
      if (timer === undefined && running === undefined && kept === undefined) {
        schedule(deps.startWaitMs ?? randomInt(0, START_WAIT_MAX_MS + 1));
      }
    },
    close: () => {
      closed = true;
      if (timer !== undefined) timers.clear(timer);
      timer = undefined;
    },
    get: async () => {
      const rows = fresh();
      if (rows !== null || closed) return rows;
      // Only the first count is worth waiting for. After a failure the caller reads the database
      // itself until a count by the timer succeeds.
      if (failing) return null;
      await count();
      return fresh();
    },
  };
};
