import { ok } from 'neverthrow';
import { describe, expect, it } from 'vitest';

import { makeClickhouseAnalyticsEngine } from '@/modules/companies/shell/analytics/clickhouse-engine.js';

import type { CompanyAnalysisScope } from '@/modules/companies/core/analytics-types.js';
import type {
  ClickhouseReader,
  QueryParams,
} from '@/modules/companies/shell/analytics/clickhouse-reader.js';

interface Captured {
  readonly sql: string;
  readonly params: readonly (readonly [string, string])[];
  readonly columns: readonly string[];
}

/** Records every statement and answers with canned rows keyed by a SQL fragment. */
const capturingReader = (
  answers: readonly (readonly [string, readonly Record<string, unknown>[]])[] = []
) => {
  const captured: Captured[] = [];
  const reader: ClickhouseReader = {
    query: (sql, params: QueryParams, schema) => {
      captured.push({ sql, params: params.entries(), columns: Object.keys(schema.properties) });
      const rows = answers.find(([fragment]) => sql.includes(fragment))?.[1] ?? [];
      return Promise.resolve(ok(rows as never));
    },
    close: () => undefined,
  };
  return { reader, captured };
};

const SCOPE: CompanyAnalysisScope = { fiscalYear: 2024 };
const HOSTILE = "CJ') OR 1=1 --";

describe('companies analytics ClickHouse statements', () => {
  const groupScope: CompanyAnalysisScope = {
    fiscalYear: 2022,
    county: { values: ['CJ', 'IS'], bases: [], includeUnknown: false },
  };
  it('uses the pinned tables once for a fixed cohort and filters members only at selection', async () => {
    const { reader, captured } = capturingReader();
    const engine = makeClickhouseAnalyticsEngine(reader, 'companies_analytics');
    const data = (
      await engine.seriesByCounty(7, groupScope, 'TURNOVER', 2023, 2024, 'REFERENCE_YEAR')
    )._unsafeUnwrap();
    expect(captured).toHaveLength(2);
    expect(captured[0]?.sql).toContain('GROUP BY county_code');
    expect(captured[1]?.sql).toContain(
      'cui IN (SELECT cui FROM companies_analytics.company_year_r7'
    );
    expect(captured[1]?.sql).toContain('GROUP BY county_code, fiscal_year');
    expect(
      captured.every((s) => !s.sql.includes('CJ') && s.params.some(([, p]) => p.includes('CJ')))
    ).toBe(true);
    expect([...data.values()]).toEqual([
      { base: '0', years: [] },
      { base: '0', years: [] },
    ]);
  });
  it('uses a single grouped statement count for an annually renewed filing filter', async () => {
    const { reader, captured } = capturingReader();
    const engine = makeClickhouseAnalyticsEngine(reader, 'companies_analytics');
    const data = await engine.seriesByCounty(
      7,
      { ...groupScope, filing: 'FILED' },
      'EMPLOYEES',
      2023,
      2024,
      'EACH_YEAR'
    );
    expect(data.isOk()).toBe(true);
    expect(captured).toHaveLength(1);
    expect(captured[0]?.sql).toContain('sumIf(toInt128(employees)');
    expect(captured[0]?.sql).not.toContain('cui IN (SELECT');
  });
  it.each([{ keys: ['CJ', 'CJ'] }, { keys: ['ZZ'] }, { keys: [''] }])(
    'rejects corrupt county buckets: %j',
    async ({ keys }) => {
      const rows = keys.map((bucket) => ({ county_bucket: bucket, companies: '2' }));
      const { reader } = capturingReader([['AS companies FROM', rows]]);
      const engine = makeClickhouseAnalyticsEngine(reader, 'companies_analytics');
      expect(
        (
          await engine.seriesByCounty(7, groupScope, 'TURNOVER', 2023, 2024, 'REFERENCE_YEAR')
        ).isErr()
      ).toBe(true);
    }
  );
  it('builds table names only from the validated release number and database', async () => {
    const { reader, captured } = capturingReader([['count()', [{ companies: '3' }]]]);
    const engine = makeClickhouseAnalyticsEngine(reader, 'companies_analytics');
    await engine.countPopulation(7, SCOPE);
    expect(captured[0]?.sql).toBe(
      'SELECT toString(count()) AS companies FROM companies_analytics.company_r7 WHERE 1'
    );
  });

  it('binds every request value as a typed parameter (never in the SQL text)', async () => {
    const { reader, captured } = capturingReader([['count()', [{ companies: '0' }]]]);
    const engine = makeClickhouseAnalyticsEngine(reader, 'companies_analytics');
    // The engine trusts nothing: even a key the core would refuse stays a parameter.
    await engine.countPopulation(7, {
      fiscalYear: 2024,
      cuis: ['100'],
      county: { values: [HOSTILE], bases: [], includeUnknown: true },
      legalForms: ['SRL'],
      mainCaen: [
        { code: '6201', revision: null },
        { code: '6201', revision: 'rev2' },
      ],
      financialRanges: [{ metric: 'TURNOVER', min: '10.00', max: null }],
    });
    const { sql, params } = captured[0] ?? { sql: '', params: [] };
    expect(sql).not.toContain(HOSTILE);
    expect(sql).not.toContain('10.00');
    expect(sql).not.toContain("'100'");
    expect(sql).toContain('{p0:Array(String)}');
    expect(sql).toContain('{p1:Array(String)}');
    expect(sql).toMatch(/turnover >= \{p\d+:Decimal\(18,2\)\}/u);
    expect(params).toContainEqual(['p1', "['CJ\\') OR 1=1 --']"]);
    expect(params.map(([, value]) => value)).toContain('10.00');
  });

  it('counts a selected-year population with a semi-join and NOT_FILED with NOT IN', async () => {
    const { reader, captured } = capturingReader([['count()', [{ companies: '0' }]]]);
    const engine = makeClickhouseAnalyticsEngine(reader, 'companies_analytics');
    await engine.countPopulation(7, {
      fiscalYear: 2024,
      financialRanges: [{ metric: 'EMPLOYEES', min: '10', max: '49' }],
    });
    await engine.countPopulation(7, { fiscalYear: 2024, filing: 'NOT_FILED' });
    expect(captured[0]?.sql).toContain(
      'FROM companies_analytics.company_r7 WHERE cui IN (SELECT cui FROM companies_analytics.company_year_r7 WHERE fiscal_year = {p0:UInt16}'
    );
    expect(captured[0]?.sql).toContain("employees_status = 'reported'");
    expect(captured[0]?.sql).toMatch(/employees >= \{p\d+:Int64\}/u);
    expect(captured[1]?.sql).toContain(
      'cui NOT IN (SELECT cui FROM companies_analytics.company_year_r7 WHERE fiscal_year = {p0:UInt16})'
    );
  });

  it('sums money in Decimal128 and headcounts in Int128, NULL without contributors', async () => {
    const { reader, captured } = capturingReader();
    const engine = makeClickhouseAnalyticsEngine(reader, 'companies_analytics');
    await engine.aggregateFilers(7, SCOPE, ['TURNOVER', 'EMPLOYEES']);
    const sql = captured[0]?.sql ?? '';
    expect(sql).toContain(
      "if(countIf(turnover_status = 'reported') = 0, NULL, toString(sumIf(toDecimal128(turnover, 2), turnover_status = 'reported'))) AS m0_sum"
    );
    expect(sql).toContain('sumIf(toInt128(employees), employees_status =');
    expect(sql).toContain(
      "toString(countIf(turnover_status = 'held_observation')) AS m0_held_observation"
    );
    expect(sql).toContain(
      'FROM companies_analytics.company_year_r7 WHERE fiscal_year = {p0:UInt16}'
    );
  });

  it('answers NOT_FILED filers without a query', async () => {
    const { reader, captured } = capturingReader();
    const engine = makeClickhouseAnalyticsEngine(reader, 'companies_analytics');
    const result = await engine.aggregateFilers(7, { fiscalYear: 2024, filing: 'NOT_FILED' }, [
      'TURNOVER',
    ]);
    expect(result._unsafeUnwrap().filers).toBe('0');
    expect(captured).toHaveLength(0);
  });

  it('matches an unknown CAEN revision only on revision-unknown rows', async () => {
    const { reader, captured } = capturingReader([['count()', [{ companies: '0' }]]]);
    const engine = makeClickhouseAnalyticsEngine(reader, 'companies_analytics');
    await engine.countPopulation(7, {
      fiscalYear: 2024,
      mainCaen: [{ code: '6201', revision: null }],
    });
    expect(captured[0]?.sql).toContain(
      "(anaf_main_caen_basis = 'revision_unknown' AND anaf_main_caen_code = {p0:String})"
    );
    expect(captured[0]?.sql).not.toContain('anaf_main_caen_rev');
  });

  it('treats a NULL ANAF observation as UNKNOWN, never as NO', async () => {
    const { reader, captured } = capturingReader([['count()', [{ companies: '0' }]]]);
    const engine = makeClickhouseAnalyticsEngine(reader, 'companies_analytics');
    await engine.countPopulation(7, { fiscalYear: 2024, vatPayer: ['NO', 'UNKNOWN'] });
    expect(captured[0]?.sql).toContain(
      '((anaf_vat_payer IS NOT NULL AND anaf_vat_payer = false) OR anaf_vat_payer IS NULL)'
    );
  });

  it('breaks down every group (no SQL top-N) on both grains, without alias shadowing', async () => {
    const { reader, captured } = capturingReader();
    const engine = makeClickhouseAnalyticsEngine(reader, 'companies_analytics');
    await engine.breakdown(7, SCOPE, 'MAIN_CAEN', 'TURNOVER');
    await engine.breakdown(7, SCOPE, 'EMPLOYEE_SIZE', null);
    const [population, filers, sizePopulation] = captured;
    expect(population?.sql).toContain(
      'SELECT anaf_main_caen_basis AS k0, anaf_main_caen_rev AS k1, anaf_main_caen_code AS k2, toString(count()) AS companies FROM companies_analytics.company_r7'
    );
    expect(population?.sql).toContain('GROUP BY k0, k1, k2 LIMIT 20001');
    expect(filers?.sql).toContain('FROM companies_analytics.company_year_r7');
    expect(filers?.sql).toContain('m0_sum');
    expect(sizePopulation?.sql).toContain(
      'FROM companies_analytics.company_r7 AS c ANY LEFT JOIN (SELECT cui, employee_size_band FROM companies_analytics.company_year_r7'
    );
    for (const { sql } of captured) {
      for (const column of ['cui', 'fiscal_year', 'county_code', 'legal_form', 'turnover']) {
        expect(sql).not.toMatch(new RegExp(` AS ${column}[ ,]`, 'u'));
      }
    }
  });

  it('series: EACH_YEAR re-applies filters per year; REFERENCE_YEAR fixes the cohort', async () => {
    const { reader, captured } = capturingReader();
    const engine = makeClickhouseAnalyticsEngine(reader, 'companies_analytics');
    const scope: CompanyAnalysisScope = {
      fiscalYear: 2024,
      financialRanges: [{ metric: 'TURNOVER', min: '1000.00', max: null }],
    };
    await engine.series(7, scope, 'TURNOVER', 2019, 2024, 'EACH_YEAR');
    await engine.series(7, scope, 'TURNOVER', 2019, 2024, 'REFERENCE_YEAR');
    const each = captured.find(
      (c) => c.sql.includes('GROUP BY fiscal_year') && !c.sql.includes('cui IN')
    );
    expect(each?.sql).toContain("turnover_status = 'reported'");
    expect(each?.sql).not.toContain('fiscal_year = {');
    const reference = captured.filter((c) => c.sql.includes('cui IN'));
    expect(reference).toHaveLength(1);
    expect(reference[0]?.sql).toContain(
      'cui IN (SELECT cui FROM companies_analytics.company_year_r7 WHERE fiscal_year = {'
    );
    // The year text alias never shadows the filtered fiscal_year column.
    expect(each?.sql).toContain('toString(fiscal_year) AS year_text');
  });

  it('records: keyset after (value, cui) with NULLS LAST, LEFT join keeps non-filers', async () => {
    const { reader, captured } = capturingReader();
    const engine = makeClickhouseAnalyticsEngine(reader, 'companies_analytics');
    await engine.records(7, SCOPE, {
      sort: 'METRIC',
      sortMetric: 'TURNOVER',
      direction: 'DESC',
      after: { value: '1000.50', cui: '400' },
      limit: 26,
      activity: false,
      metrics: ['TURNOVER', 'EMPLOYEES'],
    });
    await engine.records(
      7,
      { ...SCOPE, filing: 'FILED' },
      {
        sort: 'METRIC',
        sortMetric: 'TURNOVER',
        direction: 'ASC',
        after: { value: null, cui: '300' },
        limit: 26,
        activity: false,
        metrics: ['TURNOVER'],
      }
    );
    const [left, inner] = captured;
    expect(left?.sql).toContain('FROM companies_analytics.company_r7 AS c ANY LEFT JOIN (');
    expect(left?.sql).toMatch(
      /\(f\.v0 < \{p\d+:Decimal\(18,2\)\} OR \(f\.v0 = \{p\d+:Decimal\(18,2\)\} AND c\.cui > \{p\d+:String\}\) OR f\.v0 IS NULL\)/u
    );
    expect(left?.sql).toContain('ORDER BY f.v0 DESC NULLS LAST, c.cui ASC LIMIT 26');
    // A non-matched statement reads as not filed whatever join_use_nulls says.
    expect(left?.sql).toContain('toString(ifNull(f.filed, 0)) AS o_filed');
    expect(left?.params.map(([, v]) => v)).toEqual(expect.arrayContaining(['1000.50', '400']));
    expect(inner?.sql).toContain('ANY INNER JOIN');
    expect(inner?.sql).toMatch(/\(f\.v0 IS NULL AND c\.cui > \{p\d+:String\}\)/u);
    expect(inner?.sql).toContain('ORDER BY f.v0 ASC NULLS LAST, c.cui ASC');
  });

  it('records sorted by CUI page on the key alone', async () => {
    const { reader, captured } = capturingReader();
    const engine = makeClickhouseAnalyticsEngine(reader, 'companies_analytics');
    await engine.records(7, SCOPE, {
      sort: 'CUI',
      sortMetric: null,
      direction: 'DESC',
      after: { value: null, cui: '500' },
      limit: 11,
      activity: false,
      metrics: [],
    });
    expect(captured[0]?.sql).toMatch(/c\.cui < \{p\d+:String\}/u);
    expect(captured[0]?.sql).toContain('ORDER BY c.cui DESC LIMIT 11');
  });

  it('ONRC observations: ONE arrayExists conjunction per question, every value bound', async () => {
    const { reader, captured } = capturingReader([['count()', [{ companies: '0' }]]]);
    const engine = makeClickhouseAnalyticsEngine(reader, 'companies_analytics');
    await engine.countPopulation(7, {
      fiscalYear: 2024,
      onrc: {
        status: ['1048'],
        county: [HOSTILE],
        caenCode: ['6201'],
        onrcCaen: ['rev0:0111'],
      },
    });
    const { sql, params } = captured[0] ?? { sql: '', params: [] };
    expect(sql).toBe(
      'SELECT toString(count()) AS companies FROM companies_analytics.company_r7 WHERE arrayExists(i -> hasAny(i.status_codes, {p0:Array(String)}) AND hasAny(i.county_codes, {p1:Array(String)}) AND hasAny(i.caen_codes, {p2:Array(String)}) AND hasAny(i.caen_keys, {p3:Array(String)}), onrc_identifiers)'
    );
    expect(sql.match(/arrayExists/gu)).toHaveLength(1);
    expect(sql).not.toContain(HOSTILE);
    expect(params).toEqual([
      ['p0', "['1048']"],
      ['p1', "['CJ\\') OR 1=1 --']"],
      ['p2', "['6201']"],
      ['p3', "['rev0:0111']"],
    ]);
  });

  it('ONRC exclusions need complete coverage or a known consensus value', async () => {
    const { reader, captured } = capturingReader([['count()', [{ companies: '0' }]]]);
    const engine = makeClickhouseAnalyticsEngine(reader, 'companies_analytics');
    await engine.countPopulation(7, {
      fiscalYear: 2024,
      onrc: {
        exclude: { status: ['1070'], caenCode: ['0111'], county: ['CJ'], legalForm: ['SRL'] },
      },
    });
    const sql = captured[0]?.sql ?? '';
    expect(sql).toContain(
      "(onrc_status_coverage IN ('complete', 'complete_empty') AND NOT arrayExists(i -> hasAny(i.status_codes, {p0:Array(String)}), onrc_identifiers))"
    );
    expect(sql).toContain(
      "(onrc_caen_coverage IN ('complete', 'complete_empty') AND NOT arrayExists(i -> hasAny(i.caen_codes, {p1:Array(String)}), onrc_identifiers))"
    );
    expect(sql).toContain(
      "(county_basis IN ('single_observation', 'consistent_observations') AND county_code IS NOT NULL AND NOT has({p2:Array(String)}, assumeNotNull(county_code)))"
    );
    expect(sql).toContain(
      "(legal_form_basis IN ('single_observation', 'consistent_observations') AND NOT has({p3:Array(String)}, legal_form))"
    );
  });

  it('a basis bucket key selects a NULL consensus value on that basis; includeUnknown every NULL', async () => {
    const { reader, captured } = capturingReader([['count()', [{ companies: '0' }]]]);
    const engine = makeClickhouseAnalyticsEngine(reader, 'companies_analytics');
    await engine.countPopulation(7, {
      fiscalYear: 2024,
      observedStatus: { values: ['1048'], bases: ['MULTIPLE_VALUES'], includeUnknown: false },
      uat: { values: [], bases: [], includeUnknown: true },
    });
    const { sql, params } = captured[0] ?? { sql: '', params: [] };
    expect(sql).toContain('(uat_siruta IS NULL)');
    expect(sql).toContain(
      '((onrc_status_code IS NOT NULL AND has({p0:Array(String)}, assumeNotNull(onrc_status_code))) OR (onrc_status_code IS NULL AND has({p1:Array(String)}, onrc_status_basis)))'
    );
    expect(params).toEqual([
      ['p0', "['1048']"],
      ['p1', "['multiple_values']"],
    ]);
  });

  it('groups the consensus dimensions by value and basis, and never expands an array', async () => {
    const { reader, captured } = capturingReader();
    const engine = makeClickhouseAnalyticsEngine(reader, 'companies_analytics');
    const onrc = { status: ['1048'], county: ['CJ'] };
    await engine.breakdown(7, { fiscalYear: 2024, onrc }, 'COUNTY', 'TURNOVER');
    await engine.breakdown(7, { fiscalYear: 2024 }, 'OBSERVED_STATUS', null);
    await engine.records(
      7,
      { fiscalYear: 2024, onrc },
      {
        sort: 'CUI',
        sortMetric: null,
        direction: 'ASC',
        after: null,
        limit: 2,
        activity: false,
        metrics: [],
      }
    );
    await engine.series(7, { fiscalYear: 2024, onrc }, 'TURNOVER', 2021, 2024, 'REFERENCE_YEAR');
    const [population, filers, statusPopulation] = captured;
    expect(population?.sql).toContain(
      'SELECT county_code AS k0, county_basis AS k1, toString(count()) AS companies FROM companies_analytics.company_r7'
    );
    expect(population?.sql).toContain('GROUP BY k0, k1 LIMIT 20001');
    expect(filers?.sql).toContain('county_code AS k0, county_basis AS k1');
    expect(statusPopulation?.sql).toContain('onrc_status_code AS k0, onrc_status_basis AS k1');
    for (const { sql } of captured) {
      expect(sql).not.toMatch(/arrayJoin|ARRAY JOIN|unnest/iu);
      for (const column of ['county_basis', 'onrc_identifiers', 'onrc_recorded_date']) {
        expect(sql).not.toMatch(new RegExp(` AS ${column}[ ,]`, 'u'));
      }
    }
  });

  it('records read the v2 bases, coverage and the exact recorded date (no registration year)', async () => {
    const { reader, captured } = capturingReader();
    const engine = makeClickhouseAnalyticsEngine(reader, 'companies_analytics');
    await engine.records(
      7,
      { fiscalYear: 2024, onrc: { status: ['1048'] } },
      {
        sort: 'CUI',
        sortMetric: null,
        direction: 'ASC',
        after: null,
        limit: 2,
        metrics: [],
        activity: false,
      }
    );
    const { sql, columns } = captured[0] ?? { sql: '', columns: [] };
    for (const select of [
      'toString(c.legal_form_basis) AS o_legal_form_basis',
      'toString(c.onrc_status_basis) AS o_status_basis',
      'toString(c.onrc_status_coverage) AS o_status_coverage',
      'toString(c.onrc_caen_coverage) AS o_caen_coverage',
      'toString(c.county_basis) AS o_county_basis',
      'toString(c.uat_basis) AS o_uat_basis',
      'toString(c.onrc_recorded_year) AS o_recorded_year',
      'c.onrc_recorded_date AS o_recorded_date',
      'toString(c.onrc_recorded_date_basis) AS o_recorded_date_basis',
    ])
      expect(sql).toContain(select);
    expect(sql).not.toMatch(/registration_year|registration_date|territory_match/u);
    // The company table is aliased: the observation filter reads c.onrc_identifiers.
    expect(sql).toContain('arrayExists(i -> hasAny(i.status_codes, {p');
    expect(sql).toContain(', c.onrc_identifiers)');
    expect(columns).toContain('o_recorded_date');
    expect(columns).not.toContain('o_registration_year');
  });

  it('checks both release tables and caches only a positive answer', async () => {
    let present = [{ name: 'company_r7' }];
    const captured: string[] = [];
    const reader: ClickhouseReader = {
      query: (_sql, params) => {
        captured.push(JSON.stringify(params.entries()));
        return Promise.resolve(ok(present as never));
      },
      close: () => undefined,
    };
    let now = 0;
    const engine = makeClickhouseAnalyticsEngine(reader, 'companies_analytics', () => now);
    expect((await engine.tablesAvailable(7))._unsafeUnwrap()).toBe(false);
    present = [{ name: 'company_r7' }, { name: 'company_year_r7' }];
    expect((await engine.tablesAvailable(7))._unsafeUnwrap()).toBe(true);
    expect((await engine.tablesAvailable(7))._unsafeUnwrap()).toBe(true);
    expect(captured).toHaveLength(2);
    expect(captured[0]).toContain("['company_r7','company_year_r7']");
    now = 61_000;
    await engine.tablesAvailable(7);
    expect(captured).toHaveLength(3);
  });

  it('groups ACTIVITY by a source-normalised key, revision and code, one row per company', async () => {
    const { reader, captured } = capturingReader([
      [
        'AS q_single',
        [
          {
            k0: 'onrc',
            k1: 'rev2',
            k2: '6201',
            companies: '2',
            q_single: '1',
            q_match: '1',
            q_incomplete: '0',
            q_unqualified: '1',
            q_anaf_from: '2026-09-01',
            q_anaf_to: '2026-09-28',
          },
        ],
      ],
    ]);
    const engine = makeClickhouseAnalyticsEngine(reader, 'companies_analytics');
    const rows = (await engine.breakdown(7, SCOPE, 'ACTIVITY', 'TURNOVER'))._unsafeUnwrap();
    const [population, filers] = captured;
    const key =
      "multiIf(activity_basis IN ('onrc_single_class', 'onrc_class_anaf_numeric_match'), 'onrc', activity_basis = 'anaf_fiscal_code', 'anaf', toString(activity_basis)) AS k0, activity_rev AS k1, if(activity_basis IN ('onrc_single_class', 'onrc_class_anaf_numeric_match', 'anaf_fiscal_code'), activity_code, NULL) AS k2";
    expect(population?.sql).toContain(`SELECT ${key}, toString(count()) AS companies`);
    expect(population?.sql).toContain(
      'FROM companies_analytics.company_r7 WHERE 1 GROUP BY k0, k1, k2'
    );
    for (const quality of [
      "toString(countIf(activity_basis = 'onrc_single_class')) AS q_single",
      "toString(countIf(activity_basis = 'onrc_class_anaf_numeric_match')) AS q_match",
      "toString(countIf(onrc_caen_coverage IN ('partial', 'unresolved'))) AS q_incomplete",
      'toString(countIf(onrc_unqualified_row_count > 0)) AS q_unqualified',
      'toString(min(anaf_status_date)) AS q_anaf_from',
      'toString(max(anaf_status_date)) AS q_anaf_to',
    ])
      expect(population?.sql).toContain(quality);
    // Money from the year's statements, grouped by the SAME copied key.
    expect(filers?.sql).toContain(`SELECT ${key}, toString(count()) AS filers`);
    expect(filers?.sql).toContain('FROM companies_analytics.company_year_r7 WHERE fiscal_year');
    expect(filers?.sql).not.toContain('q_single');
    for (const statement of captured) expect(statement.sql).not.toContain('arrayJoin');
    expect(rows.population[0]).toEqual({
      parts: ['onrc', 'rev2', '6201'],
      companies: '2',
      quality: {
        singleClass: '1',
        numericMatch: '1',
        incompleteCoverage: '0',
        withUnqualifiedRows: '1',
        anafFrom: '2026-09-01',
        anafTo: '2026-09-28',
      },
    });
  });

  it('keeps every other dimension free of the activity columns', async () => {
    const { reader, captured } = capturingReader();
    const engine = makeClickhouseAnalyticsEngine(reader, 'companies_analytics');
    await engine.breakdown(7, SCOPE, 'MAIN_CAEN', 'TURNOVER');
    await engine.countPopulation(7, SCOPE);
    for (const statement of captured) expect(statement.sql).not.toMatch(/activity_|q_single/u);
  });

  it('binds the activity selectors; an ANAF selector never reads a revision', async () => {
    const { reader, captured } = capturingReader([['count()', [{ companies: '0' }]]]);
    const engine = makeClickhouseAnalyticsEngine(reader, 'companies_analytics');
    await engine.countPopulation(7, {
      fiscalYear: 2024,
      activity: [
        { source: 'ANAF', code: '6201', revision: null },
        { source: 'ONRC', code: '6201', revision: 'rev2' },
      ],
      activityBasis: ['ONRC_SINGLE_CLASS', 'ANAF_FISCAL_CODE'],
    });
    const { sql, params } = captured[0] ?? { sql: '', params: [] };
    expect(sql).toContain(
      "((activity_basis = 'anaf_fiscal_code' AND activity_code = {p0:String}) OR (activity_basis IN ('onrc_single_class', 'onrc_class_anaf_numeric_match') AND activity_rev = {p1:String} AND activity_code = {p2:String}))"
    );
    expect(sql).toContain('has({p3:Array(String)}, activity_basis)');
    expect(sql).not.toContain('6201');
    expect(sql).not.toContain('rev2');
    expect(params).toEqual([
      ['p0', '6201'],
      ['p1', 'rev2'],
      ['p2', '6201'],
      ['p3', "['onrc_single_class','anaf_fiscal_code']"],
    ]);
  });

  it('reads the v3 record columns only when the request asks for them', async () => {
    const { reader, captured } = capturingReader();
    const engine = makeClickhouseAnalyticsEngine(reader, 'companies_analytics');
    const request = {
      sort: 'CUI' as const,
      sortMetric: null,
      direction: 'ASC' as const,
      after: null,
      limit: 2,
      metrics: [],
    };
    await engine.records(7, SCOPE, { ...request, activity: true });
    await engine.records(7, SCOPE, { ...request, activity: false });
    const [v3, v2] = captured;
    for (const select of [
      'toString(c.activity_basis) AS o_activity_basis',
      'c.activity_rev AS o_activity_rev',
      'c.activity_code AS o_activity_code',
      'toString(c.onrc_class_key_count) AS o_class_key_count',
      'toString(c.onrc_unqualified_row_count) AS o_unqualified_row_count',
      'toString(c.anaf_caen_form) AS o_anaf_caen_form',
      'toString(c.anaf_onrc_agreement) AS o_anaf_onrc_agreement',
      'toString(c.anaf_status_date) AS o_anaf_status_date',
    ])
      expect(v3?.sql).toContain(select);
    expect(v3?.columns).toContain('o_activity_basis');
    expect(v2?.sql).not.toContain('activity_');
    expect(v2?.columns).not.toContain('o_activity_basis');
  });
});
