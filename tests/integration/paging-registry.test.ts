/**
 * Paging access completeness (owner decision, 1 Dec 2026), on the composed redesign app with every
 * module flag on, built offline (dummy endpoints, nothing is connected to):
 *  - every paging argument of the final GraphQL schema (any object field, inside input objects at
 *    any depth), of every MCP tool's input schema and of every REST route's query schema is
 *    declared in `PAGED_SURFACES`, path by path, and every declaration still exists;
 *  - every REST GET route without a query schema is reviewed (`UNSCHEMED_ROUTES`);
 *  - every gated surface is wired: an anonymous later page is refused on its transport;
 *  - with the switch off nothing is installed.
 */
import {
  DummyDriver,
  Kysely,
  PostgresAdapter,
  PostgresIntrospector,
  PostgresQueryCompiler,
} from 'kysely';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { buildRedesignApp } from '@/app/build-redesign-app.js';
import { guardedFieldsOf, pagingRouteCatalogOf } from '@/app/paging-guard.js';
import {
  OPEN_SAME_ITEM_REVIEWED,
  PAGED_SURFACES,
  SAME_DATA_GROUPS,
  UNSCHEMED_ROUTES,
} from '@/app/paging-registry.js';
import { loadRedesignConfig } from '@/infra/config/redesign-env.js';
import { createTestAuthProvider } from '@/modules/auth/index.js';
import { LEGAL_ANALYTICS_VIEWS } from '@/modules/legal/core/analytics/types.js';
import { decidePaging } from '@/modules/shared/index.js';

import type { UserDatabase } from '@/infra/database/user/types.js';
import type { FastifyInstance } from 'fastify';
import type { GraphQLSchema } from 'graphql';

/** Every flag on (Chronos dev's set plus the legacy procurement reads); dummy endpoints only. */
const DUMMY_DB = 'postgres://none:none@127.0.0.1:9/none';
const ENV: Record<string, string> = {
  PROD_DATABASE_URL: DUMMY_DB,
  PROCUREMENT_DATABASE_URL: DUMMY_DB,
  PROD_CLICKHOUSE_URL: 'http://127.0.0.1:9',
  PROD_CLICKHOUSE_DATABASE: 'none',
  PROD_CLICKHOUSE_USER: 'none',
  PROD_CLICKHOUSE_PASSWORD: 'none',
  COMPANIES_ANALYTICS_CLICKHOUSE_URL: 'http://127.0.0.1:9',
  COMPANIES_ANALYTICS_CLICKHOUSE_DATABASE: 'companies_analytics',
  COMPANIES_ANALYTICS_CLICKHOUSE_USER: 'none',
  COMPANIES_ANALYTICS_CLICKHOUSE_PASSWORD: 'none',
  PROD_MEILI_INDEXES: 'entities',
  NGO_REGISTRY_ENABLED: 'true',
  PUBLIC_ENTERPRISES_ENABLED: 'true',
  ANAF_SECONDARY_LINKS_ENABLED: 'true',
  ELECTIONS_ENABLED: 'true',
  LEGAL_SOURCE: 'v2',
  LEGAL_SEARCH_OPENSEARCH_URL: 'http://127.0.0.1:9',
  LEGAL_SEARCH_OPENSEARCH_ACTS_INDEX: 'acts',
  LEGAL_SEARCH_OPENSEARCH_SECTIONS_INDEX: 'units',
  PROCUREMENT_TOTALS_V2: 'true',
  PROCUREMENT_SUPPLIER_DISCLOSURE_ENFORCED: 'true',
  PROCUREMENT_DA_V3_ENABLED: 'true',
  PROCUREMENT_LEGACY_DA_LIST_ENABLED: 'true',
  PROCUREMENT_LEGACY_ENABLED: 'true',
  PROCUREMENT_CA_RECORDS_ENABLED: 'true',
  PROCUREMENT_CA_ANALYSIS_ENABLED: 'true',
};

const PAGING_NAMES = new Set([
  'page',
  'pageSize',
  'perPage',
  'first',
  'last',
  'limit',
  'take',
  'top',
  'topN',
  'offset',
  'skip',
  'after',
  'before',
  'cursor',
  'part',
]);

const build = async (
  enforced: boolean,
  beforeReady?: (app: FastifyInstance) => void
): Promise<FastifyInstance> => {
  const config = loadRedesignConfig(ENV);
  const built = await buildRedesignApp({
    kernelConfig: config.kernel,
    logLevel: 'silent',
    corsAllowedOrigins: [],
    trustProxy: config.trustProxy,
    procurement: config.procurement,
    procurementWarmCache: false,
    ngoRegistryEnabled: true,
    publicEnterprisesEnabled: true,
    anafSecondaryLinksEnabled: config.anafSecondaryLinksEnabled ?? false,
    electionsEnabled: true,
    ...(config.legalSearch !== undefined && { legalSearch: config.legalSearch }),
    ...(config.legalSource !== undefined && { legalSource: config.legalSource }),
    ...(config.companiesAnalytics !== undefined && {
      companiesAnalytics: config.companiesAnalytics,
    }),
    authProvider: createTestAuthProvider().provider,
    pagingAuthEnforced: enforced,
    // The user features (saved maps, datasets, notifications, campaigns) compose their routes
    // too, over a driver that answers every query with no rows and connects nowhere.
    userData: {
      db: new Kysely<UserDatabase>({
        dialect: {
          createAdapter: () => new PostgresAdapter(),
          createDriver: () => new DummyDriver(),
          createIntrospector: (db) => new PostgresIntrospector(db),
          createQueryCompiler: () => new PostgresQueryCompiler(),
        },
      }),
      signingSecret: 'whsec_test',
    },
  });
  beforeReady?.(built.app);
  await built.app.ready();
  return built.app;
};

// ── Introspection ────────────────────────────────────────────────────────────

interface TypeRef {
  readonly kind: string;
  readonly name: string | null;
  readonly ofType: TypeRef | null;
}
interface InputValue {
  readonly name: string;
  readonly type: TypeRef;
  readonly defaultValue?: string | null;
}
interface SchemaType {
  readonly kind: string;
  readonly name: string;
  readonly fields: { name: string; args: InputValue[]; type: TypeRef }[] | null;
  readonly inputFields: InputValue[] | null;
  readonly enumValues: { name: string }[] | null;
  readonly isOneOf?: boolean | null;
}

const INTROSPECTION = `{ schema: __schema { types { kind name isOneOf enumValues { name }
  inputFields { name type { ...R } } fields { name args { name defaultValue type { ...R } } type { ...R } } } } }
  fragment R on __Type { kind name ofType { kind name ofType { kind name ofType { kind name ofType { kind name } } } } }`;

const named = (ref: TypeRef | null): string => {
  let current = ref;
  while (current !== null && current.name === null) current = current.ofType;
  return current?.name ?? '';
};

/** Paging paths found inside a list (the rule reads no list element): must stay empty. */
const insideLists: string[] = [];

const isList = (ref: TypeRef | null): boolean => {
  for (let current = ref; current !== null; current = current.ofType) {
    if (current.kind === 'LIST') return true;
  }
  return false;
};

/** Paging argument paths of an input type, at any depth; a type is not entered twice on a path. */
const inputPaths = (
  types: ReadonlyMap<string, SchemaType>,
  typeName: string,
  prefix: string,
  above: ReadonlySet<string>,
  inList = false
): string[] => {
  const type = types.get(typeName);
  if (type?.kind !== 'INPUT_OBJECT' || above.has(typeName)) return [];
  const paths: string[] = [];
  for (const field of type.inputFields ?? []) {
    if (PAGING_NAMES.has(field.name)) {
      paths.push(`${prefix}${field.name}`);
      if (inList) insideLists.push(`${prefix}${field.name}`);
    }
    paths.push(
      ...inputPaths(
        types,
        named(field.type),
        `${prefix}${field.name}.`,
        new Set([...above, typeName]),
        inList || isList(field.type)
      )
    );
  }
  return paths;
};

/** A local `$ref` (`#/definitions/X`, `#/$defs/X`) resolved against the schema's root. */
const resolveRef = (root: unknown, node: Record<string, unknown>): unknown => {
  const ref = node['$ref'];
  if (typeof ref !== 'string' || !ref.startsWith('#/')) return node;
  let target: unknown = root;
  for (const part of ref.slice(2).split('/')) {
    target = (target as Record<string, unknown> | undefined)?.[part];
  }
  return target;
};

/** Paging argument paths of a JSON schema, through properties, items, alternatives and refs. */
const schemaPaths = (
  schema: unknown,
  prefix: string,
  depth = 0,
  root: unknown = schema,
  inList = false
): string[] => {
  if (typeof schema !== 'object' || schema === null || depth > 30) return [];
  const node = resolveRef(root, schema as Record<string, unknown>) as Record<string, unknown>;
  if (typeof node !== 'object' || node === null) return [];
  const paths: string[] = [];
  const properties = (node['properties'] ?? {}) as Record<string, unknown>;
  for (const [key, value] of Object.entries(properties)) {
    if (PAGING_NAMES.has(key)) {
      paths.push(`${prefix}${key}`);
      if (inList) insideLists.push(`${prefix}${key}`);
    }
    paths.push(...schemaPaths(value, `${prefix}${key}.`, depth + 1, root, inList));
  }
  for (const alternative of ['anyOf', 'oneOf', 'allOf']) {
    for (const value of (node[alternative] as unknown[] | undefined) ?? []) {
      paths.push(...schemaPaths(value, prefix, depth + 1, root, inList));
    }
  }
  if (node['items'] !== undefined) {
    paths.push(...schemaPaths(node['items'], prefix, depth + 1, root, true));
  }
  return [...new Set(paths)];
};

/** The default a JSON schema gives `key` (through alternatives and refs), if any. */
const schemaDefault = (
  schema: unknown,
  key: string,
  root: unknown = schema,
  depth = 0
): unknown => {
  if (typeof schema !== 'object' || schema === null || depth > 30) return undefined;
  const node = resolveRef(root, schema as Record<string, unknown>) as Record<string, unknown>;
  const property = (node['properties'] as Record<string, unknown> | undefined)?.[key];
  if (typeof property === 'object' && property !== null) {
    const resolved = resolveRef(root, property as Record<string, unknown>) as Record<
      string,
      unknown
    >;
    if (resolved['default'] !== undefined) return resolved['default'];
  }
  for (const alternative of ['anyOf', 'oneOf', 'allOf']) {
    for (const value of (node[alternative] as unknown[] | undefined) ?? []) {
      const found = schemaDefault(value, key, root, depth + 1);
      if (found !== undefined) return found;
    }
  }
  return undefined;
};

const declared = (transport: string): Map<string, string[]> =>
  new Map(
    PAGED_SURFACES.filter((surface) => surface.transport === transport).map((surface) => [
      surface.name,
      surface.args.map((arg) => arg.path).sort(),
    ])
  );

const USER_TOKEN = createTestAuthProvider().tokens.user1;

/** Route parameters with a closed set of values the handler branches on. */
const PARAM_SAMPLES: Readonly<Record<string, readonly string[]>> = { view: LEGAL_ANALYTICS_VIEWS };

/** A route template with each parameter filled, one URL per combination of samples. */
const sampleUrls = (template: string): string[] => {
  let urls = [template];
  for (const match of template.matchAll(/:([A-Za-z]+)/gu)) {
    const name = match[1] ?? '';
    const samples = PARAM_SAMPLES[name] ?? ['1'];
    urls = urls.flatMap((url) => samples.map((sample) => url.replace(`:${name}`, sample)));
  }
  return urls;
};

/** An answer to compare: status and body, without the per-request id. */
const answerOf = async (url: string): Promise<string> => {
  const res = await app.inject({
    method: 'GET',
    url,
    headers: { authorization: `Bearer ${USER_TOKEN}` },
  });
  let body: unknown = res.body;
  try {
    const parsed = res.json<unknown>();
    if (typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)) {
      body = Object.fromEntries(Object.entries(parsed).filter(([key]) => key !== 'requestId'));
    } else body = parsed;
  } catch {
    // Not JSON: the raw body.
  }
  return `${String(res.statusCode)} ${JSON.stringify(body)}`;
};

/**
 * The paging keys a schema-less handler reads, signed in (the gate reads none): a key counts
 * when the handler answers it differently from an unknown control key. `null` when the handler
 * answers the control like no key at all, or two controls differently: nothing can be read.
 */
const pagingKeysRead = async (url: string): Promise<string[] | null> => {
  const base = await answerOf(url);
  const control = await answerOf(`${url}?zzcontrol=1`);
  const control2 = await answerOf(`${url}?zzcontrol2=1`);
  if (control === base || control !== control2) return null;
  const read: string[] = [];
  for (const key of PAGING_NAMES) {
    if ((await answerOf(`${url}?${key}=1`)) !== control) read.push(key);
  }
  return read;
};

/** The item type of a list field: the node of a connection, the element of a page. */
const itemTypeOf = (ref: TypeRef, depth = 0): string => {
  const name = named(ref);
  const type = types.get(name);
  if (type?.kind !== 'OBJECT' || depth > 2) return name;
  const fields = new Map((type.fields ?? []).map((field) => [field.name, field]));
  for (const key of ['nodes', 'items', 'rows', 'data', 'records', 'results']) {
    const field = fields.get(key);
    if (field !== undefined) return itemTypeOf(field.type, depth + 1);
  }
  const edges = fields.get('edges');
  if (edges !== undefined) {
    const node = types.get(named(edges.type))?.fields?.find((field) => field.name === 'node');
    if (node !== undefined) return named(node.type);
  }
  return name;
};

const fieldOf = (coordinate: string) => {
  const [typeName, fieldName] = coordinate.split('.');
  return types.get(typeName ?? '')?.fields?.find((field) => field.name === fieldName);
};

let app: FastifyInstance;
let types: Map<string, SchemaType>;
let tools: {
  name: string;
  title?: string;
  annotations?: { title?: string; readOnlyHint?: boolean };
  inputSchema: Record<string, unknown>;
}[];

const gql = async (query: string) =>
  (
    await app.inject({
      method: 'POST',
      url: '/api/v1/graphql',
      headers: { 'content-type': 'application/json' },
      payload: JSON.stringify({ query }),
    })
  ).json<{ data: unknown; errors?: { extensions?: { code?: string } }[] }>();

const mcp = async (method: string, params: unknown) =>
  (
    await app.inject({
      method: 'POST',
      url: '/api/v1/mcp',
      headers: {
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
      },
      payload: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
    })
  ).json<{ result?: { tools?: typeof tools; structuredContent?: { errorCode?: string } } }>();

beforeAll(async () => {
  app = await build(true);
  const introspected = await gql(INTROSPECTION);
  types = new Map(
    (introspected.data as { schema: { types: SchemaType[] } }).schema.types.map((type) => [
      type.name,
      type,
    ])
  );
  tools = (await mcp('tools/list', {})).result?.tools ?? [];
}, 120_000);

afterAll(async () => {
  await app.close();
});

describe('every paging argument is declared, and every declaration exists', () => {
  it('GraphQL: any object field, inside input objects at any depth', () => {
    const entries = declared('graphql');
    const found = new Map<string, string[]>();
    for (const type of types.values()) {
      if (type.kind !== 'OBJECT' || type.name.startsWith('__')) continue;
      for (const field of type.fields ?? []) {
        const paths = field.args.flatMap((arg) => [
          ...(PAGING_NAMES.has(arg.name) ? [arg.name] : []),
          ...inputPaths(types, named(arg.type), `${arg.name}.`, new Set()),
        ]);
        const name = `${type.name}.${field.name}`;
        if (paths.length > 0 || entries.has(name)) found.set(name, paths.sort());
      }
    }
    expect(Object.fromEntries(found)).toEqual(Object.fromEntries(entries));
  });

  it('MCP: every tool input schema', () => {
    const found = new Map<string, string[]>();
    for (const tool of tools) {
      const paths = schemaPaths(tool.inputSchema, '');
      if (paths.length > 0) found.set(tool.name, paths.sort());
    }
    expect(Object.fromEntries(found)).toEqual(Object.fromEntries(declared('mcp')));
  });

  it('REST: query and body schemas, and the query keys each schema-less handler reads', async () => {
    const entries = declared('rest');
    const catalog = pagingRouteCatalogOf(app).filter(
      (route) => route.method !== 'HEAD' && !route.url.includes('*')
    );
    const found = new Map<string, string[]>();
    const unschemed: string[] = [];
    const unreadable = new Set<string>();
    for (const route of catalog) {
      const paths = new Set([
        ...schemaPaths(route.querystringSchema, 'query.'),
        ...schemaPaths(route.bodySchema, 'body.'),
      ]);
      if (route.querystringKeys === null && route.method === 'GET') {
        unschemed.push(route.url);
        // Reviewed by hand: its answer cannot show what it reads.
        if ((UNSCHEMED_ROUTES[route.url] ?? '').startsWith('Unreadable:')) continue;
        for (const url of sampleUrls(route.url)) {
          const read = await pagingKeysRead(url);
          if (read === null) unreadable.add(route.url);
          for (const key of read ?? []) paths.add(`query.${key}`);
        }
      }
      const name = `${route.method} ${route.url}`;
      if (paths.size > 0 || entries.has(name)) found.set(name, [...paths].sort());
    }
    // A handler whose answers show nothing is reviewed by hand, its reason marked `Unreadable:`.
    expect([...unreadable]).toEqual([]);
    expect(Object.fromEntries(found)).toEqual(Object.fromEntries(entries));
    expect([...new Set(unschemed)].sort()).toEqual(Object.keys(UNSCHEMED_ROUTES).sort());
  }, 300_000);
});

describe('the registry is consistent', () => {
  const accessOf = new Map(
    PAGED_SURFACES.map((surface) => [`${surface.transport} ${surface.name}`, surface.access])
  );

  it('one access for every surface serving the same records', () => {
    const unknown = SAME_DATA_GROUPS.flat().filter((key) => !accessOf.has(key));
    expect(unknown).toEqual([]);
    const mixed = SAME_DATA_GROUPS.filter(
      (group) => new Set(group.map((key) => accessOf.get(key))).size !== 1
    );
    expect(mixed).toEqual([]);
  });

  it("an open GraphQL list of a gated list's item type is reviewed", () => {
    const graphql = PAGED_SURFACES.filter((surface) => surface.transport === 'graphql');
    const itemOf = (name: string): string => {
      const field = fieldOf(name);
      return field === undefined ? '' : itemTypeOf(field.type);
    };
    const gatedItems = new Set(
      graphql.filter((surface) => surface.access === 'gated').map((surface) => itemOf(surface.name))
    );
    const flagged = graphql
      .filter((surface) => surface.access === 'open' && gatedItems.has(itemOf(surface.name)))
      .map((surface) => surface.name);
    expect(flagged.sort()).toEqual(Object.keys(OPEN_SAME_ITEM_REVIEWED).sort());
  });

  it('the transcript slice trims a limit below 1, which its read turns into 500 blocks', () => {
    const slice = PAGED_SURFACES.find(
      (surface) =>
        surface.transport === 'graphql' && surface.name === 'Query.parliamentStenogramSession'
    );
    expect(slice).toBeDefined();
    for (const limit of [0, -1, undefined, null, 900]) {
      expect(decidePaging(slice!, 'anonymous', { sessionKey: 'k', limit }), String(limit)).toEqual({
        kind: 'allow',
        args: { sessionKey: 'k', limit: 100 },
      });
    }
  });

  it('a gated REST entry declares query or path arguments only (what the REST gate reads)', () => {
    const outside = PAGED_SURFACES.filter(
      (surface) => surface.transport === 'rest' && surface.access === 'gated'
    ).flatMap((surface) =>
      surface.args
        .filter((arg) => !arg.path.startsWith('query.') && !arg.path.startsWith('params.'))
        .map((arg) => `${surface.name} ${arg.path}`)
    );
    expect(outside).toEqual([]);
  });

  it('no paging argument sits inside a list (the rule reads no list element)', () => {
    insideLists.length = 0;
    for (const type of types.values()) {
      for (const field of type.fields ?? []) {
        for (const arg of field.args) {
          inputPaths(types, named(arg.type), `${arg.name}.`, new Set(), isList(arg.type));
        }
      }
    }
    for (const tool of tools) schemaPaths(tool.inputSchema, '');
    for (const route of pagingRouteCatalogOf(app)) {
      schemaPaths(route.querystringSchema, 'query.');
      schemaPaths(route.bodySchema, 'body.');
    }
    expect(insideLists).toEqual([]);
  });

  it('a gated size defaults to at most 100, or its entry declares the default it trims', () => {
    const violations: string[] = [];
    for (const surface of PAGED_SURFACES.filter((entry) => entry.access === 'gated')) {
      for (const arg of surface.args.filter((candidate) => candidate.kind === 'size')) {
        let value: unknown;
        if (surface.transport === 'graphql' && !arg.path.includes('.')) {
          value = fieldOf(surface.name)?.args.find(
            (candidate) => candidate.name === arg.path
          )?.defaultValue;
        } else if (surface.transport === 'mcp') {
          const tool = tools.find((candidate) => candidate.name === surface.name);
          const [head, ...rest] = arg.path.split('.');
          value =
            rest.length === 0
              ? schemaDefault(tool?.inputSchema, head ?? '')
              : schemaDefault(
                  (tool?.inputSchema['properties'] as Record<string, unknown> | undefined)?.[
                    head ?? ''
                  ],
                  rest.join('.'),
                  tool?.inputSchema
                );
        } else if (surface.transport === 'rest' && arg.path.startsWith('query.')) {
          const route = pagingRouteCatalogOf(app).find(
            (candidate) => `${candidate.method} ${candidate.url}` === surface.name
          );
          value = schemaDefault(route?.querystringSchema, arg.path.slice('query.'.length));
        }
        const size = value === undefined || value === null ? undefined : Number(value);
        if (size !== undefined && size > 100 && arg.defaultSize !== size) {
          violations.push(
            `${surface.transport} ${surface.name} ${arg.path} defaults to ${String(size)}`
          );
        }
      }
    }
    expect(violations).toEqual([]);
  });
});

/**
 * The owner's gated lists (1 Dec 2026): legislation, procurement, companies, institutions and
 * entities, NGOs, public enterprises, justice, PNRR, parliament and elections, with the same-data
 * paths, ballots nested in lists, and transcript slices. Single-record outlines are public.
 * The ballot field has an exception only for a direct vote lookup.
 */
const OWNER_GATED: readonly string[] = [
  'graphql MoIssue.contents',
  'graphql ParliamentMember.initiatives',
  'graphql ParliamentMember.speeches',
  'graphql ParliamentMember.speechesConnection',
  'graphql ParliamentMember.votes',
  'graphql ParliamentVote.ballots',
  'graphql Query.budgetCommitmentRanking',
  'graphql Query.budgetEntityRanking',
  'graphql Query.budgetEntityRankingPage',
  'graphql Query.companies',
  'graphql Query.companyAnalysisRecords',
  'graphql Query.electionCompetitors',
  'graphql Query.electionResultScopes',
  'graphql Query.entityAnalytics',
  'graphql Query.judicialCases',
  'graphql Query.judicialCasesCitingAct',
  'graphql Query.judicialCompanyLitigationCases',
  'graphql Query.judicialDecisionSubjectLinks',
  'graphql Query.judicialDecisions',
  'graphql Query.legalActs',
  'graphql Query.legalAnalytics',
  'graphql Query.legalRecentChanges',
  'graphql Query.legalSearch',
  'graphql Query.moIssues',
  'graphql Query.moPublications',
  'graphql Query.ngoRegistryRecords',
  'graphql Query.parliamentBills',
  'graphql Query.parliamentSpeeches',
  'graphql Query.parliamentSpeechSearch',
  'graphql Query.parliamentStenogramSession',
  'graphql Query.parliamentStenogramSessions',
  'graphql Query.parliamentVotes',
  'graphql Query.pnrrAcquisitions',
  'graphql Query.pnrrCatalogResources',
  'graphql Query.pnrrCommitments',
  'graphql Query.pnrrContractors',
  'graphql Query.pnrrDocumentReferences',
  'graphql Query.pnrrEntities',
  'graphql Query.pnrrFundingApplicationListings',
  'graphql Query.pnrrFundingCalls',
  'graphql Query.pnrrPayments',
  'graphql Query.pnrrProgramRevisions',
  'graphql Query.pnrrProjects',
  'graphql Query.primariiDocuments',
  'graphql Query.primariiEntities',
  'graphql Query.primariiEntitySalaryClaims',
  'graphql Query.primariiEntitySnapshots',
  'graphql Query.procurementContractAwards',
  'graphql Query.procurementContractAwardsByWinner',
  'graphql Query.procurementContracts',
  'graphql Query.procurementDaPurchases',
  'graphql Query.procurementDaTotals',
  'graphql Query.procurementDirectAcquisitions',
  'graphql Query.procurementModifications',
  'graphql Query.procurementProcedures',
  'graphql Query.procurementRecords',
  'graphql Query.procurementSupplierRecords',
  'graphql Query.publicEnterprises',
  'graphql Query.referencePublicEntities',
  'graphql Query.searchEntities',
  'mcp aggregate_companies',
  'mcp aggregate_procurement',
  'mcp aggregate_procurement_da_totals',
  'mcp browse_mo_issues',
  'mcp get_legal_recent_changes',
  'mcp get_parliament_stenogram_session',
  'mcp list_cases_citing_act',
  'mcp list_companies',
  'mcp list_company_litigation_cases',
  'mcp list_election_competitors',
  'mcp list_election_result_scopes',
  'mcp list_judicial_cases',
  'mcp list_judicial_decision_subject_links',
  'mcp list_judicial_decisions',
  'mcp list_ngo_registry_records',
  'mcp list_pnrr_projects',
  'mcp list_pnrr_source_records',
  'mcp list_primarii_entities',
  'mcp list_procurement_contract_awards',
  'mcp list_procurement_contract_awards_by_winner',
  'mcp list_procurement_da_purchases',
  'mcp query_legal_analytics',
  'mcp rank_budget_entities',
  'mcp search_entities',
  'mcp search_legal_acts',
  'mcp search_parliament_speeches',
  'mcp search_parliament_stenogram_sessions',
  'mcp search_procurement_contracts',
  'mcp search_procurement_direct_acquisitions',
  'mcp search_public_enterprises',
  'mcp search_reference_public_entities',
  'rest GET /api/v1/elections/competitors',
  'rest GET /api/v1/elections/results',
  'rest GET /api/v1/judicial/acts/:targetActId/cases',
  'rest GET /api/v1/judicial/cases',
  'rest GET /api/v1/judicial/companies/:cui/cases',
  'rest GET /api/v1/judicial/decision-subject-links',
  'rest GET /api/v1/judicial/decisions',
  'rest GET /api/v1/judicial/decisions/:decisionId/subject-links',
  'rest GET /api/v1/legal/analytics/:view',
  'rest GET /api/v1/pnrr/applications',
  'rest GET /api/v1/pnrr/calls',
  'rest GET /api/v1/pnrr/catalog-resources',
  'rest GET /api/v1/pnrr/documents',
  'rest GET /api/v1/pnrr/organizations',
  'rest GET /api/v1/pnrr/program-revisions',
  'rest GET /api/v1/pnrr/projects',
  'rest GET /api/v1/procurement/contract-awards/records',
  'rest GET /api/v1/procurement/contract-awards/winner-records',
  'rest GET /api/v1/procurement/da/purchases',
  'rest GET /api/v1/procurement/da/totals',
];

describe('the gated set is the owner-approved one', () => {
  it('no list is gated or opened by accident', () => {
    expect(
      PAGED_SURFACES.filter((surface) => surface.access === 'gated')
        .map((surface) => `${surface.transport} ${surface.name}`)
        .sort()
    ).toEqual([...OWNER_GATED].sort());
  });

  it('pins the direct vote root and the access rules for documents and browse lists', async () => {
    const schema = (app as unknown as { graphql: { schema: GraphQLSchema } }).graphql.schema;
    const directVoteRoots = Object.values(schema.getQueryType()?.getFields() ?? {})
      .filter(({ type }) => String(type).replace(/!$/u, '') === 'ParliamentVote')
      .map(({ name }) => name);
    expect(directVoteRoots).toEqual(['parliamentVote']);
    const guarded = guardedFieldsOf(schema);
    expect(guarded.has('Query.legalDocumentOutline')).toBe(false);
    for (const list of [
      'Query.parliamentVotes',
      'ParliamentMember.votes',
      'ParliamentVote.ballots',
      'Query.legalActs',
      'Query.legalSearch',
      'Query.legalRecentChanges',
      'Query.electionResultScopes',
    ]) {
      expect(guarded.has(list), list).toBe(true);
    }
    // Past the gate: no database here, so the read fails some other way, never AUTH_REQUIRED.
    const outline = await gql('{ legalDocumentOutline(documentId: "1", after: "next") { next } }');
    expect(outline.errors?.map((error) => error.extensions?.code)).not.toContain('AUTH_REQUIRED');
    const votes = await gql('{ parliamentVotes(after: "next") { __typename } }');
    expect(votes.data).toBeNull();
    expect(votes.errors?.[0]?.extensions?.code).toBe('AUTH_REQUIRED');
  });
});

// ── Every MCP tool has a display title ───────────────────────────────────────

// This app composes every module with every flag on, so it lists the whole production tool set.
describe('every MCP tool lists a display title', () => {
  it('tools/list: a non-blank title on every tool, repeated as annotations.title', () => {
    expect(tools.length).toBeGreaterThan(100);
    const untitled = tools
      .filter((tool) => typeof tool.title !== 'string' || tool.title.trim() === '')
      .map((tool) => tool.name);
    expect(untitled).toEqual([]);
    const mismatched = tools
      .filter((tool) => tool.annotations?.title !== tool.title)
      .map((tool) => tool.name);
    expect(mismatched).toEqual([]);
    const notReadOnly = tools
      .filter((tool) => tool.annotations?.readOnlyHint !== true)
      .map((tool) => tool.name);
    expect(notReadOnly).toEqual([]);
  });
});

// ── Every gated surface is wired ─────────────────────────────────────────────

/** A value GraphQL accepts for a required argument of this type (only shape matters here). */
const sample = (ref: TypeRef, depth = 0): string => {
  if (ref.kind === 'NON_NULL' && ref.ofType !== null) return sample(ref.ofType, depth);
  if (ref.kind === 'LIST' && ref.ofType !== null) return `[${sample(ref.ofType, depth)}]`;
  const type = types.get(ref.name ?? '');
  if (type?.kind === 'ENUM') return type.enumValues?.[0]?.name ?? '';
  if (type?.kind === 'INPUT_OBJECT') {
    // A oneOf input takes exactly one of its fields.
    const required =
      type.isOneOf === true
        ? (type.inputFields ?? []).slice(0, 1)
        : (type.inputFields ?? []).filter((field) => field.type.kind === 'NON_NULL');
    return `{ ${required.map((field) => `${field.name}: ${sample(field.type, depth + 1)}`).join(', ')} }`;
  }
  if (ref.name === 'Int' || ref.name === 'Float' || ref.name === 'BigInt') return '1';
  if (ref.name === 'Boolean') return 'true';
  return '"1"';
};

/** The same argument, set to a later page. */
const laterPage = (kind: string): string => (kind === 'cursor' ? '"next"' : '2');

describe('every gated surface refuses an anonymous later page', () => {
  const gated = PAGED_SURFACES.filter((surface) => surface.access === 'gated');

  it('GraphQL: every gated field is wrapped in the final schema', () => {
    const schema = (app as unknown as { graphql: { schema: GraphQLSchema } }).graphql.schema;
    const expected = gated
      .filter((surface) => surface.transport === 'graphql')
      .map((surface) => surface.name)
      .filter((name) => {
        const [typeName, fieldName] = name.split('.');
        return (
          types.get(typeName ?? '')?.fields?.some((field) => field.name === fieldName) === true
        );
      });
    expect([...guardedFieldsOf(schema)].sort()).toEqual(expected.sort());
  });

  it('GraphQL: each gated root field answers data: null and AUTH_REQUIRED', async () => {
    const failures: string[] = [];
    for (const surface of gated.filter((entry) => entry.name.startsWith('Query.'))) {
      const fieldName = surface.name.slice('Query.'.length);
      const field = types.get('Query')?.fields?.find((candidate) => candidate.name === fieldName);
      if (field === undefined) continue;
      const continuation = surface.args.find((arg) => arg.kind !== 'size');
      if (continuation === undefined) continue; // size-only: nothing to refuse, only trimmed.
      const values = new Map<string, string>();
      for (const arg of field.args.filter((candidate) => candidate.type.kind === 'NON_NULL')) {
        values.set(arg.name, sample(arg.type));
      }
      if (surface.when !== undefined) values.set(surface.when.path, surface.when.equals);
      const [head, ...rest] = continuation.path.split('.');
      if (rest.length === 0) values.set(continuation.path, laterPage(continuation.kind));
      else values.set(head ?? '', `{ ${rest.join('.')}: ${laterPage(continuation.kind)} }`);
      const args = [...values].map(([name, value]) => `${name}: ${value}`).join(', ');
      const target = types.get(named(field.type));
      const selection =
        target?.kind === 'OBJECT' || target?.kind === 'UNION' ? ' { __typename }' : '';
      const body = await gql(`{ ${fieldName}(${args})${selection} }`);
      if (body.data !== null || body.errors?.[0]?.extensions?.code !== 'AUTH_REQUIRED') {
        failures.push(`${surface.name}: ${JSON.stringify(body).slice(0, 200)}`);
      }
    }
    expect(failures).toEqual([]);
  });

  it('MCP: each gated tool answers AUTH_REQUIRED', async () => {
    const failures: string[] = [];
    for (const surface of gated.filter((entry) => entry.transport === 'mcp')) {
      const tool = tools.find((candidate) => candidate.name === surface.name);
      if (tool === undefined) continue;
      const continuation = surface.args.find((arg) => arg.kind !== 'size');
      if (continuation === undefined) continue;
      const schema = tool.inputSchema as {
        properties?: Record<string, { type?: string; enum?: string[] }>;
        required?: string[];
      };
      const args: Record<string, unknown> = {};
      for (const key of schema.required ?? []) {
        const property = schema.properties?.[key];
        args[key] =
          property?.enum?.[0] ??
          (property?.type === 'number' || property?.type === 'integer' ? 1 : '12345678');
      }
      if (surface.when !== undefined) args[surface.when.path] = surface.when.equals;
      const value = continuation.kind === 'cursor' ? 'next' : 2;
      const [head, ...rest] = continuation.path.split('.');
      if (rest.length === 0) args[continuation.path] = value;
      else args[head ?? ''] = { [rest.join('.')]: value };
      const answer = await mcp('tools/call', { name: tool.name, arguments: args });
      if (answer.result?.structuredContent?.errorCode !== 'AUTH_REQUIRED') {
        failures.push(`${surface.name}: ${JSON.stringify(answer).slice(0, 200)}`);
      }
    }
    expect(failures).toEqual([]);
  });

  /**
   * Routes whose own query validation drops the continuation before any hook sees it (a TypeBox
   * Intersect whose first part forbids other keys): a later page cannot be asked there at all,
   * signed in or not. Reported as a PNRR defect; remove the entry when it is fixed.
   */
  const CONTINUATION_DROPPED_BY_ROUTE = new Set(['GET /api/v1/pnrr/projects']);

  it('REST: each gated route answers 401 AUTH_REQUIRED', async () => {
    const failures: string[] = [];
    for (const surface of gated.filter(
      (entry) => entry.transport === 'rest' && !CONTINUATION_DROPPED_BY_ROUTE.has(entry.name)
    )) {
      const continuation = surface.args.find((arg) => arg.kind !== 'size');
      if (continuation === undefined) continue;
      const path = surface.name
        .slice('GET '.length)
        .replace(/:([A-Za-z]+)/gu, (_match, name: string) =>
          surface.when?.path === `params.${name}` ? surface.when.equals : '1'
        );
      const key = continuation.path.slice('query.'.length);
      const res = await app.inject({
        method: 'GET',
        url: `${path}?${key}=${continuation.kind === 'cursor' ? 'next' : '2'}`,
      });
      if (res.statusCode !== 401 || !res.body.includes('AUTH_REQUIRED')) {
        failures.push(`${surface.name}: ${String(res.statusCode)} ${res.body.slice(0, 120)}`);
      }
    }
    expect(failures).toEqual([]);
  });
});

describe('with the switch off nothing is installed', () => {
  it('no wrapped field, no gate, no cache header change', async () => {
    const off = await build(false);
    try {
      const schema = (off as unknown as { graphql: { schema: GraphQLSchema } }).graphql.schema;
      expect(guardedFieldsOf(schema).size).toBe(0);
      expect(pagingRouteCatalogOf(off)).toEqual([]);
      const res = await off.inject({
        method: 'POST',
        url: '/api/v1/graphql',
        headers: { 'content-type': 'application/json', authorization: 'Bearer x' },
        payload: JSON.stringify({ query: '{ legalActs(after: "next") { totalCount } }' }),
      });
      expect(res.body).not.toContain('AUTH_REQUIRED');
      expect(res.headers['cache-control']).not.toBe('private, no-store');
      const rest = await off.inject({ method: 'GET', url: '/api/v1/judicial/cases?after=next' });
      expect(rest.body).not.toContain('AUTH_REQUIRED');
      expect(rest.headers.vary ?? '').not.toContain('Authorization');
    } finally {
      await off.close();
    }
  }, 120_000);
});
