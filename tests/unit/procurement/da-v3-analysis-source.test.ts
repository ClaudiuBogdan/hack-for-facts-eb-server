/**
 * The procurement_v3 direct-acquisition analysis source's compiled SQL over a
 * capturing driver: one read-only repeatable-read snapshot per read that
 * refuses a moved publication; D6 keys withheld suppliers as one
 * `natural_person` key and fails closed without supplier_disclosure; parties
 * come from da_parties_public and supplier names from party_public_names by
 * code; a supplier scope matches only public suppliers; free text is never
 * selected; buyer
 * geography joins only when asked; refused scope fields run no query.
 */
import { describe, expect, it } from 'vitest';

import { makeDaRoutingAnalysisRepo } from '@/modules/procurement/shell/repo/da-routing-analysis-repo.js';
import { makeDaV3AnalysisSource } from '@/modules/procurement/shell/repo/da-v3-analysis-source.js';

import { fakeAnalysisRepo } from './analysis-fakes.js';
import { makeCapturingDb, type CapturedQuery } from '../../fixtures/capturing-db.js';
import { noNaturalPersonForms } from '../../fixtures/natural-person-forms.js';
import { SYNTHETIC_CNP } from '../../fixtures/procurement/personal-code.js';

import type { AnalysisScope } from '@/modules/procurement/core/analysis-scope.js';
import type { ActiveGeneration } from '@/modules/procurement/core/ports.js';

const BUILD = '1763435400123456';
/** The D6 column's probed state for a fake answer (naming step 2b). */
const columnState = (option: boolean | 'denied' | undefined): string =>
  option === true ? 'readable' : option === 'denied' ? 'denied' : 'absent';
const GEN = { buildId: BUILD } as unknown as ActiveGeneration;
/** PROC-DG0B: the names view clears the test supplier (a named row that shows its code). */
const CLEARED_VIEW = [
  { code: '14399840', naming: 'named', display_name: 'FIRMA VIEW SRL', code_shown: true },
];
const ROUTE = { grain: 'direct_acquisition' } as const;

const run = async (
  read: (source: ReturnType<typeof makeDaV3AnalysisSource>) => Promise<unknown>,
  options: {
    privacy?: boolean;
    build?: string;
    rollups?: readonly string[];
    names?: readonly { code: string; name: string }[];
    /** Rows of supplier_names_public; set means this login may read it (naming step 2). */
    view?: readonly Record<string, unknown>[];
    /** Naming step 2b: da_parties_public.supplier_disclosed exists (readable, or 'denied'). */
    disclosedColumn?: boolean | 'denied';
    records?: readonly Record<string, unknown>[];
    /** The after-read probe (build, privacy and column in one statement) fails. */
    probeFails?: boolean;
    /** PROC-5AZG: the buyer code's public party keys, as the key lookup reads them. */
    supplierKeys?: readonly { source_name: string; portal_party_id: string }[];
    buyerKeys?: readonly { source_name: string; portal_party_id: string }[];
    /** Both sides' public party keys, as a records page of a pair reads them. */
    pairKeys?: readonly Record<string, string>[];
  } = {}
) => {
  const captured: CapturedQuery[] = [];
  const isolation: unknown[] = [];
  const db = makeCapturingDb(captured, {
    respond: (text) => {
      if (text.trimStart().startsWith('select pp.party_kind')) return options.pairKeys ?? [];
      if (text.trimStart().startsWith('select pp.source_name, pp.portal_party_id'))
        return (
          (text.includes("pp.party_kind = 'supplier'")
            ? options.supplierKeys
            : options.buyerKeys) ?? []
        );
      if (
        options.probeFails === true &&
        text.includes('as build_id') &&
        text.includes('as privacy')
      )
        throw new Error('permission denied');
      if (text.includes('as build_id'))
        return [
          {
            build_id: options.build ?? BUILD,
            as_of: null,
            privacy: options.privacy ?? true,
            disclosed_column: columnState(options.disclosedColumn),
          },
        ];
      if (text.includes('as disclosed_column'))
        return [
          {
            disclosed_column: columnState(options.disclosedColumn),
            disclosure_readable: options.privacy ?? true,
            readable_rollups: options.rollups ?? [],
          },
        ];
      if (text.includes('as names_readable'))
        return [{ names_readable: options.view !== undefined }];
      if (text.includes('supplier_names_public')) return options.view ?? [];
      if (text.includes('has_table_privilege')) return [{ present: options.privacy ?? true }];
      if (text.includes('party_public_names')) return options.names ?? [];
      // The page's keyed phase answers the records; the rest phase none.
      if (text.includes('as supplier_display_kind'))
        return text.includes('and not (') ? [] : (options.records ?? []);
      if (text.includes('as total') && !text.includes('as supplier_count')) return [{ total: '0' }];
      if (text.includes('as rows'))
        return [
          {
            rows: '0',
            with_value: '0',
            awarded: null,
            min_month: null,
            max_month: null,
            undated_count: '0',
            undated_value: null,
          },
        ];
      if (text.includes('as cnt')) return [{ cnt: '0', wv: '0', awarded: '0.00' }];
      if (text.includes('as supplier_count'))
        return [
          {
            supplier_count: '0',
            counted_suppliers: '0',
            positive: '0',
            total: '0',
            top1: '0',
            top5: '0',
            squares: '0',
            unknown: null,
          },
        ];
      return [];
    },
    onBeginTransaction: ({ isolationLevel, accessMode }) =>
      isolation.push(`${String(isolationLevel)} ${String(accessMode)}`),
  });
  const result = await read(makeDaV3AnalysisSource(db, noNaturalPersonForms));
  const data = captured
    .map((query) => query.sql)
    .filter(
      (text) =>
        !text.startsWith('set ') &&
        !text.includes('set_config(') &&
        !text.includes('to_regclass') &&
        !text.includes('as build_id')
    );
  return { captured, isolation, result, sql: data.join('\n'), data };
};

const AUTHORITY: AnalysisScope = { grain: 'direct_acquisition', authorityCui: '4305857' };

describe('snapshots', () => {
  it('reads in one read-only repeatable-read transaction that first re-checks the publication', async () => {
    const { captured, isolation } = await run((s) => s.statsFor(ROUTE, AUTHORITY, GEN));
    expect(isolation).toEqual(['repeatable read read only']);
    // Two statements before the read's own: each one is a trip to the database. The settings with all
    // the catalogue is asked, then the publication.
    expect(captured[0]?.sql.replace(/\s+/gu, ' ').trim()).toMatch(
      /^select set_config\('statement_timeout', \$1::text, true\), set_config\('jit', 'off', true\), .* as disclosed_column, .* as disclosure_readable, .* as first_day_readable, .* as readable_rollups$/u
    );
    expect(captured[0]?.parameters[0]).toBe('15000');
    expect(captured[1]?.sql).toContain('as build_id');
    expect(captured.filter((q) => q.sql.includes('as readable_rollups'))).toHaveLength(1);
    expect(captured[2]?.sql).toContain('da_purchases');
  });

  it('refuses a read when the publication moved since the request resolved it', async () => {
    const { result, data } = await run((s) => s.statsFor(ROUTE, AUTHORITY, GEN), {
      build: '1763500000000000',
    });
    const error = (
      result as { _unsafeUnwrapErr: () => { type: string; message: string; reason?: string } }
    )._unsafeUnwrapErr();
    expect(error.type).toBe('ServiceUnavailable');
    expect(error.message).toContain('republished');
    // Logged as a republish (the log reason), not as a grant fault.
    expect(error.reason).toBe('republished');
    expect(data).toEqual([]);
  });

  it('refuses every figure of a shared look-up when the publication moves before they read', async () => {
    const captured: CapturedQuery[] = [];
    let build = BUILD;
    const db = makeCapturingDb(captured, {
      respond: (text) => {
        if (text.includes('as as_of')) {
          const answer = [{ build_id: build, as_of: '2026-11-18T03:10:00.123456Z' }];
          // The platform publishes right after this look-up.
          build = '1763500000000000';
          return answer;
        }
        if (text.includes('as build_id')) return [{ build_id: build, privacy: true }];
        if (text.includes('as disclosed_column'))
          return [{ disclosed_column: 'absent', disclosure_readable: true, readable_rollups: [] }];
        return [];
      },
    });
    const analysisRepo = makeDaRoutingAnalysisRepo(
      fakeAnalysisRepo({ generation: null }).repo,
      makeDaV3AnalysisSource(db, noNaturalPersonForms)
    );
    const figures = await Promise.all(
      ['4305857', '4305858', '4305859'].map((authorityCui) =>
        analysisRepo
          .activeGeneration()
          .then((gen) =>
            analysisRepo.statsFor(
              ROUTE,
              { grain: 'direct_acquisition', authorityCui },
              gen._unsafeUnwrap()!.grainSources!.direct_acquisition!.generation
            )
          )
      )
    );
    expect(captured.filter(({ sql }) => sql.includes('as as_of'))).toHaveLength(1);
    for (const figure of figures) {
      expect(figure._unsafeUnwrapErr()).toMatchObject({ reason: 'republished' });
    }
  });

  it('logs a failed after-read probe as a grant fault, with the same answer', async () => {
    const { result } = await run((s) => s.statsFor(ROUTE, AUTHORITY, GEN), { probeFails: true });
    const error = (
      result as { _unsafeUnwrapErr: () => { type: string; message: string; reason?: string } }
    )._unsafeUnwrapErr();
    expect(error.type).toBe('ServiceUnavailable');
    expect(error.message).toContain('republished');
    expect(error.reason).toBe('not_readable');
  });
});

describe('DA supplier bucket names (PROC-B51G)', () => {
  /** A database whose final probe sees `after` (privacy, current build) once the names were read. */
  const namesDb = (after: { privacy: boolean; build: string }) => {
    const captured: CapturedQuery[] = [];
    let namesRead = false;
    const db = makeCapturingDb(captured, {
      respond: (text) => {
        if (
          text.includes('as disclosed_column') &&
          !text.includes('as build_id') &&
          !text.includes('as as_of')
        )
          return [{ disclosed_column: 'absent', disclosure_readable: true, readable_rollups: [] }];
        if (text.includes('as build_id') && text.includes('has_table_privilege'))
          return namesRead
            ? [{ build_id: after.build, privacy: after.privacy, disclosed_column: 'absent' }]
            : [{ build_id: BUILD, privacy: true, disclosed_column: 'absent' }];
        if (text.includes('as build_id')) return [{ build_id: BUILD }];
        if (text.includes('as names_readable')) return [{ names_readable: true }];
        if (text.includes('has_table_privilege')) return [{ present: true }];
        if (text.includes('v.code_shown')) {
          namesRead = true;
          return [
            {
              code: '14399840',
              naming: 'named',
              display_name: 'EXEMPLU REGISTRU SA',
              code_shown: true,
            },
          ];
        }
        return [];
      },
    });
    return { db, captured };
  };

  it('checks contract scopes without names and verifies the publication after the read', async () => {
    const { db, captured } = namesDb({ privacy: true, build: BUILD });
    const read = await makeDaV3AnalysisSource(db, noNaturalPersonForms).clearedCodesOf(BUILD, [
      '14399840',
    ]);
    expect(read._unsafeUnwrap()).toEqual(new Set(['14399840']));
    expect(captured.find((q) => q.sql.includes('v.code_shown'))?.sql).not.toMatch(
      /naming|display_name/u
    );
    const moved = namesDb({ privacy: true, build: '1763500000000000' });
    const stale = await makeDaV3AnalysisSource(moved.db, noNaturalPersonForms).clearedCodesOf(
      BUILD,
      ['14399840']
    );
    expect(stale._unsafeUnwrapErr().type).toBe('ServiceUnavailable');
  });

  it('names in the publication the buckets came from, settled after the read', async () => {
    const { db, captured } = namesDb({ privacy: true, build: BUILD });
    const names = await makeDaV3AnalysisSource(db, noNaturalPersonForms).namesOf(BUILD, [
      '14399840',
    ]);
    expect([...names._unsafeUnwrap()]).toEqual([
      ['14399840', { kind: 'company', name: 'EXEMPLU REGISTRU SA', source: 'view' }],
    ]);
    // The lookup ran inside the snapshot (after its build check and grant probe).
    const texts = captured.map((query) => query.sql);
    const lookup = texts.findIndex((text) => text.includes('v.code_shown'));
    expect(texts.findIndex((text) => text.includes('as present'))).toBeLessThan(lookup);
  });

  it('refuses a name when the grant is revoked, or a publish lands, during the read', async () => {
    for (const after of [
      { privacy: false, build: BUILD },
      { privacy: true, build: '1763500000000000' },
    ]) {
      const names = await makeDaV3AnalysisSource(namesDb(after).db, noNaturalPersonForms).namesOf(
        BUILD,
        ['14399840']
      );
      expect(names._unsafeUnwrapErr()).toMatchObject({
        type: 'ServiceUnavailable',
        message: expect.stringContaining('repeat the request') as unknown,
      });
    }
  });
});

describe('D6', () => {
  it('keys every withheld supplier as natural_person and names only public ones', async () => {
    const { sql } = await run((s) =>
      s.breakdownFor(ROUTE, AUTHORITY, GEN, 'supplier', 10, 'value')
    );
    expect(sql).toContain(`left join "procurement_v3"."da_parties_public" s`);
    expect(sql).not.toContain('"da_parties"');
    expect(sql).not.toContain('supplier_privacy');
    expect(sql).not.toContain(' sv ');
    // A withheld supplier has no public row: "no supplier" is the purchase's own null id.
    expect(sql).toMatch(
      /case when p\.supplier_party_id is null then null\s+when \(s\.portal_party_id is not null and s\.fiscal_code_status = 'valid' and s\.fiscal_code_clean is not null\) then s\.fiscal_code_clean\s+else \$\d+ end/u
    );
  });

  it('keys rollup suppliers by supplier_disclosure, joined only after summing per supplier', async () => {
    const { data, result } = await run(
      (s) => s.breakdownFor(ROUTE, AUTHORITY, GEN, 'supplier', 10, 'value'),
      { rollups: ['da_rollup_authority_supplier_month'] }
    );
    expect((result as { isOk: () => boolean }).isOk()).toBe(true);
    const joined = data.filter((text) => text.includes('supplier_disclosure'));
    // Only the ranked groups meet the view: the totals and the unknown bucket read the rollup alone.
    expect(joined).toHaveLength(1);
    expect(data.find((text) => text.includes('as rows'))).not.toContain(' sv');
    const unknown = data.find(
      (text) => text.includes('as cnt') && text.includes('supplier_ref is null')
    );
    expect(unknown).toContain('from "procurement_v3"."da_rollup_authority_supplier_month" r');
    expect(unknown).not.toContain('supplier_disclosure');
    // PROC-C4HN: the rollup rows are summed per supplier_ref first; the view is joined to the sums.
    expect(joined[0]).toMatch(
      /from \(select null::text as bucket,\s+r\.supplier_ref,[\s\S]*from "procurement_v3"\."da_rollup_authority_supplier_month" r\s+where [\s\S]*group by 1, 2\) r\s+left join lateral \(select x\.fiscal_code_clean from "procurement_v3"\."supplier_disclosure" x\s+where x\.supplier_id = r\.supplier_ref offset 0\) sv on true/u
    );
    // The whole release's sums (a window, no bucket) take one plain join instead.
    const whole = await run(
      (s) =>
        s.breakdownFor(
          ROUTE,
          { grain: 'direct_acquisition', year: 2025 },
          GEN,
          'supplier',
          10,
          'value'
        ),
      { rollups: ['da_rollup_supplier_month'] }
    );
    expect((whole.result as { isOk: () => boolean }).isOk()).toBe(true);
    const wholeJoined = whole.data.filter((text) => text.includes('supplier_disclosure'));
    expect(wholeJoined).toHaveLength(1);
    expect(wholeJoined[0]).toMatch(
      /group by 1, 2\) r\s+left join "procurement_v3"\."supplier_disclosure" sv on sv\.supplier_id = r\.supplier_ref/u
    );
    expect(wholeJoined[0]).not.toContain('lateral');
    expect(joined[0]).toContain(
      'when r.supplier_ref > 0 and sv.fiscal_code_clean is not null then sv.fiscal_code_clean'
    );
    expect(joined[0]).not.toMatch(/\bpublic is\b/u);
    expect(joined[0]).not.toContain('supplier_privacy');
  });

  it('sums concentration and distinct-supplier series per supplier before the view', async () => {
    const concentration = await run((s) => s.concentrationFor(ROUTE, AUTHORITY, GEN, 'value'), {
      rollups: ['da_rollup_authority_supplier_month'],
    });
    expect((concentration.result as { isOk: () => boolean }).isOk()).toBe(true);
    const g = concentration.data.find((text) => text.includes('as supplier_count'));
    expect(g).toMatch(/group by 1, 2\) r\s+left join lateral \(select x\.fiscal_code_clean/u);
    expect(concentration.data.find((text) => text.includes('as rows'))).not.toContain(
      'supplier_disclosure'
    );
    const series = await run(
      (s) => s.distinctSeriesFor(ROUTE, AUTHORITY, GEN, 'supplier', 'quarter', false),
      { rollups: ['da_rollup_authority_supplier_month'] }
    );
    expect((series.result as { isOk: () => boolean }).isOk()).toBe(true);
    const read = series.data.find((text) => text.includes('count(distinct'));
    // Bucketed inside the sums (by the rollup month), selected outside by that column.
    expect(read).toMatch(
      /from \(select to_char\(r\.month, 'YYYY'\)[\s\S]*as bucket,\s+r\.supplier_ref/u
    );
    expect(read).toMatch(
      /select r\.bucket as bucket,\s+count\(distinct case when r\.supplier_ref is null/u
    );
  });

  it('counts the parties of counted purchases from the rows, never from the stored counts (PROC-G0YS)', async () => {
    const YEAR: AnalysisScope = { grain: 'direct_acquisition', year: 2025 };
    const rollups = ['da_rollup_distinct', 'da_rollup_supplier_month', 'da_rollup_authority_month'];
    for (const key of ['supplier', 'authority'] as const) {
      const counted = await run((s) => s.distinctSeriesFor(ROUTE, YEAR, GEN, key, 'year', true), {
        rollups,
      });
      expect((counted.result as { isOk: () => boolean }).isOk()).toBe(true);
      expect(counted.sql).toContain('count(distinct case when r.counted_purchases > 0 then ');
      expect(counted.sql).not.toContain('distinct_authorities');
      expect(counted.sql).not.toContain('distinct_public_suppliers');
      // Every record: the stored count of the whole release still answers it.
      const every = await run((s) => s.distinctSeriesFor(ROUTE, YEAR, GEN, key, 'year', false), {
        rollups,
      });
      expect(every.sql).toContain('da_rollup_distinct');
      expect(every.sql).not.toContain('count(distinct');
    }
    const live = await run((s) =>
      s.distinctSeriesFor(ROUTE, AUTHORITY, GEN, 'supplier', 'year', true)
    );
    expect(live.sql).toContain('count(distinct case when p.counted then ');
    const plain = await run((s) =>
      s.distinctSeriesFor(ROUTE, AUTHORITY, GEN, 'supplier', 'year', false)
    );
    expect(plain.sql).toContain('count(distinct case when p.supplier_party_id is null');
  });

  it('scopes a rollup supplier through supplier_disclosure only, never joining it', async () => {
    const { sql } = await run(
      (s) => s.statsFor(ROUTE, { grain: 'direct_acquisition', supplierCui: '14399840' }, GEN),
      { rollups: ['da_rollup_supplier_month'], view: CLEARED_VIEW }
    );
    expect(sql).toMatch(
      /r\.supplier_ref > 0 and r\.supplier_ref = \(select sp\.supplier_id from "procurement_v3"\."supplier_disclosure" sp\s+where sp\.fiscal_code_clean = \$\d+\)/u
    );
    expect(sql).not.toMatch(/\bsv\b/u);
  });

  it('withholds every rollup supplier without supplier_disclosure, joining nothing', async () => {
    const { data } = await run(
      (s) => s.breakdownFor(ROUTE, AUTHORITY, GEN, 'supplier', 10, 'value'),
      { rollups: ['da_rollup_authority_supplier_month'], privacy: false }
    );
    const top = data.find((text) => text.includes('limit'));
    expect(top).toContain('case when r.supplier_ref is null then null else $');
    // Nothing names the unjoined view alias.
    expect(data.join('\n')).not.toMatch(/\bsv\./u);
    expect(data.join('\n')).not.toContain('supplier_disclosure');
  });

  it('withholds every supplier without supplier_disclosure', async () => {
    const { sql } = await run(
      (s) => s.breakdownFor(ROUTE, AUTHORITY, GEN, 'supplier', 10, 'value'),
      {
        privacy: false,
      }
    );
    expect(sql).not.toContain('supplier_disclosure');
    expect(sql).not.toContain('supplier_privacy');
    expect(sql).toContain('when false then s.fiscal_code_clean');
  });

  it('matches a supplier scope only when the supplier is public', async () => {
    const { sql } = await run(
      (s) => s.statsFor(ROUTE, { grain: 'direct_acquisition', supplierCui: '14399840' }, GEN),
      { view: CLEARED_VIEW }
    );
    expect(sql).toMatch(
      /\(p\.source_name, p\.supplier_party_id\) in \(select pp\.source_name, pp\.portal_party_id from "procurement_v3"\."da_parties_public" pp\s+where pp\.party_kind = \$\d+ and pp\.fiscal_code_status = 'valid' and pp\.fiscal_code_clean = \$\d+\)/u
    );
    // The match is the D6 test; unreadable supplier_disclosure matches nothing.
    const closed = await run(
      (s) => s.statsFor(ROUTE, { grain: 'direct_acquisition', supplierCui: '14399840' }, GEN),
      { privacy: false }
    );
    expect(closed.sql).not.toContain('pp.party_kind');
    // And the scope is constant false (fail closed), not dropped: the read matches no row.
    const counted = closed.data.filter((text) => /\bwhere\b/u.test(text));
    expect(counted.length).toBeGreaterThan(0);
    for (const text of counted)
      expect(text).toMatch(/\bwhere\b[\s\S]*\band false\b|\bwhere false\b/u);
  });

  it('records carry a supplier code and name only when named, and never select free text', async () => {
    const { sql } = await run((s) =>
      s.recordsFor(ROUTE, AUTHORITY, GEN, { sort: 'value_desc', offset: 0, limit: 25 })
    );
    expect(sql).toMatch(
      /case when \(s\.portal_party_id is not null[^)]*\) then s\.fiscal_code_clean end as supplier_cui/u
    );
    // Supplier names never come from a party row (the view carries none for suppliers).
    expect(sql).not.toContain('supplier_name');
    expect(sql).toContain(`case when p.supplier_party_id is null then null`);
    expect(sql).toContain('as supplier_display_kind');
    expect(sql).toContain('p.category_as_written as cpv_label');
    expect(sql).not.toMatch(/p\.(title|description)\b/u);
    // Two phases the where-counted (counted_value, purchase_id) index serves: valued rows first.
    expect(sql).toContain('p.counted and p.counted_value is not null');
    expect(sql).toContain('order by p.counted_value desc, p.purchase_id desc');
  });
});

describe('the authority x CPV rollup', () => {
  const YEAR: AnalysisScope = { ...AUTHORITY, year: 2025 };
  const ALL = [
    'da_rollup_county_month',
    'da_rollup_cpv_month',
    'da_rollup_authority_month',
    'da_rollup_county_cpv_month',
    'da_rollup_authority_cpv_month',
    'da_rollup_supplier_month',
    'da_rollup_supplier_cpv_month',
    'da_rollup_authority_supplier_month',
  ];
  const tablesOf = (data: readonly string[]) =>
    [
      ...new Set(
        data.flatMap((text) =>
          [...text.matchAll(/"procurement_v3"\."(da_[a-z_]+)"/gu)].map((m) => m[1])
        )
      ),
    ].sort();

  it("answers a buyer's CPV breakdown from it, by the buyer code and never a party", async () => {
    const { data } = await run(
      (s) => s.breakdownFor(ROUTE, YEAR, GEN, 'cpvCategory', 100, 'value'),
      { rollups: ALL }
    );
    expect(tablesOf(data)).toEqual(['da_rollup_authority_cpv_month']);
    for (const text of data.filter((t) => t.includes('da_rollup_authority_cpv_month')))
      expect(text).toContain('r.authority_cui = $');
  });

  it('leaves the single-key shapes on the smaller tables, and reads live without it', async () => {
    const byBuyer = await run((s) => s.statsFor(ROUTE, YEAR, GEN), { rollups: ALL });
    expect(tablesOf(byBuyer.data)).toEqual(['da_rollup_authority_month']);
    const byCpv = await run(
      (s) =>
        s.breakdownFor(
          ROUTE,
          { grain: 'direct_acquisition', year: 2025 },
          GEN,
          'cpvCategory',
          100,
          'value'
        ),
      { rollups: ALL }
    );
    expect(tablesOf(byCpv.data)).toEqual(['da_rollup_cpv_month']);
    const without = await run(
      (s) => s.breakdownFor(ROUTE, YEAR, GEN, 'cpvCategory', 100, 'value'),
      {
        rollups: ALL.filter((name) => name !== 'da_rollup_authority_cpv_month'),
      }
    );
    expect(tablesOf(without.data)).toEqual(['da_parties_public', 'da_purchases']);
  });
});

describe('the buyer locality, through the authority rollup and the pinned geography', () => {
  const ROLLUPS = [
    'da_rollup_county_month',
    'da_rollup_cpv_month',
    'da_rollup_authority_month',
    'da_rollup_county_cpv_month',
    'da_rollup_authority_cpv_month',
    'da_rollup_supplier_month',
    'da_rollup_supplier_cpv_month',
    'da_rollup_authority_supplier_month',
  ];
  const ALL = [...ROLLUPS, 'da_buyer_geography'];
  const COUNTY_YEAR: AnalysisScope = {
    grain: 'direct_acquisition',
    buyerCounty: 'CJ',
    year: 2025,
  };
  const LOCALITY: AnalysisScope = { grain: 'direct_acquisition', buyerSiruta: '54975', year: 2025 };
  const GEO_ROLLUP = ['da_buyer_geography', 'da_rollup_authority_month'];
  const JOIN =
    'left join "procurement_v3"."da_buyer_geography" g on g.authority_cui = r.authority_cui';
  type Source = ReturnType<typeof makeDaV3AnalysisSource>;
  const tablesOf = (data: readonly string[]) =>
    [
      ...new Set(
        data.flatMap((text) =>
          [...text.matchAll(/"procurement_v3"\."(da_[a-z_]+)"/gu)].map((m) => m[1])
        )
      ),
    ].sort();

  it("ranks a county's localities from the buyer rollup and the pinned geography, never the purchases", async () => {
    const { data } = await run(
      (s) => s.breakdownFor(ROUTE, COUNTY_YEAR, GEN, 'buyerSiruta', 25, 'value'),
      { rollups: ALL }
    );
    expect(tablesOf(data)).toEqual(GEO_ROLLUP);
    // The scope totals, the unknown bucket and the top localities: one rollup, one join each.
    expect(data).toHaveLength(3);
    for (const text of data) {
      expect(text).toContain(JOIN);
      expect(text).toContain('g.county_code = $');
    }
    expect(data.some((text) => text.includes('g.territorial_siruta_code as key'))).toBe(true);
    expect(data.some((text) => text.includes('(g.territorial_siruta_code) is null'))).toBe(true);
  });

  it("answers a locality's figures, series and buyer ranking from the same rollup", async () => {
    const reads: ((s: Source) => Promise<unknown>)[] = [
      (s) => s.statsFor(ROUTE, LOCALITY, GEN),
      (s) => s.seriesFor(ROUTE, LOCALITY, GEN, 'recordCount'),
      (s) => s.breakdownFor(ROUTE, LOCALITY, GEN, 'authority', 25, 'value'),
    ];
    for (const read of reads) {
      const { data } = await run(read, { rollups: ALL });
      expect(tablesOf(data)).toEqual(GEO_ROLLUP);
      for (const text of data) expect(text).toContain('g.territorial_siruta_code = $');
    }
  });

  it('reads a locality live without the pinned geography or the buyer rollup', async () => {
    for (const rollups of [ROLLUPS, ALL.filter((name) => name !== 'da_rollup_authority_month')]) {
      const ranked = await run(
        (s) => s.breakdownFor(ROUTE, COUNTY_YEAR, GEN, 'buyerSiruta', 25, 'value'),
        { rollups }
      );
      expect(tablesOf(ranked.data)).toContain('da_purchases');
      expect(ranked.sql).not.toContain(JOIN);
      const figures = await run((s) => s.statsFor(ROUTE, LOCALITY, GEN), { rollups });
      expect(tablesOf(figures.data)).toContain('da_purchases');
    }
  });

  it('keeps every read that needs no locality on the tables it reads today', async () => {
    const YEAR_ONLY: AnalysisScope = { grain: 'direct_acquisition', year: 2025 };
    const reads: [string, (s: Source) => Promise<unknown>][] = [
      ['county figures', (s) => s.statsFor(ROUTE, COUNTY_YEAR, GEN)],
      ['buyer figures', (s) => s.statsFor(ROUTE, { ...AUTHORITY, year: 2025 }, GEN)],
      ['counties ranked', (s) => s.breakdownFor(ROUTE, YEAR_ONLY, GEN, 'buyerCounty', 25, 'value')],
      [
        'regions ranked',
        (s) => s.breakdownFor(ROUTE, COUNTY_YEAR, GEN, 'buyerRegion', 25, 'value'),
      ],
      [
        "a county's buyers",
        (s) => s.breakdownFor(ROUTE, COUNTY_YEAR, GEN, 'authority', 25, 'value'),
      ],
      [
        "a county's CPV",
        (s) => s.breakdownFor(ROUTE, COUNTY_YEAR, GEN, 'cpvDivision', 25, 'value'),
      ],
      ["a county's series", (s) => s.seriesFor(ROUTE, COUNTY_YEAR, GEN, 'recordCount')],
    ];
    for (const [label, read] of reads) {
      const withGeo = await run(read, { rollups: ALL });
      const without = await run(read, { rollups: ROLLUPS });
      expect(withGeo.sql, label).not.toContain(JOIN);
      expect(withGeo.sql, label).toBe(without.sql);
      expect(tablesOf(withGeo.data), label).not.toContain('da_purchases');
    }
  });

  it('reads a locality crossed with a CPV or a supplier live', async () => {
    const byCpv = await run(
      (s) =>
        s.breakdownFor(ROUTE, { ...LOCALITY, cpvDivision: '45' }, GEN, 'authority', 25, 'value'),
      { rollups: ALL }
    );
    expect(tablesOf(byCpv.data)).toContain('da_purchases');
    const bySupplier = await run(
      (s) => s.breakdownFor(ROUTE, LOCALITY, GEN, 'supplier', 25, 'value'),
      { rollups: ALL }
    );
    expect(tablesOf(bySupplier.data)).toContain('da_purchases');
  });

  it('matches no row for a locality code that is not digits', async () => {
    const { data } = await run(
      (s) => s.statsFor(ROUTE, { ...LOCALITY, buyerSiruta: '5497a' }, GEN),
      { rollups: ALL }
    );
    expect(tablesOf(data)).toEqual(GEO_ROLLUP);
    expect(data.join('\n')).not.toContain('g.territorial_siruta_code = $');
    expect(data.join('\n')).toContain(' and false');
  });
});

describe('one county with one category, in a period', () => {
  const TABLES = [
    'da_rollup_county_month',
    'da_rollup_cpv_month',
    'da_rollup_authority_month',
    'da_rollup_county_cpv_month',
    'da_rollup_authority_cpv_month',
    'da_rollup_supplier_month',
    'da_rollup_supplier_cpv_month',
    'da_rollup_authority_supplier_month',
  ];
  const ALL = [...TABLES, 'da_buyer_geography'];
  const NO_PERIOD: AnalysisScope = {
    grain: 'direct_acquisition',
    buyerCounty: 'CJ',
    cpvDivision: '45',
  };
  const SCOPE: AnalysisScope = { ...NO_PERIOD, from: '2025-01', to: '2025-12' };
  type Source = ReturnType<typeof makeDaV3AnalysisSource>;
  type Read = (s: Source, scope: AnalysisScope) => Promise<unknown>;
  const ranked =
    (dimension: string): Read =>
    (s, scope) =>
      s.breakdownFor(ROUTE, scope, GEN, dimension, 25, 'value');
  const READS: readonly (readonly [string, Read])[] = [
    ['the concentration', (s, scope) => s.concentrationFor(ROUTE, scope, GEN, 'value')],
    ['suppliers ranked', ranked('supplier')],
    ['buyers ranked', ranked('authority')],
    ['localities ranked', ranked('buyerSiruta')],
  ];
  const totalsOf = (data: readonly string[]) =>
    data.filter((text) => text.includes('as undated_value'));

  it.each(READS)('%s: reads the totals from a monthly table', async (_label, read) => {
    const { data } = await run((s) => read(s, SCOPE), { rollups: ALL });
    const totals = totalsOf(data);
    expect(totals).toHaveLength(1);
    expect(totals[0]).toMatch(/"da_rollup_[a-z_]+" r/u);
    expect(totals[0]).not.toContain('"da_purchases"');
  });

  it.each(READS.slice(0, 2))('%s: reads the suppliers from the purchases', async (_label, read) => {
    const { data } = await run((s) => read(s, SCOPE), { rollups: ALL });
    const rows = data.filter((text) => /as (?:supplier_count|cnt)\b/u.test(text));
    expect(rows.length).toBeGreaterThan(0);
    for (const text of rows) expect(text).toContain('"da_purchases"');
  });

  it.each([
    ['without a period', NO_PERIOD, ALL],
    ['from before the first served day', { ...SCOPE, from: '2017-12' }, ALL],
    ['without a beginning', { ...NO_PERIOD, to: '2025-12' }, ALL],
    ['with a value bound', { ...SCOPE, valueMin: 1000 }, ALL],
    ['with one buyer', { ...SCOPE, authorityCui: '4305857' }, ALL],
    ['with a region', { ...SCOPE, buyerRegion: 'Nord-Vest' }, ALL],
    ['without the published places', SCOPE, TABLES],
    [
      'without a table that holds the scope',
      SCOPE,
      ALL.filter((name) => !/_(?:county|authority)_cpv_month$/u.test(name)),
    ],
  ] as const)('%s: reads the totals with the rows', async (_label, scope, rollups) => {
    const { data } = await run((s) => s.concentrationFor(ROUTE, scope, GEN, 'value'), { rollups });
    const totals = totalsOf(data);
    expect(totals).toHaveLength(1);
    expect(totals[0]).toContain('"da_purchases"');
    expect(data.find((text) => text.includes('as supplier_count'))).toContain('"da_purchases"');
  });

  const PLACED_ROLLUP = '"da_rollup_authority_cpv_month" r';
  const byRank: readonly (readonly [string, Read, string])[] = [
    ['buyers ranked', ranked('authority'), 'r.authority_cui as key'],
    ['localities ranked', ranked('buyerSiruta'), 'g.territorial_siruta_code as key'],
    [
      'buyers counted',
      (s, scope) => s.distinctSeriesFor(ROUTE, scope, GEN, 'authority', 'year', false),
      'count(distinct r.authority_cui)',
    ],
  ];

  it.each(byRank)(
    "%s: reads the buyer's monthly table and the published places, never the purchases",
    async (_label, read, key) => {
      const { data } = await run((s) => read(s, SCOPE), { rollups: ALL });
      expect(data.length).toBeGreaterThan(0);
      for (const text of data) {
        expect(text).toContain(PLACED_ROLLUP);
        expect(text).toContain('"da_buyer_geography" g on g.authority_cui = r.authority_cui');
        expect(text).toContain('g.county_code = $');
        expect(text).not.toContain('"da_purchases"');
      }
      expect(data.some((text) => text.includes(key))).toBe(true);
    }
  );

  it.each(
    byRank.flatMap(([label, read]) =>
      (
        [
          ['without a period', NO_PERIOD, ALL],
          ['with a value bound', { ...SCOPE, valueMin: 1000 }, ALL],
          ['with a region', { ...SCOPE, buyerRegion: 'Nord-Vest' }, ALL],
          ['without the published places', SCOPE, TABLES],
          [
            'without the table',
            SCOPE,
            ALL.filter((name) => name !== 'da_rollup_authority_cpv_month'),
          ],
        ] as const
      ).map(([what, scope, rollups]) => [`${label} ${what}`, read, scope, rollups] as const)
    )
  )('%s: reads the purchases', async (_label, read, scope, rollups) => {
    const { data } = await run((s) => read(s, scope), { rollups });
    expect(data.some((text) => text.includes('"da_purchases"'))).toBe(true);
    expect(data.join('\n')).not.toContain(PLACED_ROLLUP);
  });

  const KEYS = [
    { source_name: 'elicitatie_api_pub', portal_party_id: 'b-1' },
    { source_name: 'elicitatie_istoric_api_pub', portal_party_id: 'b-2' },
  ];
  const listed =
    (sort: 'value_desc' | 'value_asc' | 'date_desc'): Read =>
    (s, scope) =>
      s.recordsFor(ROUTE, scope, GEN, { sort, offset: 0, limit: 25 });
  /** The reads that list or group the purchases themselves. */
  const rowsOf = (captured: readonly CapturedQuery[]) =>
    captured.filter(
      (query) => query.sql.includes('"da_purchases" p') && !query.sql.includes('as undated_value')
    );
  const isLookUp = (query: CapturedQuery) =>
    query.sql.trimStart().startsWith('select pp.source_name, pp.portal_party_id');

  it.each([...READS.slice(0, 2), ['the list, largest first', listed('value_desc')] as const])(
    "%s: reads the purchases by the ids of the county's buyers, looked up first",
    async (_label, read) => {
      const { captured } = await run((s) => read(s, SCOPE), { rollups: ALL, buyerKeys: KEYS });
      const lookUps = captured.filter(isLookUp);
      expect(lookUps).toHaveLength(1);
      expect(lookUps[0]?.sql).toContain('t.county_code = $');
      const rows = rowsOf(captured);
      expect(rows.length).toBeGreaterThan(0);
      for (const { sql, parameters } of rows) {
        expect(captured.findIndex(isLookUp)).toBeLessThan(
          captured.findIndex((query) => query.sql === sql)
        );
        expect(sql.match(/p\.source_name = \$\d+ and p\.buyer_party_id = any\(/gu)).toHaveLength(2);
        for (const key of KEYS) {
          expect(parameters).toContain(key.source_name);
          expect(parameters).toContainEqual([key.portal_party_id]);
        }
        // The place is not read again, and no buyer is joined to find it.
        expect(sql).not.toContain('"da_buyer_geography"');
        expect(sql).not.toContain('left join "procurement_v3"."da_parties_public" b');
      }
    }
  );

  it('the list, largest first: picks the page before it looks a party up', async () => {
    const { captured } = await run((s) => listed('value_desc')(s, SCOPE), {
      rollups: ALL,
      buyerKeys: KEYS,
    });
    for (const { sql } of rowsOf(captured))
      expect(sql).toMatch(/limit \$\d+ offset \$\d+\) p\s+left join lateral/u);
  });

  it('matches nothing where the county has no buyer', async () => {
    const { captured } = await run((s) => listed('value_desc')(s, SCOPE), { rollups: ALL });
    for (const { sql } of rowsOf(captured)) expect(sql).toMatch(/ and false and /u);
  });

  it.each([
    ['without a period', READS[0]?.[1], NO_PERIOD, ALL],
    ['with a value bound', READS[0]?.[1], { ...SCOPE, valueMin: 1000 }, ALL],
    ['with a region', READS[1]?.[1], { ...SCOPE, buyerRegion: 'Nord-Vest' }, ALL],
    ['without the published places', READS[1]?.[1], SCOPE, TABLES],
    ['from before the first served day', READS[0]?.[1], { ...SCOPE, from: '2017-12' }, ALL],
    ['the list, smallest first', listed('value_asc'), SCOPE, ALL],
    ['the list, newest first', listed('date_desc'), SCOPE, ALL],
  ] as const)('%s: reads the place with the rows', async (_label, read, scope, rollups) => {
    if (read === undefined) throw new Error('no read');
    const { captured } = await run((s) => read(s, scope), { rollups, buyerKeys: KEYS });
    expect(captured.filter(isLookUp)).toEqual([]);
    for (const { sql } of rowsOf(captured)) expect(sql).toContain('t.county_code = $');
  });
});

describe('a ranking by counted purchases (PROC-NZ8X)', () => {
  const YEAR: AnalysisScope = { ...AUTHORITY, year: 2025 };
  it.each([
    ['a monthly table', ['da_rollup_authority_supplier_month'], 'counted_purchases'],
    ['the purchases', [], 'p.counted'],
  ] as const)(
    'from %s: orders by the counted number it serves',
    async (_label, rollups, column) => {
      const { data, result } = await run(
        (s) => s.breakdownFor(ROUTE, YEAR, GEN, 'supplier', 25, 'countedCount'),
        { rollups }
      );
      expect(
        (result as { _unsafeUnwrap: () => { rankedBy: string } })._unsafeUnwrap().rankedBy
      ).toBe('countedCount');
      const ranking = data.filter((text) => text.includes('as key'));
      expect(ranking).toHaveLength(1);
      // Each parameter has a number of its own: compared without them.
      const text = (ranking[0] ?? '').replace(/\$\d+/gu, '$').replace(/\s+/gu, ' ');
      const served = /as cnt, \((.+)\)::text as wv/u.exec(text)?.[1];
      expect(served).toContain(column);
      expect(/ order by (.+) desc, 1 asc limit \$$/u.exec(text)?.[1]).toBe(served);
    }
  );
});

describe('party joins', () => {
  it('probes parties per row on a records page and joins them plainly for aggregates', async () => {
    const records = await run((s) =>
      s.recordsFor(ROUTE, AUTHORITY, GEN, { sort: 'date_desc', offset: 0, limit: 25 })
    );
    const page = records.data.find((text) => text.includes('as supplier_display_kind')) ?? '';
    expect(page).toMatch(
      /left join lateral \(\s+select x\.source_name[\s\S]+offset 0\) "b" on true/u
    );
    expect(page).toMatch(
      /left join lateral \(\s+select x\.source_name[\s\S]+offset 0\) "s" on true/u
    );
    const stats = await run((s) => s.breakdownFor(ROUTE, AUTHORITY, GEN, 'authority', 10, 'count'));
    expect(stats.sql).toContain(`left join "procurement_v3"."da_parties_public" b`);
    expect(stats.sql).not.toContain('left join lateral');
  });

  it('joins only the parties a live aggregate reads (buyer x CPV timed out on them, 23 Nov)', async () => {
    const BUYER_JOIN = `left join "procurement_v3"."da_parties_public" b`;
    const SUPPLIER_JOIN = `left join "procurement_v3"."da_parties_public" s`;
    const joins = (text: string) => ({
      buyer: text.includes(BUYER_JOIN),
      supplier: text.includes(SUPPLIER_JOIN),
    });
    // A scope's totals (the stats select list) name no party, so they join one only for a place.
    const isTotals = (text: string) => text.includes('as undated_value');
    const YEAR: AnalysisScope = { ...AUTHORITY, year: 2025 };
    const NONE = { buyer: false, supplier: false };
    const shapes: readonly [
      string,
      (source: Parameters<Parameters<typeof run>[0]>[0]) => Promise<unknown>,
      { buyer: boolean; supplier: boolean },
    ][] = [
      // The reported shape: a buyer's CPV categories read neither party (the scope goes by ids).
      [
        'buyer x cpvCategory',
        (s) => s.breakdownFor(ROUTE, YEAR, GEN, 'cpvCategory', 100, 'value'),
        { buyer: false, supplier: false },
      ],
      [
        'buyer x cpvClass',
        (s) => s.breakdownFor(ROUTE, YEAR, GEN, 'cpvClass', 100, 'value'),
        { buyer: false, supplier: false },
      ],
      ['buyer stats', (s) => s.statsFor(ROUTE, YEAR, GEN), { buyer: false, supplier: false }],
      [
        'buyer series',
        (s) => s.seriesFor(ROUTE, YEAR, GEN, 'valueAwardedSum'),
        { buyer: false, supplier: false },
      ],
      [
        'by authority',
        (s) => s.breakdownFor(ROUTE, YEAR, GEN, 'authority', 10, 'value'),
        { buyer: true, supplier: false },
      ],
      [
        'by supplier',
        (s) => s.breakdownFor(ROUTE, YEAR, GEN, 'supplier', 10, 'value'),
        { buyer: false, supplier: true },
      ],
      [
        'by buyer county',
        (s) => s.breakdownFor(ROUTE, YEAR, GEN, 'buyerCounty', 10, 'value'),
        { buyer: true, supplier: false },
      ],
      [
        'concentration',
        (s) => s.concentrationFor(ROUTE, YEAR, GEN, 'value'),
        { buyer: false, supplier: true },
      ],
    ];
    for (const [label, read, expected] of shapes) {
      const { data } = await run(read);
      const reads = data.filter((text) => text.includes('"procurement_v3"."da_purchases" p'));
      expect(reads.length, label).toBeGreaterThan(0);
      for (const text of reads) {
        expect(joins(text), label).toEqual(
          isTotals(text) && label !== 'by buyer county' ? NONE : expected
        );
      }
      // A shape that names a party still keys it through the join.
      expect(
        reads.some((text) => joins(text).buyer),
        label
      ).toBe(expected.buyer);
      expect(
        reads.some((text) => joins(text).supplier),
        label
      ).toBe(expected.supplier);
    }
  });

  it('hashes the supplier join of a live supplier-keyed read (CPV x county x month, 24 Nov)', async () => {
    const OFF = 'set local enable_nestloop = off';
    const YEAR: AnalysisScope = { ...AUTHORITY, year: 2025 };
    const cases: readonly [
      string,
      (source: Parameters<Parameters<typeof run>[0]>[0]) => Promise<unknown>,
      boolean,
    ][] = [
      ['by supplier', (s) => s.breakdownFor(ROUTE, YEAR, GEN, 'supplier', 10, 'value'), true],
      ['concentration', (s) => s.concentrationFor(ROUTE, YEAR, GEN, 'value'), true],
      [
        'distinct suppliers',
        (s) => s.distinctSeriesFor(ROUTE, YEAR, GEN, 'supplier', 'year', false),
        true,
      ],
      ['by authority', (s) => s.breakdownFor(ROUTE, YEAR, GEN, 'authority', 10, 'value'), false],
      [
        'distinct authorities',
        (s) => s.distinctSeriesFor(ROUTE, YEAR, GEN, 'authority', 'year', false),
        false,
      ],
      ['stats', (s) => s.statsFor(ROUTE, YEAR, GEN), false],
    ];
    // A rollup read never joins the view: the planner keeps its choice.
    const rolled = await run(
      (s) => s.breakdownFor(ROUTE, AUTHORITY, GEN, 'supplier', 10, 'value'),
      { rollups: ['da_rollup_authority_supplier_month'] }
    );
    expect((rolled.result as { isOk: () => boolean }).isOk()).toBe(true);
    expect(rolled.captured.some((query) => query.sql.includes(OFF))).toBe(false);
    for (const [label, read, hashed] of cases) {
      const statements = (await run(read)).captured.map((query) => query.sql);
      const off = statements.findIndex((text) => text.includes(OFF));
      expect(off >= 0, label).toBe(hashed);
      // Set before the read that joins the supplier, inside the read's own transaction.
      if (hashed) {
        const joined = statements.findIndex((text) =>
          text.includes(`left join "procurement_v3"."da_parties_public" s`)
        );
        expect(joined, label).toBeGreaterThan(off);
      }
    }
  });

  it('binds the buyer ids of a live supplier breakdown or concentration, read before the hash join (PROC-5AZG)', async () => {
    const OFF = 'set local enable_nestloop = off';
    const LOOKUP = 'select pp.source_name, pp.portal_party_id';
    const SUBQUERY = '(p.source_name, p.buyer_party_id) in (select';
    // A buyer with ids in both sources; the code is asked with a leading zero.
    const SCOPE: AnalysisScope = {
      grain: 'direct_acquisition',
      authorityCui: '04305857',
      cpvDivision: '45',
      year: 2025,
    };
    const buyerKeys = [
      { source_name: 'elicitatie_api_pub', portal_party_id: 'b1' },
      { source_name: 'elicitatie_api_pub', portal_party_id: 'b2' },
      { source_name: 'elicitatie_istoric_api_pub', portal_party_id: 'a1' },
    ];
    const reads: readonly [
      string,
      (s: Parameters<Parameters<typeof run>[0]>[0]) => Promise<unknown>,
    ][] = [
      ['by supplier', (s) => s.breakdownFor(ROUTE, SCOPE, GEN, 'supplier', 10, 'value')],
      ['concentration', (s) => s.concentrationFor(ROUTE, SCOPE, GEN, 'value')],
    ];
    for (const [label, read] of reads) {
      const { captured, result } = await run(read, { buyerKeys });
      expect((result as { isOk: () => boolean }).isOk(), label).toBe(true);
      const lookups = captured.filter((query) => query.sql.trimStart().startsWith(LOOKUP));
      expect(lookups, label).toHaveLength(1);
      expect(lookups[0]?.sql, label).toContain(`from "procurement_v3"."da_parties_public" pp`);
      expect(lookups[0]?.sql, label).toContain(
        "pp.party_kind = 'buyer' and pp.fiscal_code_status = 'valid'"
      );
      expect(lookups[0]?.parameters, label).toEqual(['4305857']);
      // Read before nested loops go off, so the lookup keeps the planner's choice.
      const texts = captured.map((query) => query.sql);
      expect(texts.indexOf(lookups[0]?.sql ?? ''), label).toBeLessThan(
        texts.findIndex((text) => text.includes(OFF))
      );
      // Every purchase read binds the ids per source; none reads the buyer's subquery.
      const purchases = captured.filter((query) =>
        query.sql.includes('"procurement_v3"."da_purchases" p')
      );
      expect(purchases.length, label).toBeGreaterThanOrEqual(label === 'by supplier' ? 3 : 2);
      for (const query of purchases) {
        expect(query.sql, label).not.toContain(SUBQUERY);
        expect(query.sql, label).toMatch(
          /\(\(p\.source_name = \$\d+ and p\.buyer_party_id = any\(\$\d+::text\[\]\)\) or \(p\.source_name = \$\d+ and p\.buyer_party_id = any\(\$\d+::text\[\]\)\)\)/u
        );
        expect(query.parameters, label).toEqual(
          expect.arrayContaining([
            'elicitatie_api_pub',
            ['b1', 'b2'],
            'elicitatie_istoric_api_pub',
            ['a1'],
          ])
        );
      }
    }
    // A code with no public party key matches nothing.
    const none = await run((s) => s.breakdownFor(ROUTE, SCOPE, GEN, 'supplier', 10, 'value'));
    const purchases = none.data.filter((text) =>
      text.includes('"procurement_v3"."da_purchases" p')
    );
    expect(purchases.length).toBeGreaterThanOrEqual(3);
    for (const text of purchases) {
      expect(text).toMatch(/where false and /u);
      expect(text).not.toContain('p.buyer_party_id');
    }
    // A read a rollup answers reads no keys, and every other read keeps the subquery.
    const others: readonly [
      string,
      (s: Parameters<Parameters<typeof run>[0]>[0]) => Promise<unknown>,
      readonly string[],
    ][] = [
      [
        'rolled up',
        (s) => s.breakdownFor(ROUTE, AUTHORITY, GEN, 'supplier', 10, 'value'),
        ['da_rollup_authority_supplier_month'],
      ],
      ['stats', (s) => s.statsFor(ROUTE, SCOPE, GEN), []],
      ['by cpv group', (s) => s.breakdownFor(ROUTE, SCOPE, GEN, 'cpvGroup', 10, 'value'), []],
      [
        'distinct suppliers',
        (s) => s.distinctSeriesFor(ROUTE, SCOPE, GEN, 'supplier', 'year', false),
        [],
      ],
      [
        'records',
        (s) => s.recordsFor(ROUTE, SCOPE, GEN, { sort: 'date_desc', offset: 0, limit: 25 }),
        [],
      ],
    ];
    for (const [label, read, rollups] of others) {
      const { captured, result } = await run(read, { buyerKeys, rollups });
      expect((result as { isOk: () => boolean }).isOk(), label).toBe(true);
      expect(
        captured.some((query) => query.sql.trimStart().startsWith(LOOKUP)),
        label
      ).toBe(false);
      expect(
        captured.some((query) => query.sql.includes('p.buyer_party_id = any(')),
        label
      ).toBe(false);
    }
  });

  it('reads value-bounded stats in a window as dated and undated parts (PROC-5AZG)', async () => {
    const VALUE: AnalysisScope = {
      grain: 'direct_acquisition',
      valueMin: 10000,
      valueMax: 100000,
      year: 2025,
    };
    const split = (text: string) => text.includes('d.n::text as rows');
    const MONTHS: AnalysisScope = {
      grain: 'direct_acquisition',
      valueMin: 5,
      from: '2024-03',
      to: '2025-06',
    };
    const reads: readonly [
      string,
      (s: Parameters<Parameters<typeof run>[0]>[0]) => Promise<unknown>,
    ][] = [
      ['stats', (s) => s.statsFor(ROUTE, VALUE, GEN)],
      ['stats, a minimum and a month range', (s) => s.statsFor(ROUTE, MONTHS, GEN)],
      [
        'cpv breakdown totals',
        (s) => s.breakdownFor(ROUTE, VALUE, GEN, 'cpvDivision', 10, 'value'),
      ],
      [
        'authority breakdown totals',
        (s) => s.breakdownFor(ROUTE, VALUE, GEN, 'authority', 10, 'value'),
      ],
    ];
    for (const [label, read] of reads) {
      const { data, result } = await run(read);
      expect((result as { isOk: () => boolean }).isOk(), label).toBe(true);
      const stats = data.filter((text) => text.includes('as undated_value'));
      expect(stats, label).toHaveLength(1);
      const text = stats[0] ?? '';
      expect(split(text), label).toBe(true);
      // The dated part reads only indexed columns, with no OR and no per-aggregate filter.
      expect(text, label).not.toContain(' or p.finalization_day is null');
      expect(text, label).not.toContain('filter (');
      expect(text, label).not.toMatch(
        /\bcategory_code\b|\bbuyer_party_id\b|\bsupplier_party_id\b/u
      );
      expect(text, label).toMatch(
        /where p\.counted and p\.counted_value (>=|<=) \$\d+::numeric[\s\S]* and \(p\.finalization_day is not null and p\.finalization_day >= [\s\S]*\) d,/u
      );
      expect(text.slice(0, text.indexOf(') d,')), label).not.toContain('source_name');
      expect(text, label).toMatch(
        / and \(p\.finalization_day is null and p\.source_name <> 'elicitatie_istoric_api_pub'\)\) u$/u
      );
    }
    // Anything beside the bounds and a window, or no window at all, keeps the one statement.
    const kept: readonly AnalysisScope[] = [
      { ...VALUE, cpvDivision: '45' },
      { ...VALUE, authorityCui: '4305857' },
      { ...VALUE, buyerCounty: 'CJ' },
      { grain: 'direct_acquisition', valueMin: 10000 },
      { grain: 'direct_acquisition', year: 2025 },
    ];
    for (const scope of kept) {
      const { data } = await run((s) => s.statsFor(ROUTE, scope, GEN));
      const stats = data.filter((text) => text.includes('as undated_value'));
      expect(stats, JSON.stringify(scope)).toHaveLength(1);
      expect(split(stats[0] ?? ''), JSON.stringify(scope)).toBe(false);
    }
    // Totals that join the buyer's place need the heap: one statement, as before.
    for (const dimension of ['buyerCounty', 'buyerRegion', 'buyerSiruta'] as const) {
      const { data, result } = await run((s) =>
        s.breakdownFor(ROUTE, VALUE, GEN, dimension, 10, 'value')
      );
      expect((result as { isOk: () => boolean }).isOk(), dimension).toBe(true);
      const stats = data.filter((text) => text.includes('as undated_value'));
      expect(stats, dimension).toHaveLength(1);
      expect(split(stats[0] ?? ''), dimension).toBe(false);
    }
  });

  it('chooses a records page from da_purchases alone, then probes only its rows', async () => {
    const { data } = await run((s) =>
      s.recordsFor(ROUTE, { grain: 'direct_acquisition', supplierCui: '14399840' }, GEN, {
        sort: 'date_desc',
        offset: 0,
        limit: 25,
      })
    );
    const page = data.find((text) => text.includes('as supplier_display_kind')) ?? '';
    expect(page).toMatch(
      /from \(\s+select p\.purchase_id, p\.source_name[\s\S]+from "procurement_v3"\."da_purchases" p\s+where [\s\S]+limit \$\d+ offset \$\d+\) p\s+left join lateral/u
    );
    // A geography scope reads the buyer's place in the filter: the parties join first.
    const geo = await run((s) =>
      s.recordsFor(ROUTE, { grain: 'direct_acquisition', buyerCounty: 'CJ' }, GEN, {
        sort: 'date_desc',
        offset: 0,
        limit: 25,
      })
    );
    const geoPage = geo.data.find((text) => text.includes('as supplier_display_kind')) ?? '';
    expect(geoPage).not.toMatch(/from \(\s+select p\.purchase_id/u);
    expect(geoPage).toMatch(/offset 0\) "b" on true[\s\S]+where [\s\S]+limit \$\d+ offset \$\d+$/u);
  });

  it('counts the keyed rows past the first page over the purchases alone, capped at the offset', async () => {
    const { captured } = await run((s) =>
      s.recordsFor(ROUTE, AUTHORITY, GEN, { sort: 'value_desc', offset: 50, limit: 25 })
    );
    const carry = captured.find((query) => query.sql.includes('as n from'));
    expect(carry?.sql).toContain('p.counted and p.counted_value is not null');
    expect(carry?.sql).toContain('from "procurement_v3"."da_purchases" p');
    expect(carry?.sql).not.toContain('left join');
    expect(carry?.parameters.at(-1)).toBe(50);
  });

  it.each([
    ['date_desc', 'p.finalization_day desc, p.purchase_id desc', 'p.purchase_id desc'],
    ['date_asc', 'p.finalization_day asc, p.purchase_id asc', 'p.purchase_id asc'],
  ] as const)(
    'orders a records page %s in two phases: dated rows by the index, then undated by id',
    async (sort, keyedOrder, restOrder) => {
      const { data } = await run((s) =>
        s.recordsFor(ROUTE, AUTHORITY, GEN, { sort, offset: 0, limit: 25 })
      );
      const pages = data.filter((text) => text.includes('as supplier_display_kind'));
      expect(pages).toHaveLength(2);
      expect(pages[0]).toContain('and p.finalization_day is not null');
      expect(pages[0]).toContain(`order by ${keyedOrder}`);
      expect(pages[1]).toContain('and not (p.finalization_day is not null)');
      expect(pages[1]).toContain(`order by ${restOrder}`);
      for (const text of pages) expect(text).not.toContain('is null asc');
    }
  );
});

describe('supplier names', () => {
  const row = (supplierCui: string | null) => ({
    id: 'a',
    date: '2025-01-01',
    authority_cui: '4305857',
    authority_name: 'PRIMARIA',
    supplier_cui: supplierCui,
    supplier_display_kind: supplierCui === null ? 'natural_person' : 'company',
    value_ron: '1.00',
    status: 'accepted',
    cpv_code: null,
    cpv_label: null,
  });

  it('without the names grant, withholds every records-page supplier (never the registry)', async () => {
    const { result, captured } = await run(
      (s) => s.recordsFor(ROUTE, AUTHORITY, GEN, { sort: 'date_desc', offset: 0, limit: 25 }),
      {
        records: [row('14399840'), row(null)],
        names: [{ code: '14399840', name: 'FIRMA REGISTRY SRL' }],
      }
    );
    const page = (
      result as {
        _unsafeUnwrap: () => {
          rows: {
            supplierCui: string | null;
            supplierName: string | null;
            supplierDisplayKind: string | null;
          }[];
        };
      }
    )._unsafeUnwrap();
    // PROC-DG0B (root, 28 Nov): the registry rule would bypass code_shown, so it is gone.
    expect(page.rows.map((r) => [r.supplierCui, r.supplierDisplayKind, r.supplierName])).toEqual([
      [null, 'natural_person', null],
      [null, 'natural_person', null],
    ]);
    expect(captured.some((q) => q.sql.includes('party_public_names'))).toBe(false);
  });

  it('withholds a records-page supplier with no names-view row (not yet named)', async () => {
    const { result } = await run(
      (s) => s.recordsFor(ROUTE, AUTHORITY, GEN, { sort: 'date_desc', offset: 0, limit: 25 }),
      { records: [row('14399840'), row('2000002')], view: CLEARED_VIEW }
    );
    const page = (
      result as {
        _unsafeUnwrap: () => {
          rows: { supplierCui: string | null; supplierName: string | null }[];
        };
      }
    )._unsafeUnwrap();
    expect(page.rows.map((r) => [r.supplierCui, r.supplierName])).toEqual([
      ['14399840', 'FIRMA VIEW SRL'],
      [null, null],
    ]);
  });

  it('with supplier_names_public readable, serves each disclosed supplier its naming', async () => {
    const { result, captured } = await run(
      (s) => s.recordsFor(ROUTE, AUTHORITY, GEN, { sort: 'date_desc', offset: 0, limit: 25 }),
      {
        records: [row('14399840'), row('2000002'), row('3000003'), row('4000004'), row(null)],
        names: [{ code: '14399840', name: 'FIRMA REGISTRY SRL' }],
        view: [
          {
            code: '14399840',
            naming: 'named',
            display_name: 'FIRMA REGISTRY SRL',
            code_shown: true,
          },
          { code: '2000002', naming: 'masked', display_name: 'EXEMPLU M*** PFA', code_shown: true },
          { code: '3000003', naming: 'withheld', display_name: null, code_shown: true },
          { code: '4000004', naming: 'named', display_name: 'ALTA FIRMA SRL', code_shown: false },
        ],
      }
    );
    const page = (
      result as {
        _unsafeUnwrap: () => {
          rows: {
            supplierCui: string | null;
            supplierName: string | null;
            supplierDisplayKind: string | null;
          }[];
        };
      }
    )._unsafeUnwrap();
    expect(page.rows.map((r) => [r.supplierCui, r.supplierDisplayKind, r.supplierName])).toEqual([
      ['14399840', 'company', 'FIRMA REGISTRY SRL'],
      ['2000002', 'person_masked', 'EXEMPLU M*** PFA'],
      ['3000003', 'code_only', null],
      // A code the view may not show: served like a supplier D6 withholds.
      [null, 'natural_person', null],
      [null, 'natural_person', null],
    ]);
    expect(captured.some((q) => q.sql.includes('party_public_names'))).toBe(false);
    const lookup = captured.find((q) => q.sql.includes('supplier_names_public'));
    expect(lookup?.parameters).toEqual([['14399840', '2000002', '3000003', '4000004']]);
  });

  it('looks up no name when the page names no supplier', async () => {
    const { captured } = await run(
      (s) => s.recordsFor(ROUTE, AUTHORITY, GEN, { sort: 'date_desc', offset: 0, limit: 25 }),
      { records: [row(null)] }
    );
    expect(captured.some((q) => q.sql.includes('party_public_names'))).toBe(false);
  });
});

describe('scope', () => {
  it('sums counted values only and never the reported value', async () => {
    const { sql } = await run((s) => s.statsFor(ROUTE, AUTHORITY, GEN));
    expect(sql).toContain('sum(p.counted_value) filter');
    expect(sql).not.toContain('reported_value');
  });

  it('joins buyer geography only when a buyer place is asked for', async () => {
    const plain = await run((s) => s.statsFor(ROUTE, AUTHORITY, GEN));
    expect(plain.sql).not.toContain('core.territories');
    const placed = await run((s) =>
      s.statsFor(ROUTE, { grain: 'direct_acquisition', buyerCounty: 'CJ' }, GEN)
    );
    expect(placed.sql).toContain('left join core.territories t');
    expect(placed.sql).toContain("t.privacy_class = 'public'");
    expect(placed.sql).toContain('t.county_code = $');
  });

  it.each([
    [{ q: 'beton' }, 'q'],
    [{ supplierCounty: 'CJ' }, 'supplierCounty'],
    [{ status: 'accepted' }, 'status'],
  ] as const)('refuses %j without a data query', async (extra, field) => {
    const { result, data } = await run((s) =>
      s.statsFor(ROUTE, { grain: 'direct_acquisition', ...extra }, GEN)
    );
    const error = (
      result as { _unsafeUnwrapErr: () => { type: string; field?: string } }
    )._unsafeUnwrapErr();
    expect(error.type).toBe('InvalidInput');
    expect(error.field).toBe(field);
    expect(data).toEqual([]);
  });

  it('bounds the period on finalization_day and keeps undated rows for disclosure', async () => {
    const { sql } = await run((s) => s.statsFor(ROUTE, { ...AUTHORITY, year: 2025 }, GEN));
    expect(sql).toMatch(
      /p\.finalization_day >= \$\d+::date and p\.finalization_day < \$\d+::date/u
    );
    expect(sql).toContain(
      "or (p.finalization_day is null and p.source_name <> 'elicitatie_istoric_api_pub'))"
    );
  });
});

describe('the publication-keyed cache', () => {
  const unfiltered = (source: ReturnType<typeof makeDaV3AnalysisSource>) =>
    source.statsFor(ROUTE, {}, GEN);

  const world = () => {
    const state = { build: BUILD, rowsReads: 0, publishAfterRows: false };
    const captured: CapturedQuery[] = [];
    const db = makeCapturingDb(captured, {
      respond: (text) => {
        if (
          text.includes('as disclosed_column') &&
          !text.includes('as build_id') &&
          !text.includes('as as_of')
        )
          return [{ disclosed_column: 'absent', disclosure_readable: true, readable_rollups: [] }];
        if (text.includes('as build_id'))
          return [
            { build_id: state.build, as_of: null, privacy: true, disclosed_column: 'absent' },
          ];
        if (text.includes('has_table_privilege')) return [{ present: true }];
        if (text.includes('as rows')) {
          state.rowsReads += 1;
          // A nightly publish lands while this fill is in flight.
          if (state.publishAfterRows) state.build = '1763435499999999';
          return [
            {
              rows: '0',
              with_value: '0',
              awarded: null,
              min_month: null,
              max_month: null,
              undated_count: '0',
              undated_value: null,
            },
          ];
        }
        return [];
      },
    });
    return { state, captured, source: makeDaV3AnalysisSource(db, noNaturalPersonForms) };
  };

  it('never returns a scoped (uncached) read that a publish overtook', async () => {
    const { state, source } = world();
    expect((await source.statsFor(ROUTE, AUTHORITY, GEN)).isOk()).toBe(true);
    state.publishAfterRows = true;
    const overtaken = await source.statsFor(ROUTE, AUTHORITY, GEN);
    expect(overtaken.isErr() && overtaken.error.type).toBe('ServiceUnavailable');
    expect(overtaken.isErr() && overtaken.error.message).toContain('republished');
  });

  it('never returns a records page that a publish overtook', async () => {
    let build = BUILD;
    const db = makeCapturingDb([], {
      respond: (text) => {
        if (
          text.includes('as disclosed_column') &&
          !text.includes('as build_id') &&
          !text.includes('as as_of')
        )
          return [{ disclosed_column: 'absent', disclosure_readable: true, readable_rollups: [] }];
        if (text.includes('as build_id'))
          return [{ build_id: build, as_of: null, privacy: true, disclosed_column: 'absent' }];
        if (text.includes('has_table_privilege')) return [{ present: true }];
        if (text.includes('as total')) {
          // The page is read; a nightly publish lands before the answer leaves.
          build = '1763435499999999';
          return [{ total: '1' }];
        }
        return [];
      },
    });
    const page = await makeDaV3AnalysisSource(db, noNaturalPersonForms).recordsFor(
      ROUTE,
      AUTHORITY,
      GEN,
      {
        sort: 'date_desc',
        offset: 0,
        limit: 25,
      }
    );
    expect(page.isErr() && page.error.message).toContain('republished');
  });

  it.each([
    ['revoked after a read that could name suppliers', true, false],
    ['unreadable throughout (everyone withheld)', false, true],
  ] as const)(
    'a scoped read with the supplier_disclosure grant %s',
    async (_label, before, served) => {
      let readable = before;
      const db = makeCapturingDb([], {
        respond: (text) => {
          if (
            text.includes('as disclosed_column') &&
            !text.includes('as build_id') &&
            !text.includes('as as_of')
          )
            return [
              { disclosed_column: 'absent', disclosure_readable: readable, readable_rollups: [] },
            ];
          if (text.includes('as build_id'))
            return [
              { build_id: BUILD, as_of: null, privacy: readable, disclosed_column: 'absent' },
            ];
          if (text.includes('has_table_privilege')) return [{ present: readable }];
          if (text.includes('as rows')) {
            readable = false; // the grant is revoked once the rows are read
            return [{ rows: '1', with_value: '1', awarded: '5', undated_count: '0' }];
          }
          return [];
        },
      });
      const read = await makeDaV3AnalysisSource(db, noNaturalPersonForms).statsFor(
        ROUTE,
        AUTHORITY,
        GEN
      );
      expect(read.isOk()).toBe(served);
      if (read.isErr()) expect(read.error.message).toContain('republished');
    }
  );

  it('never returns a records page read with the supplier_disclosure grant later revoked', async () => {
    let readable = true;
    const db = makeCapturingDb([], {
      respond: (text) => {
        if (
          text.includes('as disclosed_column') &&
          !text.includes('as build_id') &&
          !text.includes('as as_of')
        )
          return [
            { disclosed_column: 'absent', disclosure_readable: readable, readable_rollups: [] },
          ];
        if (text.includes('as build_id'))
          return [{ build_id: BUILD, as_of: null, privacy: readable, disclosed_column: 'absent' }];
        if (text.includes('has_table_privilege')) return [{ present: readable }];
        if (text.includes('as total')) {
          readable = false; // the page could name suppliers; the grant is revoked after it
          return [{ total: '1' }];
        }
        return [];
      },
    });
    const page = await makeDaV3AnalysisSource(db, noNaturalPersonForms).recordsFor(
      ROUTE,
      AUTHORITY,
      GEN,
      {
        sort: 'date_desc',
        offset: 0,
        limit: 25,
      }
    );
    expect(page.isErr() && page.error.message).toContain('republished');
  });

  it('probes the build and the supplier_disclosure grant in one statement', async () => {
    const { captured, source } = world();
    await unfiltered(source);
    const probes = captured.filter(
      (q) => q.sql.includes('as build_id') && q.sql.includes('has_table_privilege')
    );
    expect(probes.length).toBeGreaterThanOrEqual(2); // before the lookup and after the fill
  });

  it('shares one read between identical concurrent misses', async () => {
    const { state, source } = world();
    await Promise.all([unfiltered(source), unfiltered(source), unfiltered(source)]);
    expect(state.rowsReads).toBe(1);
  });

  describe('questions with an institution or a firm', () => {
    const filtered = (
      source: ReturnType<typeof makeDaV3AnalysisSource>,
      scope: Partial<AnalysisScope> = {}
    ) => source.statsFor(ROUTE, { ...AUTHORITY, ...scope }, GEN);
    /** The probes after the last read of rows. */
    const settling = (captured: readonly CapturedQuery[]): number => {
      const texts = captured.map((query) => query.sql);
      const rows = texts.map((text) => text.includes('as rows')).lastIndexOf(true);
      return texts.slice(rows + 1).filter((text) => text.includes('as build_id')).length;
    };

    it('equal ones that arrive together share one read, and each is settled by itself', async () => {
      const { state, captured, source } = world();
      const answers = await Promise.all([filtered(source), filtered(source), filtered(source)]);
      expect(state.rowsReads).toBe(1);
      expect(answers.every((answer) => answer.isOk())).toBe(true);
      expect(settling(captured)).toBe(3);
    });

    it('nothing is kept: a later one reads again, and so does any other question', async () => {
      const { state, source } = world();
      await filtered(source);
      await filtered(source);
      expect(state.rowsReads).toBe(2);
      await Promise.all([
        filtered(source),
        filtered(source, { year: 2025 }),
        filtered(source, { authorityCui: '4267117' }),
      ]);
      expect(state.rowsReads).toBe(5);
    });

    it('a publish during the shared read refuses every one of them', async () => {
      const { state, source } = world();
      state.publishAfterRows = true;
      const answers = await Promise.all([filtered(source), filtered(source)]);
      expect(state.rowsReads).toBe(1);
      for (const answer of answers)
        expect(answer.isErr() && answer.error.message).toContain('republished');
    });

    /** Two equal questions, the second asked while the first reads its rows. */
    const second = async (scope: Partial<AnalysisScope>, disclosure: readonly boolean[]) => {
      let reads = 0;
      let readable = disclosure[0] === true;
      let later: ReturnType<typeof filtered> | undefined;
      const source: ReturnType<typeof makeDaV3AnalysisSource> = makeDaV3AnalysisSource(
        makeCapturingDb([], {
          respond: (text) => {
            if (text.includes('as rows')) {
              reads += 1;
              readable = disclosure[1] === true;
              later ??= filtered(source, scope);
              return [{ rows: '0', with_value: '0', awarded: null, undated_count: '0' }];
            }
            if (text.includes('as build_id'))
              return [
                { build_id: BUILD, as_of: null, privacy: readable, disclosed_column: 'absent' },
              ];
            if (text.includes('as disclosed_column'))
              return [
                {
                  disclosed_column: 'absent',
                  disclosure_readable: readable,
                  readable_rollups: [],
                },
              ];
            return [];
          },
        }),
        noNaturalPersonForms
      );
      const first = await filtered(source, scope);
      return { first, later: await later, reads };
    };

    it('a question with a supplier is never shared: its clearance belongs to its own read', async () => {
      expect((await second({ supplierCui: '14399840' }, [true, true])).reads).toBe(2);
      expect((await second({}, [true, true])).reads).toBe(1);
    });

    it('a gate that opened during the read refuses the one that joined, not the first', async () => {
      const { first, later, reads } = await second({}, [false, true]);
      expect(reads).toBe(1);
      expect(first.isOk()).toBe(true);
      expect(later?.isErr() === true && later.error.message).toContain('republished');
    });

    it('a failed read is not kept either', async () => {
      let fail = true;
      const { state } = world();
      const db = makeCapturingDb([], {
        respond: (text) => {
          if (text.includes('as rows')) {
            state.rowsReads += 1;
            if (fail) throw new Error('canceling statement due to statement timeout');
          }
          if (text.includes('as build_id'))
            return [{ build_id: BUILD, as_of: null, privacy: true, disclosed_column: 'absent' }];
          if (text.includes('as disclosed_column'))
            return [
              { disclosed_column: 'absent', disclosure_readable: true, readable_rollups: [] },
            ];
          return text.includes('as rows')
            ? [{ rows: '0', with_value: '0', awarded: null, undated_count: '0' }]
            : [];
        },
      });
      const source = makeDaV3AnalysisSource(db, noNaturalPersonForms);
      const failed = await Promise.all([filtered(source), filtered(source)]);
      expect(failed.every((answer) => answer.isErr())).toBe(true);
      expect(state.rowsReads).toBe(1);
      fail = false;
      expect((await filtered(source)).isOk()).toBe(true);
      expect(state.rowsReads).toBe(2);
    });
  });

  it('never keeps a fill whose build stopped being current while it ran', async () => {
    const { state, source } = world();
    state.publishAfterRows = true;
    // Never served either: its rows and key are from a publication now known stale.
    const overtaken = await unfiltered(source);
    expect(overtaken.isErr() && overtaken.error.type).toBe('ServiceUnavailable');
    expect(overtaken.isErr() && overtaken.error.message).toContain('republished');
    state.publishAfterRows = false;
    state.build = BUILD;
    await unfiltered(source);
    expect(state.rowsReads).toBe(2);
  });

  it('reuses an unfiltered answer only while the build is current and supplier_disclosure is readable', async () => {
    const reads = async (options: { privacy?: boolean; build?: string }) => {
      const { captured } = await run(async (source) => {
        await unfiltered(source);
        await unfiltered(source);
      }, options);
      return captured.filter((q) => q.sql.includes('as rows')).length;
    };
    expect(await reads({})).toBe(1);
    // Unreadable (revoked grant): never served from or stored in the cache.
    expect(await reads({ privacy: false })).toBe(2);
    // A newer publication than the request's build: no cache.
    expect(await reads({ build: '1763435499999999' })).toBe(0);
  });
});

describe('naming step 2b: the explicit D6 column', () => {
  const SUPPLIER: AnalysisScope = { grain: 'direct_acquisition', supplierCui: '14399840' };
  const records = (s: ReturnType<typeof makeDaV3AnalysisSource>) =>
    s.recordsFor(ROUTE, AUTHORITY, GEN, { sort: 'date_desc', offset: 0, limit: 25 });

  it('without da_parties_public.supplier_disclosed, reads exactly as before', async () => {
    for (const read of [
      records,
      (s: ReturnType<typeof makeDaV3AnalysisSource>) => s.statsFor(ROUTE, SUPPLIER, GEN),
      (s: ReturnType<typeof makeDaV3AnalysisSource>) =>
        s.breakdownFor(ROUTE, AUTHORITY, GEN, 'supplier', 10, 'value'),
    ]) {
      const { data } = await run(read);
      const text = data.join('\n');
      expect(text).not.toContain('supplier_disclosed');
      expect(text).not.toContain("'undisclosed'");
    }
  });

  it('withholds every supplier when the column exists but cannot be read', async () => {
    const scoped = await run((s) => s.statsFor(ROUTE, SUPPLIER, GEN), {
      disclosedColumn: 'denied',
    });
    expect(scoped.sql).not.toContain('pp.party_kind');
    expect(scoped.data.join('\n')).not.toContain('supplier_disclosed');
    const page = await run(records, {
      disclosedColumn: 'denied',
      records: [undisclosedRow('2000002')],
      view: [
        { code: '2000002', naming: 'named', display_name: 'FIRMA EXEMPLU SRL', code_shown: true },
      ],
    });
    // The page never marks a row shown, and names no supplier (D6 unreadable).
    expect(page.data.join('\n')).not.toContain('supplier_disclosed');
    expect(page.sql).not.toContain("'undisclosed'");
    expect(page.sql).toMatch(/case when false then s\.fiscal_code_clean end as supplier_cui/u);
  });

  it('with it, a supplier scope and every live supplier key require it', async () => {
    const scoped = await run((s) => s.statsFor(ROUTE, SUPPLIER, GEN), {
      disclosedColumn: true,
      view: CLEARED_VIEW,
    });
    expect(scoped.sql).toContain('and pp.supplier_disclosed is true)');
    const ranked = await run(
      (s) => s.breakdownFor(ROUTE, AUTHORITY, GEN, 'supplier', 10, 'value'),
      {
        disclosedColumn: true,
      }
    );
    expect(ranked.sql).toContain('and s.supplier_disclosed is true) then s.fiscal_code_clean');
    expect(ranked.sql).not.toContain('supplier_disclosed is false');
    const page = await run(records, { disclosedColumn: true });
    expect(page.sql).toContain("and s.supplier_disclosed is false) then 'undisclosed'");
    expect(page.sql).toContain('x.supplier_disclosed');
  });

  const undisclosedRow = (cui: string) => ({
    id: cui,
    date: '2025-01-01',
    authority_cui: '4305857',
    authority_name: 'PRIMARIA',
    supplier_cui: cui,
    supplier_display_kind: 'undisclosed',
    value_ron: '1.00',
    status: 'accepted',
    cpv_code: null,
    cpv_label: null,
  });
  interface Page {
    _unsafeUnwrap: () => {
      rows: {
        supplierCui: string | null;
        supplierName: string | null;
        supplierDisplayKind: string | null;
      }[];
    };
  }
  const served = (result: unknown) =>
    (result as Page)
      ._unsafeUnwrap()
      .rows.map((r) => [r.supplierCui, r.supplierDisplayKind, r.supplierName]);

  it('serves a records row that only shows its code by its view naming, else withheld', async () => {
    const { result } = await run(records, {
      disclosedColumn: true,
      records: [
        undisclosedRow('2000002'),
        undisclosedRow('3000003'),
        undisclosedRow('4000004'),
        undisclosedRow('5000005'),
      ],
      view: [
        { code: '2000002', naming: 'masked', display_name: 'EXEMPLU M*** PFA', code_shown: true },
        { code: '3000003', naming: 'named', display_name: 'FIRMA EXEMPLU SRL', code_shown: true },
        { code: '5000005', naming: 'masked', display_name: 'EXEMPLU M*** PFA', code_shown: false },
      ],
    });
    expect(served(result)).toEqual([
      ['2000002', 'person_masked', 'EXEMPLU M*** PFA'],
      // A registry name outside the gate is never served.
      ['3000003', 'code_only', null],
      // No view row, or a code the view hides: withheld.
      [null, 'natural_person', null],
      [null, 'natural_person', null],
    ]);
  });

  it('withholds a row that only shows a code longer than an organization code', async () => {
    const person = SYNTHETIC_CNP;
    const { result } = await run(records, {
      disclosedColumn: true,
      records: [undisclosedRow(person)],
      view: [
        { code: person, naming: 'masked', display_name: 'EXEMPLU M*** PFA', code_shown: true },
      ],
    });
    expect(served(result)).toEqual([[null, 'natural_person', null]]);
  });

  it('withholds every row that only shows its code before the names grant', async () => {
    const { result } = await run(records, {
      disclosedColumn: true,
      records: [undisclosedRow('2000002')],
      names: [{ code: '2000002', name: 'FIRMA EXEMPLU SRL' }],
    });
    expect(served(result)).toEqual([[null, 'natural_person', null]]);
  });
});

describe('naming step 2b: the D6 column in the cache key and the after-read check', () => {
  const ROWS = [
    {
      rows: '0',
      with_value: '0',
      awarded: null,
      min_month: null,
      max_month: null,
      undated_count: '0',
      undated_value: null,
    },
  ];
  const world = () => {
    const state = { column: 'absent', rowsReads: 0, flipAfterRows: null as string | null };
    const db = makeCapturingDb([], {
      respond: (text) => {
        if (text.includes('as build_id'))
          return [{ build_id: BUILD, as_of: null, privacy: true, disclosed_column: state.column }];
        if (text.includes('as disclosed_column'))
          return [
            { disclosed_column: state.column, disclosure_readable: true, readable_rollups: [] },
          ];
        if (text.includes('has_table_privilege')) return [{ present: true }];
        if (text.includes('as rows')) {
          state.rowsReads += 1;
          if (state.flipAfterRows !== null) state.column = state.flipAfterRows;
          return ROWS;
        }
        return [];
      },
    });
    return { state, source: makeDaV3AnalysisSource(db, noNaturalPersonForms) };
  };
  const unfiltered = (source: ReturnType<typeof makeDaV3AnalysisSource>) =>
    source.statsFor(ROUTE, {}, GEN);

  it('keys a cached answer by the column state: a new state reads again', async () => {
    const { state, source } = world();
    await unfiltered(source);
    await unfiltered(source);
    expect(state.rowsReads).toBe(1);
    state.column = 'readable';
    await unfiltered(source);
    expect(state.rowsReads).toBe(2);
    await unfiltered(source);
    expect(state.rowsReads).toBe(2);
  });

  it('never caches or serves an answer while the column cannot be read', async () => {
    const { state, source } = world();
    state.column = 'denied';
    await unfiltered(source);
    await unfiltered(source);
    expect(state.rowsReads).toBe(2);
  });

  it('refuses (repeat) a read the column changed under, cached or not', async () => {
    for (const read of [
      unfiltered,
      (s: ReturnType<typeof makeDaV3AnalysisSource>) => s.statsFor(ROUTE, AUTHORITY, GEN),
    ]) {
      const { state, source } = world();
      state.flipAfterRows = 'readable';
      const overtaken = await read(source);
      expect(overtaken.isErr() && overtaken.error.message).toContain('republished');
    }
  });
});

describe('the totals of a live breakdown', () => {
  const category: AnalysisScope = { grain: 'direct_acquisition', cpvDivision: '33', year: 2025 };
  const scopes = {
    authority: { ...category, supplierCui: '14399840' },
    supplier: { ...category, valueMin: 1 },
  };
  const partiesJoined = (text: string) =>
    /join "procurement_v3"\."da_parties_public" [bs]\b/u.test(text);

  it.each(['authority', 'supplier'] as const)(
    'by %s: read no party, which would add nothing to them',
    async (dimension) => {
      const { data, result } = await run(
        (s) => s.breakdownFor(ROUTE, scopes[dimension], GEN, dimension, 3, 'value'),
        { view: CLEARED_VIEW }
      );
      expect((result as { isOk: () => boolean }).isOk()).toBe(true);
      const totals = data.filter(
        (text) => text.includes('as min_month') || text.includes('as rows')
      );
      expect(totals.length).toBeGreaterThan(0);
      for (const text of totals) {
        expect(text).toContain('"da_purchases" p');
        expect(partiesJoined(text)).toBe(false);
      }
      // The ranking itself still names its parties.
      const ranking = data.filter((text) => text.includes('as key'));
      expect(ranking).toHaveLength(1);
      expect(partiesJoined(ranking[0]!)).toBe(true);
    }
  );
});

describe('a supplier on live purchases', () => {
  const scope: AnalysisScope = {
    grain: 'direct_acquisition',
    supplierCui: '0014399840',
    buyerSiruta: '54975',
    from: '2025-06',
    to: '2026-11',
  };
  /** A supplier and a CPV code by institution: no monthly table holds the three. */
  const withoutPlace: AnalysisScope = {
    grain: 'direct_acquisition',
    supplierCui: '0014399840',
    from: '2025-06',
    to: '2026-11',
  };
  const category: AnalysisScope = { ...withoutPlace, cpvDivision: '33' };
  const keys = [
    { source_name: 'current', portal_party_id: 'p1' },
    { source_name: 'current', portal_party_id: 'p2' },
    { source_name: 'archive', portal_party_id: 'p1' },
  ];
  type Source = ReturnType<typeof makeDaV3AnalysisSource>;
  const reads: [string, (s: Source) => Promise<unknown>][] = [
    ['stats', (s) => s.statsFor(ROUTE, scope, GEN)],
    ['counts', (s) => s.seriesFor(ROUTE, scope, GEN, 'recordCount')],
    ['amounts', (s) => s.seriesFor(ROUTE, scope, GEN, 'valueAwardedSum')],
    ['breakdown', (s) => s.breakdownFor(ROUTE, scope, GEN, 'cpvDivision', 10, 'value')],
    ['distincts', (s) => s.distinctSeriesFor(ROUTE, scope, GEN, 'authority', 'year', false)],
    ['concentration', (s) => s.concentrationFor(ROUTE, scope, GEN, 'value')],
    [
      'a category by institution',
      (s) => s.breakdownFor(ROUTE, category, GEN, 'authority', 3, 'value'),
    ],
    [
      'a category by county',
      (s) => s.breakdownFor(ROUTE, category, GEN, 'buyerCounty', 3, 'value'),
    ],
    [
      'a category’s institutions',
      (s) => s.distinctSeriesFor(ROUTE, category, GEN, 'authority', 'year', false),
    ],
  ];
  it.each(reads)(
    '%s binds only cleared source and ID pairs once in the snapshot',
    async (_label, read) => {
      const { captured, isolation, result } = await run(read, {
        view: CLEARED_VIEW,
        supplierKeys: keys,
        disclosedColumn: true,
        rollups: ['da_rollup_supplier_cpv_month', 'da_rollup_authority_supplier_month'],
      });
      expect((result as { isOk: () => boolean }).isOk()).toBe(true);
      expect(isolation).toEqual(['repeatable read read only']);
      const lookup = captured.filter((q) => q.sql.includes("pp.party_kind = 'supplier'"));
      expect(lookup).toHaveLength(1);
      expect(lookup[0]?.parameters).toEqual(['14399840']);
      expect(lookup[0]?.sql).toContain("pp.fiscal_code_status = 'valid'");
      expect(lookup[0]?.sql).toContain('pp.supplier_disclosed is true');
      const clearance = captured.findIndex((q) => q.sql.includes('v.code_shown'));
      expect(clearance).toBeGreaterThan(0);
      expect(captured.indexOf(lookup[0]!)).toBeGreaterThan(clearance);
      const purchases = captured.filter((q) => q.sql.includes('"da_purchases" p'));
      expect(purchases.length).toBeGreaterThan(0);
      for (const stmt of purchases) {
        expect(stmt.sql.match(/p\.supplier_party_id = any\(/gu)).toHaveLength(2);
        expect(stmt.sql).not.toContain('p.supplier_party_id) in (select');
        expect(stmt.parameters).toEqual(
          expect.arrayContaining(['current', ['p1', 'p2'], 'archive', ['p1']])
        );
        expect(stmt.parameters[stmt.parameters.indexOf('current') + 1]).toEqual(['p1', 'p2']);
        expect(stmt.parameters[stmt.parameters.indexOf('archive') + 1]).toEqual(['p1']);
      }
    }
  );

  it('joins the buyers of a category as one hash, after the keys and before any purchase', async () => {
    const OFF = 'set local enable_nestloop = off';
    for (const [label, read] of reads) {
      const { captured } = await run(read, {
        view: CLEARED_VIEW,
        supplierKeys: keys,
        rollups: ['da_rollup_supplier_cpv_month', 'da_rollup_authority_supplier_month'],
      });
      const at = (text: string) => captured.findIndex((q) => q.sql.includes(text));
      // A locality keeps the planner's choice.
      expect(at(OFF) >= 0, label).toBe(label.startsWith('a category') || label === 'concentration');
      if (!label.startsWith('a category')) continue;
      // After the supplier's keys, which keep the planner's choice, and before any purchase.
      expect(at(OFF), label).toBeGreaterThan(at("pp.party_kind = 'supplier'"));
      expect(at(OFF), label).toBeLessThan(at('"da_purchases" p'));
    }
  });

  it('leaves one buyer’s category to the planner, which starts from the smaller side', async () => {
    const one: AnalysisScope = { ...category, authorityCui: '4305857' };
    for (const read of [
      (s: Source) => s.statsFor(ROUTE, one, GEN),
      (s: Source) => s.seriesFor(ROUTE, one, GEN, 'recordCount'),
      (s: Source) => s.breakdownFor(ROUTE, one, GEN, 'cpvClass', 3, 'value'),
    ]) {
      const { captured } = await run(read, { view: CLEARED_VIEW, supplierKeys: keys });
      const purchases = captured.filter((q) => q.sql.includes('"da_purchases" p'));
      expect(purchases.length).toBeGreaterThan(0);
      for (const { sql } of purchases) {
        expect(sql).toContain('(p.source_name, p.supplier_party_id) in (select');
        expect(sql).toContain('(p.source_name, p.buyer_party_id) in (select');
      }
      expect(captured.some((q) => q.sql.includes('enable_nestloop'))).toBe(false);
    }
  });

  it('looks up no key for a category a monthly table answers', async () => {
    const { captured } = await run((s) => s.statsFor(ROUTE, category, GEN), {
      view: CLEARED_VIEW,
      supplierKeys: keys,
      rollups: ['da_rollup_supplier_cpv_month'],
    });
    expect(captured.some((q) => q.sql.includes("pp.party_kind = 'supplier'"))).toBe(false);
    expect(captured.some((q) => q.sql.includes('"da_rollup_supplier_cpv_month" r'))).toBe(true);
    expect(captured.some((q) => q.sql.includes('enable_nestloop'))).toBe(false);
  });

  it.each([
    ['cpvDivision', '33'],
    ['cpvGroup', '331'],
    ['cpvClass', '3310'],
    ['cpvCategory', '33100'],
    ['cpvCode', '33100000'],
  ])('binds the keys for a category at every level: %s', async (level, code) => {
    const { captured, result } = await run(
      (s) =>
        s.breakdownFor(ROUTE, { ...withoutPlace, [level]: code }, GEN, 'authority', 3, 'value'),
      { view: CLEARED_VIEW, supplierKeys: keys }
    );
    expect((result as { isOk: () => boolean }).isOk()).toBe(true);
    const purchases = captured.filter((q) => q.sql.includes('"da_purchases" p'));
    expect(purchases).toHaveLength(3);
    for (const { sql } of purchases) expect(sql).toContain('p.supplier_party_id = any(');
  });

  it.each([
    ['a locality', scope],
    ['a category', category],
  ])('fails closed without public keys or a readable gate: %s', async (_label, asked) => {
    for (const options of [
      { view: CLEARED_VIEW, supplierKeys: [] },
      { view: [], supplierKeys: keys },
      { view: CLEARED_VIEW, supplierKeys: keys, privacy: false },
      { view: CLEARED_VIEW, supplierKeys: keys, disclosedColumn: 'denied' as const },
    ]) {
      const { captured } = await run(
        (s) => s.breakdownFor(ROUTE, asked, GEN, 'buyerCounty', 3, 'value'),
        options
      );
      const facts = captured.filter((q) => q.sql.includes('"da_purchases" p'));
      expect(facts.length).toBeGreaterThan(0);
      for (const { sql } of facts) expect(sql).toMatch(/(?:where|and) false\b/u);
      if (options.supplierKeys.length !== 0)
        expect(captured.some((q) => q.sql.includes("pp.party_kind = 'supplier'"))).toBe(false);
    }
  });
});

describe('PROC-DG0B: a supplier scope reads only a code the names view clears', () => {
  const SCOPED: AnalysisScope = { grain: 'direct_acquisition', supplierCui: '14399840' };
  type Source = ReturnType<typeof makeDaV3AnalysisSource>;
  const SHAPES: [string, (s: Source) => Promise<unknown>][] = [
    ['stats', (s) => s.statsFor(ROUTE, SCOPED, GEN)],
    ['series', (s) => s.seriesFor(ROUTE, SCOPED, GEN, 'recordCount')],
    ['distinct series', (s) => s.distinctSeriesFor(ROUTE, SCOPED, GEN, 'authority', 'year', false)],
    ['breakdown', (s) => s.breakdownFor(ROUTE, SCOPED, GEN, 'cpvDivision', 10, 'value')],
    ['concentration', (s) => s.concentrationFor(ROUTE, SCOPED, GEN, 'value')],
    [
      'records',
      (s) => s.recordsFor(ROUTE, SCOPED, GEN, { sort: 'date_desc', offset: 0, limit: 25 }),
    ],
  ];
  const BLOCKED: [string, readonly Record<string, unknown>[] | undefined][] = [
    ['no view row', []],
    ['code_shown false', [{ ...CLEARED_VIEW[0], code_shown: false }]],
    ['code_shown null', [{ ...CLEARED_VIEW[0], code_shown: null }]],
    ['the view not readable', undefined],
  ];

  it.each(SHAPES)('%s: a cleared code is matched by its party ids', async (_label, read) => {
    const { sql, captured } = await run(read, { view: CLEARED_VIEW });
    expect(sql).toContain('pp.party_kind');
    // Looked up in the read's own snapshot, before the read.
    const texts = captured.map((q) => q.sql);
    const lookup = texts.findIndex((text) => text.includes('v.code_shown'));
    expect(lookup).toBeGreaterThan(texts.findIndex((text) => text.includes('as build_id')));
    expect(lookup).toBeLessThan(texts.findIndex((text) => text.includes('pp.party_kind')));
  });

  for (const [why, view] of BLOCKED)
    it.each(SHAPES)(`${why}, %s: matches nothing, never the registry`, async (_label, read) => {
      const { sql, result, data } = await run(read, view === undefined ? {} : { view });
      expect((result as { isOk: () => boolean }).isOk()).toBe(true);
      expect(sql).not.toContain('pp.party_kind');
      expect(sql).not.toContain('party_public_names');
      // The scope is constant false (fail closed), never dropped: every fact read matches no row.
      const reads = data.filter(
        (text) =>
          /\bwhere\b/u.test(text) &&
          !text.includes('v.code_shown') &&
          !text.includes('has_table_privilege') &&
          !text.includes('from unnest')
      );
      expect(reads.length).toBeGreaterThan(0);
      for (const text of reads) expect(text).toMatch(/\band false\b|\bwhere false\b/u);
    });

  it('a rollup supplier scope also needs the clearance', async () => {
    const cleared = await run((s) => s.statsFor(ROUTE, SCOPED, GEN), {
      rollups: ['da_rollup_supplier_month'],
      view: CLEARED_VIEW,
    });
    expect(cleared.sql).toContain('r.supplier_ref = (select sp.supplier_id');
    const blocked = await run((s) => s.statsFor(ROUTE, SCOPED, GEN), {
      rollups: ['da_rollup_supplier_month'],
      view: [],
    });
    expect(blocked.sql).not.toContain('r.supplier_ref = (select sp.supplier_id');
    // Constant false on the rollup read itself, never a dropped scope.
    const rollupRead = blocked.data.find((text) =>
      text.includes('from "procurement_v3"."da_rollup_')
    );
    expect(rollupRead).toMatch(/\band false\b|\bwhere false\b/u);
  });

  it('looks a code up without its leading zeros, as the view keys it', async () => {
    const { captured, sql } = await run(
      (s) => s.statsFor(ROUTE, { ...SCOPED, supplierCui: '0014399840' }, GEN),
      { view: CLEARED_VIEW }
    );
    expect(captured.find((q) => q.sql.includes('v.code_shown'))?.parameters).toEqual(['14399840']);
    expect(sql).toContain('pp.party_kind');
  });

  it('clearedSupplierCodes: a grant revoked between the probe and the read clears nothing', async () => {
    const db = makeCapturingDb([], {
      respond: (text) => {
        if (text.includes('as names_readable')) return [{ names_readable: true }];
        if (text.includes('v.code_shown'))
          throw Object.assign(new Error('permission denied for view'), { code: '42501' });
        if (text.includes('has_table_privilege')) return [{ present: true }];
        return [];
      },
    });
    const cleared = await makeDaV3AnalysisSource(db, noNaturalPersonForms).clearedSupplierCodes([
      '14399840',
    ]);
    expect([...cleared._unsafeUnwrap()]).toEqual([]);
    // Any other failure is an error, never a silent "not cleared".
    const failing = makeCapturingDb([], {
      respond: (text) => {
        if (text.includes('as names_readable')) return [{ names_readable: true }];
        if (text.includes('v.code_shown'))
          throw Object.assign(new Error('canceling statement'), { code: '57014' });
        if (text.includes('has_table_privilege')) return [{ present: true }];
        return [];
      },
    });
    expect(
      (
        await makeDaV3AnalysisSource(failing, noNaturalPersonForms).clearedSupplierCodes([
          '14399840',
        ])
      ).isErr()
    ).toBe(true);
  });

  const revokedAfterProbe = () => {
    const captured: CapturedQuery[] = [];
    const db = makeCapturingDb(captured, {
      respond: (text) => {
        if (
          text.includes('as disclosed_column') &&
          !text.includes('as build_id') &&
          !text.includes('as as_of')
        )
          return [{ disclosed_column: 'absent', disclosure_readable: true, readable_rollups: [] }];
        if (text.includes('as build_id') && text.includes('has_table_privilege'))
          return [{ build_id: BUILD, privacy: true, disclosed_column: 'absent' }];
        if (text.includes('as build_id')) return [{ build_id: BUILD }];
        if (text.includes('as names_readable')) return [{ names_readable: true }];
        if (text.includes('v.code_shown'))
          throw Object.assign(new Error('permission denied for view'), { code: '42501' });
        if (text.includes('has_table_privilege')) return [{ present: true }];
        return [];
      },
    });
    return { source: makeDaV3AnalysisSource(db, noNaturalPersonForms), captured };
  };

  it('clearedNamesOf: a grant revoked between the probe and the read reads as unreadable (null)', async () => {
    const { source } = revokedAfterProbe();
    const names = await source.clearedNamesOf(BUILD, ['14399840']);
    expect(names._unsafeUnwrap()).toBeNull();
  });

  it('clearedCodesOf returns an empty set when the grant is revoked after the probe', async () => {
    const { source, captured } = revokedAfterProbe();
    const cleared = await source.clearedCodesOf(BUILD, ['14399840']);
    expect(cleared._unsafeUnwrap()).toEqual(new Set());
    const probe = captured.findIndex((query) => query.sql.includes('as names_readable'));
    expect(probe).toBeGreaterThanOrEqual(0);
    expect(captured[probe + 1]?.sql).toContain('v.code_shown');
  });

  it('clearedSupplierCodes: by the code as given, the view only, nothing when unreadable', async () => {
    const view = [
      ...CLEARED_VIEW,
      { code: '2000002', naming: 'masked', display_name: 'EXEMPLU M*** PFA', code_shown: true },
      { code: '3000003', naming: 'named', display_name: 'ALTA FIRMA SRL', code_shown: false },
    ];
    let cleared: unknown;
    await run(
      async (s) => {
        cleared = (
          await s.clearedSupplierCodes(['0014399840', '2000002', '3000003', '4000004'])
        )._unsafeUnwrap();
      },
      { view }
    );
    expect([...(cleared as Set<string>)]).toEqual(['0014399840', '2000002']);
    const closed = await run(
      async (s) => {
        cleared = (await s.clearedSupplierCodes(['14399840']))._unsafeUnwrap();
      },
      { names: [{ code: '14399840', name: 'FIRMA REGISTRY SRL' }] }
    );
    expect([...(cleared as Set<string>)]).toEqual([]);
    expect(closed.sql).not.toContain('party_public_names');
    const none = await run(async (s) => {
      cleared = (await s.clearedSupplierCodes([]))._unsafeUnwrap();
    });
    expect([...(cleared as Set<string>)]).toEqual([]);
    expect(none.captured).toEqual([]);
  });
});

describe('a records page of one buyer and one supplier, largest first only', () => {
  const PAIR = { ...ROUTE, authorityCui: '4305857', supplierCui: '14399840' };
  const page = (
    view: readonly Record<string, unknown>[],
    scope: Partial<AnalysisScope> = {},
    sort: 'value_desc' | 'value_asc' | 'date_desc' = 'value_desc'
  ) =>
    run((s) => s.recordsFor(ROUTE, { ...PAIR, ...scope }, GEN, { sort, offset: 0, limit: 25 }), {
      view,
      pairKeys: [
        { party_kind: 'buyer', source_name: 'seap', portal_party_id: 'b-1' },
        { party_kind: 'supplier', source_name: 'seap', portal_party_id: 's-1' },
        { party_kind: 'supplier', source_name: 'archive', portal_party_id: 's-2' },
      ],
    });
  const lookUp = 'select pp.party_kind, pp.source_name, pp.portal_party_id';

  it('binds the ids of both, each within its own source, and looks none up in the page', async () => {
    const { captured } = await page(CLEARED_VIEW);
    const texts = captured.map((query) => query.sql);
    const keys = texts.findIndex((text) => text.includes(lookUp));
    // The supplier's clearance first, then the ids, then the page.
    const cleared = texts.findIndex((text) => text.includes('v.code_shown'));
    expect(cleared).toBeGreaterThanOrEqual(0);
    expect(cleared).toBeLessThan(keys);
    const pages = captured.filter((query) => query.sql.includes('p.purchase_id as id'));
    expect(captured.indexOf(pages[0]!)).toBeGreaterThan(keys);
    for (const { sql, parameters } of pages) {
      expect(sql).not.toContain('in (select pp.source_name, pp.portal_party_id');
      expect(parameters.slice(0, 6)).toEqual([
        'seap',
        ['b-1'],
        'seap',
        ['s-1'],
        'archive',
        ['s-2'],
      ]);
    }
  });

  it.each([
    ['newest first', {}, 'date_desc'],
    ['smallest first', {}, 'value_asc'],
    ['a category beside them', { cpvDivision: '44' }, 'value_desc'],
    ['a county beside them', { buyerCounty: 'CJ' }, 'value_desc'],
  ] as const)('%s: reads as before', async (_label, scope, sort) => {
    const { captured } = await page(CLEARED_VIEW, scope, sort);
    expect(captured.some((query) => query.sql.includes(lookUp))).toBe(false);
    const pages = captured.filter((query) => query.sql.includes('p.purchase_id as id'));
    expect(pages.length).toBeGreaterThan(0);
    for (const { sql } of pages) expect(sql).toContain('in (select pp.source_name');
  });

  it('never looks up the ids of a supplier the names view does not clear', async () => {
    const { captured } = await page([]);
    expect(captured.some((query) => query.sql.includes(lookUp))).toBe(false);
    const pages = captured.filter((query) => query.sql.includes('p.purchase_id as id'));
    expect(pages.length).toBeGreaterThan(0);
    for (const { sql } of pages) expect(sql).toMatch(/ and false\b/u);
  });
});
