/**
 * Speeches per day and chamber, over all years, counted once an hour by each process.
 *
 * The table has no index that starts with the date, so the calendar and its list of years read all of
 * it. A process counts once a minute or two after its start (a random wait: the start itself is busy, and
 * several processes should not count together) and then every hour. Nobody waits for a count: until the
 * first one is done the caller reads the database as before. A failed or empty count changes nothing: the
 * last good counts stay for at most a day.
 */

import { randomInt } from 'node:crypto';

import type { ParliamentSpeechDayCountsPort } from '../core/ports.js';
import type { ParliamentSpeechDayCount } from '../core/types.js';
import type { ApiError } from '@/modules/shared/index.js';
import type { Result } from 'neverthrow';

/** The random wait before the first count. */
const START_WAIT_MIN_MS = 60_000;
const START_WAIT_MAX_MS = 120_000;
const RECOUNT_MS = 60 * 60_000;
/**
 * The wait after a first failed count, and after each further one. The first is longer than the minute
 * for which the repo remembers that it could not read the canonical speeches.
 */
const FIRST_RETRY_MS = 75_000;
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

/** What a failed count tells: never the database's own words. */
export interface SpeechDayCountFailure {
  /** The error's type, `empty`, or `thrown`. */
  readonly reason: string;
  /** How long the count ran, in milliseconds. */
  readonly ms: number;
  /** The error code of the database, the connection or the repo, when there is one. */
  readonly code?: string;
}

const codeOf = (error: unknown): string | undefined => {
  const cause =
    typeof error === 'object' && error !== null && 'cause' in error ? error.cause : error;
  const code =
    typeof cause === 'object' && cause !== null && 'code' in cause ? cause.code : undefined;
  return typeof code === 'string' && /^[A-Z0-9_]{3,30}$/u.test(code) ? code : undefined;
};

export interface SpeechDayCountsDeps {
  readonly count: () => Promise<Result<readonly ParliamentSpeechDayCount[], ApiError>>;
  /** Told once when counts begin to fail, not about every further try. */
  readonly onFailure?: (failure: SpeechDayCountFailure) => void;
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
  let running = false;
  let failing = false;
  let timer: unknown;
  let closed = false;
  /** Read through a function: a count can be closed while it waits. */
  const isClosed = (): boolean => closed;

  const schedule = (ms: number): void => {
    if (closed) return;
    if (timer !== undefined) timers.clear(timer);
    timer = timers.set(() => {
      timer = undefined;
      void count();
    }, ms);
  };

  const count = async (): Promise<void> => {
    if (running || closed) return;
    running = true;
    const startedAt = now();
    let reason: string | undefined;
    let error: unknown;
    try {
      const result = await deps.count();
      if (result.isErr()) {
        error = result.error;
        reason = result.error.type;
      } else if (result.value.length === 0) reason = 'empty';
      else kept = { rows: result.value, at: now() };
    } catch (thrown) {
      error = thrown;
      reason = 'thrown';
    }
    running = false;
    const wasFailing = failing;
    failing = reason !== undefined;
    schedule(!failing ? RECOUNT_MS : wasFailing ? RETRY_MS : FIRST_RETRY_MS);
    if (reason === undefined || wasFailing || isClosed()) return;
    const code = codeOf(error);
    const ms = Math.max(0, now() - startedAt);
    try {
      deps.onFailure?.({ reason, ms, ...(code !== undefined && { code }) });
    } catch {
      // Telling must not stop the counting; the next count is already planned.
    }
  };

  return {
    start: () => {
      if (timer === undefined && !running && kept === undefined) {
        schedule(deps.startWaitMs ?? randomInt(START_WAIT_MIN_MS, START_WAIT_MAX_MS + 1));
      }
    },
    close: () => {
      closed = true;
      if (timer !== undefined) timers.clear(timer);
      timer = undefined;
    },
    get: () => (kept !== undefined && now() - kept.at <= MAX_AGE_MS ? kept.rows : null),
  };
};
