/**
 * Places source periods in time. A dataset can mix frequencies, and the source orders periods only
 * within one, so a range is decided by dates, never by position or by comparing the text.
 */
import { err, ok, type Result } from 'neverthrow';

/** The source's long-term annual average. It belongs to annual series but to no point in time. */
const LONG_TERM_AVERAGE = 'LTAA';

const DAY_MS = 86_400_000;
const DATED = /^([1-9]\d{3})(?:-(?:S([12])|T([1-3])|Q([1-4])|W(\d{2})|(\d{2})(?:-(\d{2}))?))?$/u;

/** Whole days since 1970-01-01, both ends included. */
interface Days {
  readonly first: number;
  readonly last: number;
}

interface Dates extends Days {
  /** The days that must be inside a range for the period to be in it. */
  readonly decisive: Days;
}

export type PeriodRange = Days;

export interface RangeFault {
  readonly field: 'fromPeriod' | 'toPeriod';
  readonly message: string;
}

const dayOf = (year: number, monthIndex: number, date: number): number =>
  Date.UTC(year, monthIndex, date) / DAY_MS;

const whole = (first: number, last: number): Dates => ({ first, last, decisive: { first, last } });

const monthsFrom = (year: number, monthIndex: number, count: number): Dates =>
  whole(dayOf(year, monthIndex, 1), dayOf(year, monthIndex + count, 1) - 1);

/** ISO 8601: a week belongs to the year, and here to the range, that holds its Thursday. */
const isoWeek = (year: number, week: number): Dates | null => {
  const january4 = dayOf(year, 0, 4); // always in week 1
  const sinceMonday = (((january4 + 3) % 7) + 7) % 7; // day 0 was a Thursday
  const monday = january4 - sinceMonday + (week - 1) * 7;
  const thursday = monday + 3;
  return week < 1 || thursday >= dayOf(year + 1, 0, 1)
    ? null
    : { first: monday, last: monday + 6, decisive: { first: thursday, last: thursday } };
};

/** Null for a period without dates (`LTAA`) and for one the calendar does not have. */
const datesOf = (period: string): Dates | null => {
  const match = DATED.exec(period);
  if (match === null) return null;
  const [, yearText, half, term, quarter, week, monthText, dateText] = match;
  const year = Number(yearText);
  if (half !== undefined) return monthsFrom(year, (Number(half) - 1) * 6, 6);
  if (term !== undefined) return monthsFrom(year, (Number(term) - 1) * 4, 4);
  if (quarter !== undefined) return monthsFrom(year, (Number(quarter) - 1) * 3, 3);
  if (week !== undefined) return isoWeek(year, Number(week));
  if (monthText === undefined) return monthsFrom(year, 0, 12);
  const month = Number(monthText);
  if (month < 1 || month > 12) return null;
  const span = monthsFrom(year, month - 1, 1);
  if (dateText === undefined) return span;
  const day = span.first + Number(dateText) - 1;
  return day < span.first || day > span.last ? null : whole(day, day);
};

/** An SDMX frequency letter read from the spelling, or `LTAA`. */
export const frequencyOf = (period: string): string => {
  if (period === LONG_TERM_AVERAGE) return LONG_TERM_AVERAGE;
  if (/^\d{4}$/u.test(period)) return 'A';
  if (/^\d{4}-\d{2}-\d{2}$/u.test(period)) return 'D';
  if (/^\d{4}-\d{2}$/u.test(period)) return 'M';
  return period.charAt(5); // 2024-Q1, 2024-S1, 2024-T1, 2024-W01
};

const SPELLED = new Set(['A', 'S', 'T', 'Q', 'M', 'W', 'D']);

/** False only when a known frequency cannot have the period, e.g. `2024-01` in an annual series. */
export const canHave = (frequency: string | undefined, period: string): boolean => {
  const spelled = frequency === 'B' ? 'D' : frequency; // business days are spelled as days
  if (spelled === undefined || !SPELLED.has(spelled)) return true;
  const own = frequencyOf(period);
  return own === spelled || (own === LONG_TERM_AVERAGE && spelled === 'A');
};

export const isDated = (period: string): boolean => datesOf(period) !== null;

/**
 * From the first day of one period to the last day of the other. The two can have different
 * frequencies, and an absent one leaves its side open. Null when both are absent.
 */
export const rangeOf = (
  fromPeriod: string | undefined,
  toPeriod: string | undefined
): Result<PeriodRange | null, RangeFault> => {
  if (fromPeriod === undefined && toPeriod === undefined) return ok(null);
  const from = fromPeriod === undefined ? undefined : datesOf(fromPeriod);
  const to = toPeriod === undefined ? undefined : datesOf(toPeriod);
  const undated = 'must be a period with dates, e.g. 2020, 2020-Q1 or 2020-01.';
  if (from === null) return err({ field: 'fromPeriod', message: `fromPeriod ${undated}` });
  if (to === null) return err({ field: 'toPeriod', message: `toPeriod ${undated}` });
  const first = from?.first ?? Number.NEGATIVE_INFINITY;
  const last = to?.last ?? Number.POSITIVE_INFINITY;
  return first > last
    ? err({ field: 'fromPeriod', message: 'fromPeriod must not be after toPeriod.' })
    : ok({ first, last });
};

/**
 * Whether a period lies wholly inside the range. The year 2020 is not in a range that starts in
 * March 2020: its value also covers months the caller did not ask for.
 */
export const isWithin = (range: PeriodRange, period: string): boolean => {
  const decisive = datesOf(period)?.decisive;
  return decisive !== undefined && decisive.first >= range.first && decisive.last <= range.last;
};
