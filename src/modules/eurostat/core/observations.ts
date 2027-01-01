/** Reads the source's cells and periods. Values stay the source's own decimal text. */
import { err, ok, type Result } from 'neverthrow';

import { canHave, frequencyOf } from './periods.js';

import type { Measurement, Observation, PeriodSpan } from './types.js';

/** The loader's grammar: a decimal or `:`, then optional flags. */
const CELL = /^(:|-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?)(?: +([A-Za-z]+(?: +[A-Za-z]+)*))?$/u;

const parseCell = (cell: string): Measurement | null => {
  if (/^: +[a-zA-Z]*@[CNP]$/u.test(cell))
    return { value: null, status: 'missing', flag: cell.slice(1).trim() };
  const match = CELL.exec(cell);
  const token = match?.[1];
  if (token === undefined) return null;
  const flag = match?.[2] ?? '';
  return token === ':'
    ? { value: null, flag, status: 'missing' }
    : { value: token, flag, status: 'numeric' };
};

/** One span per frequency: the source orders periods only within one. */
export const periodSpans = (periods: readonly string[]): readonly PeriodSpan[] => {
  const spans = new Map<string, PeriodSpan>();
  for (const period of periods) {
    const frequency = frequencyOf(period);
    const span = spans.get(frequency);
    spans.set(frequency, {
      frequency,
      count: (span?.count ?? 0) + 1,
      first: span?.first ?? period,
      last: period,
    });
  }
  return [...spans.values()];
};

/**
 * One series' cells as observations. A product that mixes frequencies has a column for every
 * period of each, so an annual series has `:` under every month. Those plain blanks are no gaps
 * in the series and are left out. A blank with a flag, or a value, is always kept.
 */
export const toObservations = (
  periods: readonly string[],
  cells: readonly (string | null)[],
  frequency: string | undefined
): Result<readonly Observation[], string> => {
  if (cells.length !== periods.length) return err('A series does not have one cell per period.');
  const observations: Observation[] = [];
  for (const [index, period] of periods.entries()) {
    const measurement = parseCell(cells[index] ?? '');
    if (measurement === null) return err('A series has a cell that cannot be read.');
    const blank = measurement.status === 'missing' && measurement.flag === '';
    if (blank && !canHave(frequency, period)) continue;
    observations.push({ period, ...measurement });
  }
  return ok(observations);
};
