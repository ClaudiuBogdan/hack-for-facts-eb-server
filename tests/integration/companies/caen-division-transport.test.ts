/**
 * The CAEN-division grouping at the transports (Mercurius inject and the MCP
 * tools), with the REAL repository `countBy` over a capturing database:
 *
 *  - `companyCountyProfile(groupBy: CAEN_DIVISION)` is served for companies
 *    named by `cui`, with its denominator;
 *  - without a `cui` inclusion (no filter, a status, a county) and with a
 *    CAEN-code predicate it is refused with INVALID_INPUT and issues no
 *    statement at all;
 *  - `companyHubStats.caenDivisions` is nullable and null (not computed),
 *    and the MCP hub tool says so instead of counting buckets.
 *
 * "No statement" is counted at the repository's `countBy`: the registry-scope
 * capture and recheck of the usecase are stubbed here, and they do run in the
 * composed API (one small read each), refusal or not.
 */

import fastifyLib, { type FastifyInstance } from 'fastify';
import { ok } from 'neverthrow';
import { afterEach, describe, expect, it } from 'vitest';

import { makeGraphQLPlugin } from '@/infra/graphql/index.js';
import { CAEN_DIVISION_MAX_COMPANIES } from '@/modules/companies/core/filters.js';
import { makeCompaniesResolvers } from '@/modules/companies/shell/graphql/resolvers.js';
import { companiesTypeDefs } from '@/modules/companies/shell/graphql/typedefs.js';
import { makeCompaniesMcpTools } from '@/modules/companies/shell/mcp/tools.js';
import { makeCompaniesRepo } from '@/modules/companies/shell/repo/companies-repo.js';
import { baseTypeDefs, mergeGraphqlSlices, scalarResolvers } from '@/modules/shared/index.js';

import { makeCapturingDb, type CapturedQuery } from '../../fixtures/capturing-db.js';
import { noNaturalPersonForms } from '../../fixtures/natural-person-forms.js';
import { PUBLISHED_SCOPE } from '../../unit/companies/registry-fixtures.js';
import { stubFlows, stubRepo } from '../../unit/companies/repo-fixtures.js';

import type { CompanyHubStats } from '@/modules/companies/core/types.js';

const HUB: CompanyHubStats = {
  totalCompanies: 12,
  activeCompanies: 7,
  statusMix: [{ key: '1048', label: 'funcțiune', count: 7, basis: null }],
  topCounties: [{ key: 'CJ', label: 'Cluj', count: 5, basis: null }],
  caenDivisions: null,
  coverage: { territoryMatched: 6, territoryUnmatched: 1, note: 'fixture coverage' },
  registry: PUBLISHED_SCOPE,
  computedAt: '2026-01-01T00:00:00.000Z',
};

/** The module's deps over the real `countBy`, answering the facet with `rows`. */
const world = (rows: readonly unknown[] = []) => {
  const captured: CapturedQuery[] = [];
  const transactions: unknown[] = [];
  const db = makeCapturingDb(captured, {
    respond: (sql) => (sql.includes('with filtered as materialized') ? rows : []),
    onBeginTransaction: (settings) => transactions.push(settings),
  });
  const repo = stubRepo({ countBy: makeCompaniesRepo(db, noNaturalPersonForms).countBy });
  const deps = {
    repo,
    flowsRepo: stubFlows(),
    meili: null,
    registry: { register: () => undefined, list: () => [], get: () => undefined },
    hubStats: { get: () => Promise.resolve(ok(HUB)) },
  };
  return { captured, deps, transactions };
};

const apps: FastifyInstance[] = [];
afterEach(async () => {
  await Promise.all(apps.splice(0).map((app) => app.close()));
});

interface GqlResponse {
  readonly data?: Record<string, unknown> | null;
  readonly errors?: readonly {
    readonly message: string;
    readonly path?: readonly (string | number)[];
    readonly extensions?: Record<string, unknown>;
  }[];
}

const gql = async (deps: ReturnType<typeof world>['deps'], query: string): Promise<GqlResponse> => {
  const { typeDefs } = mergeGraphqlSlices(baseTypeDefs, [
    { source: 'companies', typeDefs: companiesTypeDefs },
  ]);
  const app = fastifyLib({ logger: false });
  await app.register(
    makeGraphQLPlugin({
      schema: [typeDefs],
      resolvers: [{ ...scalarResolvers, ...makeCompaniesResolvers(deps) }],
      isProduction: false,
      enableGraphiQL: false,
    })
  );
  await app.ready();
  apps.push(app);
  const res = await app.inject({
    method: 'POST',
    url: '/graphql',
    headers: { 'content-type': 'application/json' },
    payload: JSON.stringify({ query }),
  });
  return res.json<GqlResponse>();
};

const tool = (deps: ReturnType<typeof world>['deps'], name: string) => {
  const found = makeCompaniesMcpTools({ ...deps, clientBaseUrl: 'x' }).find((t) => t.name === name);
  if (found === undefined) throw new Error(`no tool ${name}`);
  return found;
};

const PROFILE = `groupBy denominator groups { key label count basis }`;
const population = (n: number) => ({ key: null, revision: null, cnt: null, population: String(n) });

describe('companyCountyProfile(groupBy: CAEN_DIVISION) at the transports', () => {
  it('GraphQL: no filter is refused with INVALID_INPUT and issues no statement', async () => {
    const { captured, deps } = world();
    const body = await gql(deps, `{ companyCountyProfile(groupBy: CAEN_DIVISION) { ${PROFILE} } }`);
    expect(body.data).toEqual({ companyCountyProfile: null });
    expect(body.errors).toHaveLength(1);
    expect(body.errors?.[0]?.path).toEqual(['companyCountyProfile']);
    expect(body.errors?.[0]?.extensions?.['code']).toBe('INVALID_INPUT');
    expect(body.errors?.[0]?.message).toContain(String(CAEN_DIVISION_MAX_COMPANIES));
    expect(captured).toEqual([]);
  });

  it.each([
    ['a status alone', `filter: { status: { eq: "1048" } }`, 'needs a cui eq or a cui in list'],
    ['a county alone', `filter: { county: { eq: "CJ" } }`, 'needs a cui eq or a cui in list'],
    ['a null cui', `filter: { cui: null }`, 'needs a cui eq or a cui in list'],
    ['an empty cui list', `filter: { cui: { in: [] } }`, "filter 'cui.in' must not be empty"],
    [
      'named companies with a CAEN code',
      `filter: { cui: { in: ["9921001", "9921004"] }, caenCode: { eq: "6201" } }`,
      'does not accept a CAEN-code predicate',
    ],
    [
      'named companies with an excluded CAEN key',
      `filter: { cui: { eq: "9921001" }, exclude: { onrcCaen: { eq: "rev2:6201" } } }`,
      'does not accept a CAEN-code predicate',
    ],
  ])(
    'GraphQL: %s is refused with INVALID_INPUT and issues no statement',
    async (_n, filter, text) => {
      const { captured, deps } = world([
        { key: 'rev2:62', revision: 'rev2', cnt: '2', population: '3' },
      ]);
      const body = await gql(
        deps,
        `{ companyCountyProfile(${filter}, groupBy: CAEN_DIVISION) { ${PROFILE} } }`
      );
      expect(body.data).toEqual({ companyCountyProfile: null });
      expect(body.errors).toHaveLength(1);
      expect(body.errors?.[0]?.extensions?.['code']).toBe('INVALID_INPUT');
      expect(body.errors?.[0]?.message).toContain(text);
      expect(captured).toEqual([]);
    }
  );

  it('GraphQL: named companies are served in ONE statement; an answer above the bound is refused', async () => {
    const named = `filter: { cui: { in: ["9921001", "9921004", "1234567"] } }`;
    const within = world([
      { key: 'rev2:62', revision: 'rev2', cnt: '2', population: '3' },
      { key: 'unknown:47', revision: null, cnt: '1', population: '3' },
    ]);
    const served = await gql(
      within.deps,
      `{ companyCountyProfile(${named}, groupBy: CAEN_DIVISION) { ${PROFILE} } }`
    );
    expect(served.errors).toBeUndefined();
    expect(served.data).toEqual({
      companyCountyProfile: {
        groupBy: 'CAEN_DIVISION',
        denominator: 3,
        groups: [
          { key: 'rev2:62', label: null, count: 2, basis: null },
          { key: 'unknown:47', label: null, count: 1, basis: 'unknown_revision' },
        ],
      },
    });
    expect(within.captured).toHaveLength(1);
    // One plain statement under the pool's timeout: no transaction, so no local budget.
    expect(within.transactions).toEqual([]);
    expect(within.captured[0]?.sql).not.toContain('statement_timeout');

    // The statement's own bound: a population the database reports above it is never served.
    const over = world([population(CAEN_DIVISION_MAX_COMPANIES + 1)]);
    const refused = await gql(
      over.deps,
      `{ companyCountyProfile(${named}, groupBy: CAEN_DIVISION) { ${PROFILE} } }`
    );
    expect(refused.data).toEqual({ companyCountyProfile: null });
    expect(refused.errors?.[0]?.extensions?.['code']).toBe('INVALID_INPUT');
    expect(over.captured).toHaveLength(1);
    expect(over.transactions).toEqual([]);
  });

  it('MCP company_county_profile: named companies are served with their denominator; a status alone is the tool error', async () => {
    const within = world([{ key: 'rev2:62', revision: 'rev2', cnt: '2', population: '3' }]);
    const served = (await tool(within.deps, 'company_county_profile').handler({
      groupBy: 'caenDivision',
      filter: { cui: { in: ['9921001', '9921004', '1234567'] } },
    })) as unknown as {
      ok: boolean;
      items?: unknown[];
      meta?: { denominator?: number; groupCount?: number };
    };
    expect(served.ok).toBe(true);
    expect(served.items).toEqual([{ key: 'rev2:62', label: null, count: 2, basis: null }]);
    expect(served.meta).toMatchObject({ denominator: 3, groupCount: 1 });
    expect(within.captured).toHaveLength(1);

    const broad = world([{ key: 'rev2:62', revision: 'rev2', cnt: '2', population: '3' }]);
    const refused = (await tool(broad.deps, 'company_county_profile').handler({
      groupBy: 'caenDivision',
      filter: { status: { eq: '1048' } },
    })) as unknown as { ok: boolean; items?: unknown[] };
    expect(refused.ok).toBe(false);
    expect(refused.items).toBeUndefined();
    expect(JSON.stringify(refused)).toContain(
      `needs a cui eq or a cui in list of at most ${String(CAEN_DIVISION_MAX_COMPANIES)} CUIs`
    );
    expect(broad.captured).toEqual([]);

    const coded = (await tool(broad.deps, 'company_county_profile').handler({
      groupBy: 'caenDivision',
      filter: { cui: { in: ['9921001'] }, caenCode: { eq: '6201' } },
    })) as { ok: boolean };
    expect(coded.ok).toBe(false);
    expect(JSON.stringify(coded)).toContain('does not accept a CAEN-code predicate');
    expect(broad.captured).toEqual([]);
  });

  it('MCP company_county_profile: the refusal is the tool error, and the description names the bound', async () => {
    const { captured, deps } = world();
    const out = (await tool(deps, 'company_county_profile').handler({
      groupBy: 'caenDivision',
    })) as { ok: boolean; error?: { message?: string } | string };
    expect(out.ok).toBe(false);
    expect(JSON.stringify(out)).toContain(
      `needs a cui eq or a cui in list of at most ${String(CAEN_DIVISION_MAX_COMPANIES)} CUIs`
    );
    expect(captured).toEqual([]);
    const description = tool(deps, 'company_county_profile').description;
    expect(description).toContain('caenDivision needs the companies named by cui');
    expect(description).toContain('at most 10,000');
    expect(description).toContain('caenCode');
  });
});

describe('companyHubStats without the CAEN leg', () => {
  it('GraphQL: caenDivisions is null without an error, beside the served figures', async () => {
    const { deps } = world();
    const body = await gql(
      deps,
      `{ companyHubStats { totalCompanies activeCompanies topCounties { key count } caenDivisions { key count } } }`
    );
    expect(body.errors).toBeUndefined();
    expect(body.data).toEqual({
      companyHubStats: {
        totalCompanies: 12,
        activeCompanies: 7,
        topCounties: [{ key: 'CJ', count: 5 }],
        caenDivisions: null,
      },
    });
  });

  it('MCP company_hub_stats: says the CAEN buckets are not available, never a count of zero', async () => {
    const { deps } = world();
    const out = (await tool(deps, 'company_hub_stats').handler({})) as {
      ok: boolean;
      summary?: string;
      item?: { caenDivisions?: unknown };
    };
    expect(out.ok).toBe(true);
    expect(out.item?.caenDivisions).toBeNull();
    expect(out.summary).toContain('CAEN buckets: not available');
    expect(out.summary).not.toMatch(/\d+ CAEN bucket/u);
    expect(tool(deps, 'company_hub_stats').description).toContain('caenDivisions is null');
  });
});
