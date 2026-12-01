/**
 * The class state on the REAL repository SQL path (scripted driver, nothing
 * executes): every directory CAEN predicate (broad, exact, both exclusions)
 * and the caenDivision facet keep `caen_class_state = 'class'`; the registry
 * footprint probes the new column so a missing migration pins `unavailable`;
 * the observation list labels only CLASS rows; and the activity evidence is
 * the bounded exact aggregate, the receipt-proven fiscal form (read through
 * the scrapper's function only) and the catalog candidates, with its
 * capability failures classified.
 */

import {
  DummyDriver,
  Kysely,
  PostgresAdapter,
  PostgresIntrospector,
  PostgresQueryCompiler,
  sql,
  type DatabaseConnection,
} from 'kysely';
import { describe, expect, it } from 'vitest';

import { ACTIVITY_AGGREGATE_GROUP_BOUND } from '@/modules/companies/core/activity-selection.js';
import { CAEN_DIVISION_MAX_COMPANIES, hasCaenCriterion } from '@/modules/companies/core/filters.js';
import { REGISTRY_CAPABILITY_LOST_MESSAGE } from '@/modules/companies/core/registry.js';
import { makeCompaniesRepo } from '@/modules/companies/shell/repo/companies-repo.js';
import {
  captureRegistryScope,
  readCaenObservations,
  registryConditions,
} from '@/modules/companies/shell/repo/registry-sql.js';

import { PUBLISHED_SCOPE, UNPUBLISHED_SCOPE } from './registry-fixtures.js';
import { noNaturalPersonForms } from '../../fixtures/natural-person-forms.js';

import type { ProdDatabase } from '@/modules/shared/index.js';

interface Statement {
  readonly sql: string;
  readonly parameters: readonly unknown[];
}

const flat = (text: string): string => text.replace(/\s+/gu, ' ').trim();

/** A driver answering each statement through `answer` (rows, or a thrown error). */
class ScriptedDriver extends DummyDriver {
  constructor(private readonly answer: (statement: Statement) => readonly unknown[]) {
    super();
  }

  override acquireConnection(): Promise<DatabaseConnection> {
    const answer = this.answer;
    return Promise.resolve({
      executeQuery: (query) => {
        try {
          return Promise.resolve({
            rows: [...answer({ sql: flat(query.sql), parameters: query.parameters })] as never[],
          });
        } catch (error) {
          return Promise.reject(error instanceof Error ? error : new Error(String(error)));
        }
      },
      streamQuery: async function* () {
        // never streamed by the companies repo
      },
    });
  }
}

const scriptedDb = (answer: (statement: Statement) => readonly unknown[] = () => []) => {
  const statements: Statement[] = [];
  const db = new Kysely<ProdDatabase>({
    dialect: {
      createAdapter: () => new PostgresAdapter(),
      createDriver: () =>
        new ScriptedDriver((statement) => {
          statements.push(statement);
          return answer(statement);
        }),
      createIntrospector: (d) => new PostgresIntrospector(d),
      createQueryCompiler: () => new PostgresQueryCompiler(),
    },
  });
  return { db, statements };
};

/** A capability SQLSTATE as node-postgres raises it. */
const denied = (code: string): Error => Object.assign(new Error(`denied ${code} (test)`), { code });

const CLASS_PREDICATE = "caen_class_state = 'class'";
const CUI = '2816464';

describe('directory CAEN predicates and the caenDivision facet', () => {
  it('keeps the class predicate inside every CAEN predicate: broad, exact and both exclusions', () => {
    const { db } = scriptedDb();
    const conds = registryConditions(
      {
        caenCode: { in: ['6201'] },
        onrcCaen: { eq: 'rev2:6201' },
        exclude: { caenCode: { eq: '4711' }, onrcCaen: { eq: 'rev3:4711' } },
      },
      '7'
    )._unsafeUnwrap();
    const compiled = flat(sql`select ${sql.join(conds.conds, sql` and `)}`.compile(db).sql);
    const caenSubqueries = compiled.split('companies_v2.onrc_published_caen_observations').slice(1);
    expect(caenSubqueries).toHaveLength(4);
    for (const subquery of caenSubqueries) {
      expect(subquery.slice(0, subquery.indexOf(')'))).toMatch(
        /^ cx? where .*caen_class_state = 'class'/u
      );
    }
    // An exclusion still needs complete coverage: "no CLASS row with these codes".
    expect(compiled).toContain(
      "p.caen_coverage in ('complete', 'complete_empty') and not exists ( select 1 from companies_v2.onrc_published_caen_observations cx where cx.edition_id = $"
    );
    expect(compiled.match(/cx\.caen_class_state = 'class'/gu)).toHaveLength(2);
    expect(compiled.match(/ c\.caen_class_state = 'class'/gu)).toHaveLength(2);
  });

  it('adds nothing to a filter without a CAEN criterion', () => {
    const { db } = scriptedDb();
    const conds = registryConditions({ status: { eq: '1048' } }, '7')._unsafeUnwrap();
    const compiled = sql`select ${sql.join(conds.conds, sql` and `)}`.compile(db).sql;
    expect(compiled).not.toContain(CLASS_PREDICATE);
  });

  it.each([
    [{}],
    [{ caenCode: {} }],
    [{ caenCode: { eq: '6201' } }],
    [{ caenCode: { eq: 6201 } }],
    [{ caenCode: { eq: ['6201'] } }],
    [{ caenCode: { eq: null } }],
    [{ caenCode: { in: [] } }],
    [{ caenCode: { in: ['6201', '4711'] } }],
    [{ caenCode: { prefix: '62' } }],
    [{ caenCode: { prefix: 62 } }],
    [{ onrcCaen: {} }],
    [{ onrcCaen: { eq: 'rev2:6201' } }],
    [{ onrcCaen: { in: [] } }],
    [{ onrcCaen: { in: ['rev2:6201'] } }],
    [{ exclude: {} }],
    [{ exclude: { caenCode: {} } }],
    [{ exclude: { caenCode: { eq: '4711' } } }],
    [{ exclude: { caenCode: { in: [] } } }],
    [{ exclude: { caenCode: { prefix: '47' } } }],
    [{ exclude: { onrcCaen: { eq: 'rev3:4711' } } }],
    [{ exclude: { onrcCaen: { in: [] } } }],
    [{ status: { eq: '1048' }, county: { eq: 'CJ' }, exclude: { status: { eq: '1084' } } }],
  ])(
    'hasCaenCriterion says exactly whether the compiled filter reads the CAEN view: %j',
    (filter) => {
      // The caenDivision rule refuses on `hasCaenCriterion`; the cost it avoids is in the SQL.
      const { db } = scriptedDb();
      const conds = registryConditions(filter as never, '7')._unsafeUnwrap();
      const compiled = sql`select ${sql.join([sql`true`, ...conds.conds], sql` and `)}`.compile(
        db
      ).sql;
      expect(hasCaenCriterion(filter as never)).toBe(
        compiled.includes('companies_v2.onrc_published_caen_observations')
      );
    }
  );

  it('counts only CLASS observations in the caenDivision facet', async () => {
    const { db, statements } = scriptedDb();
    const repo = makeCompaniesRepo(db, noNaturalPersonForms);
    await repo.countBy('caenDivision', { cui: { eq: CUI } }, PUBLISHED_SCOPE);
    const facet = statements.find((s) => s.sql.includes('left(c.caen_code, 2)'));
    expect(facet?.sql).toContain(
      `and c.cui = fil.cui and c.caen_code is not null and c.${CLASS_PREDICATE} group by 1, 2`
    );
  });
});

describe('the caenDivision facet reads the named companies per CUI, in one statement, up to a bound', () => {
  type Filter = Parameters<ReturnType<typeof makeCompaniesRepo>['countBy']>[1];
  const BOUND = CAEN_DIVISION_MAX_COMPANIES;
  /** The statement's one row when the scope holds no classified activity. */
  const noGroup = (population: number) => ({
    key: null,
    revision: null,
    cnt: null,
    population: String(population),
  });

  /** One facet read against a scripted database that answers the facet with `rows`. */
  const read = async (
    filter: Filter,
    rows: readonly unknown[] = [noGroup(0)],
    options: Parameters<typeof makeCompaniesRepo>[2] = {}
  ) => {
    const { db, statements } = scriptedDb((s) =>
      s.sql.startsWith('with filtered as') ? rows : []
    );
    const result = await makeCompaniesRepo(db, noNaturalPersonForms, options).countBy(
      'caenDivision',
      filter,
      PUBLISHED_SCOPE
    );
    return { result, statements };
  };

  const facetOf = async (filter: Filter) => {
    const { statements } = await read(filter);
    // ONE statement: no budget statement, no transaction, no separate population count.
    expect(statements.map((s) => s.sql.split(' ').slice(0, 3).join(' '))).toEqual([
      'with filtered as',
    ]);
    return { facet: statements[0]?.sql ?? '', parameters: statements[0]?.parameters ?? [] };
  };

  it('the bound is 10,000 companies', () => {
    expect(BOUND).toBe(10_000);
  });

  it.each([
    ['a positive CUI', { cui: { eq: CUI } }],
    ['a one-value CUI list', { cui: { in: [CUI] } }],
    ['an empty CUI list (no company)', { cui: { in: [] } }],
    ['a one-value CUI list and a status', { cui: { in: [CUI] }, status: { eq: '1048' } }],
    [
      'a positive CUI with a longer CUI list and an exclusion (all ANDed)',
      { cui: { eq: CUI, in: [CUI, '6488696', '1234567'] }, exclude: { cui: { eq: '6488696' } } },
    ],
    // The lists the deleted set join used to read.
    ['a multi-value CUI list', { cui: { in: [CUI, '9921004'] } }],
    [
      'a multi-value CUI list and a status',
      { cui: { in: [CUI, '9921004'] }, status: { eq: '1048' } },
    ],
    [
      'a CUI list, a county and a status',
      { cui: { in: [CUI, '9921004'] }, county: { eq: 'CJ' }, status: { eq: '1048' } },
    ],
    [
      'a CUI list and an excluded status',
      { cui: { in: [CUI, '9921004'] }, exclude: { status: { eq: '1048' } } },
    ],
    ['a CUI list and a legal form', { cui: { in: [CUI, '9921004'] }, legalForm: { eq: 'SRL' } }],
    ['a CUI list and an empty CAEN field (no predicate)', { cui: { in: [CUI] }, caenCode: {} }],
  ] as const)('%s: a grouped LATERAL bound to each filtered CUI', async (_name, filter) => {
    const { facet } = await facetOf(filter);
    expect(facet.match(/lateral/gu)).toHaveLength(1);
    const lateral = facet.slice(facet.indexOf('cross join lateral ('), facet.indexOf(') cd '));
    expect(lateral).not.toBe('');
    // Both public views, both bound to the outer CUI and the pinned edition, inside the lateral.
    expect(lateral).toContain(
      'from companies_v2.onrc_published_identifier_profiles i join companies_v2.onrc_published_caen_observations c on c.edition_id = i.edition_id and c.identifier_key = i.identifier_key and c.cui = i.cui'
    );
    expect(lateral).toMatch(/where i\.edition_id = \$\d+::bigint and i\.cui = fil\.cui and /u);
    expect(lateral).toContain(
      `and c.cui = fil.cui and c.caen_code is not null and c.${CLASS_PREDICATE} group by 1, 2`
    );
    // The scope is cut at bound + 1 and counted in the same statement.
    expect(facet.slice(facet.indexOf(' limit '), facet.indexOf('cross join lateral'))).toBe(
      ` limit ${String(BOUND + 1)} ), population as materialized (select count(*) as n from filtered), buckets as ( select cd.key, cd.revision, count(distinct fil.cui) as cnt from filtered fil `
    );
    // The per-CUI reads run only for a population within the bound; the
    // population row is returned with or without a bucket.
    expect(facet.slice(facet.indexOf(') cd ') + 4)).toBe(
      ` where (select n from population) <= ${String(BOUND)} group by 1, 2 order by count(distinct fil.cui) desc, 1 limit 500 ) select b.key, b.revision, b.cnt::text as cnt, p.n::text as population from population p left join buckets b on true order by b.cnt desc nulls last, b.key`
    );
  });

  it('no scope is read by a set join over the whole CAEN view any more', async () => {
    const { facet } = await facetOf({ cui: { in: [CUI, '9921004'] }, status: { eq: '1048' } });
    // The only read of the CAEN view is the one bound to the outer CUI.
    expect(facet.match(/companies_v2\.onrc_published_caen_observations c /gu)).toHaveLength(1);
    expect(facet).not.toContain('join companies_v2.onrc_published_identifier_profiles i on');
  });

  it.each([
    ['no filter', {}],
    ['an empty cui object', { cui: {} }],
    ['an absent cui', { cui: undefined }],
    ['a null cui', { cui: null }],
    ['a cui eq that is not a string or a number', { cui: { eq: [CUI] } }],
    ['a cui in that is not a list', { cui: { in: 'x' } }],
    ['a status alone', { status: { eq: '1048' } }],
    ['a county alone', { county: { eq: 'CJ' } }],
    ['a county and a status', { county: { eq: 'CJ' }, status: { eq: '1048' } }],
    ['an excluded CUI only', { exclude: { cui: { eq: CUI } } }],
    // Compiles to a condition that restricts nothing: still no company is named.
    ['an excluded empty CUI list', { exclude: { cui: { in: [] } } }],
    [
      'an excluded one-value list and a status',
      { exclude: { cui: { in: [CUI] } }, status: { eq: '1048' } },
    ],
    ['a county with a CAEN code', { county: { eq: 'CJ' }, caenCode: { eq: '6201' } }],
  ] as const)('%s: no company is named, refused before any statement', async (_name, filter) => {
    // Some of these shapes are outside the filter type: a direct caller can still pass them.
    const { result, statements } = await read(filter as Filter);
    const error = result._unsafeUnwrapErr();
    expect(error.type).toBe('InvalidInput');
    expect(error.message).toContain('needs a cui eq or a cui in list of at most 10000 CUIs');
    expect(error).toMatchObject({ field: 'filter' });
    expect(statements).toEqual([]);
  });

  it.each([
    ['a broad CAEN code', { cui: { in: [CUI, '9921004'] }, caenCode: { in: ['6201'] } }],
    ['a CAEN prefix', { cui: { eq: CUI }, caenCode: { prefix: '62' } }],
    ['a same-identifier CAEN key', { cui: { eq: CUI }, onrcCaen: { eq: 'rev2:8552' } }],
    ['an excluded CAEN code', { cui: { eq: CUI }, exclude: { caenCode: { eq: '4711' } } }],
    ['an excluded CAEN key', { cui: { eq: CUI }, exclude: { onrcCaen: { eq: 'rev3:4711' } } }],
    [
      'a CAEN code beside a county and a status',
      {
        cui: { in: [CUI] },
        county: { eq: 'CJ' },
        status: { eq: '1048' },
        caenCode: { eq: '6201' },
      },
    ],
  ] as const)(
    'named companies with %s: the CAEN-code predicate is refused before any statement',
    async (_name, filter) => {
      const { result, statements } = await read(filter);
      const error = result._unsafeUnwrapErr();
      expect(error.type).toBe('InvalidInput');
      expect(error.message).toContain('does not accept a CAEN-code predicate');
      expect(error).toMatchObject({ field: 'filter' });
      expect(statements).toEqual([]);
    }
  );

  it('a cui list is served up to the bound in length and refused above it before any statement', async () => {
    const options = { caenDivisionMaxCompanies: 3 };
    const three = [CUI, '9921004', '1234567'];
    const served = await read({ cui: { in: three } }, [noGroup(3)], options);
    expect(served.result._unsafeUnwrap().denominator).toBe(3);
    expect(served.statements).toHaveLength(1);

    const longer = await read({ cui: { in: [...three, '9900099'] } }, [noGroup(4)], options);
    const error = longer.result._unsafeUnwrapErr();
    expect(error.type).toBe('InvalidInput');
    expect(error.message).toContain('at most 3 companies');
    expect(error).toMatchObject({ field: 'filter' });
    expect(longer.statements).toEqual([]);

    // A positive CUI beside it does not lift the bound: every entry is a bound parameter.
    const withEq = await read(
      { cui: { eq: CUI, in: [...three, '9900099'] } },
      [noGroup(1)],
      options
    );
    expect(withEq.result.isErr() && withEq.result.error.message).toContain('at most 3 companies');
    expect(withEq.statements).toEqual([]);
    const within = await read({ cui: { eq: CUI, in: three } }, [noGroup(1)], options);
    expect(within.result._unsafeUnwrap().denominator).toBe(1);
  });

  it('a scope without classified activity keeps its population as the denominator', async () => {
    const { result } = await read({ cui: { in: [CUI, '9921004'] } }, [noGroup(2)]);
    expect(result._unsafeUnwrap()).toMatchObject({ groups: [], denominator: 2 });
  });

  it('the buckets and the population come from the same rows', async () => {
    const { result, statements } = await read({ cui: { in: [CUI, '9921004'] } }, [
      { key: 'rev2:62', revision: 'rev2', cnt: '2', population: '2' },
      { key: 'unknown:47', revision: null, cnt: '1', population: '2' },
    ]);
    expect(result._unsafeUnwrap()).toMatchObject({
      groups: [
        { key: 'rev2:62', label: null, count: 2, basis: null },
        { key: 'unknown:47', label: null, count: 1, basis: 'unknown_revision' },
      ],
      denominator: 2,
    });
    expect(statements).toHaveLength(1);
  });

  it('the statement bounds itself too: a population above the bound is refused, on `filter`', async () => {
    // Not reachable through a list within the bound (a CUI is one company at
    // most); the statement still cuts the scope and the answer is still checked.
    const options = { caenDivisionMaxCompanies: 3 };
    const filter = { cui: { in: [CUI, '9921004', '1234567'] } };
    const atBound = await read(filter, [noGroup(3)], options);
    expect(atBound.result._unsafeUnwrap().denominator).toBe(3);
    expect(atBound.statements[0]?.sql).toContain(' limit 4 ), population as materialized');
    expect(atBound.statements[0]?.sql).toContain(' where (select n from population) <= 3 group by');

    const over = await read(filter, [noGroup(4)], options);
    expect(over.result.isErr()).toBe(true);
    const error = over.result._unsafeUnwrapErr();
    expect(error.type).toBe('InvalidInput');
    expect(error.message).toContain('at most 3 companies');
    expect(error).toMatchObject({ field: 'filter' });
    // Refused, never a partial answer: a bucket row beside an over-bound population is dropped.
    const overWithRows = await read(
      filter,
      [{ key: 'rev2:62', revision: 'rev2', cnt: '4', population: '4' }],
      options
    );
    expect(overWithRows.result.isErr()).toBe(true);
  });

  it.each([0, -2, 1.5, Number.NaN, Number.POSITIVE_INFINITY, 2 ** 53])(
    'a bound of %s is refused when the repository is built, before any SQL can carry it',
    (bound) => {
      const { db, statements } = scriptedDb();
      expect(() =>
        makeCompaniesRepo(db, noNaturalPersonForms, { caenDivisionMaxCompanies: bound })
      ).toThrow('caenDivisionMaxCompanies must be a positive integer');
      expect(statements).toEqual([]);
    }
  );

  it('refuses the default bound plus one', async () => {
    const { result } = await read({ cui: { eq: CUI } }, [noGroup(BOUND + 1)]);
    expect(result.isErr() && result.error.type).toBe('InvalidInput');
    expect(result.isErr() && result.error.message).toContain('at most 10000 companies');
  });

  it('keeps every predicate of a bounded scope ANDed in the population: eq, a longer in and the exclusion', async () => {
    const { facet, parameters } = await facetOf({
      cui: { eq: CUI, in: [CUI, '6488696', '1234567'] },
      exclude: { cui: { eq: '6488696' } },
    });
    const population = facet.slice(0, facet.indexOf(' limit '));
    expect(population).toMatch(/"o"\."cui" = \$\d+/u);
    expect(population).toMatch(/"o"\."cui" in \(\$\d+, \$\d+, \$\d+\)/u);
    expect(population).toMatch(/ and not "o"\."cui" = \$\d+\s*$/u);
    expect(parameters.filter((value) => value === CUI)).toHaveLength(2);
    expect(parameters).toContain('6488696');
    expect(parameters).toContain('1234567');
  });

  it('a numeric CUI names its company like a string: one equality on the spine', async () => {
    // The usecase normalizes to strings; the repository is also reachable directly.
    const { facet, parameters } = await facetOf({ cui: { eq: Number(CUI) } });
    expect(facet.slice(0, facet.indexOf(' limit '))).toMatch(/ and "o"\."cui" = \$\d+\s*$/u);
    expect(parameters).toContain(CUI);
    expect(facet).toContain('cross join lateral (');
  });

  it('compiles an empty CUI list to no company: the population is false, never all companies', async () => {
    const { facet } = await facetOf({ cui: { in: [] } });
    expect(facet.slice(0, facet.indexOf(' limit '))).toMatch(/ and false\s*$/u);
  });

  it('keeps the same-identifier predicates on the identifier the lateral reads, with the request’s values', async () => {
    const { facet, parameters } = await facetOf({
      cui: { eq: CUI },
      status: { eq: '1048' },
      county: { eq: 'CJ' },
    });
    const lateral = facet.slice(facet.indexOf('cross join lateral ('), facet.indexOf(') cd '));
    expect(lateral).toContain('i.status_codes && array(select jsonb_array_elements_text(');
    expect(lateral).toContain('i.county_codes && array(');
    expect(parameters).toContain('7');
    expect(parameters).toContain(CUI);
    expect(parameters).toContain('["1048"]');
    expect(parameters).toContain('["CJ"]');
  });
});

describe('the registry footprint and the observation list', () => {
  it.each([
    ['the form function', 'companies_v2.anaf_fiscal_caen_form('],
    ['the usability function', 'companies_v2.anaf_fiscal_caen_usable('],
    ['the policy function', 'companies_v2.anaf_fiscal_caen_form_policy()'],
    ['the catalogue function', 'companies_v2.caen_code_is_catalogued('],
    ['the receipt column', 'f.caen_code_qualification'],
  ])('probes %s at capture: a missing migration pins UNAVAILABLE', async (_label, fragment) => {
    const { db, statements } = scriptedDb((s) => {
      if (
        s.sql.includes(fragment) &&
        s.sql.includes('from companies_v2.fiscal_status f where false')
      )
        throw denied('42883');
      return [];
    });
    expect((await captureRegistryScope(db))._unsafeUnwrap().state).toBe('unavailable');
    expect(statements[0]?.sql).toContain(fragment);
  });

  it('probes caen_class_state at capture: a missing migration pins UNAVAILABLE', async () => {
    const { db, statements } = scriptedDb((s) => {
      if (s.sql.includes('c.caen_class_state') && s.sql.includes('where false'))
        throw denied('42703');
      return [];
    });
    const scope = (await captureRegistryScope(db))._unsafeUnwrap();
    expect(scope.state).toBe('unavailable');
    expect(statements[0]?.sql).toContain(
      'c.caen_revision, c.caen_class_state, "c"."source_row_number" as source_row_number'
    );
  });

  it('labels only CLASS rows; a short token keeps its padded code and no label', async () => {
    const row = (n: number, state: string) => ({
      identifier_key: 'J04/2621/1992',
      caen_parse_state: 'code',
      caen_code: '0111',
      caen_revision_state: 'known',
      caen_revision: 'rev2',
      caen_class_state: state,
      catalog_label: 'Cultivarea cerealelor',
      catalog_system: 'caen_rev2',
      source_row_number: n,
      resource_key: 'OD_CAEN_AUTORIZAT',
      source_row_sha256: 'a'.repeat(64),
      source_url: null,
      source_file_sha256: null,
      source_published_at: '2026-07-08',
    });
    const { db } = scriptedDb(() => [row(1, 'class'), row(2, 'short_token'), row(3, 'novel')]);
    const { rows } = await readCaenObservations(db, '7', CUI);
    expect(rows.map((r) => [r.classState, r.code, r.catalogLabel?.label ?? null])).toEqual([
      ['class', '0111', 'Cultivarea cerealelor'],
      ['short_token', '0111', null],
      // An unknown state fails closed: never CLASS, never labelled.
      ['unparsed', '0111', null],
    ]);
  });
});

describe('the activity evidence reads', () => {
  const FISCAL = {
    main_caen_code: '4711',
    main_caen_code_form: 'three_digit',
    main_caen_code_usable: false,
    anaf_caen_form_policy: 'anaf-caen-form-policy-v1',
    main_caen_code_catalogued: true,
    status_date: '2026-09-28',
  };
  const GROUPS = [
    { caen_revision: 'rev2', caen_code: '4711', caen_class_state: 'class', rows: 2 },
    { caen_revision: 'rev2', caen_code: '0111', caen_class_state: 'short_token', rows: 1 },
  ];
  const CANDIDATES = [{ code: '4711', revision: 'rev2', label: 'Comerț' }];

  const answer =
    (
      over: {
        fiscal?: (s: Statement) => readonly unknown[];
        groups?: () => readonly unknown[];
      } = {}
    ) =>
    (s: Statement): readonly unknown[] => {
      if (s.sql.includes('from companies_v2.fiscal_status f')) return over.fiscal?.(s) ?? [FISCAL];
      if (s.sql.includes('count(*)::int as rows')) return over.groups?.() ?? GROUPS;
      if (s.sql.includes('from core.classification_codes cc')) return CANDIDATES;
      return [];
    };

  it('reads the bounded exact aggregate, the DB-decided form/usability/catalogue and the candidates', async () => {
    const { db, statements } = scriptedDb(answer());
    const evidence = (
      await makeCompaniesRepo(db, noNaturalPersonForms).getActivityEvidence(CUI, PUBLISHED_SCOPE)
    )._unsafeUnwrap();
    expect(evidence).toEqual({
      groups: [
        { revision: 'rev2', code: '4711', classState: 'class', rows: 2 },
        { revision: 'rev2', code: '0111', classState: 'short_token', rows: 1 },
      ],
      // Every decision is the database's, passed through unchanged.
      fiscal: {
        code: '4711',
        form: 'three_digit',
        usable: false,
        policy: 'anaf-caen-form-policy-v1',
        catalogued: true,
        statusDate: '2026-09-28',
      },
      catalog: new Map([['4711', [{ revision: 'rev2', label: 'Comerț' }]]]),
    });
    const fiscal = statements.find((s) => s.sql.includes('fiscal_status f'));
    const form =
      'companies_v2.anaf_fiscal_caen_form( f.caen_code_qualification, f.source_snapshot_id, f.source_hash, f.raw_row_sha256, f.main_caen_code)';
    for (const column of [
      `${form} as main_caen_code_form`,
      `companies_v2.anaf_fiscal_caen_usable(${form}) as main_caen_code_usable`,
      'companies_v2.anaf_fiscal_caen_form_policy() as anaf_caen_form_policy',
      'companies_v2.caen_code_is_catalogued(f.main_caen_code) as main_caen_code_catalogued',
    ])
      expect(fiscal?.sql).toContain(column);
    // No usable set and no catalog test in the API's own SQL or code.
    expect(fiscal?.sql).not.toContain("'four_digit'");
    expect(fiscal?.sql).toContain('where f.cui = $1 and "f"."privacy_class" = $2 limit 1');
    expect(fiscal?.parameters).toEqual([CUI, 'public']);
    // The receipt JSON is never read by the API: only the function sees it.
    expect(fiscal?.sql).not.toMatch(/caen_code_qualification\s*(->|#>|\?)/u);
    const aggregate = statements.find((s) => s.sql.includes('count(*)::int as rows'));
    expect(aggregate?.sql).toBe(
      'select c.caen_revision, c.caen_code, c.caen_class_state, count(*)::int as rows from companies_v2.onrc_published_caen_observations c where c.edition_id = $1::bigint and c.cui = $2 group by 1, 2, 3 order by 1, 2, 3 limit $3'
    );
    expect(aggregate?.parameters).toEqual(['7', CUI, ACTIVITY_AGGREGATE_GROUP_BOUND + 1]);
    const catalog = statements.find((s) => s.sql.includes('core.classification_codes cc'));
    // The class code and the ANAF code; never the short token's padded code.
    expect(catalog?.parameters).toEqual(['["4711"]']);
  });

  it('reads nothing without a published edition or outside the CUI namespace', async () => {
    const { db, statements } = scriptedDb(answer());
    const repo = makeCompaniesRepo(db, noNaturalPersonForms);
    expect((await repo.getActivityEvidence(CUI, UNPUBLISHED_SCOPE))._unsafeUnwrap()).toBeNull();
    expect((await repo.getActivityEvidence('4', PUBLISHED_SCOPE))._unsafeUnwrap()).toBeNull();
    expect(statements).toEqual([]);
  });

  it('treats a lost form/usability/catalogue function as the registry lost under the pin', async () => {
    const { db } = scriptedDb(
      answer({
        fiscal: () => {
          throw denied('42883');
        },
      })
    );
    expect(
      (
        await makeCompaniesRepo(db, noNaturalPersonForms).getActivityEvidence(CUI, PUBLISHED_SCOPE)
      )._unsafeUnwrapErr()
    ).toEqual({ type: 'ServiceUnavailable', message: REGISTRY_CAPABILITY_LOST_MESSAGE });
  });

  it('treats a lost view or catalog capability as the registry lost under the pin', async () => {
    const { db } = scriptedDb(
      answer({
        groups: () => {
          throw denied('42501');
        },
      })
    );
    const error = (
      await makeCompaniesRepo(db, noNaturalPersonForms).getActivityEvidence(CUI, PUBLISHED_SCOPE)
    )._unsafeUnwrapErr();
    expect(error).toEqual({
      type: 'ServiceUnavailable',
      message: REGISTRY_CAPABILITY_LOST_MESSAGE,
    });
  });

  it('fails a broken fiscal read as a database error (never a missing row)', async () => {
    const { db } = scriptedDb(
      answer({
        fiscal: () => {
          throw new Error('connection reset');
        },
      })
    );
    expect(
      (
        await makeCompaniesRepo(db, noNaturalPersonForms).getActivityEvidence(CUI, PUBLISHED_SCOPE)
      )._unsafeUnwrapErr().type
    ).toBe('Database');
  });

  it('reads no catalog for an overflowing aggregate (the selection refuses it)', async () => {
    const overflow = Array.from({ length: ACTIVITY_AGGREGATE_GROUP_BOUND + 1 }, (_, i) => ({
      caen_revision: null,
      caen_code: String(i).padStart(4, '0'),
      caen_class_state: 'unparsed',
      rows: 1,
    }));
    const { db, statements } = scriptedDb(answer({ groups: () => overflow }));
    const evidence = (
      await makeCompaniesRepo(db, noNaturalPersonForms).getActivityEvidence(CUI, PUBLISHED_SCOPE)
    )._unsafeUnwrap();
    expect(evidence?.groups).toHaveLength(ACTIVITY_AGGREGATE_GROUP_BOUND + 1);
    expect(statements.some((s) => s.sql.includes('core.classification_codes cc'))).toBe(false);
  });
});
