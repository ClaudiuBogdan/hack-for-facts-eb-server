/**
 * The native money factors (`makeNativeBudgetFactors`, codebase plan §WP3,
 * T-13): the kernel build reads factor set 3 ONLY, admits it only under its
 * recorded manifest digest, and never asks the reader for a current pointer
 * (the port offered here throws on `current`). The mismatch and missing-kind
 * refusals are re-pinned through this wrapper; the finer set-source semantics
 * (yearly gaps, subannual rows) live in
 * `tests/unit/normalization/factor-set-reader.test.ts`.
 */

import { err, ok } from 'neverthrow';
import { describe, expect, it } from 'vitest';

import {
  makeNativeBudgetFactors,
  makeNativeExchangeRates,
  NATIVE_FACTOR_SET_DIGEST,
  NATIVE_FACTOR_SET_ID,
  NATIVE_OPEN_RATES,
} from '@/modules/budget/shell/native/factors.js';

import setThree from '../normalization/fixtures/factor-set-3.json' with { type: 'json' };

import type {
  FactorSetReaderPort,
  FactorSetRow,
  FactorSetTable,
} from '@/modules/budget/core/legacy-analytics/factor-set-port.js';

const table = (over: Partial<FactorSetTable> = {}): FactorSetTable => ({
  factorSetId: NATIVE_FACTOR_SET_ID,
  manifestDigest: NATIVE_FACTOR_SET_DIGEST,
  rows: [2022, 2023, 2024].map((year) => ({
    kind: 'cpi_index',
    frequency: 'YEAR',
    periodKey: String(year),
    value: `${String(year - 1900)}.5`,
  })),
  ...over,
});

const reader = (load: FactorSetReaderPort['load']) => {
  const requested: string[] = [];
  const port: FactorSetReaderPort = {
    current: () => {
      throw new Error('the native factors must never read the current pointer');
    },
    load: (setId) => {
      requested.push(setId);
      return load(setId);
    },
  };
  return { requested, port };
};

const setThreeReader = () =>
  reader(() =>
    Promise.resolve(
      ok<FactorSetTable>({
        factorSetId: setThree.factorSetId,
        manifestDigest: setThree.digest,
        // The read fixture, value text as PostgreSQL returned it (kinds and YEAR frequency).
        rows: setThree.rows as readonly FactorSetRow[],
      })
    )
  ).port;

describe('makeNativeExchangeRates', () => {
  it('gives the average rates of a year, and how many months an open year covers', async () => {
    const rates = makeNativeExchangeRates(makeNativeBudgetFactors(setThreeReader()));
    expect(await rates(2026)).toEqual({
      year: 2026,
      months: 11,
      ronPerEur: '5.2079',
      ronPerUsd: '4.5207',
    });
    expect(await rates(2025)).toEqual({
      year: 2025,
      months: 12,
      ronPerEur: '5.0415',
      ronPerUsd: '4.4705',
    });
    // No rate for that year yet: the newest year that has both.
    expect(await rates(2028)).toEqual(await rates(2026));
    expect(await rates(1990)).toBeNull();
  });

  it('ties the open year to the pinned set: moving the pin means looking at both', () => {
    expect(NATIVE_OPEN_RATES).toEqual({
      factorSetId: NATIVE_FACTOR_SET_ID,
      year: 2026,
      months: 11,
    });
  });

  it('gives none while the set cannot be read', async () => {
    const { port } = reader(() =>
      Promise.resolve(err({ type: 'ServiceUnavailable', message: 'set 3 is not promoted' }))
    );
    expect(await makeNativeExchangeRates(makeNativeBudgetFactors(port))(2026)).toBeNull();
  });
});

describe('makeNativeBudgetFactors', () => {
  it('pins set 3 under its recorded digest', () => {
    expect(NATIVE_FACTOR_SET_ID).toBe('3');
    expect(NATIVE_FACTOR_SET_DIGEST).toBe(
      '98ac85a9e72828fbe76e20dd1717aa8470721a39db19f4b0bafba007606ab1b2'
    );
  });

  it('requests exactly set 3 and serves its yearly series as exact decimals', async () => {
    const { requested, port } = reader(() => Promise.resolve(ok(table())));
    const yearly = (await makeNativeBudgetFactors(port).yearly('cpi_index'))._unsafeUnwrap();
    expect(requested).toEqual(['3']);
    expect([...(yearly ?? [])].map(([year, value]) => [year, value.toString()])).toEqual([
      [2022, '122.5'],
      [2023, '123.5'],
      [2024, '124.5'],
    ]);
  });

  it('refuses the set under any other manifest digest or id', async () => {
    for (const over of [
      { manifestDigest: 'a'.repeat(64) },
      { manifestDigest: NATIVE_FACTOR_SET_DIGEST.toUpperCase() },
      { factorSetId: '1' },
    ]) {
      const { port } = reader(() => Promise.resolve(ok(table(over))));
      expect((await makeNativeBudgetFactors(port).yearly('cpi_index'))._unsafeUnwrapErr()).toEqual({
        type: 'ServiceUnavailable',
        message: 'Factor set 3 does not match its configured manifest',
      });
    }
  });

  it('propagates a reader failure and refuses a set without the requested yearly kind', async () => {
    const failing = reader(() =>
      Promise.resolve(err({ type: 'ServiceUnavailable', message: 'set 3 is not promoted' }))
    );
    expect(
      (await makeNativeBudgetFactors(failing.port).yearly('cpi_index'))._unsafeUnwrapErr()
    ).toEqual({ type: 'ServiceUnavailable', message: 'set 3 is not promoted' });

    const { port } = reader(() => Promise.resolve(ok(table())));
    expect((await makeNativeBudgetFactors(port).yearly('ron_per_eur'))._unsafeUnwrapErr()).toEqual({
      type: 'ServiceUnavailable',
      message: 'Factor set 3 has no yearly ron_per_eur series',
    });
  });

  it('serves the promoted set-3 2026 EUR and USD rates from the read fixture', async () => {
    const factors = makeNativeBudgetFactors(setThreeReader());
    const eur = (await factors.yearly('ron_per_eur'))._unsafeUnwrap();
    const usd = (await factors.yearly('ron_per_usd'))._unsafeUnwrap();
    expect(eur?.get(2026)?.toString()).toBe('5.2079');
    expect(usd?.get(2026)?.toString()).toBe('4.5207');
    expect(usd?.get(2025)?.toString()).toBe('4.4705');
    expect(usd?.has(2027)).toBe(false);
  });
});
