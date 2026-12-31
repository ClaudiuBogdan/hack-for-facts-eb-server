/**
 * PROC-DNZ3: direct-acquisition party names of a natural-person form are served masked by every
 * reader of the DA release repository and by the DA records page, one forms read per answer, and
 * the answer is the error when the forms cannot be read.
 */
import { err, ok, type Result } from 'neverthrow';
import { describe, expect, it } from 'vitest';

import {
  maskedDaReleaseRepo,
  servedDaRecordRows,
} from '@/modules/procurement/core/da-served-names.js';
import { makeDaReleaseRepo } from '@/modules/procurement/shell/repo/da-release-repo.js';
import {
  maskPersonName,
  serviceUnavailable,
  type ApiError,
  type NaturalPersonFormRepo,
} from '@/modules/shared/index.js';

import { makeCapturingDb } from '../../fixtures/capturing-db.js';
import { BUYER, COMPANY, PURCHASES } from '../../fixtures/procurement/da-release.js';

import type {
  DaReleaseReader,
  DaReleaseRepo,
} from '@/modules/procurement/core/da-release-ports.js';
import type {
  DaPartyRecord,
  DaPurchaseRecord,
  DaTotalsGroupRecord,
} from '@/modules/procurement/core/da-release.js';
import type { AnalysisRecordRow } from '@/modules/procurement/core/ports.js';

/** A forms read that names `persons` and counts the codes it was asked for. */
const formsOf = (
  persons: readonly string[]
): NaturalPersonFormRepo & { readonly asked: string[][] } => {
  const asked: string[][] = [];
  return {
    asked,
    naturalPersonCodes: (cuis) => {
      const codes = [...cuis].filter((code): code is string => typeof code === 'string');
      asked.push(codes);
      return Promise.resolve(ok(new Set(codes.filter((code) => persons.includes(code)))));
    },
  };
};

const unreadableForms: NaturalPersonFormRepo = {
  naturalPersonCodes: () => Promise.resolve(err(serviceUnavailable('forms unreadable'))),
};

const PERSON_BUYER: DaPartyRecord = { ...BUYER, name: 'POPESCU IOANA II' };
const NAMED_SUPPLIER: DaPartyRecord = {
  ...COMPANY,
  naming: { kind: 'company', name: 'IONESCU VASILE PFA', source: 'view' },
};
const BASE = PURCHASES[0]!;
const ROW: DaPurchaseRecord = { ...BASE, buyer: PERSON_BUYER, supplier: NAMED_SUPPLIER };
const GROUP: DaTotalsGroupRecord = {
  key: PERSON_BUYER.portalPartyId,
  supplierBucket: null,
  party: PERSON_BUYER,
  countedValue: '10.00',
  countedCount: '1',
  symbolicPriceCount: '0',
  purchaseCount: '1',
};

/** A repository whose one reader answers these records and remembers the snapshot options. */
const repoOf = (
  rows: readonly DaPurchaseRecord[],
  groups: readonly DaTotalsGroupRecord[] = [GROUP]
): DaReleaseRepo & { readonly options: unknown[] } => {
  const options: unknown[] = [];
  const reader: DaReleaseReader = {
    dataAsOf: () => Promise.resolve(ok('2026-12-01T00:00:00.000000Z')),
    supplierPrivacyTable: () => true,
    listPurchases: () => Promise.resolve(ok({ rows, total: rows.length, capped: false })),
    purchaseById: (id) => Promise.resolve(ok(rows.find((row) => row.purchaseId === id) ?? null)),
    itemsOf: () => Promise.resolve(ok([])),
    totals: () =>
      Promise.resolve(
        ok({
          overall: {
            countedValue: null,
            countedCount: '0',
            symbolicPriceCount: '0',
            purchaseCount: '0',
          },
          groups,
          groupCount: groups.length,
        })
      ),
  };
  return {
    options,
    enabled: true,
    snapshot: async (read, option) => {
      options.push(option);
      const first = await read(reader);
      return first.isErr() || option?.serve === undefined ? first : option.serve(first.value);
    },
  };
};

const QUERY = { filter: {}, sort: 'finalizationDesc' as const, page: 1, pageSize: 20 };
const TOTALS = { filter: {}, groupBy: 'buyer' as const, page: 1, pageSize: 20 };

const value = <T>(result: Result<T, ApiError>): T => result._unsafeUnwrap();

describe('maskedDaReleaseRepo', () => {
  it('masks a natural-person buyer and a named supplier on list, detail and totals', async () => {
    const forms = formsOf([PERSON_BUYER.fiscalCode ?? '', COMPANY.fiscalCode ?? '']);
    const repo = maskedDaReleaseRepo(repoOf([ROW]), forms);
    const list = value(await repo.snapshot((reader) => reader.listPurchases(QUERY)));
    const detail = value(await repo.snapshot((reader) => reader.purchaseById(ROW.purchaseId)));
    const totals = value(await repo.snapshot((reader) => reader.totals(TOTALS)));
    const buyer = maskPersonName(PERSON_BUYER.name);
    expect(buyer).toBe('PO****U IO**A II');
    expect(list.rows[0]?.buyer?.name).toBe(buyer);
    expect(detail?.buyer?.name).toBe(buyer);
    expect(totals.groups[0]?.party?.name).toBe(buyer);
    // The supplier's naming (the name served for a disclosed supplier) and its stored name alike.
    expect(list.rows[0]?.supplier?.naming).toEqual({
      kind: 'company',
      name: maskPersonName('IONESCU VASILE PFA'),
      source: 'view',
    });
    expect(list.rows[0]?.supplier?.name).toBe(maskPersonName(COMPANY.name));
    // Everything but the names is as read.
    expect({ ...list.rows[0], buyer: null, supplier: null }).toEqual({
      ...ROW,
      buyer: null,
      supplier: null,
    });
    expect(list.total).toBe(1);
    // One forms read per answer.
    expect(forms.asked).toHaveLength(3);
  });

  it('serves a party that is not a natural-person form as read', async () => {
    const forms = formsOf([]);
    const repo = maskedDaReleaseRepo(repoOf([ROW]), forms);
    const list = value(await repo.snapshot((reader) => reader.listPurchases(QUERY)));
    expect(list.rows[0]?.buyer).toEqual(PERSON_BUYER);
    expect(list.rows[0]?.supplier).toEqual(NAMED_SUPPLIER);
  });

  it('looks a code up as read and normalized, so a prefixed or spaced code is matched', async () => {
    const prefixed: DaPurchaseRecord = {
      ...ROW,
      buyer: { ...PERSON_BUYER, fiscalCode: `RO ${PERSON_BUYER.fiscalCode ?? ''}` },
      supplier: null,
    };
    const forms = formsOf([PERSON_BUYER.fiscalCode ?? '']);
    const repo = maskedDaReleaseRepo(repoOf([prefixed]), forms);
    const list = value(await repo.snapshot((reader) => reader.listPurchases(QUERY)));
    expect(list.rows[0]?.buyer?.name).toBe(maskPersonName(PERSON_BUYER.name));
    expect(forms.asked[0]).toEqual([
      `RO ${PERSON_BUYER.fiscalCode ?? ''}`,
      PERSON_BUYER.fiscalCode,
    ]);
  });

  it('fails closed: unreadable forms make list, detail and totals the error', async () => {
    const repo = maskedDaReleaseRepo(repoOf([ROW]), unreadableForms);
    expect((await repo.snapshot((reader) => reader.listPurchases(QUERY))).isErr()).toBe(true);
    expect((await repo.snapshot((reader) => reader.purchaseById(ROW.purchaseId))).isErr()).toBe(
      true
    );
    expect((await repo.snapshot((reader) => reader.totals(TOTALS))).isErr()).toBe(true);
  });

  it('reads no forms for an answer without a party code, a missing purchase or the items', async () => {
    const noCodes: DaPurchaseRecord = {
      ...ROW,
      buyer: { ...PERSON_BUYER, fiscalCode: null },
      supplier: null,
    };
    const repo = maskedDaReleaseRepo(repoOf([noCodes], []), unreadableForms);
    // Nothing to look up: the unreadable forms are never asked, so every read answers.
    expect(value(await repo.snapshot((reader) => reader.listPurchases(QUERY))).rows).toEqual([
      noCodes,
    ]);
    expect(value(await repo.snapshot((reader) => reader.purchaseById('absent')))).toBeNull();
    expect(value(await repo.snapshot((reader) => reader.itemsOf(ROW.purchaseId)))).toEqual([]);
    expect(value(await repo.snapshot((reader) => reader.totals(TOTALS))).groups).toEqual([]);
  });

  it('asks no verdict for a party that carries no name (a withheld supplier)', async () => {
    const withheld: DaPurchaseRecord = {
      ...ROW,
      buyer: null,
      supplier: {
        ...COMPANY,
        name: null,
        naming: { kind: 'code_only', name: null, source: 'view' },
      },
    };
    const repo = maskedDaReleaseRepo(repoOf([withheld], []), unreadableForms);
    expect(value(await repo.snapshot((reader) => reader.listPurchases(QUERY))).rows).toEqual([
      withheld,
    ]);
  });

  it('passes the snapshot options and the enabled flag through', async () => {
    const inner = repoOf([ROW]);
    const repo = maskedDaReleaseRepo(inner, formsOf([]));
    await repo.snapshot((reader) => reader.dataAsOf(), { settle: true });
    expect(inner.options).toEqual([{ settle: true, serve: expect.any(Function) as unknown }]);
    expect(repo.enabled).toBe(true);
  });
});

describe('the mask and the snapshot', () => {
  const PERSON = PERSON_BUYER.fiscalCode ?? '';
  /** The purchases' repository over a driver, and what happened in which order. */
  const over = (asOfAtTheEnd = 'A') => {
    const events: string[] = [];
    const db = makeCapturingDb([], {
      onBeginTransaction: () => events.push('begin'),
      onReleaseConnection: () => events.push('released'),
      respond: (text) => {
        if (text.includes('as privacy')) {
          events.push('check');
          return [
            {
              as_of: asOfAtTheEnd,
              privacy: true,
              disclosed_column: 'absent',
              names_view: true,
              description_current: true,
            },
          ];
        }
        if (text.includes('as pending_columns'))
          return [
            {
              pending_columns: [],
              disclosed_column: 'absent',
              disclosure_readable: true,
              names_view: true,
              first_day_readable: false,
            },
          ];
        if (text.includes('as as_of')) return [{ as_of: 'A', first_day: null }];
        if (text.includes('p.purchase_id, p.native_id')) {
          events.push('list');
          return [
            {
              purchase_id: ROW.purchaseId,
              b_portal_party_id: 'b',
              b_fiscal_code_clean: PERSON,
              b_fiscal_code_status: 'valid',
              b_name_as_written: PERSON_BUYER.name,
              s_portal_party_id: null,
            },
          ];
        }
        if (text.includes('as total')) return [{ total: '1' }];
        return [];
      },
    });
    const forms: NaturalPersonFormRepo = {
      naturalPersonCodes: () => {
        events.push('forms');
        return Promise.resolve(ok(new Set([PERSON])));
      },
    };
    return { events, repo: maskedDaReleaseRepo(makeDaReleaseRepo(db, true), forms) };
  };

  it('asks the forms once the connection is free, and before the check at the end', async () => {
    const { events, repo } = over();
    const list = value(
      await repo.snapshot((reader) => reader.listPurchases(QUERY), { settle: true })
    );
    expect(list.rows[0]?.buyer?.name).toBe(maskPersonName(PERSON_BUYER.name));
    // The check at the end is a statement of its own, on a connection of its own.
    expect(events.filter((event) => event !== 'list')).toEqual([
      'begin',
      'released',
      'forms',
      'check',
      'released',
    ]);
  });

  it('refuses an answer whose publication moved while the forms were read', async () => {
    const { events, repo } = over('B');
    const read = await repo.snapshot((reader) => reader.listPurchases(QUERY), { settle: true });
    expect(read._unsafeUnwrapErr().type).toBe('ServiceUnavailable');
    expect(events.slice(-3)).toEqual(['forms', 'check', 'released']);
  });

  it('gives the caller each read again in its order, the names masked, and reads nothing twice', async () => {
    let lists = 0;
    const inner = repoOf([ROW]);
    const counted: DaReleaseRepo = {
      enabled: true,
      snapshot: (read, options) =>
        inner.snapshot(
          (reader) =>
            read({
              ...reader,
              listPurchases: (query) => {
                lists += 1;
                return Promise.resolve(
                  ok({ rows: query.page === 1 ? [ROW] : [], total: query.page, capped: false })
                );
              },
            }),
          options
        ),
    };
    const seen: (string | null | undefined)[] = [];
    const totals = value(
      await maskedDaReleaseRepo(counted, formsOf([PERSON])).snapshot(async (reader) => {
        const first = value(await reader.listPurchases(QUERY));
        const second = value(await reader.listPurchases({ ...QUERY, page: 2 }));
        seen.push(first.rows[0]?.buyer?.name);
        return ok([first.total, second.total, reader.supplierPrivacyTable()]);
      })
    );
    expect(totals).toEqual([1, 2, true]);
    expect(lists).toBe(2);
    expect(seen).toEqual([PERSON_BUYER.name, maskPersonName(PERSON_BUYER.name)]);
  });

  it('refuses a read that asks something else once it sees the masked names', async () => {
    const repo = maskedDaReleaseRepo(repoOf([ROW]), formsOf([PERSON]));
    const read = await repo.snapshot(async (reader) => {
      const { rows } = value(await reader.listPurchases(QUERY));
      const page = rows[0]?.buyer?.name === PERSON_BUYER.name ? 1 : 2;
      return reader.listPurchases({ ...QUERY, page });
    });
    expect(read._unsafeUnwrapErr().message).toContain('differs from its first run');
  });

  it("runs the caller's own last step after the mask, and keeps its refusal", async () => {
    const repo = maskedDaReleaseRepo(repoOf([ROW]), formsOf([PERSON]));
    const seen: unknown[] = [];
    const read = await repo.snapshot((reader) => reader.listPurchases(QUERY), {
      serve: (list) => {
        seen.push(list.rows[0]?.buyer?.name);
        return Promise.resolve(err(serviceUnavailable('refused')));
      },
    });
    expect(seen).toEqual([maskPersonName(PERSON_BUYER.name)]);
    expect(read._unsafeUnwrapErr().message).toBe('refused');
  });

  it('serves nothing when the repository does not run its last step', async () => {
    const inner = repoOf([ROW]);
    const forgetful: DaReleaseRepo = {
      enabled: true,
      snapshot: (read) => inner.snapshot(read),
    };
    const read = await maskedDaReleaseRepo(forgetful, formsOf([PERSON])).snapshot((reader) =>
      reader.listPurchases(QUERY)
    );
    expect(read.isErr()).toBe(true);
  });
});

describe('servedDaRecordRows', () => {
  const RECORD: AnalysisRecordRow = {
    id: 'p1',
    date: '2025-01-01',
    title: null,
    authorityCui: '4305857',
    authorityName: 'POPESCU IOANA II',
    supplierCui: '14399840',
    supplierName: 'IONESCU VASILE PFA',
    supplierDisplayKind: 'company',
    valueRon: '10.00',
    status: 'accepted',
    recordKind: null,
    cpvCode: null,
    cpvLabel: null,
  };
  const one = (row: AnalysisRecordRow, authorityCode: string | null = row.authorityCui) => [
    { row, authorityCode },
  ];

  it('masks the buyer and the supplier of a natural-person form, each by its own code', async () => {
    const read = value(await servedDaRecordRows(formsOf([RECORD.authorityCui ?? '']), one(RECORD)));
    expect(read[0]?.authorityName).toBe(maskPersonName(RECORD.authorityName));
    expect(read[0]?.supplierName).toBe(RECORD.supplierName);
    expect({ ...read[0], authorityName: null }).toEqual({ ...RECORD, authorityName: null });
    const both = value(
      await servedDaRecordRows(
        formsOf([RECORD.authorityCui ?? '', RECORD.supplierCui ?? '']),
        one(RECORD)
      )
    );
    expect(both[0]?.supplierName).toBe(maskPersonName(RECORD.supplierName));
  });

  it('looks a buyer up by its stored code when the page serves none (an invalid status)', async () => {
    const unserved = { ...RECORD, authorityCui: null };
    const read = value(await servedDaRecordRows(formsOf(['4305857']), one(unserved, '4305857')));
    expect(read[0]?.authorityName).toBe(maskPersonName(RECORD.authorityName));
    expect(read[0]?.authorityCui).toBeNull();
  });

  it('matches a zero-padded or prefixed stored code to the registry code', async () => {
    for (const stored of ['004305857', 'RO 004305857', ' 4305857 ']) {
      const read = value(
        await servedDaRecordRows(
          formsOf(['4305857']),
          one({ ...RECORD, authorityCui: null }, stored)
        )
      );
      expect(read[0]?.authorityName, stored).toBe(maskPersonName(RECORD.authorityName));
    }
  });

  it('never reads a personal-code-shaped code without its leading zeros', async () => {
    // 13 digits: not shortened into the 8-digit company code it would otherwise become.
    const read = value(
      await servedDaRecordRows(
        formsOf(['14399840']),
        one({ ...RECORD, authorityCui: null }, '0000014399840')
      )
    );
    expect(read[0]?.authorityName).toBe(RECORD.authorityName);
  });

  it('serves a name the mask leaves nothing of as null', async () => {
    const digits = { ...RECORD, authorityName: '123 456' };
    const read = value(await servedDaRecordRows(formsOf(['4305857']), one(digits)));
    expect(read[0]?.authorityName).toBeNull();
  });

  it('fails closed when the forms cannot be read', async () => {
    expect((await servedDaRecordRows(unreadableForms, one(RECORD))).isErr()).toBe(true);
  });

  it('asks no verdict for a page without names (an empty page, nameless parties)', async () => {
    expect(value(await servedDaRecordRows(unreadableForms, []))).toEqual([]);
    const nameless = { ...RECORD, authorityName: null, supplierName: null };
    expect(value(await servedDaRecordRows(unreadableForms, one(nameless)))).toEqual([nameless]);
  });
});
