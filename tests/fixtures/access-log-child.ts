/**
 * A child process for the private-channel tests (`access-identity-channel.test.ts`, and the log
 * launcher's own tests): a small app with the paging guard and the production access log, its
 * logger on stdout and the access identity channel as the process environment gives it. It
 * answers four requests and exits:
 *  1. anonymous, a later page (refused);
 *  2. signed in, a later page of 500 rows with a cursor-shaped sentinel in an ignored field;
 *  3. signed in, a REST later page;
 *  4. anonymous, a trimmed first page.
 * Run: `node --import tsx tests/fixtures/access-log-child.ts`.
 */
import { makeExecutableSchema } from '@graphql-tools/schema';
import fastifyLib from 'fastify';
import mercuriusPlugin from 'mercurius';

import { registerAccessLog } from '../../src/app/access-log.js';
import {
  guardSchemaPaging,
  makePagingRegistry,
  registerPagingIdentity,
  registerPagingRoutes,
  withPagingDenialFormatter,
} from '../../src/app/paging-guard.js';
import { PAGED_SURFACES } from '../../src/app/paging-registry.js';
import { makeGraphQLErrorFormatter } from '../../src/infra/graphql/security.js';
import { createTestToken, makeInMemoryAuthProvider } from '../../src/modules/auth/index.js';

/** A synthetic account ID in Clerk's shape (no real account); the tests look for it. */
const CHILD_ACCOUNT_ID = 'user_2TestOnlyAccount0000000000';
const CHILD_TOKEN = createTestToken(CHILD_ACCOUNT_ID);

const main = async (): Promise<void> => {
  const registry = makePagingRegistry(
    PAGED_SURFACES.filter(
      (surface) =>
        surface.name === 'Query.procurementRecords' ||
        surface.name === 'GET /api/v1/procurement/da/purchases'
    )
  );
  const app = fastifyLib({ logger: { level: 'info' }, disableRequestLogging: true });
  registerPagingRoutes(app, registry);
  const registerGraphqlAccessLog = registerAccessLog(app, 'production');
  registerPagingIdentity(
    app,
    makeInMemoryAuthProvider({ validTokens: new Map([[CHILD_TOKEN, CHILD_ACCOUNT_ID]]) })
  );
  app.get(
    '/api/v1/procurement/da/purchases',
    {
      schema: {
        querystring: {
          type: 'object',
          properties: { page: { type: 'integer' }, pageSize: { type: 'integer' } },
        },
      },
    },
    async () => ({ ok: true, items: [] })
  );
  const schema = guardSchemaPaging(
    makeExecutableSchema({
      typeDefs: 'type Query { procurementRecords(page: Int, pageSize: Int, q: String): String }',
      resolvers: { Query: { procurementRecords: () => 'records' } },
    }),
    registry
  );
  await app.register(mercuriusPlugin, {
    schema,
    path: '/api/v1/graphql',
    errorFormatter: withPagingDenialFormatter(makeGraphQLErrorFormatter(true)),
  });
  registerGraphqlAccessLog(schema);
  await app.ready();

  const gql = async (query: string, headers: Record<string, string> = {}) =>
    app.inject({
      method: 'POST',
      url: '/api/v1/graphql',
      headers: { 'content-type': 'application/json', host: 'api.transparenta.eu', ...headers },
      payload: JSON.stringify({ query }),
    });
  const signedIn = { authorization: `Bearer ${CHILD_TOKEN}` };
  await gql('{ procurementRecords(page: 2, pageSize: 1) }');
  await gql('{ procurementRecords(page: 3, pageSize: 500, q: "RAW-CURSOR-SENTINEL") }', signedIn);
  await app.inject({
    method: 'GET',
    url: '/api/v1/procurement/da/purchases?page=4&pageSize=20',
    headers: { host: 'api.transparenta.eu', ...signedIn },
  });
  await gql('{ procurementRecords(pageSize: 500) }');
  await app.close();
};

await main();
