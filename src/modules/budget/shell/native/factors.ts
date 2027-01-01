/**
 * The native (kernel build) money factors: factor set 3, promoted only (moved from
 * `src/app`, X/F6). The reader comes from the composition root through the
 * budget module's own port (review B/F20): build it with `requirePromotion: true`
 * — the promotion requirement is part of the native admission semantics.
 */
import { makeFactorSetSource } from '../factors/factor-set-source.js';

import type { FactorSetReaderPort } from '../../core/legacy-analytics/factor-set-port.js';
import type { FactorSource } from '../../core/legacy-analytics/ports.js';

// Immutable authorities snapshot; admission requires a recorded promotion.
// See scrapper prod-db/evidence/factor-cpi-witness-2026-09-08/acceptance.md.
// Set 3 (promoted 2026-12-06, run 52563) is set 2 plus ron_per_eur/ron_per_usd
// 2026, a PROVISIONAL mean of the monthly means 2026-01..2026-11 (scrapper
// REF-T0BX, owner decision 2026-12-06); a January set replaces it.
export const NATIVE_FACTOR_SET_ID = '3';
export const NATIVE_FACTOR_SET_DIGEST =
  '98ac85a9e72828fbe76e20dd1717aa8470721a39db19f4b0bafba007606ab1b2';

export const makeNativeBudgetFactors = (
  promotedReader: Pick<FactorSetReaderPort, 'load'>
): FactorSource =>
  makeFactorSetSource(promotedReader, NATIVE_FACTOR_SET_ID, NATIVE_FACTOR_SET_DIGEST);

/**
 * The year whose exchange rates in the pinned set are not final: the average of its first `months`
 * months. The set says so only in its notes, so this moves together with the pin above.
 */
export const NATIVE_OPEN_RATES = { factorSetId: '3', year: 2026, months: 11 } as const;

/** The average exchange rates of one year, as decimal text: lei for one unit. */
export interface YearlyExchangeRates {
  readonly year: number;
  /** How many months from January the average covers; 12 for a finished year. */
  readonly months: number;
  readonly ronPerEur: string;
  readonly ronPerUsd: string;
}

/** The rates of `year`, or of the newest earlier year that has both. Null: none, or not readable. */
export const makeNativeExchangeRates =
  (factors: FactorSource) =>
  async (year: number): Promise<YearlyExchangeRates | null> => {
    const [eur, usd] = await Promise.all([
      factors.yearly('ron_per_eur'),
      factors.yearly('ron_per_usd'),
    ]);
    if (eur.isErr() || usd.isErr() || eur.value === null || usd.value === null) return null;
    const dollars = usd.value;
    const newest = Math.max(
      ...[...eur.value.keys()].filter((known) => known <= year && dollars.has(known))
    );
    const ronPerEur = eur.value.get(newest);
    const ronPerUsd = dollars.get(newest);
    if (ronPerEur === undefined || ronPerUsd === undefined) return null;
    return {
      year: newest,
      months: newest === NATIVE_OPEN_RATES.year ? NATIVE_OPEN_RATES.months : 12,
      ronPerEur: ronPerEur.toFixed(),
      ronPerUsd: ronPerUsd.toFixed(),
    };
  };
