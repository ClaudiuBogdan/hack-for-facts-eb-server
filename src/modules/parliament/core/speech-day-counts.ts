/**
 * The speech calendar read from counts that are kept, instead of from every speech on every visit.
 * Counted per day AND chamber, so one count answers every year and every chamber choice.
 */

import {
  VOTE_CHAMBERS_OK,
  type ParliamentSpeechActivity,
  type ParliamentSpeechDayCount,
} from './types.js';

import type { FilterInput } from '@/modules/shared/index.js';

const CHAMBERS: ReadonlySet<string> = new Set(VOTE_CHAMBERS_OK);

/**
 * The chambers a filter chooses, when the kept counts can answer it: `all` without a filter, a set
 * for one plain chamber choice. Undefined for anything else, which the database answers (or
 * refuses) as before.
 */
export const countedChambers = (filter: FilterInput): ReadonlySet<string> | 'all' | undefined => {
  const given = Object.entries(filter).filter(([, value]) => (value as unknown) != null);
  if (given.length === 0) return 'all';
  const [field, choice] = given[0] ?? [];
  if (given.length > 1 || field !== 'chamber' || choice === undefined) return undefined;
  const ops = Object.entries(choice).filter(([, value]) => (value as unknown) !== undefined);
  const [op, value] = ops[0] ?? [];
  if (ops.length !== 1 || (op !== 'eq' && op !== 'in')) return undefined;
  const chambers: readonly unknown[] = Array.isArray(value) ? value : [value];
  if ((op === 'in') !== Array.isArray(value) || chambers.length === 0) return undefined;
  const known = chambers.filter((c): c is string => typeof c === 'string' && CHAMBERS.has(c));
  return known.length === chambers.length ? new Set(known) : undefined;
};

/** One year's days and every year with a speech, in the shape the database read gives. */
export const speechActivityFromCounts = (
  year: number,
  chambers: ReadonlySet<string> | 'all',
  counts: readonly ParliamentSpeechDayCount[]
): ParliamentSpeechActivity => {
  const years = new Set<number>();
  const days = new Map<string, { total: number; comun: number }>();
  for (const { date, chamber, total } of counts) {
    if (chambers !== 'all' && (chamber === null || !chambers.has(chamber))) continue;
    const dayYear = Number.parseInt(date.slice(0, 4), 10);
    years.add(dayYear);
    if (dayYear !== year) continue;
    const day = days.get(date) ?? { total: 0, comun: 0 };
    day.total += total;
    if (chamber === 'comun') day.comun += total;
    days.set(date, day);
  }
  return {
    year,
    days: [...days.entries()]
      .sort(([a], [b]) => (a < b ? -1 : 1))
      .map(([date, { total, comun }]) => ({ date, total, proprie: total - comun, comun })),
    availableYears: [...years].sort((a, b) => a - b),
    searchDepth: null,
  };
};
