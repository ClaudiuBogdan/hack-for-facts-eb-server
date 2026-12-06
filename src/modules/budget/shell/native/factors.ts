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
