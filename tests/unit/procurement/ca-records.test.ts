import {
  DummyDriver,
  Kysely,
  PostgresAdapter,
  PostgresIntrospector,
  PostgresQueryCompiler,
} from 'kysely';
import { describe, expect, it } from 'vitest';

import { validateCaWindow, windowIn } from '@/modules/procurement/core/ca-records-usecases.js';
import {
  CA_FLOOR_DAY,
  foreignCountryOf,
  isBeforeFloor,
  parseCaRecordId,
  servedFloor,
  toCaBuyer,
  toCaRecord,
  toCaWinner,
  type CaRecordRow,
  type CaWinnerRow,
} from '@/modules/procurement/core/ca-records.js';
import {
  buyerCountsSql,
  buyerKeysSql,
  recordRowsSql,
  winnerRowsSql,
} from '@/modules/procurement/shell/repo/ca-records-repo.js';

import type { ProdDatabase } from '@/modules/shared/index.js';

const KEY = { sourceName: 'seap', matchId: 'ca:1001:1' };
const PLACE = { countyCode: null, siruta: null, region: null };

const winner = (
  patch: Partial<Omit<CaWinnerRow, 'naming'>> & { naming?: CaWinnerRow['naming'] | null }
): CaWinnerRow => {
  const { naming, ...rest } = patch;
  const base = { ...KEY, winnerOrder: 1, fiscalCode: '14399840', supplierDisclosed: true, ...rest };
  if (naming === null) return base;
  return { ...base, naming: naming ?? { kind: 'company', name: 'ALFA SRL', source: 'view' } };
};

const row = (patch: Partial<CaRecordRow> = {}): CaRecordRow => ({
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
  buyerCode: '4267117',
  buyerCountyCode: 'CJ',
  buyerSiruta: '54975',
  buyerRegion: null,
  buyerPerson: false,
  buyerNameMasked: null,
  cpvCode: '45000000-7',
  cpvDivision: '45',
  cpvGroup: '450',
  cpvClass: '4500',
  procedureId: 'P1',
  noticeNo: 'CAN1',
  title: 'Lucrari',
  sourceUrl: 'https://example/1',
  winnerCount: 1,
  lotCount: 0,
  offersReceived: null,
  ...patch,
});

describe('contract-award winners', () => {
  it('shows a gate code with its naming', () => {
    expect(toCaWinner(winner({}))).toEqual({
      order: 1,
      displayKind: 'company',
      fiscalCode: '14399840',
      name: 'ALFA SRL',
      disclosed: true,
    });
  });

  it('shows a code outside D6 by its registry name only when the view names it', () => {
    // Owner, 25 Nov: a registry-named company seen only in awards shows as gate suppliers do.
    expect(toCaWinner(winner({ supplierDisclosed: false }))).toEqual({
      order: 1,
      displayKind: 'company',
      fiscalCode: '14399840',
      name: 'ALFA SRL',
      disclosed: false,
    });
    expect(
      toCaWinner(
        winner({
          supplierDisclosed: false,
          naming: { kind: 'code_only', name: null, source: 'view' },
        })
      )
    ).toMatchObject({ displayKind: 'code_only', name: null, disclosed: false });
    expect(
      toCaWinner(
        winner({
          supplierDisclosed: false,
          naming: { kind: 'person_masked', name: 'Io** Po****', source: 'view' },
        })
      )
    ).toMatchObject({ displayKind: 'person_masked', name: 'Io** Po****', fiscalCode: '14399840' });
  });

  it('withholds a code the names view hides, has no row for, or was not read through', () => {
    for (const naming of [
      { kind: 'hidden', name: null, source: 'view' },
      { kind: 'code_only', name: null, source: 'none' },
      { kind: 'company', name: 'ALFA SRL' },
      null,
    ] as const) {
      const served = toCaWinner(winner({ naming }));
      expect(served).toMatchObject({ displayKind: 'withheld', fiscalCode: null, name: null });
    }
    expect(toCaWinner(winner({ supplierDisclosed: null }))).toMatchObject({
      displayKind: 'withheld',
      fiscalCode: null,
    });
  });

  it('screens a name for personal codes', () => {
    expect(
      toCaWinner(winner({ naming: { kind: 'company', name: 'X 1234567890123', source: 'view' } }))
        .name
    ).toBeNull();
    expect(
      toCaWinner(winner({ naming: { kind: 'company', name: 'X 123 4567 8901', source: 'view' } }))
        .name
    ).toBeNull();
  });

  it('serves a winner with no usable code as unidentified', () => {
    expect(toCaWinner(winner({ fiscalCode: null, naming: null }))).toMatchObject({
      displayKind: 'unidentified',
      fiscalCode: null,
    });
  });
});

/** A buyer record with no name from any side. */
const NO_NAME = {
  code: '4267117',
  person: false,
  maskedName: null,
  registryName: null,
  portalName: null,
} as const;

describe('contract-award buyers', () => {
  it('names an authority by its registry name and a person only by its masked name', () => {
    expect(
      toCaBuyer({ ...NO_NAME, person: false, registryName: 'PRIMARIA X' }, PLACE)
    ).toMatchObject({ displayKind: 'authority', name: 'PRIMARIA X', nameSource: 'registry' });
    expect(
      toCaBuyer(
        { ...NO_NAME, person: true, maskedName: 'Po****u', registryName: 'POPESCU PFA' },
        PLACE
      )
    ).toMatchObject({ displayKind: 'person_masked', name: 'Po****u', nameSource: null });
    expect(
      toCaBuyer({ ...NO_NAME, person: null, maskedName: 'x', registryName: 'POPESCU' }, PLACE)
    ).toMatchObject({ displayKind: 'unknown', name: null, nameSource: null });
  });

  it('names an authority no registry names as the portal writes it', () => {
    const portalName = 'ASOCIATIA DE DEZVOLTARE X';
    // No registry name, or the code again: the portal's name, marked as such.
    for (const registryName of [null, ' ', '4267117'])
      expect(
        toCaBuyer({ ...NO_NAME, person: false, registryName, portalName }, PLACE)
      ).toMatchObject({ displayKind: 'authority', name: portalName, nameSource: 'portal' });
    // A registry name wins.
    expect(
      toCaBuyer({ ...NO_NAME, person: false, registryName: 'PRIMARIA X', portalName }, PLACE)
    ).toMatchObject({ name: 'PRIMARIA X', nameSource: 'registry' });
    // Without a portal name the answer is the one before: what the registry gives.
    expect(toCaBuyer({ ...NO_NAME, person: false, registryName: '4267117' }, PLACE)).toEqual(
      toCaBuyer({ ...NO_NAME, person: false, registryName: '4267117', portalName: ' ' }, PLACE)
    );
    expect(toCaBuyer({ ...NO_NAME, person: false }, PLACE)).toMatchObject({
      name: null,
      nameSource: null,
    });
  });

  it('never takes the portal’s name for a person, an unknown buyer or a name with a long number', () => {
    const portalName = 'ASOCIATIA DE DEZVOLTARE X';
    expect(
      toCaBuyer({ ...NO_NAME, person: true, maskedName: 'Po****u', portalName }, PLACE)
    ).toMatchObject({ displayKind: 'person_masked', name: 'Po****u', nameSource: null });
    expect(toCaBuyer({ ...NO_NAME, person: null, portalName }, PLACE)).toMatchObject({
      displayKind: 'unknown',
      name: null,
      nameSource: null,
    });
    expect(
      toCaBuyer({ ...NO_NAME, person: false, portalName: 'CABINET X 1234567890123' }, PLACE)
    ).toMatchObject({ displayKind: 'authority', name: null, nameSource: null });
  });

  it('decides a record’s buyer by the row’s own person flag', () => {
    const record = toCaRecord(
      row({ buyerPerson: true, buyerNameMasked: 'Po****u' }),
      {
        code: '4267117',
        person: false,
        maskedName: null,
        registryName: 'POPESCU PFA',
        portalName: 'POPESCU PFA',
      },
      [winner({})]
    )._unsafeUnwrap();
    expect(record.buyer).toMatchObject({ displayKind: 'person_masked', name: 'Po****u' });
  });
});

describe('contract-award records', () => {
  it('refuses a row that breaks the serving contract', () => {
    const cases: Partial<CaRecordRow>[] = [
      { valueKind: 'modification_change' },
      { status: 'superseded' },
      { status: 'identity_review', additive: true },
      { status: 'amount_review', additive: true },
      { amountLei: '1.234' },
      { awardDay: '24-01-02' },
      { flags: ['secret'] },
      { winnerCount: 2 },
    ];
    for (const patch of cases)
      expect(toCaRecord(row(patch), null, [winner({})]).isErr(), JSON.stringify(patch)).toBe(true);
  });

  it('serves a record under amount review with its published amount, not additive, with the reason', () => {
    const record = toCaRecord(
      row({ status: 'amount_review', additive: false, flags: ['amount_against_estimate'] }),
      null,
      [winner({})]
    )._unsafeUnwrap();
    expect(record).toMatchObject({
      status: 'amount_review',
      additive: false,
      flags: ['amount_against_estimate'],
      amountLei: row({}).amountLei,
    });
    expect(
      toCaRecord(
        row({ status: 'amount_review', additive: false, flags: ['repeated_ceiling'] }),
        null,
        [winner({})]
      ).isOk()
    ).toBe(true);
  });

  it.each([
    ['ordinary', 1, 1, null],
    ['ordinary', 3, 3, null],
    ['framework_agreement', 4, 4, null],
    ['framework_agreement', null, null, null],
    ['call_off', 4, 4, 'often_framework_number'],
    ['call_off', null, null, null],
    [null, 2, 2, null],
    // Not a number of offers an award can have: not known.
    ['call_off', 0, null, null],
    ['ordinary', -1, null, null],
  ] as const)(
    'serves the offers of a contract of kind %s with %s received as published',
    (contractKind, received, served, note) => {
      const record = toCaRecord(row({ contractKind, offersReceived: received }), null, [
        winner({}),
      ]);
      expect(record._unsafeUnwrap()).toMatchObject({
        offersReceived: served,
        offersReceivedNote: note,
      });
    }
  );

  it('withholds a title the free-text rule hits', () => {
    expect(
      toCaRecord(row({ title: 'Contact ion@example.ro' }), null, [winner({})])._unsafeUnwrap().title
    ).toBeNull();
  });
});

describe('record ids and windows', () => {
  it('parses only the record id shape', () => {
    expect(parseCaRecordId('seap:ca:1001:7')).toEqual({
      sourceName: 'seap',
      matchId: 'ca:1001:7',
      publicationId: '1001',
      contractId: '7',
    });
    for (const id of [
      'seap:1001:7',
      'seap:ca:1001',
      'seap:ca:1:2:3',
      'Seap:ca:1:2',
      "seap:ca:1' --:2",
    ])
      expect(parseCaRecordId(id)).toBeNull();
  });

  it('checks the asked days before any read, and raises the window to the floor in the snapshot', () => {
    const asked = validateCaWindow(undefined, undefined)._unsafeUnwrap();
    expect(asked).toEqual({ from: null, to: null });
    expect(windowIn(asked, CA_FLOOR_DAY)).toEqual({ from: CA_FLOOR_DAY, to: null });
    const early = validateCaWindow('2019-01-01', '2022-12-31')._unsafeUnwrap();
    expect(windowIn(early, CA_FLOOR_DAY)).toEqual({ from: CA_FLOOR_DAY, to: '2022-12-31' });
    // A release whose floor is earlier serves the asked start as it is.
    expect(windowIn(early, '2018-01-01')).toEqual({ from: '2019-01-01', to: '2022-12-31' });
    expect(windowIn({ from: null, to: null }, '2018-01-01').from).toBe('2018-01-01');
    // A start on the floor stays on it.
    expect(windowIn({ from: '2018-01-01', to: null }, '2018-01-01').from).toBe('2018-01-01');
    expect(validateCaWindow('2023-02-30', null).isErr()).toBe(true);
    expect(validateCaWindow('2024-01-02', '2024-01-01').isErr()).toBe(true);
    // An end before the floor is not refused: the window is empty.
    expect(validateCaWindow(null, '2019-12-31').isOk()).toBe(true);
  });

  it('serves the published floor, and 2021-01-01 when none was read or it is not a day', () => {
    expect(CA_FLOOR_DAY).toBe('2021-01-01');
    expect(servedFloor('2018-01-01')).toBe('2018-01-01');
    expect(servedFloor('2022-03-01')).toBe('2022-03-01');
    for (const value of [null, '', '2018-02-30', '0000-01-01', '2018-1-1', '2018-01-01T00:00:00Z'])
      expect(servedFloor(value), String(value)).toBe(CA_FLOOR_DAY);
  });

  it('refuses by id only a day before the floor it is given', () => {
    expect(isBeforeFloor('2019-06-01', CA_FLOOR_DAY)).toBe(true);
    expect(isBeforeFloor('2019-06-01', '2018-01-01')).toBe(false);
    expect(isBeforeFloor('2018-01-01', '2018-01-01')).toBe(false);
    expect(isBeforeFloor('2017-12-31', '2018-01-01')).toBe(true);
    expect(isBeforeFloor(null, '2018-01-01')).toBe(false);
  });
});

describe('identifiers a record may not serve', () => {
  it('serves no buyer whose code lacks an organization code’s shape', () => {
    const record = toCaRecord(row({ buyerCode: '1960101123456' }), null, [
      winner({}),
    ])._unsafeUnwrap();
    expect(record.buyer).toBeNull();
    expect(JSON.stringify(record)).not.toContain('1960101123456');
  });

  it('serves a notice number and a procedure id only in the portal’s formats', () => {
    const served = toCaRecord(row({ noticeNo: 'CAN1234567', procedureId: '123456789' }), null, [
      winner({}),
    ])._unsafeUnwrap();
    expect([served.noticeNo, served.procedureId]).toEqual(['CAN1234567', '123456789']);
    // A digits-only notice number is a portal format too.
    expect(
      toCaRecord(row({ noticeNo: '1234567' }), null, [winner({})])._unsafeUnwrap().noticeNo
    ).toBe('1234567');
    for (const [noticeNo, procedureId] of [
      ['ION POPESCU', '196.01.01.12345'],
      ['can1234567', ''],
      ['12345678901', '1234567890A'],
      ['CAN 1234567', '1960101 123456'],
      ['CAN12345678901', '12345678901'],
    ] as const) {
      const record = toCaRecord(row({ noticeNo, procedureId }), null, [winner({})])._unsafeUnwrap();
      expect([record.noticeNo, record.procedureId]).toEqual([null, null]);
    }
  });

  it('withholds a notice number or procedure id with a personal-code run', () => {
    const record = toCaRecord(
      row({ noticeNo: 'CAN 1960101123456', procedureId: '19601011234567' }),
      null,
      [winner({})]
    )._unsafeUnwrap();
    expect(record.noticeNo).toBeNull();
    expect(record.procedureId).toBeNull();
  });

  it('serves a winner code without an organization code’s shape as unidentified', () => {
    expect(toCaWinner(winner({ fiscalCode: '1960101123456' }))).toMatchObject({
      displayKind: 'unidentified',
      fiscalCode: null,
      name: null,
    });
  });

  it('refuses a year PostgreSQL cannot hold', () => {
    expect(validateCaWindow(null, '0000-01-01').isErr()).toBe(true);
    // Any other early year is clamped to the floor.
    expect(windowIn(validateCaWindow('1899-12-31', null)._unsafeUnwrap(), CA_FLOOR_DAY).from).toBe(
      CA_FLOOR_DAY
    );
  });
});

describe('the keys and counts statements (reader rule 1)', () => {
  const db = new Kysely<ProdDatabase>({
    dialect: {
      createAdapter: () => new PostgresAdapter(),
      createDriver: () => new DummyDriver(),
      createIntrospector: (k) => new PostgresIntrospector(k),
      createQueryCompiler: () => new PostgresQueryCompiler(),
    },
  });
  const COMPUTED = [
    'winner_count',
    'lot_count',
    'offers_received',
    'flags',
    'buyer_person',
    'buyer_name_masked',
    'change_lei',
    'change_publication_day',
    'record_id',
  ];

  it('name no computed column, for every sort', () => {
    const statements = [
      ...(['awardDayDesc', 'awardDayAsc', 'amountDesc'] as const).map((sort) =>
        buyerKeysSql({
          buyerCode: '4267117',
          window: { from: '2021-01-01', to: '2024-12-31' },
          sort,
          offset: 0,
          limit: 20,
        })
      ),
      buyerCountsSql('4267117', { from: '2021-01-01', to: null }),
    ];
    for (const statement of statements) {
      const text = statement.compile(db).sql;
      for (const column of COMPUTED) expect(text).not.toMatch(new RegExp(`\\b${column}\\b`, 'u'));
      expect(text).not.toMatch(/\bin\s*\(\s*select/iu);
    }
  });

  it('name only plain columns (an allowlist)', () => {
    const PLAIN = new Set([
      'source_name',
      'match_id',
      'buyer_code',
      'award_day',
      'amount_lei',
      'status',
    ]);
    const statements = [
      ...(['awardDayDesc', 'awardDayAsc', 'amountDesc'] as const).map((sort) =>
        buyerKeysSql({
          buyerCode: '4267117',
          window: { from: '2021-01-01', to: null },
          sort,
          offset: 0,
          limit: 20,
        })
      ),
      buyerCountsSql('4267117', { from: '2021-01-01', to: '2024-12-31' }),
    ];
    for (const statement of statements) {
      const columns = [...statement.compile(db).sql.matchAll(/\br\.([a-z_]+)/gu)].map((m) => m[1]);
      expect(columns.length).toBeGreaterThan(0);
      for (const column of columns) expect(PLAIN.has(column ?? ''), column).toBe(true);
    }
  });

  it('reads the offers only when the catalog shows the column', () => {
    const off = recordRowsSql('seap', ['ca:1:1']).compile(db).sql;
    expect(off).toContain('null::integer as offers_received');
    expect(off).not.toContain('r.offers_received');
    const on = recordRowsSql('seap', ['ca:1:1'], true).compile(db).sql;
    expect(on).toContain('r.offers_received');
    expect(on).not.toContain('null::integer');
  });

  it('reads rows by source and match_id = any', () => {
    const text = recordRowsSql('seap', ['ca:1:1']).compile(db).sql;
    expect(text).toMatch(/r\.source_name = \$1 and r\.match_id = any\(\$2::text\[\]\)/u);
    expect(text).not.toMatch(/\*/u);
  });
});

describe('foreign contract-award winners (PROC-7MDE)', () => {
  const codeless = (foreignCountry: string | null, foreignName: string | null) =>
    winner({
      fiscalCode: null,
      supplierDisclosed: null,
      naming: null,
      foreignCountry,
      foreignName,
    });

  it('shows a code-less winner with a foreign country by its country and published name', () => {
    expect(toCaWinner(codeless('TR', ' Anadolu Insaat A.S. '))).toEqual({
      order: 1,
      displayKind: 'foreign',
      fiscalCode: null,
      name: 'Anadolu Insaat A.S.',
      disclosed: null,
      country: 'TR',
    });
    // An empty name, or one holding six or more digits (a tax or personal number written into it,
    // however separated: no foreign tax number in any field), is none; the country stays.
    for (const name of [
      null,
      '',
      '   ',
      'Jan Kowalski 12345678901',
      'X 1960101123456',
      'Jane Example UTR 1234567890',
      'Alpen Bau GmbH ATU 1234 5678',
      'Firma 123-456',
    ])
      expect(toCaWinner(codeless('PL', name))).toMatchObject({
        displayKind: 'foreign',
        name: null,
        country: 'PL',
      });
  });

  it('keeps a name with at most five digits', () => {
    for (const name of ['Firma 2000 GmbH', 'Bau 12345 Sp. z o.o.', 'Alpha 1 2 3 4 5'])
      expect(toCaWinner(codeless('DE', name)).name).toBe(name);
  });

  it('shows nothing without a foreign ISO country, whatever the name', () => {
    for (const country of [null, 'RO', 'tr', 'TUR', 'T1', ''])
      expect(toCaWinner(codeless(country, 'Anadolu Insaat A.S.'))).toEqual({
        order: 1,
        displayKind: 'unidentified',
        fiscalCode: null,
        name: null,
        disclosed: null,
      });
    expect([null, 'RO', 'ro', 'DE', 'GB'].map(foreignCountryOf)).toEqual([
      null,
      null,
      null,
      'DE',
      'GB',
    ]);
  });

  it('never turns a coded winner foreign, nor one with a code of the wrong shape', () => {
    // A code shown by the names view: served as before, the foreign columns ignored.
    expect(
      toCaWinner(winner({ foreignCountry: 'TR', foreignName: 'Anadolu Insaat A.S.' }))
    ).toEqual(toCaWinner(winner({})));
    expect(toCaWinner(winner({})).country).toBeUndefined();
    // A code that is not an organization's shape: unidentified, never foreign.
    expect(
      toCaWinner(
        winner({ fiscalCode: '0123', foreignCountry: 'TR', foreignName: 'Anadolu Insaat A.S.' })
      )
    ).toEqual({
      order: 1,
      displayKind: 'unidentified',
      fiscalCode: null,
      name: null,
      disclosed: null,
    });
  });

  it('reads the foreign columns only when the catalog shows them', () => {
    const db = new Kysely<ProdDatabase>({
      dialect: {
        createAdapter: () => new PostgresAdapter(),
        createDriver: () => new DummyDriver(),
        createIntrospector: (k) => new PostgresIntrospector(k),
        createQueryCompiler: () => new PostgresQueryCompiler(),
      },
    });
    const off = winnerRowsSql('seap', ['ca:1:1']).compile(db).sql;
    expect(off).toContain('null::text as foreign_country, null::text as foreign_name');
    expect(off).not.toContain('w.foreign_country');
    const on = winnerRowsSql('seap', ['ca:1:1'], true).compile(db).sql;
    expect(on).toContain('w.foreign_country, w.foreign_name');
  });
});

describe('the partners of a joint award', () => {
  it('passes the mark of the view on, and nothing where the view has none', () => {
    expect(toCaWinner(winner({ groupPartner: true })).groupPartner).toBe(true);
    expect(toCaWinner(winner({ groupPartner: false })).groupPartner).toBe(false);
    expect(toCaWinner(winner({ groupPartner: null }))).toEqual(toCaWinner(winner({})));
    expect(toCaWinner(winner({}))).not.toHaveProperty('groupPartner');
    // The mark changes nothing else, whatever the winner is shown as.
    for (const overrides of [{}, { fiscalCode: null }, { supplierDisclosed: false }]) {
      const { groupPartner, ...rest } = toCaWinner(winner({ ...overrides, groupPartner: true }));
      expect(groupPartner).toBe(true);
      expect(rest).toEqual(toCaWinner(winner(overrides)));
    }
  });

  it('reads the mark only when the catalog shows the column', () => {
    const db = new Kysely<ProdDatabase>({
      dialect: {
        createAdapter: () => new PostgresAdapter(),
        createDriver: () => new DummyDriver(),
        createIntrospector: (k) => new PostgresIntrospector(k),
        createQueryCompiler: () => new PostgresQueryCompiler(),
      },
    });
    const off = winnerRowsSql('seap', ['ca:1:1']).compile(db).sql;
    expect(off).toContain('null::boolean as group_partner');
    expect(off).not.toContain('w.group_partner');
    expect(winnerRowsSql('seap', ['ca:1:1'], false, true).compile(db).sql).toContain(
      'w.group_partner'
    );
  });
});
