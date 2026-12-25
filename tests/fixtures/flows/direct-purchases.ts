/**
 * An in-memory `DirectPurchasesPort`: the purchases of the reviewed release as the kernel's reader
 * gives them. A supplier code it does not know answers like one without purchases.
 */
import { ok } from 'neverthrow';

import type {
  DirectPurchaseBuyer,
  DirectPurchasesPort,
  DirectPurchaseYear,
} from '@/modules/shared/index.js';

/** The newest day of the fixture's release. */
export const PURCHASES_THROUGH = '2026-11-30';

export interface PurchaseFixture {
  /** By supplier code. */
  readonly received?: Readonly<Record<string, readonly DirectPurchaseYear[]>>;
  /** By buyer code. */
  readonly paid?: Readonly<Record<string, readonly DirectPurchaseYear[]>>;
  /** A supplier's buyers, by supplier code. */
  readonly buyers?: Readonly<Record<string, readonly DirectPurchaseBuyer[]>>;
  /** `null`: the release counts no purchase at all. */
  readonly through?: string | null;
}

/** The port, and the names of the reads asked of it. */
export const directPurchasesOf = (
  fixture: PurchaseFixture = {}
): { readonly port: DirectPurchasesPort; readonly asked: string[] } => {
  const through = fixture.through === undefined ? PURCHASES_THROUGH : fixture.through;
  const asked: string[] = [];
  const answer = async <T>(name: string, value: T) => {
    asked.push(name);
    return ok(value);
  };
  return {
    asked,
    port: {
      yearsOf: (cui, direction) =>
        answer(
          `yearsOf ${direction}`,
          through === null
            ? null
            : {
                through,
                years: (direction === 'in' ? fixture.received : fixture.paid)?.[cui] ?? [],
              }
        ),
      buyersOf: (cui, limit) => answer('buyersOf', (fixture.buyers?.[cui] ?? []).slice(0, limit)),
      through: () => answer('through', through),
      suppliersWithMoney: () =>
        answer(
          'suppliersWithMoney',
          Object.entries(fixture.received ?? {}).flatMap(([cui, years]) =>
            years.some((year) => !/^-?0(?:\.0+)?$/u.test(year.totalAmountRon)) ? [cui] : []
          )
        ),
      shownSuppliers: (cuis) =>
        answer(
          'shownSuppliers',
          new Set(cuis.filter((cui) => fixture.received?.[cui] !== undefined))
        ),
    },
  };
};
