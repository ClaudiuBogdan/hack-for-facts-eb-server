/**
 * Totals v2 reader: the WHERE carries every non-status filter, escaped, with
 * undated rows admitted under a date range; the aggregate rows map to exact
 * BigInt sums; tables are the build's own; labels are cached per build.
 */
import { err, ok } from 'neverthrow';
import { describe, expect, it } from 'vitest';

import {
  makeClickhouseMoneyRepo,
  moneyWhere,
} from '@/modules/procurement/shell/repo/clickhouse-money-repo.js';

import type { CaMoneyQuery } from '@/modules/procurement/core/ca-money-analysis.js';
import type { AggregateFilters } from '@/modules/procurement/core/money-totals.js';
import type { ClickhouseReader } from '@/modules/procurement/shell/repo/clickhouse-reader.js';
import type { ProdDatabase } from '@/modules/shared/index.js';
import type { Kysely } from 'kysely';

const query = (f: AggregateFilters): CaMoneyQuery => ({
  filters: f,
  valueKinds: ['awarded'],
  shapes: [
    { contractKind: 'ordinary', valueKind: 'awarded' },
    { contractKind: 'call_off', valueKind: 'awarded' },
  ],
  bounded: false,
  procedureType: null,
});

const filters = (over: Partial<AggregateFilters> = {}): AggregateFilters => ({
  procurementKinds: ['contract_award'],
  contractKinds: null,
  from: null,
  to: null,
  buyerCode: null,
  supplierCode: null,
  cpvPrefix: null,
  countyCode: null,
  siruta: null,
  vatBases: null,
  q: null,
  ...over,
});

describe('moneyWhere', () => {
  it('admits undated rows under a date range, and escapes every literal', () => {
    const where = moneyWhere(
      filters({ from: '2025-01-01', to: '2025-12-31', q: "drum 'DJ' \\x", buyerCode: '4305857' }),
      'ref-1',
      ['awarded'],
      '2021-01-01'
    );
    expect(where).toContain("procurement_kind IN ('contract_award')");
    expect(where).toContain("value_kind IN ('awarded')");
    expect(where).toContain(
      "(award_day IS NULL OR (award_day >= toDate('2025-01-01') AND award_day <= toDate('2025-12-31')))"
    );
    expect(where).toContain("has(supplier_refs, 'ref-1')");
    expect(where).toContain("buyer_code = '4305857'");
    expect(where).toContain(
      "positionCaseInsensitiveUTF8(ifNull(title_shown, ''), 'drum \\'DJ\\' \\\\x') > 0"
    );
  });

  it('leaves out every filter that was not asked (the contract-award floor is not a filter)', () => {
    expect(moneyWhere(filters(), null, ['awarded'], '2021-01-01')).toBe(
      "procurement_kind IN ('contract_award') AND value_kind IN ('awarded') AND (procurement_kind != 'contract_award' OR award_day IS NULL OR award_day >= toDate('2021-01-01'))"
    );
  });

  it('applies the contract-award floor to contract awards only, undated ones kept', () => {
    const floor =
      "(procurement_kind != 'contract_award' OR award_day IS NULL OR award_day >= toDate('2018-01-01'))";
    expect(moneyWhere(filters(), null, ['awarded'], '2018-01-01')).toContain(floor);
    // Mixed kinds: the floor holds for the contract awards, direct acquisitions pass as before.
    expect(
      moneyWhere(
        filters({ procurementKinds: ['contract_award', 'direct_acquisition'] }),
        null,
        ['awarded'],
        '2018-01-01'
      )
    ).toContain(floor);
    // Every value kind gets it, not only the awarded one.
    for (const kinds of [['framework_ceiling'], ['modification_change']] as const)
      expect(moneyWhere(filters(), null, kinds, '2018-01-01')).toContain(floor);
    // No contract awards asked: no floor clause at all.
    expect(
      moneyWhere(
        filters({ procurementKinds: ['direct_acquisition'] }),
        null,
        ['awarded'],
        '2018-01-01'
      )
    ).toBe("procurement_kind IN ('direct_acquisition') AND value_kind IN ('awarded')");
    // A range asked as well: both hold (an asked start after the floor wins, one before it does not).
    const both = moneyWhere(filters({ from: '2019-06-01' }), null, ['awarded'], '2018-01-01');
    expect(both).toContain(floor);
    expect(both).toContain("(award_day IS NULL OR (award_day >= toDate('2019-06-01')))");
  });
});

describe('makeClickhouseMoneyRepo', () => {
  const reader = (rows: Record<string, unknown>[]) => {
    const sqls: string[] = [];
    const r: ClickhouseReader = {
      query: (sql) => {
        sqls.push(sql);
        return Promise.resolve(ok(rows as never));
      },
    };
    return { r, sqls };
  };
  const db = {} as Kysely<ProdDatabase>;

  it('reads the build’s own tables and maps exact sums', async () => {
    const { r, sqls } = reader([
      {
        value_kind: 'awarded',
        status: 'awarded',
        additive: '1',
        dated: '0',
        has_amount: '1',
        joint_win: '0',
        vat_basis: 'unknown',
        currency: 'RON',
        unverified_head: '1',
        list_value: '0',
        withheld_supplier: '0',
        n: '3',
        sum_bani: '922337203685477580700',
        native_minor: '15',
      },
    ]);
    const repo = makeClickhouseMoneyRepo({ db, reader: r });
    const rows = (
      await repo.aggregate('17', filters(), null, ['awarded'], '2018-01-01')
    )._unsafeUnwrap();
    expect(sqls[0]).toContain('FROM money_facts_b17');
    expect(sqls[0]).toContain("award_day >= toDate('2018-01-01')");
    expect(rows[0]).toMatchObject({
      dated: false,
      inRange: false,
      unverifiedHead: true,
      count: 3n,
      sumBani: 922337203685477580700n,
    });
  });

  it('reads the contract grain with the totals’ own WHERE, by contract kind and month', async () => {
    const base = {
      value_kind: 'awarded',
      status: 'awarded',
      additive: '1',
      dated: '1',
      has_amount: '1',
      joint_win: '0',
      vat_basis: 'unknown',
      currency: 'RON',
      unverified_head: '0',
      list_value: '0',
      withheld_supplier: '0',
      n: '4',
      sum_bani: '1000',
      native_minor: '1000',
    };
    const { r, sqls } = reader([{ ...base, contract_kind: 'call_off', month: '2025-03' }]);
    const repo = makeClickhouseMoneyRepo({ db, reader: r });
    const f = filters({ procurementKinds: ['contract_award'], buyerCode: '4305857' });
    const q = query(f);
    const rows = (await repo.contractRows('17', q, 'r1', '2021-01-01'))._unsafeUnwrap();
    await repo.aggregate('17', f, 'r1', ['awarded'], '2021-01-01');
    expect(rows[0]).toMatchObject({ contractKind: 'call_off', month: '2025-03', count: 4n });
    const where = (text: string | undefined) => text?.split('WHERE')[1]?.split('GROUP BY')[0];
    expect(where(sqls[0])).toBe(where(sqls[1]));
    expect(sqls[0]).toContain('GROUP BY value_kind');
    expect(sqls[0]).toContain('contract_kind, month');

    // A contract kind outside the schema is never guessed into a figure.
    const odd = reader([{ ...base, contract_kind: 'mystery', month: null }]);
    const refused = await makeClickhouseMoneyRepo({ db, reader: odd.r }).contractRows(
      '17',
      q,
      null,
      '2021-01-01'
    );
    expect(refused._unsafeUnwrapErr().type).toBe('Database');

    // A procedure type scope adds only its own condition.
    const scoped = reader([]);
    await makeClickhouseMoneyRepo({ db, reader: scoped.r }).contractRows(
      '17',
      { ...q, procedureType: "Licitatie 'deschisa'" },
      null,
      '2021-01-01'
    );
    expect(scoped.sqls[0]).toContain("procedure_type = 'Licitatie \\'deschisa\\''");
  });

  it('reads a contract breakdown per key with the totals rule, exact shapes and the supplier map', async () => {
    const keyRow = {
      bucket_key: '14837428',
      key_class: 'public',
      n: '5',
      wv: '4',
      sb: '4000',
      un: '1',
      uwv: '1',
      usb: '100',
      jwv: '0',
      jsb: '0',
      min_month: '2025-01',
      max_month: '2025-06',
    };
    const { r, sqls } = reader([keyRow]);
    const repo = makeClickhouseMoneyRepo({ db, reader: r });
    const q = {
      ...query(filters({ procurementKinds: ['contract_award'], supplierCode: '14837428' })),
      bounded: true,
    };
    const rows = (
      await repo.contractBreakdown('17', q, 'r1', '2021-01-01', 'supplier')
    )._unsafeUnwrap();
    expect(rows[0]).toMatchObject({
      key: '14837428',
      keyClass: 'public',
      rows: 5n,
      sumBani: 4000n,
    });
    expect(sqls[0]).toContain('money_suppliers_b17');
    expect(sqls[0]).toContain("(contract_kind = 'ordinary' AND value_kind = 'awarded')");
    // A supplier scope leaves joint wins out of counted money; a window counts dated facts.
    expect(sqls[0]).toContain("NOT has(flags, 'joint_win')");
    expect(sqls[0]).toContain('toString(countIf(award_day IS NOT NULL)) AS n');
    const unserved = await repo.contractBreakdown('17', q, null, '2021-01-01', 'status');
    expect(unserved._unsafeUnwrapErr().type).toBe('Database');
    const odd = reader([{ ...keyRow, key_class: 'mystery' }]);
    const refused = await makeClickhouseMoneyRepo({ db, reader: odd.r }).contractBreakdown(
      '17',
      q,
      null,
      '2021-01-01',
      'authority'
    );
    expect(refused._unsafeUnwrapErr().type).toBe('Database');
  });

  it('pages contract records with exactly the figures’ WHERE and shapes, counted first (PROC-KB0Z)', async () => {
    const sqls: string[] = [];
    const answers: Record<string, unknown>[][] = [
      [{ n: '42' }],
      [
        {
          record_id: 'seap:ca:1:1',
          contract_kind: 'call_off',
          value_kind: 'awarded',
          status: 'identity_review',
          additive_flag: '0',
          award_day_text: '2025-03-10',
          amount_text: '922337203685477580700',
          joint_flag: '1',
          cpv_code: null,
        },
        {
          record_id: 'seap:ca:2:1',
          contract_kind: 'ordinary',
          value_kind: 'awarded',
          status: 'awarded',
          additive_flag: '1',
          award_day_text: null,
          amount_text: null,
          joint_flag: '0',
          cpv_code: '45000000-7',
        },
      ],
    ];
    const r: ClickhouseReader = {
      query: (text) => {
        sqls.push(text);
        return Promise.resolve(ok((answers[sqls.length - 1] ?? []) as never));
      },
    };
    const repo = makeClickhouseMoneyRepo({ db, reader: r });
    const q = { ...query(filters({ buyerCode: '4305857' })), bounded: true };
    const page = (
      await repo.contractRecords('17', q, null, '2021-01-01', {
        sort: 'date_desc',
        offset: 50,
        limit: 25,
      })
    )._unsafeUnwrap();
    expect(page.total).toBe(42);
    expect(page.facts).toEqual([
      {
        recordId: 'seap:ca:1:1',
        contractKind: 'call_off',
        valueKind: 'awarded',
        status: 'identity_review',
        additive: false,
        awardDay: '2025-03-10',
        amountBani: 922337203685477580700n,
        jointWin: true,
        cpvCode: null,
      },
      {
        recordId: 'seap:ca:2:1',
        contractKind: 'ordinary',
        valueKind: 'awarded',
        status: 'awarded',
        additive: true,
        awardDay: null,
        amountBani: null,
        jointWin: false,
        cpvCode: '45000000-7',
      },
    ]);
    // The count and the page read one WHERE: the figures' own, the exact shapes, dated in a window.
    const whereOf = (text: string | undefined) =>
      text?.split('WHERE')[1]?.split('ORDER BY')[0]?.trim();
    expect(whereOf(sqls[0])).toBe(whereOf(sqls[1]));
    await repo.contractRows('17', q, null, '2021-01-01');
    const figures = sqls[2]?.split('WHERE')[1]?.split('GROUP BY')[0]?.trim() ?? '';
    expect(whereOf(sqls[1])?.startsWith(figures)).toBe(true);
    expect(whereOf(sqls[1])).toContain(
      "((contract_kind = 'ordinary' AND value_kind = 'awarded') OR (contract_kind = 'call_off' AND value_kind = 'awarded'))"
    );
    expect(whereOf(sqls[1])?.endsWith('AND award_day IS NOT NULL')).toBe(true);
    expect(sqls[1]).toContain('FROM money_facts_b17');
    expect(sqls[1]).toContain('ORDER BY award_day DESC NULLS LAST, record_id ASC');
    expect(sqls[1]).toContain('LIMIT 25 OFFSET 50');
    // No computed column takes a fact column's name: ClickHouse resolves a SELECT alias before the
    // column in WHERE and ORDER BY (an alias award_day turned the floor into a text comparison).
    const factColumns = [
      'procurement_kind',
      'record_id',
      'contract_kind',
      'value_kind',
      'additive',
      'status',
      'amount_bani',
      'flags',
      'award_day',
      'buyer_code',
      'supplier_ref',
      'supplier_refs',
      'cpv_code',
      'procedure_type',
    ];
    const aliases = [...(sqls[1] ?? '').matchAll(/\bAS ([a-z_]+)/gu)].map((m) => m[1]);
    expect(aliases.length).toBeGreaterThan(0);
    expect(aliases.filter((alias) => factColumns.includes(alias ?? ''))).toEqual([]);
  });

  it('ends every order in the fact key, and applies a procedure type and every framework role', async () => {
    const sqls: string[] = [];
    const r: ClickhouseReader = {
      query: (text) => {
        sqls.push(text);
        return Promise.resolve(ok((sqls.length % 2 === 1 ? [{ n: '0' }] : []) as never));
      },
    };
    const repo = makeClickhouseMoneyRepo({ db, reader: r });
    const all: CaMoneyQuery = {
      ...query(filters()),
      valueKinds: ['awarded', 'framework_ceiling'],
      shapes: [
        { contractKind: 'ordinary', valueKind: 'awarded' },
        { contractKind: 'call_off', valueKind: 'awarded' },
        { contractKind: 'framework_agreement', valueKind: 'framework_ceiling' },
      ],
      procedureType: 'Licitatie deschisa',
    };
    for (const sort of ['date_desc', 'date_asc', 'value_desc', 'value_asc'] as const)
      await repo.contractRecords('17', all, null, '2021-01-01', { sort, offset: 0, limit: 5 });
    const pages = sqls.filter((_text, i) => i % 2 === 1);
    expect(pages).toHaveLength(4);
    for (const text of pages) {
      expect(text).toMatch(/record_id ASC, value_kind ASC\s+LIMIT 5 OFFSET 0$/u);
      expect(text).toContain("procedure_type = 'Licitatie deschisa'");
      // Exactly the three shapes, never a cross pair (ordinary/framework_ceiling).
      expect(text).toContain(
        "((contract_kind = 'ordinary' AND value_kind = 'awarded') OR (contract_kind = 'call_off' AND value_kind = 'awarded') OR (contract_kind = 'framework_agreement' AND value_kind = 'framework_ceiling'))"
      );
    }
    // The count reads the same WHERE as each page.
    const whereOf = (text: string | undefined) =>
      text?.split('WHERE')[1]?.split('ORDER BY')[0]?.trim();
    expect(whereOf(sqls[0])).toBe(whereOf(sqls[1]));
  });

  it('orders contract records by the counted lei, a supplier scope’s joint wins counting none', async () => {
    const sqls: string[] = [];
    const r: ClickhouseReader = {
      query: (text) => {
        sqls.push(text);
        return Promise.resolve(ok((sqls.length % 2 === 1 ? [{ n: '0' }] : []) as never));
      },
    };
    const repo = makeClickhouseMoneyRepo({ db, reader: r });
    const page = { offset: 0, limit: 10 };
    const plain = query(filters());
    await repo.contractRecords('17', plain, null, '2021-01-01', { ...page, sort: 'value_desc' });
    await repo.contractRecords('17', { ...plain, bounded: false }, null, '2021-01-01', {
      ...page,
      sort: 'value_asc',
    });
    const supplier = query(filters({ supplierCode: '14837428' }));
    await repo.contractRecords('17', supplier, 'r1', '2021-01-01', { ...page, sort: 'value_desc' });
    const counted =
      "if(status IN ('awarded') AND additive AND amount_bani IS NOT NULL, amount_bani, NULL)";
    expect(sqls[1]).toContain(
      `ORDER BY ${counted} DESC NULLS LAST, award_day DESC NULLS LAST, record_id ASC, value_kind ASC`
    );
    expect(sqls[3]).toContain(
      `ORDER BY ${counted} ASC NULLS LAST, award_day DESC NULLS LAST, record_id ASC, value_kind ASC`
    );
    // Unwindowed: undated records are listed (no dated condition).
    expect(sqls[3]).not.toContain('award_day IS NOT NULL');
    expect(sqls[5]).toContain(
      "if(status IN ('awarded') AND additive AND amount_bani IS NOT NULL AND NOT has(flags, 'joint_win'), amount_bani, NULL) DESC NULLS LAST"
    );
    expect(sqls[5]).toContain("has(supplier_refs, 'r1')");
  });

  it('refuses a records page with an unknown kind or a bad window; lists an unknown status as written', async () => {
    const odd = (row: Record<string, unknown>) => {
      let calls = 0;
      const r: ClickhouseReader = {
        query: () => {
          calls += 1;
          return Promise.resolve(ok((calls === 1 ? [{ n: '1' }] : [row]) as never));
        },
      };
      return makeClickhouseMoneyRepo({ db, reader: r });
    };
    const base = {
      record_id: 'seap:ca:1:1',
      contract_kind: 'ordinary',
      value_kind: 'awarded',
      status: 'awarded',
      additive_flag: '1',
      award_day_text: '2025-01-01',
      amount_text: '1',
      joint_flag: '0',
      cpv_code: null,
    };
    const q = query(filters());
    const page = { sort: 'date_desc' as const, offset: 0, limit: 10 };
    // A status the schema does not know is listed as the stats count it (Sol round 1).
    const later = (
      await odd({ ...base, status: 'later_status' }).contractRecords(
        '17',
        q,
        null,
        '2021-01-01',
        page
      )
    )._unsafeUnwrap();
    expect(later.facts[0]?.status).toBe('later_status');
    for (const bad of [{ contract_kind: 'mystery' }, { value_kind: 'x' }])
      expect(
        (
          await odd({ ...base, ...bad }).contractRecords('17', q, null, '2021-01-01', page)
        )._unsafeUnwrapErr().type
      ).toBe('Database');
    expect(
      (
        await odd(base).contractRecords('17', q, null, '2021-01-01', { ...page, offset: -1 })
      )._unsafeUnwrapErr().type
    ).toBe('Database');
  });

  it('measures contract-award coverage under the floor, records only', async () => {
    const { r, sqls } = reader([
      {
        total: '10',
        dated: '9',
        counted: '8',
        valued: '8',
        with_cpv: '10',
        with_geo: '7',
        money: '500',
        money_dated: '400',
        money_geo: '300',
      },
    ]);
    const coverage = (
      await makeClickhouseMoneyRepo({ db, reader: r }).contractCoverage('17', '2018-01-01')
    )._unsafeUnwrap();
    expect(coverage).toMatchObject({ total: '10', withGeo: '7', moneyBani: '500' });
    expect(sqls[0]).toContain('FROM money_facts_b17');
    expect(sqls[0]).toContain("award_day >= toDate('2018-01-01')");
    expect(sqls[0]).toContain("value_kind = 'framework_ceiling'");
  });

  it('reads labels with every batch and only public supplier refs', async () => {
    const { r, sqls } = reader([]);
    const repo = makeClickhouseMoneyRepo({ db, reader: r });
    await repo.labels('17');
    await repo.labels('17');
    await repo.supplierRef('17', '123');
    // No cache: a label table that is gone answers ServiceUnavailable next time.
    expect(sqls.filter((s) => s.includes('money_labels_b17'))).toHaveLength(2);
    expect(sqls.at(-1)).toContain(
      "FROM money_suppliers_b17 WHERE supplier_cui = '123' AND toString(supplier_ref) != '0'"
    );
  });

  it.each([
    ['a missing build table', 'clickhouse HTTP 404 (code 60)'],
    ['a missing database', 'clickhouse HTTP 404 (code 81)'],
    ['a build not yet granted to the API user', 'clickhouse HTTP 403 (code 497)'],
  ])('%s answers ServiceUnavailable, never a guessed total', async (_case, message) => {
    const r: ClickhouseReader = {
      query: () => Promise.resolve(err({ type: 'Database', message } as never)),
    };
    const repo = makeClickhouseMoneyRepo({ db, reader: r });
    expect(
      (await repo.aggregate('17', filters(), null, ['awarded'], '2021-01-01'))._unsafeUnwrapErr()
    ).toMatchObject({
      type: 'ServiceUnavailable',
    });
    expect((await repo.labels('17'))._unsafeUnwrapErr()).toMatchObject({
      type: 'ServiceUnavailable',
    });
  });

  it('any other ClickHouse failure stays a database error', async () => {
    const r: ClickhouseReader = {
      query: () =>
        Promise.resolve(
          err({ type: 'Database', message: 'clickhouse HTTP 500 (code 4970)' } as never)
        ),
    };
    const repo = makeClickhouseMoneyRepo({ db, reader: r });
    expect((await repo.labels('17'))._unsafeUnwrapErr()).toMatchObject({ type: 'Database' });
  });

  it('an absent pointer table is "not published"; other database failures are failures', async () => {
    const failing = (error: unknown) =>
      ({
        getExecutor: () => {
          throw error;
        },
      }) as unknown as Kysely<ProdDatabase>;
    const absent = Object.assign(
      new Error('relation "procurement_v3.money_generations" does not exist'),
      {
        code: '42P01',
      }
    );
    const denied = Object.assign(new Error('permission denied for table money_generations'), {
      code: '42501',
    });
    const { r } = reader([]);
    expect(
      (
        await makeClickhouseMoneyRepo({ db: failing(absent), reader: r }).activeBuild()
      )._unsafeUnwrap()
    ).toBeNull();
    expect(
      (
        await makeClickhouseMoneyRepo({ db: failing(denied), reader: r }).activeBuild()
      )._unsafeUnwrapErr()
    ).toMatchObject({ type: 'Database' });
  });
});
