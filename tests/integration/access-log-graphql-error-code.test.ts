/**
 * `graphql.error.code` on the production access record (graphql-access-code-20261210): one value
 * from a fixed vocabulary, read from the normalized error categories after the formatter, never
 * from caller or error text. Executed operations are read from their final result (the access
 * log's `onResolution` hook, after the owning-result finalizer); a request Mercurius refuses before
 * execution reaches only the formatter, which keeps its categories for the reply.
 *
 * Not seen by either: an answer a hook sends itself before Mercurius's handler (the CNP mask's
 * refusal of a GraphQL body), and a response replaced after GraphQL answered.
 */
import { GraphQLError, type GraphQLResolveInfo } from 'graphql';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

import { buildRedesignApp } from '@/app/build-redesign-app.js';
import { owningResultGuardOf, responsePathOf, serviceUnavailable } from '@/modules/shared/index.js';

import type { FastifyInstance, InjectOptions } from 'fastify';

/** Planted in every piece of caller and error text; it must never reach a record. */
const MARKER = 'ZQMARKER';

/** The fixed vocabulary of the brief, exactly. */
const VOCABULARY = [
  'AUTH_REQUIRED',
  'UNAUTHENTICATED',
  'FORBIDDEN',
  'BAD_USER_INPUT',
  'INVALID_INPUT',
  'NOT_FOUND',
  'RATE_LIMITED',
  'QUOTA_EXCEEDED',
  'SERVICE_UNAVAILABLE',
  'INTERNAL_SERVER_ERROR',
  'GRAPHQL_PARSE_FAILED',
  'GRAPHQL_VALIDATION_FAILED',
  'TIMEOUT',
  'BAD_GATEWAY',
  'GATEWAY_TIMEOUT',
  'RELEASE_MISMATCH',
  'OTHER',
  'MULTIPLE',
];

const coded = (code: string, message = 'refused') =>
  new GraphQLError(message, { extensions: { code } });

const SLICE = {
  source: 'access-code-test',
  typeDefs: `extend type Query {
    procurementDaPurchases: String
    procurementDaRelease: String
    pnrrProjectFacets: String
    pnrrCurrentRelease: String
    accessCodeOk(marker: String): String
    accessCodeMissing(marker: String): String
    accessCodeRefused: String
    accessCodeOdd: String
    accessCodeCrash(marker: String): String
    accessCodeTyped(type: String!): String
    accessCodeWithheld: String
    procurementContractAwardsByWinner(winnerFiscalCode: String, page: Int): String
    procurementContractAwardWinnerSummary(winnerFiscalCode: String): String
  }`,
};

const RESOLVERS = {
  Query: {
    procurementDaPurchases: () => 'ok',
    procurementDaRelease: () => 'ok',
    pnrrCurrentRelease: () => 'ok',
    pnrrProjectFacets: (): never => {
      throw coded('RELEASE_MISMATCH');
    },
    accessCodeOk: (_root: unknown, args: { marker?: string | null }) => args.marker ?? 'ok',
    accessCodeMissing: (_root: unknown, args: { marker?: string | null }): never => {
      throw coded('NOT_FOUND', `No record for ${args.marker ?? 'it'}`);
    },
    accessCodeRefused: (): never => {
      throw coded('FORBIDDEN');
    },
    accessCodeOdd: (): never => {
      throw coded(`${MARKER}_CODE`);
    },
    accessCodeCrash: (_root: unknown, args: { marker?: string | null }): never => {
      throw new Error(`crash ${args.marker ?? ''}`);
    },
    // A kernel ApiError type name used as a code (as the population roots do).
    accessCodeTyped: (_root: unknown, args: { type: string }): never => {
      throw coded(args.type);
    },
    procurementContractAwardsByWinner: (): never => {
      throw coded('NOT_FOUND', 'Not found.');
    },
    // Resolves, then the owning-result finalizer withholds it after the formatter ran (the
    // execution itself has no error, so the formatter never sees one).
    accessCodeWithheld: (
      _root: unknown,
      _args: unknown,
      context: unknown,
      info: GraphQLResolveInfo
    ) => {
      owningResultGuardOf(context)?.refuse(
        responsePathOf(info.path),
        serviceUnavailable(`withheld ${MARKER}`)
      );
      return 'served';
    },
    procurementContractAwardWinnerSummary: () => 'summary',
  },
};

type Access = Readonly<Record<string, unknown>>;

const build = async (mode: 'production' | 'synthetic'): Promise<FastifyInstance> => {
  const previous = process.env['TRANSPARENTA_API_ACCESS_LOG'];
  process.env['TRANSPARENTA_API_ACCESS_LOG'] = mode;
  try {
    const { app } = await buildRedesignApp({
      logLevel: 'silent',
      modules: [],
      kernelConfig: {
        loadHiddenNames: () => Promise.resolve([]),
        prodDatabaseUrl: 'postgres://unused:unused@127.0.0.1:1/unused',
        meiliHost: '',
        meiliApiKey: '',
        opensearchUrl: '',
      },
      graphqlSlices: [SLICE],
      graphqlResolvers: RESOLVERS,
    });
    await app.ready();
    return app;
  } finally {
    if (previous === undefined) delete process.env['TRANSPARENTA_API_ACCESS_LOG'];
    else process.env['TRANSPARENTA_API_ACCESS_LOG'] = previous;
  }
};

/** The access records the app writes while `send` runs. */
const recorded = async (
  app: FastifyInstance,
  send: () => Promise<unknown>
): Promise<{ event: string; access: Access }[]> => {
  const log = vi.spyOn(app.log, 'info');
  try {
    await send();
    return log.mock.calls
      .filter((call) => call[1] === 'HTTP access')
      .map((call) => call[0] as { event: string; access: Access });
  } finally {
    log.mockRestore();
  }
};

describe('graphql.error.code on the production access record', () => {
  let app: FastifyInstance;
  const previousNodeEnv = process.env['NODE_ENV'];

  beforeAll(async () => {
    process.env['NODE_ENV'] = 'production';
    app = await build('production');
  });

  afterAll(async () => {
    await app.close();
    if (previousNodeEnv === undefined) delete process.env['NODE_ENV'];
    else process.env['NODE_ENV'] = previousNodeEnv;
  });

  /** Each request's access record (one per request). */
  const records = async (requests: readonly InjectOptions[]): Promise<Access[]> => {
    const rows = await recorded(app, async () => {
      for (const request of requests) await app.inject(request);
    });
    expect(rows).toHaveLength(requests.length);
    for (const row of rows) expect(row.event).toBe('transparenta.http.access');
    return rows.map((row) => row.access);
  };

  const post = (query: string, extra: Record<string, unknown> = {}): InjectOptions => ({
    method: 'POST',
    url: '/api/v1/graphql',
    payload: { query, ...extra },
  });

  const codes = async (requests: readonly InjectOptions[]) =>
    (await records(requests)).map((access) => access['graphql.error.code']);

  it('keeps only valid private SSR parents and generates independent request IDs', async () => {
    const id = 'efc51b98-de03-4c45-84d8-6ab1d99320a4';
    const host = 'hack-for-facts-eb-server.transparenta-eu-prod.svc.cluster.local';
    const send = (target: string, value: string) => ({
      ...post('{ accessCodeOk }'),
      headers: { host: target, 'x-transparenta-ssr-id': value },
    });
    const rows = await records([
      send(host, id),
      send('api.transparenta.eu', id),
      send(host, MARKER),
      send(host, id + ',' + id),
    ]);
    expect(rows.map((row) => row['ssr.request_id'])).toEqual([id, undefined, undefined, undefined]);
    expect(rows[0]?.['request.id']).not.toBe(id);
  });

  it('is absent on success', async () => {
    const [access] = await records([post('{ accessCodeOk }')]);
    expect(access).toMatchObject({ 'graphql.outcome': 'success' });
    expect(access).not.toHaveProperty(['graphql.error.code']);
  });

  it('names a real GraphQL error by its code: NOT_FOUND stays NOT_FOUND', async () => {
    const [access] = await records([post('{ accessCodeMissing }')]);
    expect(access).toMatchObject({
      'http.response.status_code': 200,
      'graphql.outcome': 'error',
      'graphql.root_fields': 'other',
      'graphql.error.code': 'NOT_FOUND',
    });
  });

  it('keeps normalized release fields and codes without caller aliases', async () => {
    const [access] = await records([
      post(
        '{ ZQMARKER: procurementDaRelease procurementDaPurchases pnrrCurrentRelease pnrrProjectFacets }'
      ),
    ]);
    expect(access).toMatchObject({
      'graphql.root_fields':
        'pnrrCurrentRelease,pnrrProjectFacets,procurementDaPurchases,procurementDaRelease',
      'graphql.error.code': 'RELEASE_MISMATCH',
    });
  });

  it('names the two winner award roots instead of other', async () => {
    const [access] = await records([
      post(
        '{ procurementContractAwardsByWinner(winnerFiscalCode: "9920001", page: 1) procurementContractAwardWinnerSummary(winnerFiscalCode: "9920001") }'
      ),
    ]);
    expect(access).toMatchObject({
      'graphql.outcome': 'error',
      'graphql.root_fields':
        'procurementContractAwardWinnerSummary,procurementContractAwardsByWinner',
      'graphql.error.code': 'NOT_FOUND',
    });
  });

  it('is MULTIPLE for distinct codes, and the code itself when it repeats', async () => {
    expect(
      await codes([
        post('{ a: accessCodeMissing b: accessCodeRefused }'),
        post('{ a: accessCodeMissing b: accessCodeMissing }'),
      ])
    ).toEqual(['MULTIPLE', 'NOT_FOUND']);
  });

  it('is OTHER for anything outside the vocabulary', async () => {
    expect(
      await codes([
        // A code the API does not emit, an uncoded throw, and both.
        post('{ accessCodeOdd }'),
        post('{ accessCodeCrash }'),
        post('{ accessCodeOdd accessCodeCrash }'),
      ])
    ).toEqual(['OTHER', 'OTHER', 'OTHER']);
  });

  it('reads a kernel error type as the kernel’s code only where that is unambiguous', async () => {
    const typed = (type: string) => post(`{ accessCodeTyped(type: "${type}") }`);
    expect(
      await codes([
        typed('NotFound'),
        typed('InvalidInput'),
        typed('Database'),
        typed('Upstream'),
        typed('ServiceUnavailable'),
        // The kernel answers a Timeout as GATEWAY_TIMEOUT, INS as TIMEOUT: left OTHER.
        typed('Timeout'),
        // A type name the kernel does not have.
        typed('Forbidden'),
        // A mapped type beside its own code is one value, not MULTIPLE.
        post('{ a: accessCodeTyped(type: "NotFound") b: accessCodeMissing }'),
      ])
    ).toEqual([
      'NOT_FOUND',
      'INVALID_INPUT',
      'INTERNAL_SERVER_ERROR',
      'BAD_GATEWAY',
      'SERVICE_UNAVAILABLE',
      'OTHER',
      'OTHER',
      'NOT_FOUND',
    ]);
  });

  it('names parse and validation refusals, fresh and from the refusal cache', async () => {
    const rows = await records([
      post('{ accessCodeOk'),
      post('{ accessCodeOk'),
      post('{ accessCodeNowhere }'),
      // The same refused document again takes Mercurius's cached-refusal branch.
      post('{ accessCodeNowhere }'),
    ]);
    expect(
      rows.map((access) => [
        access['http.response.status_code'],
        access['graphql.outcome'],
        access['graphql.error.code'],
      ])
    ).toEqual([
      [400, 'rejected', 'GRAPHQL_PARSE_FAILED'],
      [400, 'rejected', 'GRAPHQL_PARSE_FAILED'],
      [400, 'rejected', 'GRAPHQL_VALIDATION_FAILED'],
      [400, 'rejected', 'GRAPHQL_VALIDATION_FAILED'],
    ]);
  });

  it('names refused variables as validation, after the same document succeeded', async () => {
    const document = 'query Q($m: String!) { accessCodeOk(marker: $m) }';
    expect(
      await codes([
        post(document, { variables: { m: 'x' } }),
        // A cached good document with a value of the wrong type, then without the variable.
        post(document, { variables: { m: { [MARKER]: 1 } } }),
        post(document, { variables: {} }),
        // A GET whose variables are not JSON.
        {
          method: 'GET',
          url: `/api/v1/graphql?query=${encodeURIComponent(document)}&variables=${MARKER}%7B`,
        },
      ])
    ).toEqual([
      undefined,
      'GRAPHQL_VALIDATION_FAILED',
      'GRAPHQL_VALIDATION_FAILED',
      'GRAPHQL_VALIDATION_FAILED',
    ]);
  });

  it('reads an error the owning-result finalizer adds after the formatter', async () => {
    const [access] = await records([post('{ accessCodeWithheld }')]);
    expect(access).toMatchObject({
      'graphql.outcome': 'error',
      'graphql.error.code': 'SERVICE_UNAVAILABLE',
    });
    expect(JSON.stringify(access).toLowerCase()).not.toContain(MARKER.toLowerCase());
  });

  it('names a body the route schema refuses as validation', async () => {
    expect(await codes([post('{ accessCodeOk }', { variables: 'x' })])).toEqual([
      'GRAPHQL_VALIDATION_FAILED',
    ]);
  });

  it('reads the operation and variable checks as validation with variables, as OTHER without', async () => {
    // Mercurius runs those checks only when the body has `variables`; without it, graphql-js
    // answers them from execution, as a result whose error has no code. A body without a query
    // is answered as an unknown persisted query (a Mercurius code outside the list).
    const twoOperations = 'query A { accessCodeOk } query B { accessCodeOk }';
    const required = 'query Q($m: String!) { accessCodeOk(marker: $m) }';
    expect(
      await codes([
        post(twoOperations, { operationName: 'C', variables: {} }),
        post(twoOperations, { operationName: 'C' }),
        post(required, { variables: {} }),
        post(required),
        { method: 'POST', url: '/api/v1/graphql', payload: { variables: {} } },
      ])
    ).toEqual([
      'GRAPHQL_VALIDATION_FAILED',
      'OTHER',
      'GRAPHQL_VALIDATION_FAILED',
      'OTHER',
      'OTHER',
    ]);
  });

  it('is OTHER for a body the GraphQL route cannot read', async () => {
    const rows = await records([
      {
        method: 'POST',
        url: '/api/v1/graphql',
        headers: { 'content-type': 'application/json' },
        payload: `{"query": "{ accessCodeOk }", "${MARKER}"`,
      },
    ]);
    expect(rows.map((access) => [access['graphql.outcome'], access['graphql.error.code']])).toEqual(
      [['rejected', 'OTHER']]
    );
  });

  it('is absent on a request that is not GraphQL', async () => {
    const [access] = await records([{ method: 'GET', url: '/api/v1/no-such-route' }]);
    expect(access).not.toHaveProperty(['graphql.outcome']);
    expect(access).not.toHaveProperty(['graphql.error.code']);
  });

  it('never carries a message, variable, query text, alias or operation name', async () => {
    const rows = await records([
      post(`query ${MARKER}Op { ${MARKER}Alias: accessCodeMissing(marker: "${MARKER}") }`),
      post(`query Q($m: String) { accessCodeCrash(marker: $m) }`, {
        variables: { m: MARKER },
      }),
      post(`{ accessCodeOdd ${MARKER}: accessCodeRefused }`),
      post(`{ ${MARKER}Nowhere }`),
      post(`{ ${MARKER} `),
    ]);
    expect(rows.map((access) => access['graphql.error.code'])).toEqual([
      'NOT_FOUND',
      'OTHER',
      'MULTIPLE',
      'GRAPHQL_VALIDATION_FAILED',
      'GRAPHQL_PARSE_FAILED',
    ]);
    expect(JSON.stringify(rows).toLowerCase()).not.toContain(MARKER.toLowerCase());
  });

  it('only ever writes a value of the vocabulary', async () => {
    const rows = await records([
      post('{ accessCodeMissing }'),
      post('{ accessCodeOdd }'),
      post('{ a: accessCodeMissing b: accessCodeRefused }'),
      post('{ accessCodeOk'),
      post('{ accessCodeNowhere }'),
    ]);
    for (const access of rows) expect(VOCABULARY).toContain(access['graphql.error.code']);
    expect(VOCABULARY).toHaveLength(18);
  });
});

describe('graphql.error.code on the synthetic access record', () => {
  it('is never written there', async () => {
    const app = await build('synthetic');
    try {
      const rows = await recorded(app, async () => {
        await app.inject({
          method: 'POST',
          url: '/api/v1/graphql',
          payload: { query: '{ accessCodeMissing }' },
        });
        await app.inject({
          method: 'POST',
          url: '/api/v1/graphql',
          payload: { query: '{ accessCodeOk' },
        });
      });
      expect(rows.map((row) => row.event)).toEqual([
        'transparenta.http.access.synthetic',
        'transparenta.http.access.synthetic',
      ]);
      expect(rows.map((row) => row.access['graphql.outcome'])).toEqual(['error', 'rejected']);
      for (const row of rows) expect(row.access).not.toHaveProperty(['graphql.error.code']);
    } finally {
      await app.close();
    }
  });
});
