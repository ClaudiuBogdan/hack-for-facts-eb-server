/**
 * Companies — every read that serves a company name asks the kernel's forms
 * read (`NaturalPersonFormRepo`) for the codes it serves, beside the profile
 * of the pinned edition. The forms read also knows the sealed editions, so a
 * code is served masked before the edition that names its form is the pinned
 * one, and after it no longer is.
 *
 * For each read, over a scripted driver that executes nothing:
 *  - it asks once, for exactly the codes of its page;
 *  - a code the forms read gives is served masked, on every name of the answer;
 *  - the same code is served as stored when the forms read does not give it
 *    (so the mask above is this verdict's, not another's);
 *  - a refusal of the forms read is the read's own, and nothing is served.
 *
 * The fixture is one invented sole trader with no profile in the pinned
 * edition; its code fails the company check digit.
 */
import {
  DummyDriver,
  Kysely,
  PostgresAdapter,
  PostgresIntrospector,
  PostgresQueryCompiler,
  type DatabaseConnection,
} from 'kysely';
import { err, ok, type Result } from 'neverthrow';
import { describe, expect, it } from 'vitest';

import { makeCompaniesModule } from '@/modules/companies/index.js';
import { makeCompaniesRepo } from '@/modules/companies/shell/repo/companies-repo.js';
import { makeCompanySearchReader } from '@/modules/companies/shell/repo/search-contribution-sql.js';
import { serviceUnavailable, upstreamError, type ApiError } from '@/modules/shared/core/errors.js';
import { FiscalCodeSet } from '@/modules/shared/core/types.js';
import {
  createContributorRegistry,
  type MeiliClient,
  type ProdDatabase,
} from '@/modules/shared/index.js';

import { PUBLISHED_SCOPE } from './registry-fixtures.js';
import { stubFlows } from './repo-fixtures.js';
import { directPurchasesOf } from '../../fixtures/flows/direct-purchases.js';

import type { NaturalPersonFormRepo } from '@/modules/shared/core/ports.js';

const CODE = '9921020';
const STORED = 'TESTESCU FICTIV PFA';
const MASKED = 'TE*****U FI***V PFA';
const STORED_FISCAL = 'TESTESCU FICTIV PERSOANA FIZICA AUTORIZATA';
/** A name the pinned edition observed for the code, and one the edition before it did. */
const STORED_OBSERVED = 'TESTESCU OBSERVAT PFA';
const MASKED_OBSERVED = 'TE*****U OB*****T PFA';
const STORED_EARLIER = 'TESTESCU ANTERIOR PFA';
const MASKED_EARLIER = 'TE*****U AN*****R PFA';
const REFUSAL = 'the registry forms of the served names could not be read';

/** One row that satisfies the mapper of every statement over the directory. */
const DIRECTORY_ROW = {
  org_id: '11',
  cui: CODE,
  kind: 'company',
  is_public: true,
  name: STORED,
  core_name: STORED,
  normalized_name: 'testescu fictiv pfa',
  county_name: null,
  p_cui: null,
  is_vat_payer: null,
  is_inactive: null,
  anaf_as_of: null,
};
const FISCAL_ROW = {
  is_vat_payer: false,
  is_inactive: false,
  main_caen_code: null,
  main_caen_rev: null,
  main_caen_label: null,
  registered_name: STORED_FISCAL,
  status_date: null,
};
/** The registration-number lookup: an identifier of the edition whose code has no profile row. */
const IDENTIFIER_ROW = {
  cui: CODE,
  core_name: STORED,
  onrc_name: null,
  p_legal_form: null,
  p_eligibility_reason: null,
};
/** An observation of the pinned edition for the code (the edition has no profile row of it). */
const OBSERVATION_ROW = {
  identifier_key: 'F40/1/2020',
  name: STORED_OBSERVED,
  euid: null,
  legal_form: null,
  recorded_date: null,
  recorded_date_state: 'blank',
  county_code: null,
  uat_siruta_code: null,
  source_row_number: 1,
  resource_key: 'fixture',
  source_row_sha256: 'a'.repeat(64),
  source_url: null,
  source_file_sha256: null,
  source_published_at: null,
};
/** The comparison of two editions: one stored name on each side. */
const EARLIER_EDITION_ROW = { edition_id: '6', source_published_at: '2026-06-01' };
const DIFF_VALUE_ROWS = [
  { edition_id: '7', field: 'legalName', key: STORED, display: null },
  { edition_id: '6', field: 'legalName', key: STORED_EARLIER, display: null },
];
/** The pinned scope as the publication view gives it, at its capture and at its recheck. */
const SCOPE_ROW = {
  publication_state: 'published',
  edition_id: PUBLISHED_SCOPE.editionId,
  publication_epoch: PUBLISHED_SCOPE.publicationEpoch,
  source_snapshot_id: PUBLISHED_SCOPE.sourceSnapshotId,
  source_published_at: PUBLISHED_SCOPE.sourcePublishedAt,
  interpretation_version: PUBLISHED_SCOPE.interpretationVersion,
  dimension_policy_version: PUBLISHED_SCOPE.dimensionPolicyVersion,
  eligibility_policy_version: PUBLISHED_SCOPE.eligibilityPolicyVersion,
  access_epoch: PUBLISHED_SCOPE.accessEpoch,
  private_cuis: [],
};

const rowsFor = (sql: string): readonly unknown[] => {
  if (
    sql.includes(
      'select c.publication_state, c.edition_id::text as edition_id, c.publication_epoch::text'
    )
  ) {
    return [SCOPE_ROW];
  }
  if (sql.includes('from companies_v2.onrc_published_identifier_profiles i join')) {
    return [IDENTIFIER_ROW];
  }
  if (sql.includes('cross join lateral (values')) return DIFF_VALUE_ROWS;
  if (sql.includes('from companies_v2.onrc_published_editions e where e.edition_id <>')) {
    return [EARLIER_EDITION_ROW];
  }
  if (sql.includes('from companies_v2.onrc_published_identity_observations o where')) {
    return [OBSERVATION_ROW];
  }
  if (/^select .*? from "companies_v2"\."fiscal_status"/u.test(sql)) return [FISCAL_ROW];
  if (/^select .*? from "?companies_v2"?\./u.test(sql)) return [];
  if (sql.includes('"core"."organizations"') || sql.includes('core.organizations o')) {
    return [DIRECTORY_ROW];
  }
  return [];
};

class ScriptedDriver extends DummyDriver {
  override acquireConnection(): Promise<DatabaseConnection> {
    return Promise.resolve({
      executeQuery: (query) =>
        Promise.resolve({ rows: [...rowsFor(query.sql.replace(/\s+/gu, ' '))] as never[] }),
      streamQuery: async function* () {
        // never streamed by the companies repository
      },
    });
  }
}

const scriptedDb = (): { db: Kysely<ProdDatabase>; statements: string[] } => {
  const statements: string[] = [];
  const db = new Kysely<ProdDatabase>({
    dialect: {
      createAdapter: () => new PostgresAdapter(),
      createDriver: () => new ScriptedDriver(),
      createIntrospector: (d) => new PostgresIntrospector(d),
      createQueryCompiler: () => new PostgresQueryCompiler(),
    },
    log: (event) => {
      if (event.level === 'query') statements.push(event.query.sql.replace(/\s+/gu, ' '));
    },
  });
  return { db, statements };
};

/** A forms read that gives `persons` and records what it was asked. */
const formsGiving = (
  persons: readonly string[]
): { forms: NaturalPersonFormRepo; asked: string[][] } => {
  const asked: string[][] = [];
  return {
    asked,
    forms: {
      naturalPersonCodes: (cuis) => {
        asked.push([...cuis].filter((cui): cui is string => typeof cui === 'string' && cui !== ''));
        return Promise.resolve(ok(new Set(persons)));
      },
    },
  };
};
const formsRefusing: NaturalPersonFormRepo = {
  naturalPersonCodes: () => Promise.resolve(err(serviceUnavailable(REFUSAL))),
};

const meiliDown = {
  searchEntities: () => Promise.resolve(err(upstreamError('meili unreachable', 'meilisearch'))),
  healthCheck: () => Promise.resolve(err(upstreamError('down', 'meilisearch'))),
} as unknown as MeiliClient;

type Read = (
  db: Kysely<ProdDatabase>,
  forms: NaturalPersonFormRepo
) => Promise<Result<unknown, ApiError>>;

/** Maps and sets written out, so that every name of an answer is in its text. */
const textOf = (value: unknown): string =>
  JSON.stringify(value, (_key, inner: unknown) =>
    inner instanceof Map ? [...inner.entries()] : inner instanceof Set ? [...inner] : inner
  );

/**
 * Each read, with the names its answer holds for the code: as stored, and as served when the
 * forms read gives the code. Every one of them is checked both ways.
 */
const READS: readonly (readonly [string, Read, readonly (readonly [string, string])[]])[] = [
  [
    'getProfileData',
    (db, forms) => makeCompaniesRepo(db, forms).getProfileData(CODE, PUBLISHED_SCOPE),
    [
      [STORED, MASKED],
      [STORED_OBSERVED, MASKED_OBSERVED],
    ],
  ],
  [
    'getRegistrationDiffData',
    (db, forms) => makeCompaniesRepo(db, forms).getRegistrationDiffData(CODE, PUBLISHED_SCOPE),
    [
      [STORED, MASKED],
      [STORED_EARLIER, MASKED_EARLIER],
    ],
  ],
  [
    'listCompanies',
    (db, forms) =>
      makeCompaniesRepo(db, forms).listCompanies(
        {},
        'name',
        { page: 1, pageSize: 10 },
        PUBLISHED_SCOPE
      ),
    [[STORED, MASKED]],
  ],
  [
    'resolveByName',
    (db, forms) =>
      makeCompaniesRepo(db, forms).resolveByName('testescu', 8, meiliDown, PUBLISHED_SCOPE),
    [[STORED, MASKED]],
  ],
  [
    'findByRegistrationNumber',
    (db, forms) =>
      makeCompaniesRepo(db, forms).findByRegistrationNumber('F40/1/2020', PUBLISHED_SCOPE),
    [[STORED, MASKED]],
  ],
  [
    'profileSlicesForCuis',
    (db, forms) => makeCompaniesRepo(db, forms).profileSlicesForCuis([CODE], PUBLISHED_SCOPE),
    [[STORED, MASKED]],
  ],
  [
    'presenceCounts',
    (db, forms) => makeCompaniesRepo(db, forms).presenceCounts(CODE, PUBLISHED_SCOPE),
    [[STORED, MASKED]],
  ],
  [
    'the search reader',
    (db, forms) =>
      makeCompanySearchReader(db, forms).readSearchCompanies([CODE], PUBLISHED_SCOPE, true),
    [[STORED, MASKED]],
  ],
];

describe('companies — every name-serving read asks the forms read for its codes', () => {
  it.each(READS)('%s asks once, for exactly the codes it serves', async (_name, read) => {
    const { db } = scriptedDb();
    const { forms, asked } = formsGiving([]);
    expect((await read(db, forms)).isOk()).toBe(true);
    expect(asked).toEqual([[CODE]]);
  });

  it.each(READS)(
    '%s serves masked a code the forms read gives, though the pinned edition has no profile of it',
    async (_name, read, names) => {
      const { db } = scriptedDb();
      const answer = textOf((await read(db, formsGiving([CODE]).forms))._unsafeUnwrap());
      for (const [, masked] of names) expect(answer).toContain(masked);
      for (const word of ['TESTESCU', 'FICTIV', 'OBSERVAT', 'ANTERIOR']) {
        expect(answer).not.toContain(word);
      }
    }
  );

  it.each(READS)(
    '%s serves the same code as stored when the forms read does not give it',
    async (_name, read, names) => {
      const { db } = scriptedDb();
      const answer = textOf((await read(db, formsGiving([]).forms))._unsafeUnwrap());
      for (const [stored, masked] of names) {
        expect(answer).toContain(stored);
        expect(answer).not.toContain(masked);
      }
    }
  );

  it.each(READS)(
    '%s is refused with the forms read: its own refusal, and no name',
    async (_name, read) => {
      const { db } = scriptedDb();
      const result = await read(db, formsRefusing);
      expect(result.isErr()).toBe(true);
      const error = result._unsafeUnwrapErr();
      expect(error.type).toBe('ServiceUnavailable');
      expect(error.message).toBe(REFUSAL);
    }
  );

  it('a page of several codes is asked in one call', async () => {
    const OTHER = '9921021';
    const statements: string[] = [];
    const db = new Kysely<ProdDatabase>({
      dialect: {
        createAdapter: () => new PostgresAdapter(),
        createDriver: () =>
          new (class extends DummyDriver {
            override acquireConnection(): Promise<DatabaseConnection> {
              return Promise.resolve({
                executeQuery: (query) => {
                  const sql = query.sql.replace(/\s+/gu, ' ');
                  statements.push(sql);
                  const rows = sql.includes('core.organizations o')
                    ? [DIRECTORY_ROW, { ...DIRECTORY_ROW, cui: OTHER, org_id: '12' }]
                    : [];
                  return Promise.resolve({ rows: rows as never[] });
                },
                streamQuery: async function* () {
                  // never streamed
                },
              });
            }
          })(),
        createIntrospector: (d) => new PostgresIntrospector(d),
        createQueryCompiler: () => new PostgresQueryCompiler(),
      },
    });
    const { forms, asked } = formsGiving([OTHER]);
    const listed = (
      await makeCompaniesRepo(db, forms).listCompanies(
        {},
        'name',
        { page: 1, pageSize: 10 },
        PUBLISHED_SCOPE
      )
    )._unsafeUnwrap();
    expect(asked).toEqual([[CODE, OTHER]]);
    // Each row by its own code: the one the forms read gives is masked, the other is not.
    expect(listed.rows.map((row) => [row.cui, row.name])).toEqual([
      [CODE, STORED],
      [OTHER, MASKED],
    ]);
  });

  it.each([
    ['gives the code', [CODE]],
    ['does not give the code', []],
  ])('the fiscal registeredName is null when the forms read %s', async (_case, persons) => {
    const { db, statements } = scriptedDb();
    const profile = (
      await makeCompaniesRepo(db, formsGiving(persons).forms).getProfileData(CODE, PUBLISHED_SCOPE)
    )._unsafeUnwrap();
    expect(profile?.fiscal).toEqual({
      vatPayer: false,
      declaredFiscallyInactive: false,
      mainCaenCode: null,
      mainCaenRev: null,
      registeredName: null,
      asOf: null,
    });
    expect(textOf(profile)).not.toContain(STORED_FISCAL);
    expect(statements.filter((sql) => sql.includes('"companies_v2"."fiscal_status"'))).toHaveLength(
      1
    );
    expect(statements.filter((sql) => sql.includes('registered_name'))).toEqual([]);
  });

  it('a read that serves no name does not ask', async () => {
    const { db } = scriptedDb();
    const { forms, asked } = formsGiving([]);
    const repo = makeCompaniesRepo(db, forms);
    expect((await repo.getFinancials(CODE)).isOk()).toBe(true);
    expect((await repo.servedCompanyCuis([CODE])).isOk()).toBe(true);
    expect((await repo.countCompanies({}, PUBLISHED_SCOPE)).isOk()).toBe(true);
    expect(asked).toEqual([]);
  });
});

describe('companies — the module hands the forms read it was given to both of its readers', () => {
  it('its repository and its search contribution ask that forms read', async () => {
    const { db } = scriptedDb();
    const { forms, asked } = formsGiving([CODE]);
    const companies = makeCompaniesModule({
      db,
      registry: createContributorRegistry(),
      flowsRepo: stubFlows(),
      naturalPersonForms: forms,
      supplierDisclosure: {
        enforced: false,
        publicSupplierCodes: async () => ok(new FiscalCodeSet()),
        privacyAsOf: async () => ok(null),
      },
      directPurchases: directPurchasesOf().port,
      meili: null,
    });
    try {
      const profile = await companies.repo.getProfileData(CODE, PUBLISHED_SCOPE);
      expect(textOf(profile._unsafeUnwrap())).toContain(MASKED);
      expect(asked).toEqual([[CODE]]);

      // The search contribution pins its own scope, reads its page, and rechecks.
      const hydrated = await companies.searchContribution.hydrate([CODE], true);
      const answer = textOf(hydrated._unsafeUnwrap());
      expect(answer).toContain(MASKED);
      expect(answer).not.toContain('TESTESCU');
      expect(asked).toEqual([[CODE], [CODE]]);
    } finally {
      companies.close();
    }
  });
});
