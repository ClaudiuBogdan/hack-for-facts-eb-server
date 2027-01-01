/**
 * JUST-9Q9C on a real PostgreSQL: the judicial module publishes NO party name,
 * for any kind, and no case object text (26 November 2026).
 *
 * The justice schema is the data repo's five migrations, pinned by
 * SHA-256 and applied to a throwaway container. Synthetic rows only: a company
 * name key and a public-entity name key that share a word, both tracing to a
 * party row with a publishable rule, so both pass every gate the reads had
 * before this change. Nothing is read from, or written to, any other database.
 *
 * JUST-6H96 also exercises the composed GraphQL, REST and MCP endpoints with
 * and without a bearer token, the handlers and the AI SDK adapter used by the agent.
 * Hearing panel text is exempt: judges' names are allowed (owner, 11 Dec 2026,
 * 'Keep judges' names shown'; 37/37 judge census). Both panels must round-trip.
 * Decisions and subject links serve attrs and evidence verbatim. These tests
 * rely on the loader to keep those JSON fields name-free. They do not prove
 * that the API would redact a name stored inside either field.
 *
 * Proved here:
 *  - the id lookup and the name search return no name, for the company and for
 *    the public entity;
 *  - a case still lists its parties with their kind, and none carries a name, a
 *    key or a legal form;
 *  - the company-litigation join still counts the cases of both linked CUIs:
 *    only the name is withheld;
 *  - the case object text is stored and findable in PostgreSQL yet never
 *    served (case detail, case list), and the `q` filter on it is refused on
 *    the list and on the caseload aggregate.
 *
 * Without a checkout that has the migrations (`SCRAPPER_REPO_ROOT`) or without
 * a container runtime the suite SKIPS, or fails when `TEST_E2E_REQUIRED=1`.
 */

import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

import { PostgreSqlContainer, type StartedPostgreSqlContainer } from '@testcontainers/postgresql';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it as vitestIt } from 'vitest';

import { buildRedesignApp } from '@/app/build-redesign-app.js';
import { kernelToolsToAiTools } from '@/modules/agent/shell/tools/kernel-tools.js';
import { createTestAuthProvider } from '@/modules/auth/shell/adapters/in-memory-adapter.js';
import {
  getCaseDetail,
  getCompanyLitigation,
  getCourtCaseload,
  listCases,
  resolveJudicialFilters,
} from '@/modules/judicial/core/usecases.js';
import { makeJudicialModule, type JudicialModule } from '@/modules/judicial/index.js';
import {
  createContributorRegistry,
  withCnpMaskedOutput,
  type KernelMcpTool,
} from '@/modules/shared/index.js';
import { createProdDb, type ProdDb } from '@/modules/shared/shell/db/pool.js';

import { dockerCliUp, teardownDisposablePostgres } from './disposable-postgres.js';

import type { AuthenticatedMercuriusContext } from '@/modules/auth/shell/middleware/graphql-context.js';
import type { ToolExecuteFunction } from 'ai';
import type { FastifyInstance } from 'fastify';
import type { Kysely } from 'kysely';

/** The justice schema, in apply order (same pins as judicial-api04). */
const MIGRATION_SHA256: Readonly<Record<string, string>> = {
  '20260614T120000__justice_domain.ts':
    '6492bd70d06c7e6bd142be0e0a716e1389d9d2acb8a7e4ccf9292de83205dc52',
  '20260614T120100__justice_links.ts':
    '5fded953b09af4a52a8675afb75eb6471ce4cdaaa18c6f839f3c7ff4f48a490e',
  '20260629T130000__justice_case_legal_ref_hearing_anchor.ts':
    '1628173cdcecab0bbd1d72f73e93faf4448f2eb13aa8dedf0c1dbd1ec24d791d',
  '20260629T131000__justice_iccj_court.ts':
    '4bfcea271e16e43ba78e77fdfe0f61f6d5229f4a0574a8b80906ee496137f60a',
  '20260629T132000__justice_decisions.ts':
    '640dc337e0d634d8303f76c57984940bbf9ab03359c07f547f092f3b2e431a44',
};
const FIRST_MIGRATION = '20260614T120000__justice_domain.ts';

// A valid client route code so the MCP case result also exercises its deep link.
const COURT = 'TestNamesTribunal';
const CASE_ID = '9';
const COMPANY_KEY = '11';
const PUBLIC_ENTITY_KEY = '12';
/** Synthetic names; the shared word makes one search match both rows. */
const COMPANY_WORD = 'XĂLFOR';
const SUMMARY_WORD = 'ȚERVAMIȘ';
const ALIAS_WORD = 'zuvorelix';
const COMPANY_NAME = `${COMPANY_WORD} QIVORA SRL`;
const PUBLIC_ENTITY_NAME = `ȘÎNDAX QIVORA ${SUMMARY_WORD}`;
const SHARED_WORD = 'qivora';
const CODE_PANEL = 'C9 civil';
const JUDGE_PANEL = 'COMPLET AMANARI DE PRONUNTARE PT.JUD.ZORVĂLIX TĂNERIVA';
// A separate party marker stored only in the two withheld hearing columns.
const SOLUTION_ONLY_WORD = 'VĂLQERON';
const fold = (text: string): string => text.normalize('NFD').replace(/\p{M}/gu, '').toLowerCase();
const nameWords = new Set(
  [COMPANY_NAME, PUBLIC_ENTITY_NAME, ALIAS_WORD].flatMap((name) => fold(name).split(' '))
);
/** Synthetic CUIs: one published link to each name key. */
const COMPANY_CUI = '900001';
const PUBLIC_ENTITY_CUI = '900002';
/** A synthetic object text and a marker inside it. */
const OBJECT_TEXT = `obiect de test cu MARCAJ ALFA ${SHARED_WORD}`;
const OBJECT_NEEDLE = 'MARCAJ ALFA';

let container: StartedPostgreSqlContainer | undefined;
let admin: pg.Client | undefined;
let prod: ProdDb | undefined;
const auth = createTestAuthProvider();
let app: FastifyInstance;
let judicial: JudicialModule;
let appTools: readonly KernelMcpTool[] = [];
let aiTools: ReturnType<typeof kernelToolsToAiTools>;
let ready = false;

const unavailable = (reason: string): void => {
  if (process.env['TEST_E2E_REQUIRED'] === '1') {
    throw new Error(`judicial no-party-names e2e required but unavailable: ${reason}`);
  }
  console.warn(`judicial no-party-names e2e skipped: ${reason}`);
};

const it = (name: string, test: () => Promise<void>): void => {
  vitestIt(name, async ({ skip }) => {
    if (!ready) skip();
    await test();
  });
};

const migrationPath = (root: string, file: string): string =>
  path.join(root, 'src', 'db', 'prod-migrations', file);

const resolveScrapperRoot = (): string | undefined => {
  const explicit = process.env['SCRAPPER_REPO_ROOT'];
  const candidates = [
    ...(explicit !== undefined && explicit !== '' ? [explicit] : []),
    path.resolve(process.cwd(), '..', 'hack-for-facts-eb-scrapper'),
    path.resolve(process.cwd(), '..', '..', '..', '..', 'hack-for-facts-eb-scrapper'),
  ];
  return candidates.find((c) => fs.existsSync(migrationPath(c, FIRST_MIGRATION)));
};

const seed = async (client: pg.Client): Promise<void> => {
  await client.query(
    `insert into justice.courts (institution_code, ordinal, court_level, locality)
     values ($1, 9401, 'tribunal', 'NAMESLOC')`,
    [COURT]
  );
  await client.query(
    `insert into justice.cases (case_id, source_slug, institution_code, case_number,
       category, object, source_opened_at, latest_source_modified_at)
     values ($1::bigint, 'portal_just', $2, '9/3/2024', 'NAMESCAT', $3,
       '2024-06-15T12:00:00Z', null)`,
    [CASE_ID, COURT, OBJECT_TEXT]
  );
  for (const [id, name, kind, legalForm] of [
    [COMPANY_KEY, COMPANY_NAME, 'company', 'SRL'],
    [PUBLIC_ENTITY_KEY, PUBLIC_ENTITY_NAME, 'public_entity', 'INST'],
  ] as const) {
    await client.query(
      `insert into justice.party_name_keys (name_key_id, name_key, display_name, party_kind,
         legal_form, alias_keys, mention_count, classifier_version, normalizer_version)
       overriding system value
       values ($1::bigint, $2, $3, $4, $5, $6, 1, 'party-kind-v0', 'test-names')`,
      [id, fold(name), name, kind, legalForm, id === COMPANY_KEY ? [ALIAS_WORD] : []]
    );
  }
  // Both named rows carry a publishable rule and the recognized classifier version.
  for (const [index, nameKey, kind, rule, role] of [
    [0, COMPANY_KEY, 'company', 'company_legal_form', 'claimant'],
    [1, PUBLIC_ENTITY_KEY, 'public_entity', 'public_entity_anchor', 'defendant'],
    [2, null, 'person', 'person_shape', 'witness'],
    [3, null, 'unknown', 'fallback', 'other'],
  ] as const) {
    await client.query(
      `insert into justice.case_parties (case_id, party_index, name_key_id, party_kind,
         classifier_version, classifier_rule, role_normalized, row_hash, latest_response_id, parser_version)
       values ($1::bigint, $2, $3::bigint, $4, 'party-kind-v0', $5, $6, 'h', 1, 'test-names')`,
      [CASE_ID, index, nameKey, kind, rule, role]
    );
  }
  for (const [nameKey, cui, name] of [
    [COMPANY_KEY, COMPANY_CUI, COMPANY_NAME],
    [PUBLIC_ENTITY_KEY, PUBLIC_ENTITY_CUI, PUBLIC_ENTITY_NAME],
  ] as const) {
    await client.query(
      `insert into justice.party_company_candidates (name_key_id, candidate_cui, candidate_company_name, method,
         confidence_tier, validation_status, resolver_version)
       values ($1::bigint, $2, $3, 'exact_normalized_name_unique', 'A', 'published', 'test-names')`,
      [nameKey, cui, name]
    );
  }
  await client.query(
    `insert into justice.case_hearings (case_id, hearing_index, panel, solution,
       solution_summary, document_number, row_hash)
     values ($1, 1, $2, $3, $4, 'H-17', 'test-hearing-1'),
            ($1, 2, $5, $6, $6, 'H-18', 'test-hearing-2')`,
    [CASE_ID, CODE_PANEL, COMPANY_WORD, SUMMARY_WORD, JUDGE_PANEL, SOLUTION_ONLY_WORD]
  );
  await client.query(
    `insert into justice.case_appeals (case_id, appeal_index, appeal_type, row_hash)
     values ($1, 2, 'appeal', 'test-appeal')`,
    [CASE_ID]
  );
  // Give the citation, lineage and decision tools real rows linked to this case or CUI.
  await client.query(
    `insert into justice.case_legal_references (case_id, source_field, raw_text,
       target_act_id, resolution_status, resolver_version, hearing_index)
     values ($1, 'object', 'Legea 7/2000', 42, 'unique', 'test-names', null),
            ($1, 'solution_summary', $2, 42, 'unique', 'test-names', 1)`,
    [CASE_ID, SUMMARY_WORD]
  );
  await client.query(
    `insert into justice.case_lineage_candidates (from_case_id, lineage_type, method, resolver_version)
     values ($1, 'appeal', 'manual', 'test-names')`,
    [CASE_ID]
  );
  await client.query(
    `insert into justice.decisions (decision_id, issuing_body, source_system, source_ref,
       privacy_class, source_object_key) overriding system value
     values (71, 'ccr', 'test_decisions', 'ref-71', 'public', 'test/71'),
            (72, 'ccr', 'test_other', 'ref-72', 'public', 'test/72')`
  );
  await client.query(
    `insert into justice.decision_subject_links
       (decision_id, subject_kind, subject_ref, validation_status)
     values (71, 'company', $1, 'accepted'),
            (71, 'notice', 'N-1', 'candidate'), (71, 'notice', 'N-2', 'needs_review'),
            (71, 'notice', 'N-3', 'rejected'), (72, 'company', $1, 'candidate')`,
    [COMPANY_CUI]
  );
};

beforeAll(async () => {
  const scrapperRoot = resolveScrapperRoot();
  if (scrapperRoot === undefined) {
    unavailable(`no scrapper checkout with ${FIRST_MIGRATION} (SCRAPPER_REPO_ROOT)`);
    return;
  }
  if (!dockerCliUp()) {
    unavailable('no container runtime');
    return;
  }
  for (const [file, digest] of Object.entries(MIGRATION_SHA256)) {
    const actual = createHash('sha256')
      .update(fs.readFileSync(migrationPath(scrapperRoot, file)))
      .digest('hex');
    expect(actual, `${file} changed in the scrapper checkout`).toBe(digest);
  }
  container = await new PostgreSqlContainer('postgres:18-alpine')
    .withDatabase('judicial_no_party_names')
    .start();
  const connectionString = container.getConnectionUri();
  admin = new pg.Client({ connectionString });
  await admin.connect();
  prod = createProdDb({ connectionString, max: 4 });
  const setup = prod.db as unknown as Kysely<unknown>;
  for (const file of Object.keys(MIGRATION_SHA256)) {
    const migration = (await import(pathToFileURL(migrationPath(scrapperRoot, file)).href)) as {
      up: (db: Kysely<unknown>) => Promise<void>;
    };
    await migration.up(setup);
  }
  await seed(admin);
  judicial = makeJudicialModule({
    db: prod.db,
    registry: createContributorRegistry(),
    legalActLoader: () => undefined,
    casesByActEnabled: true,
  });
  const built = await buildRedesignApp({
    modules: ['legal', 'judicial'],
    judicialCasesByActEnabled: true,
    logLevel: 'silent',
    kernelConfig: {
      loadHiddenNames: () => Promise.resolve([]),
      prodDatabaseUrl: connectionString,
      poolMax: 4,
      meiliHost: '',
      meiliApiKey: '',
      opensearchUrl: '',
    },
    authProvider: auth.provider,
    // Capture the actual tools passed to the HTTP dispatcher. The returned
    // kernel.mcpTools contains only the shared tools, not module contributions.
    registerContributors(kernel) {
      const dispatch = kernel.buildMcpDispatcher.bind(kernel);
      const names = new Set(judicial.mcpTools.map((tool) => tool.name));
      kernel.buildMcpDispatcher = (tools, ...rest) => {
        appTools = tools.filter((tool) => names.has(tool.name));
        aiTools = kernelToolsToAiTools(appTools.map((tool) => withCnpMaskedOutput(tool)));
        return dispatch(tools, ...rest);
      };
    },
    // Invalid tokens silently fall back to anonymous. Check the actual resolver context.
    graphqlSlices: [{ source: 'test', typeDefs: 'extend type Query { testCaller: String }' }],
    graphqlResolvers: {
      Query: {
        testCaller: (_parent: unknown, _args: unknown, ctx: AuthenticatedMercuriusContext) =>
          ctx.auth.userId,
      },
    },
  });
  app = built.app;
  await app.ready();
  ready = true;
}, 150_000);

afterAll(async () => {
  await teardownDisposablePostgres(
    container,
    () => app?.close(),
    () => admin?.end(),
    () => prod?.db.destroy()
  );
});

const repos = (): JudicialModule['repos'] => judicial.repos;

const parties = [
  { partyIndex: 0, partyKind: 'company', roleNormalized: 'claimant' },
  { partyIndex: 1, partyKind: 'public_entity', roleNormalized: 'defendant' },
  { partyIndex: 2, partyKind: 'person', roleNormalized: 'witness' },
  { partyIndex: 3, partyKind: 'unknown', roleNormalized: 'other' },
].map((party) => ({ ...party, name: null, nameKeyId: null, legalForm: null }));

// Scan the entire wire response, including MCP content[].text, links and summaries.
// Hearing panel text is exempt: judges' names are allowed (owner, 11 Dec 2026,
// 'Keep judges' names shown'; 37/37 judge census). Keep the judge words out of
// the party list and scan the whole response without removing any fields.
const distinctiveWords = [...nameWords, fold(SOLUTION_ONLY_WORD)].filter((word) => word !== 'srl');
const expectNoName = (body: string): void => {
  const decoded = body
    .replace(/\\u([0-9a-f]{4})/giu, (_, hex: string) => String.fromCharCode(Number(`0x${hex}`)))
    .replace(/(?:%[0-9a-f]{2})+/giu, (part) => {
      try {
        return decodeURIComponent(part);
      } catch {
        return part;
      }
    });
  const folded = fold(decoded);
  if (distinctiveWords.some((word) => folded.includes(word))) {
    throw new Error('Seeded party word in response');
  }
};

describe('judicial response scanner', () => {
  // Check isolated words too, so another plain word cannot mask a broken decoder.
  for (const [label, encode] of [
    ['raw', (text: string) => text],
    ['folded', fold],
    ['cedillas', (text: string) => text.replaceAll('Ș', 'Ş').replaceAll('Ț', 'Ţ')],
    ['URL encoded', encodeURIComponent],
    [
      'JSON escaped',
      (text: string) =>
        text.replace(/./gu, (ch) => `\\u${ch.charCodeAt(0).toString(16).padStart(4, '0')}`),
    ],
  ] as const) {
    vitestIt(`detects ${label} names and fragments`, () => {
      for (const text of [
        COMPANY_NAME,
        PUBLIC_ENTITY_NAME,
        COMPANY_WORD,
        SUMMARY_WORD,
        ALIAS_WORD,
        SOLUTION_ONLY_WORD,
      ]) {
        expect(() => {
          expectNoName(encode(text));
        }).toThrow('Seeded party word');
      }
    });
  }

  vitestIt('keeps scanning after a malformed URL escape', () => {
    expect(() => {
      expectNoName('100% %FF');
    }).not.toThrow();
    expect(() => {
      expectNoName(`%FF ${encodeURIComponent(SUMMARY_WORD)}`);
    }).toThrow('Seeded party word');
  });
});

const caseKey = { institutionCode: COURT, caseNumber: '9/3/2024' };
const caseRow = { ...caseKey, caseId: CASE_ID };
const detail = {
  case: { ...caseRow, object: null },
  parties,
  personPartyCount: 2,
  hearings: [
    { hearingIndex: 1, documentNumber: 'H-17', panel: CODE_PANEL },
    { hearingIndex: 2, documentNumber: 'H-18', panel: JUDGE_PANEL },
  ],
  appeals: [{ appealIndex: 2, appealType: 'appeal' }],
  legalReferences: [{ citation: 'Legea 7/2000' }],
};
const detailFields = `{
  case { caseId institutionCode caseNumber caseNumberOld category categoryName department stage stageName object }
  parties { partyIndex partyKind roleNormalized name nameKeyId legalForm }
  personPartyCount
  hearings { hearingIndex panel documentNumber }
  appeals { appealIndex appealType }
  legalReferences { citation }
  lineage { lineageType method }
}`;
const court = { institutionCode: COURT, locality: 'NAMESLOC', courtLevel: 'tribunal' };
const decision = { decisionId: '71', sourceSystem: 'test_decisions', sourceRef: 'ref-71' };
const decisionFields = `{
  decisionId issuingBody sourceSystem sourceRef decisionNo decisionKind outcomeNormalized
  ecli applicationNo attrs privacyClass sourceUrl sourceObjectKey
}`;
const subject = { decisionId: '71', subjectKind: 'company', subjectRef: COMPANY_CUI };
const subjectFields =
  '{ edges { cursor node { decisionId subjectKind subjectRef role method evidence } } }';
const hitFields = '{ kind value label hint score }';
const litigation = (cui: string) => ({ cui, companyName: null, caseCount: 1 });
const connection = (node: object) => ({ edges: [{ node }] });

/** REST data and the MCP item/items share a shape. GraphQL wraps pages in connections. */
interface Read {
  readonly graphql: string;
  readonly path: string;
  readonly tool: string;
  readonly args: Record<string, unknown>;
  readonly expected: object;
  readonly graphqlExpected?: object;
  readonly list?: boolean;
}

const rootOf = (graphql: string): string => graphql.split(/[ ({]/u)[0] ?? '';

const reads: Read[] = [
  {
    graphql: `judicialCase(caseId: "${CASE_ID}") ${detailFields}`,
    path: `cases/${CASE_ID}`,
    tool: 'get_judicial_case',
    args: { caseId: CASE_ID },
    expected: detail,
  },
  {
    graphql: `judicialCase(institutionCode: "${COURT}", caseNumber: "${caseKey.caseNumber}") ${detailFields}`,
    path: `cases/lookup?${new URLSearchParams(caseKey).toString()}`,
    tool: 'get_judicial_case',
    args: caseKey,
    expected: detail,
  },
  {
    graphql: `judicialCases(filter: { institutionCode: { in: ["${COURT}"] } }) {
      edges { cursor node { caseId institutionCode caseNumber caseNumberOld category categoryName department stage stageName object } }
    }`,
    path: `cases?institutionCode=${COURT}`,
    tool: 'list_judicial_cases',
    args: { institutionCode: [COURT] },
    expected: [detail.case],
    graphqlExpected: connection(detail.case),
    list: true,
  },
  {
    graphql: `judicialCaseload(groupBy: category, filter: { institutionCode: { in: ["${COURT}"] } }) {
      denominator groups { key label caseCount }
    }`,
    path: `cases/aggregate?groupBy=category&institutionCode=${COURT}`,
    tool: 'get_court_caseload',
    args: { groupBy: 'category', institutionCode: [COURT] },
    expected: { denominator: 1, groups: [{ key: 'NAMESCAT', caseCount: 1 }] },
  },
  ...[COMPANY_CUI, PUBLIC_ENTITY_CUI].flatMap((cui) => [
    {
      graphql: `judicialCompanyLitigation(cui: "${cui}") { cui caseCount companyName caveats }`,
      path: `companies/${cui}/litigation`,
      tool: 'get_company_litigation',
      args: { cui },
      expected: litigation(cui),
    },
    {
      graphql: `judicialCompanyLitigationCases(cui: "${cui}") {
        edges { cursor node { caseId institutionCode caseNumber category } }
      }`,
      path: `companies/${cui}/cases`,
      tool: 'list_company_litigation_cases',
      args: { cui },
      expected: [caseRow],
      graphqlExpected: connection(caseRow),
      list: true,
    },
  ]),
  {
    graphql: `judicialCaseLegalReferences(caseId: "${CASE_ID}") {
      caseId citation sourceField actType actNumber issuerSlug articleFragment targetActId
    }`,
    path: `cases/${CASE_ID}/legal-references`,
    tool: 'get_case_legal_references',
    args: { caseId: CASE_ID },
    expected: [{ caseId: CASE_ID, citation: 'Legea 7/2000', targetActId: '42' }],
    list: true,
  },
  {
    graphql:
      'judicialCasesCitingAct(targetActId: "42") { edges { cursor node { caseId institutionCode caseNumber actType actNumber } } }',
    path: 'acts/42/cases',
    tool: 'list_cases_citing_act',
    args: { targetActId: '42' },
    expected: [caseRow],
    graphqlExpected: connection(caseRow),
    list: true,
  },
  {
    graphql: `judicialCaseLineage(caseId: "${CASE_ID}") { fromCaseId toCaseId lineageType method }`,
    path: `cases/${CASE_ID}/lineage`,
    tool: 'get_case_lineage',
    args: { caseId: CASE_ID },
    expected: [{ fromCaseId: CASE_ID, lineageType: 'appeal' }],
    list: true,
  },
  {
    graphql:
      'judicialCourts { institutionCode locality courtLevel children { institutionCode locality } }',
    path: 'courts',
    tool: 'list_judicial_courts',
    args: {},
    expected: expect.arrayContaining([expect.objectContaining(court)]),
    list: true,
  },
  {
    graphql: `judicialCourt(institutionCode: "${COURT}") { institutionCode locality courtLevel children { institutionCode locality } }`,
    path: `courts/${COURT}`,
    tool: 'get_judicial_court',
    args: { institutionCode: COURT },
    expected: { court, children: [] },
    graphqlExpected: { ...court, children: [] },
  },
  {
    graphql: 'judicialIssuingBodies { issuingBody label kind notes }',
    path: 'issuing-bodies',
    tool: 'list_judicial_issuing_bodies',
    args: {},
    expected: expect.arrayContaining([
      expect.objectContaining({ issuingBody: 'ccr', kind: 'court' }),
    ]),
    list: true,
  },
  {
    graphql: `judicialDecision(decisionId: "71") ${decisionFields}`,
    path: 'decisions/71',
    tool: 'get_judicial_decision',
    args: { decisionId: '71' },
    expected: decision,
  },
  {
    graphql: `judicialDecisionBySource(sourceSystem: "test_decisions", sourceRef: "ref-71") ${decisionFields}`,
    path: 'decisions/lookup?sourceSystem=test_decisions&sourceRef=ref-71',
    tool: 'get_judicial_decision_by_source',
    args: { sourceSystem: decision.sourceSystem, sourceRef: decision.sourceRef },
    expected: decision,
  },
  {
    graphql: `judicialDecisions(filter: { sourceSystem: { eq: "test_decisions" } }) {
      edges { cursor node ${decisionFields} }
    }`,
    path: 'decisions?sourceSystem=test_decisions',
    tool: 'list_judicial_decisions',
    args: { sourceSystem: decision.sourceSystem },
    expected: [decision],
    graphqlExpected: connection(decision),
    list: true,
  },
  {
    graphql: `judicialDecisionSubjectLinks(filter: { decisionId: { eq: "71" } }) ${subjectFields}`,
    path: 'decisions/71/subject-links',
    tool: 'list_judicial_decision_subject_links',
    args: { decisionId: '71' },
    expected: [subject],
    graphqlExpected: connection(subject),
    list: true,
  },
  {
    graphql: `judicialDecisionSubjectLinks(filter: {
      subjectKind: { eq: "company" }, subjectRef: { eq: "${COMPANY_CUI}" }
    }) ${subjectFields}`,
    path: `decision-subject-links?subjectKind=company&subjectRef=${COMPANY_CUI}`,
    tool: 'list_judicial_decision_subject_links',
    args: { subjectKind: 'company', subjectRef: COMPANY_CUI },
    expected: [subject],
    graphqlExpected: connection(subject),
    list: true,
  },
];

const courtSearch = { dim: 'court', q: court.locality };
const courtHits = [{ kind: 'court', value: COURT, label: court.locality }];
for (const [dim, q, value] of [
  ['companyName', SHARED_WORD, null],
  ['companyName', ALIAS_WORD, null],
  ['companyName', COMPANY_NAME, null],
  ['companyName', PUBLIC_ENTITY_NAME, null],
  ['companyName', fold(COMPANY_NAME), null],
  ['companyName', fold(PUBLIC_ENTITY_NAME), null],
  ['court', court.locality, COURT],
  ['courtLevel', 'tribunal', 'tribunal'],
  ['category', 'NAMESCAT', 'NAMESCAT'],
] as const) {
  reads.push({
    graphql: `judicialResolve(dim: "${dim}", q: "${q}") ${hitFields}`,
    path: `filters/resolve?dim=${dim}&q=${encodeURIComponent(q)}`,
    tool: 'resolve_judicial_filters',
    args: { dim, q },
    expected:
      value === null ? [] : expect.arrayContaining([expect.objectContaining({ kind: dim, value })]),
    list: true,
  });
}
for (const [dim, q] of [
  ['issuingBody', 'ccr'],
  ['sourceSystem', decision.sourceSystem],
  ['subjectKind', 'company'],
  ['validationStatus', 'candidate'],
] as const) {
  reads.push({
    graphql: `judicialDecisionResolve(dim: "${dim}", q: "${q}") ${hitFields}`,
    path: `decisions/filters/resolve?dim=${dim}&q=${q}`,
    tool: 'resolve_judicial_decision_filters',
    args: { dim, q },
    expected: [{ kind: dim, value: q }],
    list: true,
  });
}

let callId = 0;
const callers = [
  { label: 'anonymous', headers: {}, userId: null },
  {
    label: 'bearer',
    headers: { authorization: `Bearer ${auth.tokens.user1}` },
    userId: auth.userIds.user1,
  },
];

const checkHttp = (response: { statusCode: number; body: string }): void => {
  expectNoName(response.body);
  expect(response.statusCode).toBe(200);
};

const rest = async (path: string, headers: Record<string, string>): Promise<unknown> => {
  const response = await app.inject({ method: 'GET', url: `/api/v1/judicial/${path}`, headers });
  checkHttp(response);
  const body = response.json<{ ok: boolean; data: unknown }>();
  expect(body.ok).toBe(true);
  return body.data;
};

const mcp = async (
  name: string,
  args: Record<string, unknown>,
  headers: Record<string, string>
): Promise<unknown> => {
  const id = ++callId;
  const response = await app.inject({
    method: 'POST',
    url: '/api/v1/mcp',
    remoteAddress: `10.40.${String(Math.floor(id / 250))}.${String((id % 250) + 1)}`,
    headers: { ...headers, accept: 'application/json, text/event-stream' },
    payload: { jsonrpc: '2.0', id, method: 'tools/call', params: { name, arguments: args } },
  });
  checkHttp(response);
  const body = response.json<{ result: { structuredContent: unknown; isError?: boolean } }>();
  expect(body).toMatchObject({ jsonrpc: '2.0', id, result: { structuredContent: { ok: true } } });
  expect(body).not.toHaveProperty('error');
  expect(body.result.isError).not.toBe(true);
  expect(body.result).toMatchObject({
    content: [{ type: 'text', text: JSON.stringify(body.result.structuredContent) }],
  });
  return body.result.structuredContent;
};

const handler = async (name: string, args: Record<string, unknown>): Promise<unknown> => {
  const tool = appTools.find((candidate) => candidate.name === name);
  if (tool === undefined) throw new Error(`Missing judicial tool ${name}`);
  const result = await tool.handler(args);
  expectNoName(JSON.stringify(result));
  expect(result.ok).toBe(true);
  return result;
};

const agent = async (name: string, args: Record<string, unknown>): Promise<unknown> => {
  // ToolSet erases the input type. The kernel adapter accepts a record for every tool.
  const execute = aiTools[name]?.execute as
    ToolExecuteFunction<Record<string, unknown>, unknown, undefined> | undefined;
  if (execute === undefined) throw new Error(`Missing agent tool ${name}`);
  const result: unknown = await execute(args, {
    toolCallId: 'judicial-read',
    messages: [],
    context: undefined,
  });
  expectNoName(JSON.stringify(result));
  expect(result).toMatchObject({ ok: true });
  return result;
};

// Fastify prints a parameterized route's descendants on separate, indented lines.
const registeredRoutes = (): Set<string> => {
  const routes = new Set<string>();
  const parents: string[] = [];
  for (const line of app.printRoutes({ commonPrefix: false }).split('\n')) {
    const match = /^((?:[│ ] {3})*)[├└]── (\S+)(?: \(([^)]*)\))?/u.exec(line);
    if (match === null) continue;
    parents.length = (match[1] ?? '').length / 4;
    parents.push(match[2] ?? '');
    const url = parents.join('');
    if (!url.startsWith('/api/v1/judicial/')) continue;
    for (const method of (match[3] ?? '').split(', ')) {
      if (method !== '' && method !== 'HEAD') routes.add(`${method} ${url}`);
    }
  }
  return routes;
};

const routeFor = ({ path }: Read): string => {
  const url = `/api/v1/judicial/${path.split('?')[0] ?? ''}`;
  const route = app.findRoute({ method: 'GET', url });
  if (route === null) throw new Error(`Unregistered GET ${url}`);
  const params = Object.entries(route.params);
  return (
    'GET ' +
    url
      .split('/')
      .map((part) => {
        const param = params.find(([, value]) => value === part);
        return param === undefined ? part : `:${param[0]}`;
      })
      .join('/')
  );
};

describe('JUST-6H96: judicial reads never disclose a party name', () => {
  it('covers every judicial REST route, GraphQL root and MCP tool', async () => {
    expect(registeredRoutes()).toEqual(new Set(reads.map(routeFor)));
    expect(new Set(Object.keys(aiTools))).toEqual(new Set(reads.map((read) => read.tool)));
    const roots = reads.map((read) => rootOf(read.graphql));
    expect(new Set(roots)).toEqual(
      new Set(Object.keys(judicial.graphqlResolvers['Query'] as object))
    );
    expect(new Set(reads.map((read) => read.tool))).toEqual(
      new Set(judicial.mcpTools.map((tool) => tool.name))
    );
  });

  it('serves accepted links only through every door, whatever status is asked for', async () => {
    const anchors = [
      ['decisions/71/subject-links?first=20', { decisionId: '71' }, 'decisionId: { eq: "71" }', 1],
      ['decisions/72/subject-links?first=20', { decisionId: '72' }, 'decisionId: { eq: "72" }', 0],
      [
        `decision-subject-links?subjectKind=company&subjectRef=${COMPANY_CUI}`,
        { subjectKind: 'company', subjectRef: COMPANY_CUI },
        `subjectKind: { eq: "company" }, subjectRef: { eq: "${COMPANY_CUI}" }`,
        1,
      ],
    ] as const;
    for (const status of [undefined, 'accepted', 'candidate', 'needs_review', 'rejected'])
      for (const [path, args, filter, accepted] of anchors) {
        const asked = `${path} ${String(status)}`;
        const count = status === undefined || status === 'accepted' ? accepted : 0;
        const served = Array.from({ length: count }, () => ({
          decisionId: '71',
          subjectKind: 'company',
          validationStatus: 'accepted',
        }));
        const query = status === undefined ? '' : `&validationStatus=${status}`;
        expect(await rest(`${path}${query}`, {}), asked).toMatchObject(served);
        const tool = await mcp(
          'list_judicial_decision_subject_links',
          { ...args, ...(status !== undefined && { validationStatus: [status] }) },
          {}
        );
        expect((tool as { items: unknown[] }).items, asked).toMatchObject(served);
        const inFilter = status === undefined ? '' : `, validationStatus: { in: ["${status}"] }`;
        const response = await app.inject({
          method: 'POST',
          url: '/api/v1/graphql',
          payload: {
            query: `{ judicialDecisionSubjectLinks(filter: { ${filter}${inFilter} }) { edges { node { decisionId subjectKind validationStatus } } } }`,
          },
        });
        expect(response.json(), asked).toEqual({
          data: {
            judicialDecisionSubjectLinks: {
              edges: served.map((node) => ({ node })),
            },
          },
        });
      }
  });

  it('keeps the stored panels and withholds the party word found only in hearing solutions', async () => {
    const rows = await admin?.query<{ hearing_index: number }>(
      `select hearing_index from justice.case_hearings
        where case_id = $1 and solution = $2 and solution_summary = $2`,
      [CASE_ID, SOLUTION_ONLY_WORD]
    );
    expect(rows?.rows).toEqual([{ hearing_index: 2 }]);
    const result = (await getCaseDetail(repos(), { caseId: CASE_ID }))._unsafeUnwrap();
    expectNoName(JSON.stringify(result));
    expect(result?.hearings).toMatchObject(detail.hearings);
  });

  it('an expired bearer token gets anonymous GraphQL case detail', async () => {
    const response = await app.inject({
      method: 'POST',
      url: '/api/v1/graphql',
      headers: { authorization: `Bearer ${auth.tokens.expired}` },
      payload: { query: `{ testCaller judicialCase(caseId: "${CASE_ID}") ${detailFields} }` },
    });
    checkHttp(response);
    const body = response.json<unknown>();
    expect(body).not.toHaveProperty('errors');
    expect(body).toMatchObject({ data: { testCaller: null, judicialCase: detail } });
  });

  for (const read of reads) {
    const { graphql, path, tool, args, expected } = read;
    const searchByName = args['dim'] === 'companyName';
    const output = {
      ...(read.list === true ? { items: expected } : { item: expected }),
      ...(tool === 'get_judicial_case' && {
        link: expect.stringContaining(`/justice/cases/${COURT}/${caseKey.caseNumber}`),
      }),
      ...(tool === 'get_company_litigation' && {
        link: expect.stringContaining(`/companies/${String(args['cui'])}#litigii`),
      }),
    };
    const root = rootOf(graphql);
    describe(path, () => {
      for (const { label, headers, userId } of callers) {
        it(`GraphQL ${root} (${label})`, async () => {
          const control = searchByName
            ? `control: judicialResolve(dim: "court", q: "${court.locality}") ${hitFields}`
            : '';
          const response = await app.inject({
            method: 'POST',
            url: '/api/v1/graphql',
            headers,
            payload: { query: `{ testCaller result: ${graphql} ${control} }` },
          });
          checkHttp(response);
          const body = response.json<unknown>();
          expect(body).not.toHaveProperty('errors');
          expect(body).toMatchObject({
            data: {
              testCaller: userId,
              result: read.graphqlExpected ?? expected,
              ...(searchByName && { control: courtHits }),
            },
          });
        });

        it(`REST GET (${label})`, async () => {
          expect(await rest(path, headers)).toMatchObject(expected);
          if (searchByName) {
            expect(
              await rest(`filters/resolve?dim=court&q=${court.locality}`, headers)
            ).toMatchObject(courtHits);
          }
        });

        it(`MCP ${tool} (${label})`, async () => {
          expect(await mcp(tool, args, headers)).toMatchObject(output);
          if (searchByName) {
            expect(await mcp(tool, courtSearch, headers)).toMatchObject({ items: courtHits });
          }
        });
      }
      for (const [label, invoke] of [
        ['handler', handler],
        ['agent', agent],
      ] as const) {
        it(`${label} ${tool}`, async () => {
          expect(await invoke(tool, args)).toMatchObject(output);
          if (searchByName) {
            expect(await invoke(tool, courtSearch)).toMatchObject({ items: courtHits });
          }
        });
      }
    });
  }

  it('the judicial contributor supplies litigation counts and no names to entity profiles', async () => {
    for (const cui of [COMPANY_CUI, PUBLIC_ENTITY_CUI]) {
      const presence = (await judicial.contributor.presenceFor(cui))._unsafeUnwrap();
      const profile = (await judicial.contributor.profileSlice?.(cui))?._unsafeUnwrap();
      expectNoName(JSON.stringify({ presence, profile }));
      expect(presence).toMatchObject({ present: true, count: 1 });
      expect(profile).toMatchObject({ data: litigation(cui) });
    }
  });

  it('judicial sitemap candidates contain only court codes', async () => {
    expect(judicial.sitemapSources.map((source) => source.type)).toEqual(['courts']);
    for (const source of judicial.sitemapSources) {
      const keys = (await source.listKeys(new AbortController().signal))._unsafeUnwrap();
      expectNoName(JSON.stringify(keys));
      expect(keys).toContain(COURT);
    }
  });
});

describe('judicial party names on a real PostgreSQL: none is published (JUST-9Q9C)', () => {
  it('the fixture holds both names, each with a publishable party row', async () => {
    const rows = await admin?.query<{
      party_kind: string;
      display_name: string;
      alias_keys: string[];
      candidate_company_name: string;
    }>(
      `select k.party_kind, k.display_name, k.alias_keys, c.candidate_company_name
         from justice.party_name_keys k
         join justice.case_parties p on p.name_key_id = k.name_key_id
         join justice.party_company_candidates c on c.name_key_id = k.name_key_id
        where c.validation_status = 'published'
          and p.classifier_rule in ('company_legal_form', 'public_entity_anchor')
          and p.classifier_version = 'party-kind-v0'
          and k.display_name ilike '%' || $1 || '%'
        order by k.party_kind`,
      [SHARED_WORD]
    );
    expect(rows?.rows).toEqual([
      {
        party_kind: 'company',
        display_name: COMPANY_NAME,
        alias_keys: [ALIAS_WORD],
        candidate_company_name: COMPANY_NAME,
      },
      {
        party_kind: 'public_entity',
        display_name: PUBLIC_ENTITY_NAME,
        alias_keys: [],
        candidate_company_name: PUBLIC_ENTITY_NAME,
      },
    ]);
  });

  it('the id lookup returns no name, for the company and for the public entity', async () => {
    const names = (
      await repos().dictionary.getPublishableNames([COMPANY_KEY, PUBLIC_ENTITY_KEY])
    )._unsafeUnwrap();
    expect(names.size).toBe(0);
    for (const key of [COMPANY_KEY, PUBLIC_ENTITY_KEY]) {
      expect((await repos().dictionary.getPublishableName(key))._unsafeUnwrap()).toBeNull();
    }
  });

  it('the name search returns no name, for the company and for the public entity', async () => {
    for (const word of nameWords) {
      expect((await repos().dictionary.resolveCompanyName(word, 50))._unsafeUnwrap()).toEqual([]);
      // The same through the discovery usecase every transport calls.
      expect(
        (await resolveJudicialFilters(repos(), 'companyName', word, 50))._unsafeUnwrap()
      ).toEqual([]);
    }
  });

  it('a case still lists its parties by kind; none carries a name, a key or a legal form', async () => {
    const detail = (await getCaseDetail(repos(), { caseId: CASE_ID }))._unsafeUnwrap();
    expect(detail?.parties).toEqual(parties);
    expectNoName(JSON.stringify(detail));
  });

  it('company litigation keeps its counts; the name is withheld for both linked CUIs', async () => {
    for (const cui of [COMPANY_CUI, PUBLIC_ENTITY_CUI]) {
      const summary = (await getCompanyLitigation(repos(), cui))._unsafeUnwrap();
      expect([cui, summary.caseCount, summary.companyName]).toEqual([cui, 1, null]);
    }
  });

  it('the fixture case holds an object text that a search in PostgreSQL finds', async () => {
    const rows = await admin?.query<{ n: string }>(
      `select count(*)::text as n from justice.cases c
        where c.institution_code = $1 and c.object ilike '%' || $2 || '%'`,
      [COURT, OBJECT_NEEDLE]
    );
    expect(rows?.rows).toEqual([{ n: '1' }]);
  });

  it('case detail keeps the case and serves no object text', async () => {
    const detail = (await getCaseDetail(repos(), { caseId: CASE_ID }))._unsafeUnwrap();
    expect(detail?.case).toMatchObject({
      caseId: CASE_ID,
      institutionCode: COURT,
      caseNumber: '9/3/2024',
      category: 'NAMESCAT',
      object: null,
    });
    expect(JSON.stringify(detail)).not.toContain(OBJECT_NEEDLE);
    const byKey = (
      await getCaseDetail(repos(), { institutionCode: COURT, caseNumber: '9/3/2024' })
    )._unsafeUnwrap();
    expect(byKey?.case.object).toBeNull();
    expect(JSON.stringify(byKey)).not.toContain(OBJECT_NEEDLE);
  });

  it('the case list keeps the case and serves no object text', async () => {
    const page = (
      await listCases(repos(), {
        filter: { institutionCode: { in: [COURT] } },
        sort: 'openedAt',
        dir: 'desc',
        page: { first: 10 },
      })
    )._unsafeUnwrap();
    expect(page.items.map((item) => [item.node.caseId, item.node.object])).toEqual([
      [CASE_ID, null],
    ]);
    expect(JSON.stringify(page)).not.toContain(OBJECT_NEEDLE);
  });

  it('the q filter is refused on the list and on the aggregate, without repeating the query', async () => {
    const filter = { institutionCode: { in: [COURT] }, q: { contains: OBJECT_NEEDLE } };
    const listed = await listCases(repos(), {
      filter,
      sort: 'openedAt',
      dir: 'desc',
      page: { first: 10 },
    });
    const counted = await getCourtCaseload(repos(), 'category', filter);
    for (const res of [listed, counted]) {
      expect(res.isErr()).toBe(true);
      const error = res._unsafeUnwrapErr();
      expect([error.type, 'field' in error ? error.field : null]).toEqual(['InvalidInput', 'q']);
      expect(error.message).not.toContain(OBJECT_NEEDLE);
    }
    // The aggregate without q still counts the case.
    const plain = (
      await getCourtCaseload(repos(), 'category', { institutionCode: { in: [COURT] } })
    )._unsafeUnwrap();
    expect(plain.denominator).toBe(1);
  });
});
