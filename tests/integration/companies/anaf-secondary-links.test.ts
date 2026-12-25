import { err, ok } from 'neverthrow';
import { afterEach, describe, expect, it } from 'vitest';

import { buildRedesignApp } from '@/app/build-redesign-app.js';
import { makeCompaniesResolvers } from '@/modules/companies/shell/graphql/resolvers.js';
import {
  companiesTypeDefs,
  anafSecondaryTypeDefs,
} from '@/modules/companies/shell/graphql/typedefs.js';
import { databaseError } from '@/modules/shared/index.js';

import { stubFlows, stubRepo } from '../../unit/companies/repo-fixtures.js';

import type { AnafSecondaryReader } from '@/modules/companies/core/anaf-secondary-links.js';
import type { FastifyInstance } from 'fastify';
import type { GraphQLSchema } from 'graphql';

const kernelConfig = {
  loadHiddenNames: () => Promise.resolve([]),
  prodDatabaseUrl: 'postgres://unused:unused@127.0.0.1:1/unused',
  meiliHost: '',
  meiliApiKey: '',
  opensearchUrl: '',
};
let app: FastifyInstance;
afterEach(async () => {
  await app.close();
});

const query = async (cui: string) => {
  const response = await app.inject({
    method: 'POST',
    url: '/api/v1/graphql',
    payload: {
      query: `query Lookup($code: CUI!) {
        sibling: __typename
        links: companyAnafSecondaryLinks(cui: $code) {
          availableEditions { effectiveDate taxpayerClass }
          selectedEditions { effectiveDate taxpayerClass }
          asSecondary { parentCui }
          asCentral { visibleObservationCount edges { cursor } pageInfo { endCursor hasNextPage } }
        }
      }`,
      variables: { code: cui },
    },
  });
  expect(response.headers['cache-control']).toBe('private, no-store');
  return response.json<unknown>();
};

const build = async (
  anafSecondary: AnafSecondaryReader,
  checked: string[] = [],
  privateCuis: string[] = []
) => {
  const resolvers = makeCompaniesResolvers({
    repo: stubRepo({
      confirmRegistryScope: async (_scope, codes) => {
        checked.push(...codes);
        return ok({ current: null, privateCuis });
      },
    }),
    flowsRepo: stubFlows(),
    meili: null,
    registry: { register: () => undefined, list: () => [], get: () => undefined },
    hubStats: { get: async () => err(databaseError('unused')) },
    anafSecondary,
  });
  ({ app } = await buildRedesignApp({
    modules: [],
    kernelConfig,
    logLevel: 'silent',
    graphqlSlices: [
      { source: 'companies', typeDefs: `${companiesTypeDefs}\n${anafSecondaryTypeDefs}` },
    ],
    graphqlResolvers: resolvers,
  }));
};

const empty = {
  availableEditions: [],
  selectedEditions: [],
  asSecondary: [],
  centralPage: [],
  visibleObservationCount: 0,
};

describe('ANAF secondary links GraphQL', () => {
  it('omits the query and all its types by default', async () => {
    ({ app } = await buildRedesignApp({
      modules: ['companies'],
      kernelConfig,
      logLevel: 'silent',
    }));
    await app.ready();
    const schema = (app as unknown as { graphql: { schema: GraphQLSchema } }).graphql.schema;
    expect(schema.getQueryType()?.getFields()).not.toHaveProperty('companyAnafSecondaryLinks');
    for (const name of [
      'CompanyAnafTaxpayerClass',
      'CompanyAnafEdition',
      'CompanyAnafPdf',
      'CompanyAnafSecondaryLink',
      'CompanyAnafSecondaryEdge',
      'CompanyAnafSecondaryConnection',
      'CompanyAnafSecondaryRead',
    ]) {
      expect(schema.getType(name)).toBeUndefined();
    }
  });

  it('isolates failed checks and invalid inputs from a sibling and distinguishes an empty answer', async () => {
    await build(async ({ cui }) =>
      cui === '91500000'
        ? err(databaseError('Check failed', new Error('private driver detail')))
        : ok(empty)
    );
    for (const [cui, code] of [
      ['91500000', 'INTERNAL_SERVER_ERROR'],
      ['invalid', 'INVALID_INPUT'],
    ] as const) {
      const result = await query(cui);
      expect(result).toMatchObject({
        data: { sibling: 'Query', links: null },
        errors: [{ path: ['links'], extensions: { code } }],
      });
      expect(JSON.stringify(result)).not.toContain('private driver detail');
    }
    expect(await query('91500018')).toEqual({
      data: {
        sibling: 'Query',
        links: {
          availableEditions: [],
          selectedEditions: [],
          asSecondary: [],
          asCentral: {
            visibleObservationCount: 0,
            edges: [],
            pageInfo: { endCursor: null, hasNextPage: false },
          },
        },
      },
    });
  });

  it('rechecks both endpoints and withholds only the alias if a link changes before delivery', async () => {
    const checked: string[] = [];
    let reads = 0;
    const edition = { effectiveDate: '2025-01-01', taxpayerClass: 'MEDIUM' } as const;
    const pdf = {
      sourceUrl: 'https://static.anaf.ro/list.pdf',
      fileSha256: 'a'.repeat(64),
      page: 1,
      fileOrdinal: 5,
    };
    await build(async () => {
      reads++;
      return ok({
        availableEditions: [edition],
        selectedEditions: [edition],
        centralPage: [
          { parentCui: '91500000', branchCui: reads === 1 ? '91500018' : '91500034', edition, pdf },
        ],
        visibleObservationCount: 1,
        asSecondary: [{ parentCui: '91500026', branchCui: '91500000', edition, pdf }],
      });
    }, checked);
    expect(await query('91500000')).toMatchObject({
      data: { sibling: 'Query', links: null },
      errors: [{ path: ['links'], extensions: { code: 'SERVICE_UNAVAILABLE' } }],
    });
    expect(reads).toBe(2);
    expect(new Set(checked)).toEqual(new Set(['91500000', '91500018', '91500026']));
  });

  it('withholds an unchanged answer when an endpoint is private at delivery', async () => {
    const edition = { effectiveDate: '2025-01-01', taxpayerClass: 'MEDIUM' } as const;
    const pdf = {
      sourceUrl: 'https://static.anaf.ro/list.pdf',
      fileSha256: 'a'.repeat(64),
      page: 1,
      fileOrdinal: 5,
    };
    await build(
      async () =>
        ok({
          ...empty,
          asSecondary: [{ parentCui: '91500026', branchCui: '91500000', edition, pdf }],
        }),
      [],
      ['91500026']
    );
    expect(await query('91500000')).toMatchObject({
      data: { sibling: 'Query', links: null },
      errors: [{ path: ['links'], extensions: { code: 'SERVICE_UNAVAILABLE' } }],
    });
  });

  it('refuses a count-only alias if an off-page withdrawal changes the total', async () => {
    let count = 51;
    await build(async () => ok({ ...empty, visibleObservationCount: count-- }));
    const response = await app.inject({
      method: 'POST',
      url: '/api/v1/graphql',
      payload: {
        query: `{ sibling: __typename total: companyAnafSecondaryLinks(cui: "91500000") {
        asCentral { visibleObservationCount }
      } }`,
      },
    });
    expect(response.json<unknown>()).toMatchObject({
      data: { sibling: 'Query', total: null },
      errors: [{ path: ['total'], extensions: { code: 'SERVICE_UNAVAILABLE' } }],
    });
  });
});
