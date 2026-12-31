/** Compares two series that differ only in `geo`. */
import { Decimal } from 'decimal.js';

import type { ComparePoint, Measurement, Observation } from './types.js';

/** Enough digits that a difference of two source decimals is never rounded. */
const Exact = Decimal.clone({ precision: 200 });

const NO_VALUE: Measurement = { value: null, flag: '', status: 'missing' };
/** Code parts such as NAC and MNAC: amounts in each country's own currency. */
const NATIONAL_CURRENCY = /(?:^|_)[BKMT]?NAC(?:_|$)/u;
/** Code parts such as I15 and I2015: an index of the country's own base year. */
const BASE_YEAR_INDEX = /(?:^|_)I(?:\d{2}|\d{4})(?:_|$)/u;
const AGGREGATE = /^(?:EU|EA|EEA|EFTA)(?:\d|_|$)/u;

/** Why two geographies cannot be compared on these pins, or null. */
export const incomparable = (filters: Readonly<Record<string, string>>): string | null =>
  Object.entries(filters).some(([axis, code]) => axis !== 'geo' && NATIONAL_CURRENCY.test(code))
    ? 'National-currency amounts cannot be compared between geographies. Pin a euro or purchasing-power unit.'
    : null;

const measurementOf = (observation: Observation | undefined): Measurement =>
  observation === undefined
    ? NO_VALUE
    : { value: observation.value, flag: observation.flag, status: observation.status };

export const comparePoints = (
  base: readonly Observation[],
  peer: readonly Observation[]
): readonly ComparePoint[] => {
  const baseBy = new Map(base.map((observation) => [observation.period, observation]));
  const peerBy = new Map(peer.map((observation) => [observation.period, observation]));
  return [...new Set([...baseBy.keys(), ...peerBy.keys()])].sort().map((period) => {
    const left = measurementOf(baseBy.get(period));
    const right = measurementOf(peerBy.get(period));
    return {
      period,
      base: left,
      peer: right,
      difference:
        left.value === null || right.value === null
          ? null
          : new Exact(left.value).minus(right.value).toFixed(),
    };
  });
};

/** What a reader must know before using the differences. */
export const cautionsFor = (
  filters: Readonly<Record<string, string>>,
  peer: string,
  points: readonly ComparePoint[]
): readonly string[] => {
  const cautions: string[] = [];
  const flags = points.map((point) => point.base.flag + point.peer.flag).join('');
  if (/[bd]/u.test(flags))
    cautions.push(
      'Some values are flagged b (break in series) or d (definition differs). Check the flags of a period before comparing it.'
    );
  if (BASE_YEAR_INDEX.test(filters['unit'] ?? ''))
    cautions.push(
      'The unit is an index of each geography’s own base year. A difference compares change since then, not levels.'
    );
  if ([filters['geo'] ?? '', peer].some((geo) => AGGREGATE.test(geo)))
    cautions.push(
      'One side is a published aggregate and can include the other. Do not add the two together.'
    );
  return cautions;
};
