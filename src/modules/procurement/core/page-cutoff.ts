/**
 * Procurement — SEAP's cutoff as the buyer page reads it (owner, 2 Dec 2026: the sitemap's buyer
 * list counts records only through the month the page counts, so a listed page is never one the
 * page itself keeps from search engines).
 *
 * The rule is the client's: `cutoffMonth` (home-model), `pageCutoff` and `throughMonth`
 * (profile-period). Its cases are pinned with the client's own inputs and answers
 * (`tests/unit/procurement/page-cutoff.test.ts`); a change to the rule is a change to both.
 *
 * - Each population's cutoff is the newest finished month of its national monthly series (January
 *   of the last whole year through December of the year in progress) holding at least half the
 *   median month of the last whole year; none when that median is empty. A month is finished
 *   when it is over in Romania: purchases arrive daily, so a running one can hold half already.
 *   December of the year in progress never counts, however full: it would make that year whole,
 *   which only `SEAP_WHOLE_YEAR` says.
 * - The page's cutoff is the earlier of the two populations' months.
 * - The page counts the year in progress through its cutoff when the cutoff falls in that year,
 *   and none of it otherwise: every whole year is counted whole.
 */

import { err, ok, type Result } from 'neverthrow';

import { serviceUnavailable, type ApiError } from '@/modules/shared/index.js';

/**
 * The last year SEAP's data holds whole: direct purchases and contract awards, both through
 * December. Set by hand, never from the calendar, and moved together with the client's constant of
 * the same name. The year after it is the year in progress, also once the calendar has ended it.
 */
export const SEAP_WHOLE_YEAR = 2025;

export interface MonthCount {
  readonly month: string;
  readonly count: number;
}

const MONTH = /^[0-9]{4}-(0[1-9]|1[0-2])$/u;
const COUNT = /^[0-9]+$/u;
const MALFORMED = 'the national monthly series is malformed';

/** Months compare as the client sorts them: by code unit. */
const byCodeUnit = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

/** A national monthly series' points as month counts: a missing value counts 0. */
export const monthCounts = (
  points: readonly { readonly bucket: string; readonly value: string | null }[]
): Result<readonly MonthCount[], ApiError> => {
  const out: MonthCount[] = [];
  for (const point of points) {
    if (!MONTH.test(point.bucket)) return err(serviceUnavailable(MALFORMED));
    if (point.value === null) {
      out.push({ month: point.bucket, count: 0 });
      continue;
    }
    if (!COUNT.test(point.value)) return err(serviceUnavailable(MALFORMED));
    const count = Number(point.value);
    if (!Number.isSafeInteger(count)) return err(serviceUnavailable(MALFORMED));
    out.push({ month: point.bucket, count });
  }
  return ok(out);
};

/** The month (YYYY-MM) that `now` falls in, in Romania. */
const runningMonth = (now: Date): string =>
  new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Europe/Bucharest',
    year: 'numeric',
    month: '2-digit',
  }).format(now);

/**
 * One population's cutoff (the client `cutoffMonth`): the newest finished month holding at least
 * half the median month of `year`, December of the year after it left out; null when `year` has no
 * record. Integer math: a count is at least half the median when twice the count is at least the
 * median.
 */
export const seapCutoffMonth = (
  points: readonly MonthCount[],
  year: number,
  now: Date
): string | null => {
  const typical = points
    .filter((point) => point.month.startsWith(`${String(year)}-`))
    .map((point) => point.count)
    .sort((a, b) => a - b);
  const median = typical[Math.floor(typical.length / 2)];
  if (median === undefined || median <= 0) return null;
  const running = runningMonth(now);
  const full = points
    .filter(
      (point) =>
        point.month < running &&
        point.month !== `${String(year + 1)}-12` &&
        2 * point.count >= median
    )
    .map((point) => point.month)
    .sort(byCodeUnit);
  return full[full.length - 1] ?? null;
};

/** The page's cutoff (the client `pageCutoff`): the earlier population's month. */
export const pageCutoffMonth = (direct: string | null, contract: string | null): string | null => {
  const [earliest] = [direct, contract]
    .filter((month): month is string => month !== null)
    .sort(byCodeUnit);
  return earliest ?? null;
};

/**
 * The last month the buyer page counts (the client `throughMonth`): its cutoff, when that falls in
 * the year in progress (`latest + 1`); otherwise December of the last whole year.
 */
export const pageCountedThrough = (cutoff: string | null, latest: number): string =>
  cutoff?.startsWith(`${String(latest + 1)}-`) === true ? cutoff : `${String(latest)}-12`;

/** The first day after `month` (`YYYY-MM`), as `YYYY-MM-DD`. */
export const dayAfterMonth = (month: string): string => {
  const year = Number(month.slice(0, 4));
  const index = Number(month.slice(5, 7));
  return index === 12
    ? `${String(year + 1)}-01-01`
    : `${String(year)}-${String(index + 1).padStart(2, '0')}-01`;
};
