/** The portal numbers its currencies; an answer names them, and nothing else of it depends on the name. */
import { describe, expect, it } from 'vitest';

import { toCaLot, toCaRecord, type CaRecordRow } from '@/modules/procurement/core/ca-records.js';
import {
  composeTotals,
  parseTotalsRequest,
  type FactAggregate,
} from '@/modules/procurement/core/money-totals.js';
import { servedCurrency } from '@/modules/procurement/core/portal-currency.js';

const NAMES = [
  ['RON', 'RON'],
  ['portal:2', 'EUR'],
  ['portal:3', 'USD'],
  ['portal:0', null],
  ['portal:7', 'portal:7'],
  [null, null],
] as const;

const KEY = { sourceName: 'seap', matchId: 'ca:1:1' };
const record = (currency: string | null): CaRecordRow => ({
  ...KEY,
  contractKind: 'ordinary',
  valueKind: 'awarded',
  additive: true,
  status: 'awarded',
  caHeadStatus: 'confirmed',
  amountLei: '4970.00',
  nativeAmount: '1000.00',
  currency,
  fxSource: 'portal_equivalent',
  vatBasis: 'unknown',
  amountOrigin: null,
  flags: ['foreign_equivalent'],
  changeLei: null,
  changePublicationDay: null,
  awardDay: '2024-05-01',
  publicationDay: '2024-05-10',
  buyerCode: null,
  buyerPerson: null,
  buyerNameMasked: null,
  buyerCountyCode: null,
  buyerSiruta: null,
  buyerRegion: null,
  cpvCode: '45000000-7',
  cpvDivision: '45',
  cpvGroup: null,
  cpvClass: null,
  procedureId: null,
  noticeNo: null,
  title: 'Lucrari',
  sourceUrl: null,
  winnerCount: 0,
  lotCount: 0,
  offersReceived: null,
});

describe('the name of a currency', () => {
  it.each(NAMES)('%s is served as %s', (word, name) => {
    expect(servedCurrency(word)).toBe(name);
  });

  it.each(NAMES)('a record in %s differs in the name only', (word, name) => {
    const lei = toCaRecord(record('RON'), null, [])._unsafeUnwrap();
    expect(toCaRecord(record(word), null, [])._unsafeUnwrap()).toEqual({ ...lei, currency: name });
  });

  it.each(NAMES)('a lot in %s differs in the name only', (word, name) => {
    const lot = (currency: string | null) =>
      toCaLot({
        ...KEY,
        lotOrder: 1,
        lotNumber: '1',
        title: 'Lot',
        cpvCode: null,
        estimatedValue: '1000.00',
        currency,
        isEuFunded: null,
        cancelledStatus: null,
      })._unsafeUnwrap();
    expect(lot(word)).toEqual({ ...lot('RON'), currency: name });
  });

  it('a total keeps its sums, its counts and the order of its split by currency', () => {
    const request = parseTotalsRequest({
      id: 'x',
      filters: { procurementKinds: ['contract_award'] },
      currencySubtotals: true,
    })._unsafeUnwrap();
    const fact = (currency: string, sumBani: bigint, nativeSumMinor: bigint): FactAggregate => ({
      valueKind: 'awarded',
      status: 'awarded',
      additive: true,
      dated: true,
      inRange: true,
      hasAmount: true,
      jointWin: false,
      vatBasis: 'unknown',
      currency,
      unverifiedHead: false,
      listValue: false,
      withheldSupplier: false,
      count: 1n,
      sumBani,
      nativeSumMinor,
    });
    const compose = (two: string, three: string) =>
      composeTotals(
        request,
        [fact('RON', 100n, 100n), fact(two, 49_700n, 10_000n), fact(three, 46_000n, 10_000n)],
        [],
        '17'
      );
    const answer = compose('portal:2', 'portal:3');
    expect(answer.totals[0]).toMatchObject({ sumLei: '958.00', recordCount: '3' });
    expect(answer.totals[0]?.currencies).toEqual([
      { currency: 'EUR', sum: '100.00', count: '1' },
      { currency: 'USD', sum: '100.00', count: '1' },
      { currency: 'RON', sum: '1.00', count: '1' },
    ]);
    const unnamed = compose('portal:7', 'portal:8');
    const withoutNames = (value: typeof answer) => ({
      ...value,
      totals: value.totals.map((total) => ({
        ...total,
        currencies: total.currencies?.map(({ sum, count }) => ({ sum, count })),
      })),
    });
    expect(withoutNames(answer)).toEqual(withoutNames(unnamed));
  });
});
