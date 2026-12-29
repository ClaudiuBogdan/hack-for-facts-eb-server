/**
 * The text mask that procurement shares with the other texts (`common/privacy/act-text.ts`): it runs
 * on every free text of a purchase, a contract award and the older records, and leaves any other
 * text as it is. Private people's names and home addresses go in the same step. Every number, name
 * and address here is invented.
 */
import { ok, type Result } from 'neverthrow';
import { describe, expect, it } from 'vitest';

import { parseAnalysisScope } from '@/modules/procurement/core/analysis-scope.js';
import { getCaRecord } from '@/modules/procurement/core/ca-records-usecases.js';
import {
  getDaPurchase,
  makeDaTotalsCache,
} from '@/modules/procurement/core/da-release-usecases.js';
import {
  purchaseNames,
  toItem,
  toPurchase,
  type DaItemRecord,
  type DaPurchaseRecord,
} from '@/modules/procurement/core/da-release.js';
import {
  isFreeTextWithheld,
  privateNamesIn,
  publicFreeText,
  servedFreeText,
} from '@/modules/procurement/core/free-text-rule.js';
import { parseTotalsRequest } from '@/modules/procurement/core/money-totals.js';
import { parseQ } from '@/modules/procurement/core/search.js';
import {
  mapContract,
  mapDaDetailBody,
  mapDirectAcquisition,
  mapModification,
  mapProcedure,
} from '@/modules/procurement/shell/repo/mappers.js';
import {
  publicTitlesOf,
  withPublicTitleHighlights,
} from '@/modules/procurement/shell/repo/offset-search-repo.js';

import { ITEMS, makeFakeDaRepo, PURCHASES } from '../../fixtures/procurement/da-release.js';
import privateCases from '../../fixtures/procurement/private-person-cases.json' with { type: 'json' };
import { HIDDEN, SERVED, TEXT, TEXT_MASK_CASES } from '../../fixtures/procurement/text-mask.js';

import type { CaRecordsReader } from '@/modules/procurement/core/ca-records-ports.js';
import type { CaLotRow, CaRecordRow } from '@/modules/procurement/core/ca-records.js';
import type { ApiError } from '@/modules/shared/index.js';

describe('the shared text mask', () => {
  it.each(TEXT_MASK_CASES)('serves "$text" as listed', ({ text, served }) => {
    expect(servedFreeText(text)).toBe(served);
    expect(served).toHaveLength(text.length);
    expect(servedFreeText(served)).toBe(served);
  });

  it('comes after the free-text rule: a withheld text stays withheld', () => {
    const withheld = `${TEXT}, contact office@example.ro`;
    expect(isFreeTextWithheld(withheld)).toBe(true);
    expect(publicFreeText(withheld)).toBeNull();
    expect(publicFreeText(TEXT)).toBe(SERVED);
    expect(publicFreeText(null)).toBeNull();
  });
});

describe('private people in the same step', () => {
  it.each([...privateCases.names, ...privateCases.addresses])(
    'leaves nothing of what one of the rules finds: "$text"',
    ({ text, served }) => {
      // Both rules see each text: every word a rule takes out is out, whatever the other adds.
      const out = servedFreeText(text);
      if (text === served) expect(out.replace(/\[(?:nume|adresa)\]/gu, '')).not.toBe('');
      else expect(out).toMatch(/\[(?:nume|adresa)\]/u);
      expect(servedFreeText(out)).toBe(out);
    }
  );

  it('looks for the number, the name and the address in one text and replaces them together', () => {
    expect(
      servedFreeText(
        'Ochelari pentru beneficiara Popescu Hadasa, CI seria QW nr. 123456, domiciliata in Exemplu, str. Lunga nr. 12, ap. 3; HADASA POPESCU, tel. la sediu'
      )
    ).toBe(
      'Ochelari pentru beneficiara [nume], CI seria [CI*********], domiciliata in Exemplu, [adresa]; [nume], tel. la sediu'
    );
  });

  it('keeps names of companies, institutions, staff and streets', () => {
    for (const text of [
      'Servicii de curatenie, SC Popescu Betuel SRL',
      'Reparatii Scoala Gimnaziala Ion Creanga, str. Lunga nr. 12',
      'Responsabil achizitie: Popescu Hadasa, toner imprimanta',
      'Furnizare hartie A4, contract 12 din 01.02.2024',
    ])
      expect(servedFreeText(text)).toBe(text);
  });
});

describe('a search for such a number', () => {
  type Search = (q: string) => Result<unknown, ApiError>;
  const searches: readonly (readonly [string, Search])[] = [
    ['the analysis scope', (q) => parseAnalysisScope({ grain: 'contract', q })],
    [
      'the totals',
      (q) =>
        parseTotalsRequest({ id: 'test', filters: { procurementKinds: ['contract_award'], q } }),
    ],
    ['the older lists', (q) => parseQ(q)],
  ];

  it.each(searches)('is refused by %s, any other text is not', (_name, parse) => {
    for (const { text, served } of TEXT_MASK_CASES) {
      const refused = parse(text.slice(0, 100));
      // One of the others is refused as before: its number and date have the length of a code.
      if (text === served)
        expect(refused.isErr() ? refused.error.message : '', text).not.toContain('does not accept');
      else
        expect(refused._unsafeUnwrapErr(), text).toMatchObject({
          type: 'InvalidInput',
          field: 'q',
          message: 'q holds a number that this search does not accept',
        });
    }
    expect(JSON.stringify(parse(TEXT))).not.toContain(HIDDEN);
  });
});

describe('direct purchases', () => {
  const purchase = PURCHASES[0];
  const line = Object.values(ITEMS).flat()[0];
  if (purchase === undefined || line === undefined) throw new Error('fixture missing');

  it('serves title and description masked, and a private text still withheld', () => {
    const shown = { title: TEXT, titlePublic: true, description: TEXT, descriptionPublic: true };
    expect(toPurchase({ ...purchase, ...shown })._unsafeUnwrap()).toMatchObject({
      title: SERVED,
      titleWithheld: null,
      description: SERVED,
      descriptionWithheld: null,
    });
    const hidden = { ...shown, titlePublic: false, descriptionPublic: false };
    expect(toPurchase({ ...purchase, ...hidden })._unsafeUnwrap()).toMatchObject({
      title: null,
      titleWithheld: 'privacy',
      description: null,
      descriptionWithheld: 'privacy',
    });
  });

  it('hides a name in every text of the purchase when one of them gives it away', () => {
    const shown = {
      title: 'Ochelari Popescu Hadasa',
      titlePublic: true,
      description: 'Ochelari pentru beneficiara POPESCU HADASA, 1 buc',
      descriptionPublic: true,
    };
    const both = toPurchase({ ...purchase, ...shown })._unsafeUnwrap();
    expect(both.title).toBe('Ochelari [nume]');
    expect(both.description).toBe('Ochelari pentru beneficiara [nume], 1 buc');
  });

  it('takes names from every public text of a purchase, and from no other', () => {
    const NAMED = 'Ochelari pentru beneficiara Popescu Hadasa';
    const none = { title: null, titlePublic: true, description: null, descriptionPublic: true };
    const rest = (over: Partial<DaPurchaseRecord>, items: readonly DaItemRecord[] = []): string =>
      servedFreeText(
        'Rame Popescu Hadasa',
        purchaseNames({ ...purchase, ...none, ...over }, items)
      );
    expect(rest({ title: NAMED })).toBe('Rame [nume]');
    expect(rest({ description: NAMED })).toBe('Rame [nume]');
    expect(rest({}, [{ ...line, name: NAMED, namePublic: true }])).toBe('Rame [nume]');
    expect(rest({ title: NAMED, titlePublic: false })).toBe('Rame Popescu Hadasa');
    expect(rest({ description: NAMED, descriptionPublic: false })).toBe('Rame Popescu Hadasa');
    expect(rest({}, [{ ...line, name: NAMED, namePublic: false }])).toBe('Rame Popescu Hadasa');
  });

  it('hides a known name in the title, the description, the lines and their units', () => {
    const names = privateNamesIn(['pentru pacienta Popescu Hadasa, ochelari']);
    const shown = {
      title: 'Rame Popescu Hadasa',
      titlePublic: true,
      description: 'Rame HADASA POPESCU',
      descriptionPublic: true,
    };
    expect(toPurchase({ ...purchase, ...shown }, names)._unsafeUnwrap()).toMatchObject({
      title: 'Rame [nume]',
      description: 'Rame [nume]',
    });
    const item = {
      ...line,
      name: 'Popescu Hadasa',
      namePublic: true,
      unit: 'set Popescu Hadasa',
      unitPublic: true,
    };
    expect(toItem(item, names)._unsafeUnwrap()).toMatchObject({
      name: '[nume]',
      unit: 'set [nume]',
    });
  });

  it('joins known names that overlap, also one inside another', () => {
    const names = privateNamesIn([
      'pacienta Popescu Hadasa',
      'pacienta Popescu Hadasa-Eusebia Ionescu',
      'pacienta Hadasa-Eusebia Vilian',
    ]);
    expect(servedFreeText('Rame Popescu Hadasa-Eusebia Ionescu, 1 buc', names)).toBe(
      'Rame [nume], 1 buc'
    );
  });

  it('serves a purchase and its lines with the names of all of them', async () => {
    const lines: readonly DaItemRecord[] = [
      { ...line, name: 'Rame HADASA POPESCU', namePublic: true },
      { ...line, itemIndex: 2, name: 'Lentile pentru pacientul Ionescu Vilian', namePublic: true },
    ];
    const record = {
      ...purchase,
      title: 'Ochelari Ionescu Vilian',
      titlePublic: true,
      description: 'Ochelari pentru beneficiara Popescu Hadasa',
      descriptionPublic: true,
    };
    const answer = await getDaPurchase(
      {
        repo: makeFakeDaRepo({ purchases: [record], items: { [purchase.purchaseId]: lines } }),
        totalsCache: makeDaTotalsCache(),
      },
      purchase.purchaseId
    );
    const detail = answer._unsafeUnwrap();
    expect([detail.purchase.title, detail.purchase.description]).toEqual([
      'Ochelari [nume]',
      'Ochelari pentru beneficiara [nume]',
    ]);
    expect(detail.items.map((item) => item.name)).toEqual([
      'Rame [nume]',
      'Lentile pentru pacientul [nume]',
    ]);
  });

  it('serves the name and the unit of a line masked', () => {
    const item: DaItemRecord = {
      ...line,
      name: TEXT,
      namePublic: true,
      unit: TEXT,
      unitPublic: true,
    };
    expect(toItem(item)._unsafeUnwrap()).toMatchObject({ name: SERVED, unit: SERVED });
    expect(toItem({ ...item, name: null })._unsafeUnwrap()).toMatchObject({
      name: null,
      nameWithheld: null,
    });
  });
});

describe('contract awards', () => {
  const KEY = { sourceName: 'seap', matchId: 'ca:1001:1' };
  const record: CaRecordRow = {
    ...KEY,
    contractKind: 'ordinary',
    valueKind: 'awarded',
    additive: true,
    status: 'awarded',
    caHeadStatus: 'confirmed',
    amountLei: '10.00',
    nativeAmount: '10.00',
    currency: 'RON',
    fxSource: 'native_ron',
    vatBasis: 'unknown',
    amountOrigin: 'contract_view',
    flags: [],
    changeLei: null,
    changePublicationDay: null,
    awardDay: '2024-01-02',
    publicationDay: '2024-01-03',
    buyerCode: null,
    buyerPerson: null,
    buyerNameMasked: null,
    buyerCountyCode: null,
    buyerSiruta: null,
    buyerRegion: null,
    cpvCode: null,
    cpvDivision: null,
    cpvGroup: null,
    cpvClass: null,
    procedureId: null,
    noticeNo: null,
    title: TEXT,
    sourceUrl: null,
    winnerCount: 0,
    lotCount: 1,
    offersReceived: null,
  };
  const lot: CaLotRow = {
    ...KEY,
    lotOrder: 1,
    lotNumber: TEXT,
    title: TEXT,
    cpvCode: null,
    estimatedValue: null,
    currency: null,
    isEuFunded: null,
    cancelledStatus: null,
  };
  const unused = (): never => {
    throw new Error('not expected in this test');
  };
  const reader: CaRecordsReader = {
    dataAsOf: () => Promise.resolve(ok('2026-11-24T12:00:00.000000Z')),
    namesReadable: () => true,
    releaseReadable: () => true,
    publishedFloor: () => null,
    awardDayOf: () => Promise.resolve(ok({ awardDay: record.awardDay })),
    recordsByKeys: () => Promise.resolve(ok([record])),
    winnersByKeys: () => Promise.resolve(ok([])),
    lotsOf: () => Promise.resolve(ok([lot])),
    descriptionsOf: () =>
      Promise.resolve(
        ok([
          { lotOrder: null, text: TEXT },
          { lotOrder: 1, text: 'Furnizare hartie' },
        ])
      ),
    buyerRegistryNames: () => Promise.resolve(ok(new Map())),
    buyerPortalNames: () => Promise.resolve(ok(new Map())),
    buyerCounts: unused,
    buyerKeys: unused,
    currentKeyOf: unused,
    currentKeysOf: unused,
    buyerProbe: unused,
    winnerGate: unused,
    winnerKeys: unused,
    keySetCounts: unused,
    keySetPage: unused,
  };

  it('hides a name in every text of the award when one of them gives it away', async () => {
    const answer = await getCaRecord(
      {
        repo: {
          enabled: true,
          snapshot: (read) =>
            read({
              ...reader,
              recordsByKeys: () =>
                Promise.resolve(ok([{ ...record, title: 'Proteza Ionescu Vilian' }])),
              lotsOf: () =>
                Promise.resolve(ok([{ ...lot, lotNumber: '1', title: 'VILIAN IONESCU' }])),
              descriptionsOf: () =>
                Promise.resolve(
                  ok([{ lotOrder: null, text: 'Proteza pentru pacientul Ionescu Vilian' }])
                ),
            }),
        },
      },
      'seap:ca:1001:1'
    );
    const detail = answer._unsafeUnwrap();
    expect(detail.record.title).toBe('Proteza [nume]');
    expect(detail.lots).toMatchObject([{ lotNumber: '1', title: '[nume]' }]);
    expect(detail.descriptions).toEqual([
      { lotOrder: null, text: 'Proteza pentru pacientul [nume]' },
    ]);
  });

  it('takes names from the title and the lots of an award, and hides them in all its texts', async () => {
    const detailOf = async (title: string, lotTitle: string) =>
      (
        await getCaRecord(
          {
            repo: {
              enabled: true,
              snapshot: (read) =>
                read({
                  ...reader,
                  recordsByKeys: () => Promise.resolve(ok([{ ...record, title }])),
                  lotsOf: () =>
                    Promise.resolve(
                      ok([{ ...lot, lotNumber: 'Popescu Hadasa 1', title: lotTitle }])
                    ),
                  descriptionsOf: () =>
                    Promise.resolve(ok([{ lotOrder: 1, text: 'Rame HADASA POPESCU' }])),
                }),
            },
          },
          'seap:ca:1001:1'
        )
      )._unsafeUnwrap();
    for (const [title, lotTitle] of [
      ['Ochelari pacienta Popescu Hadasa', 'Rame'],
      ['Rame', 'Ochelari pacienta Popescu Hadasa'],
    ] as const) {
      const detail = await detailOf(title, lotTitle);
      expect(JSON.stringify(detail)).not.toMatch(/popescu/iu);
      expect(detail.lots[0]?.lotNumber).toBe('[nume] 1');
      expect(detail.descriptions).toEqual([{ lotOrder: 1, text: 'Rame [nume]' }]);
    }
    // A title the free-text rule withholds stays withheld in the detail too.
    expect((await detailOf('Contact office@example.ro', 'Rame')).record.title).toBeNull();
  });

  it('refuses an award whose lots are not the counted ones', async () => {
    const withLots = (lots: number) =>
      getCaRecord(
        {
          repo: {
            enabled: true,
            snapshot: (read) =>
              read({
                ...reader,
                lotsOf: () => Promise.resolve(ok(Array.from({ length: lots }, () => lot))),
              }),
          },
        },
        'seap:ca:1001:1'
      );
    expect((await withLots(record.lotCount)).isOk()).toBe(true);
    for (const lots of [record.lotCount - 1, record.lotCount + 1])
      expect((await withLots(lots))._unsafeUnwrapErr().type).toBe('Database');
  });

  it('serves the title, the lots and the descriptions of an award masked', async () => {
    const answer = await getCaRecord(
      { repo: { enabled: true, snapshot: (read) => read(reader) } },
      'seap:ca:1001:1'
    );
    const detail = answer._unsafeUnwrap();
    expect(detail.record.title).toBe(SERVED);
    expect(detail.lots).toMatchObject([{ lotNumber: SERVED, title: SERVED }]);
    expect(detail.descriptions).toEqual([
      { lotOrder: null, text: SERVED },
      { lotOrder: 1, text: 'Furnizare hartie' },
    ]);
    expect(JSON.stringify(detail)).not.toContain(HIDDEN);
  });
});

describe('the older records', () => {
  it('serves the texts of contracts, procedures and purchase details masked', () => {
    type Contract = Parameters<typeof mapContract>[0];
    const contract = mapContract({
      title: TEXT,
      source_url: null,
      cpv_code: null,
      currency: null,
      display_title_candidates: { matchedAwards: [], procedure: null },
    } as unknown as Contract);
    expect(contract.title).toBe(SERVED);
    expect(contract.displayTitle?.text).toBe(SERVED);
    const procedure = mapProcedure({
      title: TEXT,
      cpv_code: null,
      currency: null,
      status: '',
    } as unknown as Parameters<typeof mapProcedure>[0]);
    expect(procedure.title).toBe(SERVED);

    type Detail = Parameters<typeof mapDaDetailBody>;
    const body = mapDaDetailBody(
      {
        privacy_class: 'public',
        description: TEXT,
        delivery_condition: TEXT,
        payment_condition: TEXT,
        contract_type_text: TEXT,
        eu_fund_text: TEXT,
        ca_rejection_reason: TEXT,
        supplier_rejection_reason: TEXT,
        correction_reason: TEXT,
      } as unknown as Detail[0],
      [
        {
          catalog_item_code: TEXT,
          catalog_item_name: TEXT,
          catalog_item_description: TEXT,
          item_measure_unit: TEXT,
          cpv_text: TEXT,
        },
      ] as unknown as Detail[1]
    );
    const texts = JSON.stringify(body);
    expect(texts).not.toContain(HIDDEN);
    // Eight texts of the purchase and five of its line.
    expect(texts.split(SERVED)).toHaveLength(14);
  });

  it('serves a purchase, a change of a contract and a borrowed title masked', () => {
    const purchase = mapDirectAcquisition({
      title: TEXT,
      source_system: 'seap_da',
      cpv_code: null,
      currency: null,
      status: '',
    } as unknown as Parameters<typeof mapDirectAcquisition>[0]);
    expect(purchase.title).toBe(SERVED);
    const change = mapModification({
      modification_type: TEXT,
      link_method: '',
    } as unknown as Parameters<typeof mapModification>[0]);
    expect(change.modificationType).toBe(SERVED);
    const borrowed = mapContract({
      title: null,
      source_url: null,
      cpv_code: null,
      currency: null,
      display_title_candidates: {
        matchedAwards: [{ title: TEXT, sourceUrl: null }],
        procedure: null,
      },
    } as unknown as Parameters<typeof mapContract>[0]);
    expect(borrowed.title).toBeNull();
    expect(borrowed.displayTitle).toMatchObject({ text: SERVED, source: 'matched_award' });
  });

  it('quotes no fragment of a title that is served masked', () => {
    const rows = [
      { contract_id: '1', title: TEXT },
      { contract_id: '2', title: 'Furnizare hartie' },
    ];
    const titles = publicTitlesOf(rows, 'contract_id');
    expect([...titles.keys()]).toEqual(['2']);
    expect(
      withPublicTitleHighlights(
        [
          { id: '1', title: `\u27E6${HIDDEN}\u27E7` },
          { id: '2', title: 'Furnizare \u27E6hartie\u27E7' },
        ],
        titles
      )
    ).toEqual([{ id: '2', title: 'Furnizare \u27E6hartie\u27E7' }]);
  });
});
