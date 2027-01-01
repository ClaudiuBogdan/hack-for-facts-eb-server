/**
 * Direct acquisitions release 1 — the repository's compiled SQL over a
 * capturing driver: a disabled repo runs nothing; each request is ONE
 * read-only, repeatable-read transaction in which every statement runs; only
 * `procurement_v3` tables and served columns are named; parties come from
 * `da_parties_public` and join on (source_name, party_kind, portal_party_id);
 * D6 shapes the supplier filter and the supplier buckets; named suppliers'
 * names come from `party_public_names` by code; free text is read only from
 * the `*_shown` columns once present; driver faults map to typed errors.
 */
import { createHash } from 'node:crypto';
import { inspect } from 'node:util';

import { describe, expect, it } from 'vitest';

import { toSupplier } from '@/modules/procurement/core/da-release.js';
import { makeDaReleaseRepo } from '@/modules/procurement/shell/repo/da-release-repo.js';

import { makeCapturingDb, type CapturedQuery } from '../../fixtures/capturing-db.js';

import type {
  DaPurchaseListRecords,
  DaReleaseReader,
} from '@/modules/procurement/core/da-release-ports.js';
import type { ApiError } from '@/modules/shared/index.js';
import type { Result } from 'neverthrow';

const ID = 'a'.repeat(64);
/** The test supplier's names-view row: named, its code shown (PROC-DG0B clearance). */
const CLEARED_ROW = {
  code: '14399840',
  naming: 'named',
  display_name: 'FIRMA VIEW SRL',
  code_shown: true,
};
const PAGE = { page: 1, pageSize: 20 };

/** What a right lost since the opening answers: the words of the check at the end. */
const LOST = {
  type: 'ServiceUnavailable',
  message: 'direct-acquisition data was republished during this request; repeat the request',
  reason: 'not_readable',
};

/** The one look-up of a supplier filter: its party rows, with the pair's buyer, and its clearance. */
const isLookUp = (text: string): boolean => text.includes("'clearance'::text as kind");
type PartyRow = readonly [source: string, id: string];
const lookUp = (
  suppliers: readonly PartyRow[],
  shown: readonly (boolean | null)[] = [true],
  buyers: readonly PartyRow[] = []
) => {
  const row = (kind: string, source: string | null, id: string | null, shows: boolean | null) => ({
    kind,
    source_name: source,
    portal_party_id: id,
    code_shown: shows,
  });
  return [
    ...buyers.map(([source, id]) => row('buyer', source, id, null)),
    ...shown.map((shows) => row('clearance', null, null, shows)),
    ...suppliers.map(([source, id]) => row('supplier', source, id, null)),
  ];
};

const run = async (
  read: (reader: DaReleaseReader) => Promise<unknown>,
  probe: {
    supplier_disclosure: boolean;
    listed_now: boolean;
    superseded_at?: boolean;
    /** The *_shown text columns and their flags (title, item name, item unit). */
    shown?: boolean;
    descriptionReadable?: boolean;
    /** Naming step 2b: da_parties_public.supplier_disclosed exists (readable, or 'denied'). */
    disclosed?: boolean | 'denied';
    /** The all-time supplier totals table is readable and fresh. */
    allTime?: boolean;
    /** Naming step 2: this login may read supplier_names_public. */
    names?: boolean;
  } = {
    supplier_disclosure: true,
    listed_now: true,
    superseded_at: true,
    names: true,
  },
  respond?: (text: string) => readonly unknown[]
) => {
  const captured: CapturedQuery[] = [];
  const transactions: unknown[] = [];
  const db = makeCapturingDb(captured, {
    respond: (text) => {
      if (text.includes('as names_readable')) return [{ names_readable: probe.names === true }];
      // PROC-NPT7: the test supplier's public party row, read alone to resolve a supplier filter.
      if (respond === undefined && isLookUp(text)) return lookUp([['seap', '900']]);
      if (text.includes('as usable')) return [{ usable: probe.allTime === true }];
      if (text.includes('as fresh')) return [{ fresh: probe.allTime === true }];
      if (text.includes('as description_readable')) {
        return [{ description_readable: probe.descriptionReadable === true }];
      }
      if (text.includes('as pending_columns')) {
        const present: [string, string, boolean | undefined][] = [
          ['da_purchases', 'listed_now', probe.listed_now],
          ['da_items', 'superseded_at', probe.superseded_at],
          ['da_purchases', 'title_shown', probe.shown],
          ['da_purchases', 'title_public', probe.shown],
          ['da_items', 'item_name_shown', probe.shown],
          ['da_items', 'item_name_public', probe.shown],
          ['da_items', 'item_unit_shown', probe.shown],
          ['da_items', 'item_unit_public', probe.shown],
        ];
        return [
          {
            pending_columns: present
              .filter(([, , on]) => on === true)
              .map(([table, column]) => `${table}.${column}`),
            disclosed_column:
              probe.disclosed === true
                ? 'readable'
                : probe.disclosed === 'denied'
                  ? 'denied'
                  : 'absent',
            disclosure_readable: probe.supplier_disclosure,
            names_view: probe.names === true,
            first_day_readable: false,
          },
        ];
      }
      if (respond !== undefined) return respond(text);
      // PROC-DG0B: the names view clears the test supplier (a named row that shows its code).
      if (text.includes('supplier_names_public')) return probe.names === true ? [CLEARED_ROW] : [];
      if (text.includes('as total')) return [{ total: '0' }];
      if (text.includes('as counted_count'))
        return [
          {
            counted_value: null,
            counted_count: '0',
            symbolic_price_count: '0',
            purchase_count: '0',
          },
        ];
      return [];
    },
    onBeginTransaction: ({ isolationLevel, accessMode }) =>
      transactions.push(`${String(isolationLevel)} ${String(accessMode)}`),
  });
  const repo = makeDaReleaseRepo(db, true);
  const result = await repo.snapshot(async (reader) => {
    await read(reader);
    return (await reader.dataAsOf()).map(() => null);
  });
  return { captured, transactions, result, sql: captured.map((query) => query.sql).join('\n') };
};

const READS: [string, (reader: DaReleaseReader) => Promise<unknown>][] = [
  [
    'listPurchases',
    (r) =>
      r.listPurchases({
        sort: 'finalizationDesc',
        filter: {
          supplierFiscalCode: '14399840',
          buyerFiscalCode: '4305857',
          cpvDivision: '44',
          finalizationFrom: '2025-01-01',
          finalizationTo: '2025-12-31',
          outcomes: ['accepted'],
          counted: true,
          code: 'DA1',
          nativeId: '1',
        },
        ...PAGE,
      }),
  ],
  ['purchaseById', (r) => r.purchaseById(ID)],
  ['itemsOf', (r) => r.itemsOf(ID)],
  ['totals by supplier', (r) => r.totals({ filter: {}, groupBy: 'supplier', ...PAGE })],
  ['totals by buyer', (r) => r.totals({ filter: {}, groupBy: 'buyer', ...PAGE })],
  ['totals by month', (r) => r.totals({ filter: {}, groupBy: 'month', ...PAGE })],
];

const esc = (text: string): string => text.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&');

/** Columns the contract keeps unserved, and party contact data. */
const UNSERVED = [
  'estimate_reported',
  'list_estimate_reported',
  'vat_basis',
  'measure_state',
  'cond_',
  'list_key',
  'detail_key',
  'source_key',
  'raw_item_ref',
  'value_under_review',
  'value_review_state',
  'value_review_flag',
  'value_review_description',
  'estimated_price',
  'address',
  'phone',
  'email',
  'contact',
];

/** The condition of a read without a range of days that is served whole (`servedPurchase`). */
const SERVED =
  "(p.source_name <> 'elicitatie_istoric_api_pub' or p.finalization_day >= '2018-01-01'::date)";

describe('snapshot', () => {
  it('a disabled repo refuses without a query', async () => {
    const captured: CapturedQuery[] = [];
    const repo = makeDaReleaseRepo(makeCapturingDb(captured), false);
    const result = await repo.snapshot(() => Promise.reject(new Error('must not run')));
    expect(result._unsafeUnwrapErr().type).toBe('ServiceUnavailable');
    expect(captured).toHaveLength(0);
  });

  it.each(READS)(
    '%s runs inside one read-only repeatable-read transaction',
    async (_name, read) => {
      const { captured, transactions, result } = await run(read);
      expect(result.isOk()).toBe(true);
      expect(transactions).toEqual(['repeatable read read only']);
      expect(captured[0]?.sql).toMatch(
        /^\s*select set_config\('statement_timeout', '\d+', true\),/u
      );
    }
  );

  it.each(READS)('%s names only procurement_v3 tables and served columns', async (_name, read) => {
    const { sql } = await run(read);
    const tables = [...sql.matchAll(/(?:from|join)\s+"?([a-z_0-9]+)"?\."?([a-z_0-9]+)"?/gu)].map(
      (match) => `${match[1] ?? ''}.${match[2] ?? ''}`
    );
    expect(tables.length).toBeGreaterThan(0);
    for (const name of tables) expect(name.startsWith('procurement_v3.')).toBe(true);
    for (const column of UNSERVED) expect(sql).not.toContain(column);
    // Only the public views: never the party table or the classification table.
    expect(sql).not.toContain('"da_parties"');
    expect(sql).not.toContain('supplier_privacy');
  });
});

describe('the opening of a read', () => {
  const opened = (row: Record<string, unknown> | null) => {
    const captured: CapturedQuery[] = [];
    const db = makeCapturingDb(captured, {
      respond: (text) => {
        if (text.includes('as pending_columns')) return row === null ? [] : [row];
        if (text.includes('as as_of')) return [{ as_of: 'A', first_day: '2017-01-01' }];
        if (text.includes('as total')) return [{ total: '0' }];
        return [];
      },
    });
    return { captured, repo: makeDaReleaseRepo(db, true) };
  };
  const ALL_READABLE = {
    pending_columns: ['da_purchases.listed_now'],
    disclosed_column: 'readable',
    disclosure_readable: true,
    names_view: true,
    first_day_readable: true,
  };
  const list = { sort: 'finalizationDesc' as const, filter: {}, ...PAGE };

  it('is two statements, the catalogue and the publication, before the first purchase', async () => {
    const { captured, repo } = opened(ALL_READABLE);
    await repo.snapshot(
      async (reader) => {
        expect((await reader.dataAsOf())._unsafeUnwrap()).toBe('A');
        return reader.listPurchases(list);
      },
      { settle: true }
    );
    const texts = captured.map(({ sql }) => sql.replaceAll('"', ''));
    expect(texts[0]).toMatch(/set_config.*as names_view.*as first_day_readable/su);
    // It asks the catalogue only: a table that is missing or not readable cannot make it fail.
    expect(
      [...(texts[0] ?? '').matchAll(/(?:from|join) (\S+)/gu)].map((match) => match[1])
    ).toEqual(['pg_attribute', 'pg_class', 'pg_namespace', 'pg_attribute', 'pg_attribute']);
    expect(texts[1]).toMatch(/as as_of.*max\(da_day_from\).*from procurement_v3\.da_release/su);
    expect(texts[2]).toContain('from procurement_v3.da_purchases p');
    expect(texts[2]).toContain("'2017-01-01'::date");
    // The end of a settled read asks everything again.
    expect(texts.at(-1)).toMatch(/as privacy.*as disclosed_column.*as names_view/su);
  });

  it('reads the publication and the day only where the read needs them', async () => {
    const plain = opened({ ...ALL_READABLE, first_day_readable: false });
    await plain.repo.snapshot((reader) => reader.listPurchases(list));
    expect(plain.captured.some(({ sql }) => sql.includes('"da_release"'))).toBe(false);
    expect(plain.captured[1]?.sql).toContain("'2018-01-01'::date");
    // A read that is not settled needs no right on the publication's time to know the day.
    const dayOnly = opened(ALL_READABLE);
    await dayOnly.repo.snapshot((reader) => reader.listPurchases(list));
    expect(dayOnly.captured[1]?.sql).toContain('max(da_day_from)');
    expect(dayOnly.captured[1]?.sql).not.toContain('data_as_of');
  });

  it.each([
    ['no answer', null],
    ['nothing but nulls', Object.fromEntries(Object.keys(ALL_READABLE).map((key) => [key, null]))],
    ['an unknown state of the column', { ...ALL_READABLE, disclosed_column: 'x' }],
    [
      'a list of disclosed suppliers it may not read',
      { ...ALL_READABLE, disclosure_readable: null },
    ],
  ])('%s withholds every supplier', async (_label, row) => {
    const { captured, repo } = opened(row);
    const read = await repo.snapshot(async (reader) =>
      (await reader.listPurchases({ ...list, filter: { supplierFiscalCode: '14399840' } })).map(
        (page) => ({ page, listed: reader.supplierPrivacyTable() })
      )
    );
    expect(read._unsafeUnwrap()).toEqual({
      page: { rows: [], total: 0, capped: false },
      listed: false,
    });
    const pages = captured.filter(({ sql }) => sql.includes('"da_purchases" p'));
    expect(pages.some(({ sql }) => sql.includes('p.purchase_id'))).toBe(true);
    for (const { sql } of pages) expect(sql).toMatch(/where false\b/u);
  });

  it('that fails is an error of the service, never a read', async () => {
    const captured: CapturedQuery[] = [];
    const db = makeCapturingDb(captured, {
      respond: () => {
        throw Object.assign(new Error('denied'), { code: '42501' });
      },
    });
    const read = await makeDaReleaseRepo(db, true).snapshot((reader) => reader.listPurchases(list));
    expect(read._unsafeUnwrapErr().type).toBe('ServiceUnavailable');
    expect(captured).toHaveLength(1);
  });
});

describe('a supplier filter alone reads by resolved party ids (PROC-NPT7)', () => {
  it('binds the ids of every source the code has, or matches nothing with no party row', async () => {
    const multi = await run(
      (r) =>
        r.listPurchases({
          sort: 'finalizationDesc',
          filter: { supplierFiscalCode: '14399840' },
          ...PAGE,
        }),
      undefined,
      (text) => {
        if (isLookUp(text))
          return lookUp([
            ['seap', '900'],
            ['seap', '901'],
            ['archive', 'a-9'],
            ['archive', '900'],
          ]);
        if (text.includes('supplier_names_public')) return [CLEARED_ROW];
        if (text.includes('as total')) return [{ total: '0' }];
        return [];
      }
    );
    const ids = multi.captured.find((q) => q.sql.includes('"p"."supplier_party_id" = any('));
    expect(ids?.sql).toMatch(
      /\(\("p"\."source_name" = \$\d+ and "p"\."supplier_party_id" = any\(\$\d+::text\[\]\)\) or \("p"\."source_name" = \$\d+ and "p"\."supplier_party_id" = any\(\$\d+::text\[\]\)\)\)/u
    );
    expect(ids?.parameters).toEqual(
      expect.arrayContaining(['seap', ['900', '901'], 'archive', ['a-9', '900']])
    );
    // The page reads each id once, also one that the code has in both sources.
    const page = multi.captured.find((q) => q.sql.includes('as party(id)'));
    expect(page?.parameters[0]).toEqual(['900', '901', 'a-9']);
    const none = await run(
      (r) =>
        r.listPurchases({
          sort: 'finalizationDesc',
          filter: { supplierFiscalCode: '14399840' },
          ...PAGE,
        }),
      undefined,
      (text) => {
        if (isLookUp(text)) return lookUp([]);
        if (text.includes('as total')) return [{ total: '0' }];
        return [];
      }
    );
    const data = none.captured.filter((q) =>
      q.sql.includes('from "procurement_v3"."da_purchases" p')
    );
    expect(data.length).toBeGreaterThan(0);
    for (const q of data) expect(q.sql).toContain(`where ${SERVED} and false`);
  });

  it('looks up the pair and the clearance in one statement, for any code', async () => {
    for (const shown of [[true], [false], []]) {
      const { captured } = await run(
        (r) =>
          r.listPurchases({
            sort: 'finalizationDesc',
            filter: { buyerFiscalCode: '4305857', supplierFiscalCode: '14399840' },
            ...PAGE,
          }),
        undefined,
        (text) => {
          if (isLookUp(text)) return lookUp([['seap', '900']], shown, [['seap', '1']]);
          return text.includes('as total') ? [{ total: '0' }] : [];
        }
      );
      const texts = captured.map(({ sql }) => sql);
      const at = texts.findIndex(isLookUp);
      // The opening, then the look-up, then the purchases: nothing else is asked in between.
      expect(at).toBe(1);
      expect(texts[2]).toContain('da_purchases" p');
      expect(texts.filter((text) => text.includes('pp.party_kind'))).toHaveLength(1);
      expect(captured[at]?.parameters).toEqual([
        ...['buyer', 'buyer', '4305857'],
        ...['supplier', 'supplier', '14399840'],
        '14399840',
      ]);
    }
  });

  it('a right lost since the opening is one and the same answer for every code', async () => {
    const answers = [];
    for (const code of ['14399840', '2000002', '9999999'])
      for (const read of [
        (r: DaReleaseReader) =>
          r.listPurchases({
            sort: 'finalizationDesc',
            filter: { supplierFiscalCode: code },
            ...PAGE,
          }),
        (r: DaReleaseReader) =>
          r.totals({ filter: { supplierFiscalCode: code }, groupBy: null, ...PAGE }),
      ]) {
        let answer: unknown;
        await run(
          async (r) => {
            answer = (await read(r))._unsafeUnwrapErr();
          },
          undefined,
          (text) => {
            if (isLookUp(text))
              throw Object.assign(new Error(`permission denied for ${code}`), { code: '42501' });
            return [];
          }
        );
        answers.push(answer);
      }
    expect(answers).toHaveLength(6);
    for (const answer of answers) expect(answer).toEqual(LOST);
  });

  it('a look-up that fails otherwise keeps the state of the database, not its words', async () => {
    let answer: unknown;
    await run(
      async (r) => {
        answer = (
          await r.listPurchases({
            sort: 'finalizationDesc',
            filter: { supplierFiscalCode: '14399840' },
            ...PAGE,
          })
        )._unsafeUnwrapErr();
      },
      undefined,
      (text) => {
        if (isLookUp(text))
          throw Object.assign(new Error('invalid value "QVARZEL"'), { code: 'XX000' });
        return [];
      }
    );
    expect(answer).toMatchObject({ type: 'Database' });
    const told = inspect(answer, { depth: 9 });
    expect(told).toContain('XX000');
    expect(told).not.toContain('QVARZEL');
  });

  it('a right lost before the names are read is the same answer, and no question for withheld codes', async () => {
    const page = async (shown: boolean | null) => {
      let answer: Result<DaPurchaseListRecords, ApiError> | undefined;
      const { captured } = await run(
        async (r) => {
          answer = await r.listPurchases({
            sort: 'finalizationDesc',
            filter: { supplierFiscalCode: '14399840' },
            ...PAGE,
          });
        },
        undefined,
        (text) => {
          if (isLookUp(text)) return lookUp([['seap', '900']], shown === null ? [] : [shown]);
          if (text.includes('v.naming'))
            throw Object.assign(new Error('permission denied'), { code: '42501' });
          if (text.includes('as total')) return [{ total: '1' }];
          // Only a cleared code has rows: any other matches `false`.
          if (text.includes('p.purchase_id, p.native_id'))
            return /where false\b/u.test(text)
              ? []
              : [
                  {
                    purchase_id: ID,
                    s_portal_party_id: '900',
                    s_fiscal_code_clean: '14399840',
                    s_fiscal_code_status: 'valid',
                    s_supplier_public: true,
                  },
                ];
          return [];
        }
      );
      return { answer, texts: captured.map(({ sql }) => sql) };
    };
    const cleared = await page(true);
    expect(cleared.answer?._unsafeUnwrapErr()).toEqual(LOST);
    const [withheld, unknown] = [await page(false), await page(null)];
    expect(withheld.answer?._unsafeUnwrap()).toEqual(unknown.answer?._unsafeUnwrap());
    expect(withheld.answer?._unsafeUnwrap().rows).toEqual([]);
    expect(withheld.texts).toEqual(unknown.texts);
    expect(withheld.texts.some((text) => text.includes('v.naming'))).toBe(false);
  });

  it('answers supplier totals from the rollup by the same ids, and an uncleared code from nothing', async () => {
    const rollup = (names: boolean) =>
      run((r) => r.totals({ filter: { supplierFiscalCode: '14399840' }, groupBy: null, ...PAGE }), {
        supplier_disclosure: true,
        listed_now: true,
        superseded_at: true,
        names,
        allTime: true,
      });
    const cleared = await rollup(true);
    const overall = cleared.captured.find((q) =>
      q.sql.includes('da_rollup_supplier_party_month" r')
    );
    expect(overall?.sql).toContain('"r"."supplier_party_id" = any(');
    expect(overall?.parameters).toEqual(expect.arrayContaining(['seap', ['900']]));
    expect(cleared.sql).not.toContain('from "procurement_v3"."da_purchases" p');
    // The names view not readable: the code clears nothing, and the rollup reads nothing of it.
    const uncleared = await rollup(false);
    const closed = uncleared.captured.find((q) =>
      q.sql.includes('da_rollup_supplier_party_month" r')
    );
    expect(closed?.sql).toMatch(/r\.purchases > 0 and false/u);
    expect(uncleared.sql).not.toContain('"r"."supplier_party_id" = any(');
  });
});

describe('a buyer and a supplier: their purchases are gathered first', () => {
  const PAIR = { buyerFiscalCode: '4305857', supplierFiscalCode: '14399840' };
  const lists = async (
    filter: Parameters<DaReleaseReader['listPurchases']>[0]['filter'],
    sort: Parameters<DaReleaseReader['listPurchases']>[0]['sort']
  ) => {
    const { captured } = await run(
      (r) => r.listPurchases({ sort, filter, ...PAGE }),
      undefined,
      (text) => {
        if (isLookUp(text)) return lookUp([['seap', '900']], [true], [['seap', '900']]);
        if (text.includes('supplier_names_public')) return [CLEARED_ROW];
        if (text.includes('as total')) return [{ total: '0' }];
        return [];
      }
    );
    const texts = captured.map(({ sql }) => sql.replaceAll('"', '').replace(/\s+/gu, ' '));
    return {
      pages: texts.filter((text) => text.includes('p.purchase_id, p.native_id')),
      counts: texts.filter((text) => text.includes('as total')),
    };
  };

  it.each(['finalizationDesc', 'finalizationAsc', 'countedValueDesc'] as const)(
    '%s: by both ids alone behind the fence, then the days, the order and the page',
    async (sort) => {
      const { pages, counts } = await lists(
        { ...PAIR, finalizationTo: '2025-06-30', outcomes: ['accepted'] },
        sort
      );
      expect(pages.length).toBeGreaterThan(0);
      for (const page of pages) {
        const [, gathered = '', rest = ''] =
          /from \( select p\.purchase_id, [^*]*? from procurement_v3\.da_purchases p where (.*?) offset 0\) p (where .*)$/u.exec(
            page
          ) ?? [];
        expect(gathered).toContain('p.buyer_party_id = any(');
        expect(gathered).toContain('p.supplier_party_id = any(');
        expect(gathered).not.toMatch(/finalization_day|outcome|counted/u);
        expect(rest).toMatch(
          /p\.finalization_day <= .*p\.outcome = any.*order by .* limit .* offset /u
        );
      }
      // The total has no order and stops at its cap: one statement, as before.
      expect(counts).toHaveLength(1);
      expect(counts[0]).not.toContain('offset 0');
    }
  );

  it('one party alone, none, or one purchase by its code or number reads as before', async () => {
    for (const filter of [
      { ...PAIR, code: 'DA1' },
      { ...PAIR, nativeId: '1' },
      { buyerFiscalCode: PAIR.buyerFiscalCode },
      { supplierFiscalCode: PAIR.supplierFiscalCode },
      {},
    ]) {
      const { pages } = await lists(filter, 'finalizationDesc');
      expect(pages.length).toBeGreaterThan(0);
      for (const page of pages) expect(page).not.toMatch(/from \( select p\.purchase_id/u);
    }
  });
});

describe('joins and D6', () => {
  /** A fenced lateral probe of the public party view for one purchase's buyer or supplier. */
  const lateralProbe = (alias: string, kind: string, column: string) =>
    new RegExp(
      `left join lateral \\(\\s+select x\\.source_name, x\\.portal_party_id, x\\.name_as_written, x\\.fiscal_code_clean, x\\.fiscal_code_status\\s+from "procurement_v3"\\."da_parties_public" x\\s+where x\\.source_name = p\\.source_name and x\\.party_kind = '${kind}'\\s+and x\\.portal_party_id = p\\.${column}\\s+offset 0\\) "${alias}" on true`,
      'u'
    );

  it("probes each purchase's parties through fenced lateral subqueries on point reads", async () => {
    for (const read of [
      (r: DaReleaseReader) => r.purchaseById(ID),
      (r: DaReleaseReader) => r.listPurchases({ sort: 'finalizationDesc', filter: {}, ...PAGE }),
    ]) {
      const { sql } = await run(read);
      expect(sql).toMatch(lateralProbe('b', 'buyer', 'buyer_party_id'));
      expect(sql).toMatch(lateralProbe('s', 'supplier', 'supplier_party_id'));
      expect(sql).not.toMatch(/left join "procurement_v3"\."da_parties_public" [bs]\b/u);
    }
  });

  it('totals join only the party a group shows, and the overall line joins none', async () => {
    const plainJoin = (alias: string, kind: string) =>
      `left join "procurement_v3"."da_parties_public" ${alias}
    on ${alias}.source_name = p.source_name and ${alias}.party_kind = '${kind}'
   and ${alias}.portal_party_id = p.${kind}_party_id`;
    for (const groupBy of ['buyer', 'supplier', 'cpvDivision', 'month', 'year', null] as const) {
      // A buyer filter: the purchases answer it, never a supplier rollup.
      const { captured, sql } = await run((r) =>
        r.totals({ filter: { buyerFiscalCode: '4305857' }, groupBy, ...PAGE })
      );
      const over = captured.filter((q) => q.sql.includes('from "procurement_v3"."da_purchases" p'));
      const isGrouped = (q: CapturedQuery) => q.sql.includes('group by');
      const overall = over.filter((q) => !isGrouped(q));
      expect(overall, String(groupBy)).toHaveLength(1);
      expect(overall[0]?.sql, String(groupBy)).not.toContain('left join');
      const grouped = over.filter(isGrouped);
      // No group read: the page past the end counts the groups, so two statements group.
      expect(grouped, String(groupBy)).toHaveLength(groupBy === null ? 0 : 2);
      for (const { sql: text } of grouped)
        for (const [alias, kind] of [
          ['b', 'buyer'],
          ['s', 'supplier'],
        ] as const)
          expect(text.includes(plainJoin(alias, kind)), `${String(groupBy)}: ${kind}`).toBe(
            groupBy === kind
          );
      expect(sql, String(groupBy)).not.toContain('left join lateral');
    }
  });

  it('counts a list without a party join, supplier filter included', async () => {
    /** The capped count statement's inner select. */
    const count = (sql: string): string =>
      /select count\(\*\)::text as total from \(([\s\S]*?)\) as capped/u.exec(sql)?.[1] ?? '';
    const plain = await run((r) =>
      r.listPurchases({ sort: 'finalizationDesc', filter: { cpvDivision: '44' }, ...PAGE })
    );
    expect(count(plain.sql)).toContain('from "procurement_v3"."da_purchases" p');
    expect(count(plain.sql)).not.toContain('da_parties_public');
    const bySupplier = await run((r) =>
      r.listPurchases({
        sort: 'finalizationDesc',
        filter: { supplierFiscalCode: '14399840' },
        ...PAGE,
      })
    );
    // The supplier filter goes by its resolved party ids (PROC-NPT7): still no party row in the count.
    expect(count(bySupplier.sql)).toContain('"p"."supplier_party_id" = any(');
    expect(count(bySupplier.sql)).not.toContain('pp.party_kind');
    expect(count(bySupplier.sql)).not.toContain('left join');
  });

  it('a supplier filter only matches suppliers with a public party row', async () => {
    const { sql } = await run((r) =>
      r.listPurchases({
        sort: 'finalizationDesc',
        filter: { supplierFiscalCode: '14399840' },
        ...PAGE,
      })
    );
    expect(sql).toMatch(lateralProbe('s', 'supplier', 'supplier_party_id'));
    expect(sql).not.toContain(' sv ');
    // The public view holds a supplier row only when D6 names it: the party rows are read first, in
    // the same snapshot and with the same condition as the subquery was (PROC-NPT7), and the list
    // matches their ids, with no per-row probe of `s` in the filter.
    expect(sql).toMatch(
      /select \$\d+::text as kind, pp\.source_name, pp\.portal_party_id, null::boolean as code_shown\s+from "procurement_v3"\."da_parties_public" pp\s+where pp\.party_kind = \$\d+ and pp\.fiscal_code_status = 'valid'\s+and pp\.fiscal_code_clean = \$\d+/u
    );
    // The page: each id by itself, no deeper than the page, under the same condition on (source, id)
    // as the count of all of them.
    expect(sql).toMatch(
      /where p\.supplier_party_id = party\.id and \(p\.source_name <> [^\n]+ and \(\("p"\."source_name" = \$\d+ and "p"\."supplier_party_id" = any\(\$\d+::text\[\]\)\)\) and p\.finalization_day is not null\s+order by p\.finalization_day desc, p\.purchase_id desc\s+limit \$\d+\) p/u
    );
    expect(sql).toContain(`where ${SERVED} and (("p"."source_name" = $`);
    expect(sql).not.toContain('(p.source_name, p.supplier_party_id) in (select');
  });

  it("reads a withheld supplier as a party by the purchase's own id, never from a party row", async () => {
    const { sql } = await run((r) => r.purchaseById(ID));
    expect(sql).toContain('p.supplier_party_id as "s_portal_party_id"');
    expect(sql).toContain('b.portal_party_id as "b_portal_party_id"');
    expect(sql).not.toContain('"s"."portal_party_id" as');
  });

  it('withholds every supplier, and names no pending column, while supplier_disclosure is unreadable and before the columns exist', async () => {
    const { captured } = await run(
      async (r) => {
        await r.listPurchases({
          sort: 'finalizationDesc',
          filter: { supplierFiscalCode: '14399840' },
          ...PAGE,
        });
        await r.totals({ filter: {}, groupBy: 'supplier', ...PAGE });
      },
      { supplier_disclosure: false, listed_now: false }
    );
    // The catalog probes name the objects; no data statement may.
    const sql = captured
      .map((query) => query.sql)
      .filter((text) => !text.includes('from pg_attribute') && !text.includes('to_regclass'))
      .join('\n');
    expect(sql).not.toContain('supplier_privacy');
    expect(sql).not.toContain('supplier_disclosure');
    expect(sql).not.toMatch(/"?p"?\."?listed_now/u);
    // The supplier filter (nothing matches: the whole condition) and every named bucket are
    // constant false.
    expect(sql).toMatch(/where false and p\.finalization_day is not null\s+order by/u);
    expect(sql).not.toContain('pp.party_kind');
    expect(sql).toContain(`case when false then`);
  });

  it('buckets withheld suppliers together and selects their columns only when named', async () => {
    const { sql } = await run((r) => r.totals({ filter: {}, groupBy: 'supplier', ...PAGE }));
    expect(sql).toContain(`else 'withheld' end as g_bucket`);
    // "No supplier" is the purchase's own null id: a withheld supplier has no public row.
    expect(sql).toContain(`case when p.supplier_party_id is null then 'none'`);
    for (const column of ['portal_party_id', 'name_as_written', 'fiscal_code_clean'])
      expect(sql).toMatch(
        new RegExp(
          `case when \\(s\\.portal_party_id is not null[^)]*\\) then "s"\\."${column}" end`,
          'u'
        )
      );
  });

  it('a buyer filter matches valid codes only', async () => {
    const { sql } = await run((r) =>
      r.listPurchases({ sort: 'finalizationDesc', filter: { buyerFiscalCode: '4305857' }, ...PAGE })
    );
    // The buyer's purchases by party id (a valid code only), not by the joined party row.
    expect(sql).toMatch(
      /\(p\.source_name, p\.buyer_party_id\) in \(select pp\.source_name, pp\.portal_party_id from "procurement_v3"\."da_parties_public" pp\s+where pp\.party_kind = \$\d+ and pp\.fiscal_code_status = 'valid' and pp\.fiscal_code_clean = \$\d+\)/u
    );
  });

  it('sums counted values only', async () => {
    const { sql } = await run((r) => r.totals({ filter: {}, groupBy: null, ...PAGE }));
    expect(sql).toContain('sum(p.counted_value) filter (where p.counted)');
    expect(sql).not.toContain('sum(p.reported_value');
  });
});

describe('review fixes', () => {
  it('serves only current item lines once superseded_at exists, and computes line values in SQL', async () => {
    const present = await run((r) => r.itemsOf(ID));
    expect(present.sql).toContain('and i.superseded_at is null');
    expect(present.sql).toContain('(i.quantity * i.unit_price)::text as reported_line_value');
    const absent = await run((r) => r.itemsOf(ID), {
      supplier_disclosure: true,
      listed_now: true,
      superseded_at: false,
    });
    expect(absent.sql).not.toContain('superseded_at is null');
  });

  /** Raw free text the grant does not cover: never named in any statement. */
  const RAW_TEXT = [
    /"?p"?\."?title"?[ ,]/u,
    /"?p"?\."?description"?[ ,]/u,
    /"?i"?\."?name"?[ ,]/u,
    /"?i"?\."?unit"?[ ,]/u,
  ];

  it('never selects free text before its shown column and flag exist', async () => {
    const before = await run((r) => r.purchaseById(ID).then(() => r.itemsOf(ID)));
    expect(before.sql).toContain('null::text as "title"');
    expect(before.sql).toContain('null::text as "description", false as "description_public"');
    expect(before.sql).toContain('null::text as "name"');
    expect(before.sql).toContain('null::text as "unit"');
    for (const raw of RAW_TEXT) expect(before.sql).not.toMatch(raw);
    expect(before.sql).not.toMatch(/"(?:p|i)"\."[^"]+_shown"/u);
  });

  it('serves shown text per row and withholds descriptions without both column grants', async () => {
    const after = await run((r) => r.purchaseById(ID).then(() => r.itemsOf(ID)), {
      supplier_disclosure: true,
      listed_now: true,
      superseded_at: true,
      shown: true,
    });
    expect(after.sql).toContain(
      'case when "p"."title_public" is true then "p"."title_shown" end as "title"'
    );
    expect(after.sql).toContain(
      'case when "i"."item_name_public" is true then "i"."item_name_shown" end as "name"'
    );
    expect(after.sql).toContain(
      'case when "i"."item_unit_public" is true then "i"."item_unit_shown" end as "unit"'
    );
    expect(after.sql).toContain('null::text as "description", false as "description_public"');
    for (const raw of RAW_TEXT) expect(after.sql).not.toMatch(raw);
  });

  it('selects only the row-gated labelled description on the detail read', async () => {
    const probe = {
      supplier_disclosure: true,
      listed_now: true,
      superseded_at: true,
      shown: true,
      descriptionReadable: true,
    };
    const detail = await run((r) => r.purchaseById(ID), probe);
    expect(detail.sql).toContain(
      'case when "p"."description_public" is true then "p"."description_shown" end as "description"'
    );
    for (const raw of RAW_TEXT) expect(detail.sql).not.toMatch(raw);
    const list = await run(
      (r) => r.listPurchases({ sort: 'finalizationDesc', filter: {}, ...PAGE }),
      probe
    );
    expect(list.sql).not.toContain('as description_readable');
    expect(list.sql).toContain('null::text as "description", false as "description_public"');
    expect(list.sql).not.toContain('"p"."description_shown"');
  });

  it('formats timestamps with microseconds', async () => {
    const { sql } = await run((r) => r.purchaseById(ID));
    expect(sql).toContain(`'YYYY-MM-DD"T"HH24:MI:SS.US"Z"'`);
    expect(sql).not.toContain(`HH24:MI:SS"Z"`);
  });

  it('clamps the last page of a list to row 10000', async () => {
    const { captured } = await run((r) =>
      r.listPurchases({ sort: 'finalizationDesc', filter: {}, page: 334, pageSize: 30 })
    );
    const list = captured.find((query) => query.sql.includes('order by p.finalization_day'));
    // offset 9990, so at most 10 rows, in each phase: the rest phase never reads past the cap.
    expect(list?.parameters.slice(-2)).toEqual([10, 9990]);
    const rest = captured.find((query) =>
      query.sql.includes('not (p.finalization_day is not null)')
    );
    expect(rest?.parameters.slice(-2)[0]).toBe(10);
  });

  it.each([
    [
      'finalizationDesc',
      'p.finalization_day is not null',
      'p.finalization_day desc, p.purchase_id desc',
      'p.purchase_id desc',
    ],
    [
      'finalizationAsc',
      'p.finalization_day is not null',
      'p.finalization_day asc, p.purchase_id asc',
      'p.purchase_id asc',
    ],
    [
      'countedValueDesc',
      'p.counted and p.counted_value is not null',
      'p.counted_value desc, p.purchase_id desc',
      'p.purchase_id desc',
    ],
  ] as const)(
    'orders a list %s in two phases (keyed rows by an indexed order, then the rest by id)',
    async (sort, keyed, keyedOrder, restOrder) => {
      const { sql } = await run((r) => r.listPurchases({ sort, filter: {}, ...PAGE }));
      expect(sql).toMatch(
        new RegExp(
          `where ${esc(SERVED)} and ${esc(keyed)}\\s+order by ${esc(keyedOrder)}\\s+limit`,
          'u'
        )
      );
      expect(sql).toMatch(
        new RegExp(
          `where ${esc(SERVED)} and not \\(${esc(keyed)}\\)\\s+order by ${esc(restOrder)}\\s+limit`,
          'u'
        )
      );
      expect(sql).not.toContain('nulls last');
    }
  );

  it('leaves the condition out of a range of served days, and keeps it for any other', async () => {
    const queries = async (filter: Record<string, string>) =>
      (
        await run((r) => r.listPurchases({ sort: 'finalizationDesc', filter, ...PAGE }))
      ).captured.filter((q) => q.sql.includes('from "procurement_v3"."da_purchases" p'));
    const whole = await queries({ finalizationFrom: '2018-01-01' });
    expect(whole.length).toBeGreaterThan(1);
    for (const q of whole) expect(q.sql).not.toContain(SERVED);
    for (const filter of [{ finalizationFrom: '2017-12-31' }, { finalizationTo: '2018-12-31' }])
      for (const q of await queries(filter)) expect(q.sql).toContain(`where ${SERVED} and `);
  });

  it('carries the offset across the phases, counting the keyed rows only when a page read none', async () => {
    const counts: CapturedQuery[] = [];
    const { captured } = await run(
      (r) => r.listPurchases({ sort: 'finalizationDesc', filter: {}, page: 3, pageSize: 20 }),
      undefined,
      (text) =>
        text.includes('as n from')
          ? [{ n: '30' }]
          : text.includes('as total')
            ? [{ total: '50' }]
            : []
    );
    counts.push(...captured.filter((query) => query.sql.includes('as n from')));
    // Page 3 (offset 40) read no keyed row: 30 keyed rows exist (the count is capped at the
    // offset, all the carry needs), so the undated rows start at 40 - 30 = 10.
    expect(counts).toHaveLength(1);
    expect(counts[0]?.sql).toContain('p.finalization_day is not null limit');
    expect(counts[0]?.parameters.at(-1)).toBe(40);
    const rest = captured.filter((query) =>
      query.sql.includes('not (p.finalization_day is not null)')
    );
    expect(rest[0]?.parameters.slice(-2)).toEqual([20, 10]);
  });

  it('orders tied supplier buckets by their bucket label', async () => {
    const { sql } = await run((r) => r.totals({ filter: {}, groupBy: 'supplier', ...PAGE }));
    expect(sql).toContain('group_key asc nulls last, g_bucket asc nulls last');
  });
});

describe('results and faults', () => {
  it('reads groups and party columns from one grouped statement', async () => {
    let groups: unknown;
    await run(
      async (r) => {
        groups = (await r.totals({ filter: {}, groupBy: 'supplier', ...PAGE }))._unsafeUnwrap()
          .groups;
      },
      undefined,
      (text) =>
        text.includes('supplier_names_public')
          ? [CLEARED_ROW]
          : text.includes('group_count')
            ? [
                {
                  group_key: null,
                  g_bucket: 'withheld',
                  g_portal_party_id: null,
                  g_name_as_written: null,
                  g_fiscal_code_clean: null,
                  g_fiscal_code_status: null,
                  g_supplier_public: false,
                  counted_value: '10.00',
                  counted_count: '1',
                  symbolic_price_count: '0',
                  purchase_count: '2',
                  group_count: '2',
                },
                {
                  group_key: 'elicitatie_api_pub:900',
                  g_bucket: 'named',
                  g_portal_party_id: '900',
                  // The party view carries no supplier name; the names view's name replaces it.
                  g_name_as_written: null,
                  g_fiscal_code_clean: '14399840',
                  g_fiscal_code_status: 'valid',
                  g_supplier_public: true,
                  counted_value: '5.00',
                  counted_count: '1',
                  symbolic_price_count: '0',
                  purchase_count: '1',
                  group_count: '2',
                },
              ]
            : [
                {
                  counted_value: '15.00',
                  counted_count: '2',
                  symbolic_price_count: '0',
                  purchase_count: '3',
                },
              ]
    );
    expect(groups).toEqual([
      expect.objectContaining({ supplierBucket: 'withheld', party: null }),
      expect.objectContaining({
        supplierBucket: 'named',
        party: expect.objectContaining({ portalPartyId: '900', name: 'FIRMA VIEW SRL' }),
      }),
    ]);
  });

  it('names a named supplier by code from the names view, after the page, and only then', async () => {
    const supplierRow = (code: string | null, named: boolean) => ({
      purchase_id: ID,
      outcome: 'accepted',
      counted: true,
      value_corrected: false,
      symbolic_price: false,
      title_public: false,
      description_public: false,
      s_portal_party_id: '900',
      s_name_as_written: null,
      s_fiscal_code_clean: code,
      s_fiscal_code_status: code === null ? null : 'valid',
      s_supplier_public: named,
    });
    let served: unknown;
    const named = await run(
      async (r) => {
        served = (await r.listPurchases({ sort: 'finalizationDesc', filter: {}, ...PAGE }))
          ._unsafeUnwrap()
          .rows.map((row) => row.supplier?.name);
      },
      undefined,
      (text) =>
        text.includes('v.code_shown')
          ? [CLEARED_ROW]
          : text.includes('as total')
            ? [{ total: '1' }]
            : text.includes('order by p.finalization_day')
              ? [supplierRow('14399840', true)]
              : []
    );
    expect(named.result.isOk()).toBe(true);
    expect(served).toEqual(['FIRMA VIEW SRL']);
    const lookup = named.captured.find((query) => query.sql.includes('v.code_shown'));
    expect(lookup?.sql).toContain('where v.fiscal_code_clean = $1::text');
    expect(lookup?.parameters).toEqual(['14399840']);
    // Never the registry (PROC-DG0B: no fallback that could bypass code_shown).
    expect(named.sql).not.toContain('party_public_names');

    // A withheld supplier is never looked up.
    const withheld = await run(
      async (r) => {
        await r.listPurchases({ sort: 'finalizationDesc', filter: {}, ...PAGE });
      },
      undefined,
      (text) =>
        text.includes('as total')
          ? [{ total: '1' }]
          : text.includes('order by p.finalization_day')
            ? [supplierRow(null, false)]
            : []
    );
    expect(withheld.sql).not.toContain('supplier_names_public');
  });

  /** Fails the purchase read only; the transaction's own statements succeed. */
  const fault = (code: string) => (text: string) => {
    if (text.includes('p.purchase_id =')) throw Object.assign(new Error('driver'), { code });
    return [];
  };
  it.each([
    ['42P01', 'ServiceUnavailable'],
    ['3F000', 'ServiceUnavailable'],
    ['42501', 'ServiceUnavailable'],
    ['57014', 'Timeout'],
    ['XX000', 'Database'],
  ])('maps driver code %s to %s', async (code, type) => {
    let read: unknown;
    await run(
      async (r) => {
        read = (await r.purchaseById(ID))._unsafeUnwrapErr().type;
      },
      undefined,
      fault(code)
    );
    expect(read).toBe(type);
  });
});

describe('settled snapshots (the after-read rule)', () => {
  const P1 = '2026-11-18T03:10:00.000000Z';
  const P2 = '2026-11-19T03:10:00.000000Z';
  /** One read; `after` changes the world once the read is done (a publish, a revoked grant). */
  interface World {
    asOf: string;
    privacy: boolean;
    column?: string;
    /** PROC-DG0B: this login may read the names view. */
    names?: boolean;
    descriptionReadable?: boolean;
    description?: string | null;
  }
  const settledRead = async (world: World, after: (world: World) => void, settle: boolean) => {
    const db = makeCapturingDb([], {
      respond: (text, parameters) => {
        if (text.includes('as pending_columns'))
          return [
            {
              pending_columns: [],
              disclosed_column: world.column ?? 'absent',
              disclosure_readable: world.privacy,
              names_view: world.names ?? false,
              first_day_readable: false,
            },
          ];
        if (text.includes('as privacy')) {
          if (text.includes('sha256(') && world.descriptionReadable !== true) {
            throw Object.assign(new Error('description grant revoked'), { code: '42501' });
          }
          return [
            {
              as_of: world.asOf,
              privacy: world.privacy,
              disclosed_column: world.column ?? 'absent',
              names_view: world.names ?? false,
              description_current:
                world.description !== null &&
                parameters.includes(
                  createHash('sha256')
                    .update(world.description ?? 'Labelled purchase description')
                    .digest('hex')
                ),
            },
          ];
        }
        if (text.includes('as description_readable')) {
          return [{ description_readable: world.descriptionReadable ?? false }];
        }
        if (text.includes('where p.purchase_id =')) {
          return [
            {
              purchase_id: ID,
              description_public: true,
              description: world.description ?? 'Labelled purchase description',
              b_portal_party_id: null,
              s_portal_party_id: null,
            },
          ];
        }
        if (text.includes('as data_as_of')) return [{ data_as_of: world.asOf }];
        if (text.includes('as as_of')) return [{ as_of: world.asOf }];
        return [];
      },
    });
    return makeDaReleaseRepo(db, true).snapshot(
      async (reader) => {
        const asOf = await reader.dataAsOf();
        if (world.descriptionReadable === true) {
          expect((await reader.purchaseById(ID))._unsafeUnwrap()?.description).not.toBeNull();
        }
        after(world);
        return asOf;
      },
      { settle }
    );
  };
  /** The retryable answer: ServiceUnavailable (503 / SERVICE_UNAVAILABLE), "repeat the request". */
  const republished = (result: {
    isErr: () => boolean;
    _unsafeUnwrapErr: () => { type: string; message: string };
  }) =>
    result.isErr() &&
    result._unsafeUnwrapErr().type === 'ServiceUnavailable' &&
    result._unsafeUnwrapErr().message.includes('republished');
  /** The log reason of a refusal (never in a response). */
  const reasonOf = (result: { _unsafeUnwrapErr: () => object }) =>
    (result._unsafeUnwrapErr() as { reason?: string }).reason;

  it('refuses the whole detail response if its description grant is revoked during the read', async () => {
    const read = await settledRead(
      { asOf: P1, privacy: true, descriptionReadable: true },
      (world) => (world.descriptionReadable = false),
      true
    );
    expect(read._unsafeUnwrapErr()).toMatchObject({
      type: 'ServiceUnavailable',
      reason: 'not_readable',
    });
  });

  it.each([null, 'A revised, more redacted description'])(
    'refuses a change to the description under the same release: %s',
    async (description) => {
      const read = await settledRead(
        { asOf: P1, privacy: true, descriptionReadable: true },
        (world) => (world.description = description),
        true
      );
      expect(republished(read)).toBe(true);
    }
  );

  it('PROC-DG0B: refuses a read the names view grant was revoked during; answers if it stays', async () => {
    const revoked = await settledRead(
      { asOf: P1, privacy: true, names: true },
      (world) => {
        world.names = false;
      },
      true
    );
    expect(republished(revoked)).toBe(true);
    expect(reasonOf(revoked)).toBe('not_readable');
    const kept = await settledRead({ asOf: P1, privacy: true, names: true }, () => undefined, true);
    expect(kept._unsafeUnwrap()).toBe(P1);
    // Granted during the read: nothing was cleared under it, so the answer stands.
    const granted = await settledRead(
      { asOf: P1, privacy: true, names: false },
      (world) => {
        world.names = true;
      },
      true
    );
    expect(granted._unsafeUnwrap()).toBe(P1);
  });

  it('answers when nothing moved', async () => {
    const read = await settledRead({ asOf: P1, privacy: true }, () => undefined, true);
    expect(read._unsafeUnwrap()).toBe(P1);
  });

  it('refuses (retryable) a read a publish overtook', async () => {
    const read = await settledRead({ asOf: P1, privacy: true }, (w) => (w.asOf = P2), true);
    expect(republished(read)).toBe(true);
    expect(reasonOf(read)).toBe('republished');
  });

  it('refuses a read that could name suppliers once the grant is revoked', async () => {
    const read = await settledRead({ asOf: P1, privacy: true }, (w) => (w.privacy = false), true);
    expect(republished(read)).toBe(true);
    // The same answer, logged as a grant fault.
    expect(reasonOf(read)).toBe('not_readable');
  });

  it('refuses (retryable) a read the D6 column appeared, went or changed grant during', async () => {
    for (const [from, to, reason] of [
      ['absent', 'readable', 'republished'],
      ['readable', 'absent', 'republished'],
      ['readable', 'denied', 'not_readable'],
    ] as const) {
      const read = await settledRead(
        { asOf: P1, privacy: true, column: from },
        (w) => (w.column = to),
        true
      );
      expect(republished(read), `${from} → ${to}`).toBe(true);
      expect(reasonOf(read), `${from} → ${to}`).toBe(reason);
    }
  });

  it('answers a read whose D6 column stayed readable', async () => {
    const read = await settledRead(
      { asOf: P1, privacy: true, column: 'readable' },
      () => undefined,
      true
    );
    expect(read._unsafeUnwrap()).toBe(P1);
  });

  it('answers a read made with supplier_disclosure unreadable (everyone withheld)', async () => {
    const read = await settledRead({ asOf: P1, privacy: false }, () => undefined, true);
    expect(read._unsafeUnwrap()).toBe(P1);
  });

  it('does not settle an unsettled snapshot (the status)', async () => {
    const read = await settledRead({ asOf: P1, privacy: true }, (w) => (w.asOf = P2), false);
    expect(read._unsafeUnwrap()).toBe(P1);
  });
});

describe('naming step 2b: the explicit D6 column', () => {
  const ON = { supplier_disclosure: true, listed_now: true, superseded_at: true, names: true };

  it('without da_parties_public.supplier_disclosed, reads exactly as before', async () => {
    for (const [label, read] of READS) {
      const { captured } = await run(read, ON);
      // The data statements (the column probe itself names the column).
      const data = captured
        .map((q) => q.sql)
        .filter((text) => !text.includes('as disclosed_column'))
        .join('\n');
      expect(data, label).not.toContain('supplier_disclosed');
      expect(data, label).not.toContain('supplier_undisclosed');
    }
  });

  it('with it, every count, ranking and filter requires it; rows only show the rest', async () => {
    const both = { ...ON, disclosed: true };
    const list = await run(
      (r) =>
        r.listPurchases({
          sort: 'finalizationDesc',
          filter: { supplierFiscalCode: '14399840' },
          ...PAGE,
        }),
      both
    );
    // The supplier filter: only a disclosed code matches (an undisclosed one lists nothing).
    expect(list.sql).toContain('pp.party_kind = $');
    // The party rows a supplier filter resolves to need the column too (PROC-NPT7: read first).
    expect(list.sql).toMatch(
      /pp\.source_name, pp\.portal_party_id, null::boolean[\s\S]*and pp\.supplier_disclosed is true/u
    );
    // The row: D6 needs the column, and a row that only shows its code is marked apart.
    expect(list.sql).toContain('and s.supplier_disclosed is true) as "s_supplier_public"');
    expect(list.sql).toContain('and s.supplier_disclosed is false) as "s_supplier_undisclosed"');
    expect(list.sql).toContain('x.supplier_disclosed');
    // Buyers are never classified, and never filtered by it.
    expect(list.sql).toContain('false as "b_supplier_undisclosed"');
    for (const groupBy of ['supplier', 'buyer', 'cpvDivision'] as const) {
      const totals = await run((r) => r.totals({ filter: {}, groupBy, ...PAGE }), both);
      expect(totals.sql).not.toContain('supplier_disclosed is false');
      if (groupBy === 'supplier') expect(totals.sql).toContain('s.supplier_disclosed is true');
    }
  });

  const row = (code: string, disclosed: boolean, undisclosed: boolean) => ({
    purchase_id: ID,
    outcome: 'accepted',
    counted: true,
    value_corrected: false,
    symbolic_price: false,
    title_public: false,
    description_public: false,
    s_portal_party_id: '900',
    s_name_as_written: null,
    s_fiscal_code_clean: code,
    s_fiscal_code_status: 'valid',
    s_supplier_public: disclosed,
    s_supplier_undisclosed: undisclosed,
  });

  const served = async (
    rows: readonly Record<string, unknown>[],
    view: readonly Record<string, unknown>[],
    names: boolean
  ) => {
    let out: unknown[] = [];
    const { captured } = await run(
      async (r) => {
        out = (await r.listPurchases({ sort: 'finalizationDesc', filter: {}, ...PAGE }))
          ._unsafeUnwrap()
          .rows.map((purchase) =>
            purchase.supplier === null ? null : toSupplier(purchase.supplier)
          );
      },
      { ...ON, disclosed: true, names },
      (text) =>
        text.includes('supplier_names_public')
          ? view
          : text.includes('as total')
            ? [{ total: String(rows.length) }]
            : text.includes('order by p.finalization_day')
              ? rows
              : []
    );
    return { out, captured };
  };

  it('serves an undisclosed code by its view naming: masked or code only, with the code', async () => {
    const { out, captured } = await served(
      [row('2000002', false, true), row('3000003', false, true), row('4000004', false, true)],
      [
        { code: '2000002', naming: 'masked', display_name: 'EXEMPLU M*** PFA', code_shown: true },
        { code: '3000003', naming: 'withheld', display_name: null, code_shown: true },
      ],
      true
    );
    expect(out).toEqual([
      {
        displayKind: 'person_masked',
        partyId: null,
        name: 'EXEMPLU M*** PFA',
        fiscalCode: '2000002',
      },
      { displayKind: 'code_only', partyId: null, name: null, fiscalCode: '3000003' },
      // No row in the view: withheld, never the code alone.
      { displayKind: 'natural_person', partyId: null, name: null, fiscalCode: null },
    ]);
    const lookup = captured.find((q) => q.sql.includes('supplier_names_public'));
    expect(lookup?.parameters).toEqual([['2000002', '3000003', '4000004']]);
  });

  it('withholds an undisclosed code without the names grant, or one the view hides', async () => {
    const withoutGrant = await served([row('2000002', false, true)], [], false);
    expect(withoutGrant.out).toEqual([
      { displayKind: 'natural_person', partyId: null, name: null, fiscalCode: null },
    ]);
    const hidden = await served(
      [row('2000002', false, true), row('3000003', false, true)],
      [
        { code: '2000002', naming: 'masked', display_name: 'EXEMPLU M*** PFA', code_shown: false },
        // A registry name outside the gate is never served: the code only.
        { code: '3000003', naming: 'named', display_name: 'FIRMA EXEMPLU SRL', code_shown: true },
      ],
      true
    );
    expect(hidden.out).toEqual([
      { displayKind: 'natural_person', partyId: null, name: null, fiscalCode: null },
      { displayKind: 'code_only', partyId: null, name: null, fiscalCode: '3000003' },
    ]);
  });

  describe('PROC-DG0B: a supplier code filters only when the names view clears it', () => {
    const filtered = (
      view: readonly Record<string, unknown>[],
      names: boolean
    ): Promise<{ sql: string }> =>
      run(
        (r) =>
          r.listPurchases({
            sort: 'finalizationDesc',
            filter: { supplierFiscalCode: '14399840', cpvDivision: '44' },
            ...PAGE,
          }),
        { ...ON, disclosed: true, names },
        (text) =>
          isLookUp(text)
            ? lookUp(
                [['seap', '900']],
                view.map((row) => row['code_shown'] as boolean | null)
              )
            : []
      );

    it.each([
      ['no view row (the refill has not named it yet)', [], true],
      ['a row that may not show its code', [{ ...CLEARED_ROW, code_shown: false }], true],
      ['a row with a null code_shown', [{ ...CLEARED_ROW, code_shown: null }], true],
      ['the view not readable (never the registry)', [CLEARED_ROW], false],
    ])('%s: nothing matches, as for a code D6 withholds', async (_label, view, names) => {
      const { sql } = await filtered(view, names);
      expect(sql).toMatch(/where false and p\.finalization_day is not null\s+order by/u);
      // PROC-NPT7 review: the look-up is one statement for any code, so one that errors or waits
      // cannot tell cleared codes from the others; without the view it runs for none.
      expect(sql.includes('pp.party_kind = $')).toBe(names);
      expect(sql).not.toContain('"p"."supplier_party_id" = any(');
      expect(sql).not.toContain('party_public_names');
    });

    it('a cleared code filters by its party ids, looked up in the same transaction', async () => {
      const { sql } = await filtered([CLEARED_ROW], true);
      expect(sql).toContain('pp.party_kind = $');
      expect(sql).toContain('"p"."supplier_party_id" = any(');
    });

    it('a disclosed row without a view row, or without the grant, is withheld', async () => {
      const noRow = await served([row('14399840', true, false)], [], true);
      const noGrant = await served([row('14399840', true, false)], [CLEARED_ROW], false);
      const cleared = await served([row('14399840', true, false)], [CLEARED_ROW], true);
      const withheld = {
        displayKind: 'natural_person',
        partyId: null,
        name: null,
        fiscalCode: null,
      };
      expect(noRow.out).toEqual([withheld]);
      expect(noGrant.out).toEqual([withheld]);
      expect(noGrant.captured.some((q) => q.sql.includes('party_public_names'))).toBe(false);
      expect(cleared.out).toEqual([
        { displayKind: 'company', partyId: '900', name: 'FIRMA VIEW SRL', fiscalCode: '14399840' },
      ]);
    });
  });

  it('withholds every supplier when the column exists but cannot be read', async () => {
    const { captured } = await run(
      (r) =>
        r.listPurchases({
          sort: 'finalizationDesc',
          filter: { supplierFiscalCode: '14399840' },
          ...PAGE,
        }),
      { ...ON, disclosed: 'denied' }
    );
    const data = captured
      .map((q) => q.sql)
      .filter((text) => !text.includes('as disclosed_column'))
      .join('\n');
    // D6 unreadable: no supplier is named, no filter matches, the column is never read.
    expect(data).toContain('false as "s_supplier_public"');
    expect(data).not.toContain('supplier_disclosed');
    expect(data).not.toContain('pp.party_kind');
  });

  it('refuses an all-time group the table calls disclosed but the gate column does not', async () => {
    let answer: Awaited<ReturnType<DaReleaseReader['totals']>> | undefined;
    const totals = await run(
      async (r) => {
        answer = await r.totals({ filter: {}, groupBy: 'supplier', ...PAGE });
      },
      { ...ON, disclosed: true, allTime: true },
      (text) =>
        text.includes('page as (')
          ? [
              {
                group_key: 'seap:900',
                g_bucket: 'named',
                g_portal_party_id: null,
                g_name_as_written: null,
                g_fiscal_code_clean: null,
                g_fiscal_code_status: null,
                g_supplier_public: true,
                counted_value: '5.00',
                counted_count: '1',
                symbolic_price_count: '0',
                purchase_count: '1',
                group_count: '1',
              },
            ]
          : text.includes('as counted_count')
            ? [
                {
                  counted_value: '5.00',
                  counted_count: '1',
                  symbolic_price_count: '0',
                  purchase_count: '1',
                },
              ]
            : []
    );
    expect(totals.sql).toContain('da_rollup_supplier_party');
    expect(totals.sql).toContain('and x.supplier_disclosed is true');
    expect(answer?.isErr()).toBe(true);
    expect(JSON.stringify(answer)).not.toContain('900');
  });
});
