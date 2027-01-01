import { buildSchema, GraphQLError, Kind, parse, validate } from 'graphql';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

import { buildRedesignApp } from '@/app/build-redesign-app.js';
import { HEAVY_BUDGET_FIELD_NAMES, makeGraphQLValidationRules } from '@/infra/graphql/security.js';
import { budgetTypeDefs } from '@/modules/budget/shell/graphql/typedefs.js';

import type { FastifyInstance } from 'fastify';

interface GraphQLResponse {
  readonly data?: Record<string, unknown> | null;
  readonly errors?: readonly {
    readonly message: string;
    readonly extensions?: Readonly<Record<string, unknown>>;
  }[];
}

describe('redesign GraphQL security policy', () => {
  let app: FastifyInstance;
  let factAggregateExecutions = 0;
  const previousNodeEnv = process.env['NODE_ENV'];
  const previousAccessLog = process.env['TRANSPARENTA_API_ACCESS_LOG'];

  beforeAll(async () => {
    process.env['NODE_ENV'] = 'production';
    process.env['TRANSPARENTA_API_ACCESS_LOG'] = 'production';
    const built = await buildRedesignApp({
      logLevel: 'silent',
      modules: [],
      kernelConfig: {
        loadHiddenNames: () => Promise.resolve([]),
        prodDatabaseUrl: 'postgres://unused:unused@127.0.0.1:1/unused',
        meiliHost: '',
        meiliApiKey: '',
        opensearchUrl: '',
      },
      graphqlSlices: [
        {
          source: 'security-test',
          typeDefs:
            'extend type Query { securityTestFailure: String!, securityTestUnavailable: String!, budgetAggregateByClassification: String!, budgetAggregateTimeseries: String!, budgetUatHeatmap: String! }',
        },
      ],
      graphqlResolvers: {
        Query: {
          securityTestFailure: () => {
            throw new Error('sensitive database detail');
          },
          securityTestUnavailable: () => {
            throw new GraphQLError('Per-capita population is unavailable for the selected scope', {
              extensions: { code: 'SERVICE_UNAVAILABLE', exception: { stacktrace: ['secret'] } },
            });
          },
          budgetAggregateByClassification: () => {
            factAggregateExecutions += 1;
            return 'ok';
          },
          budgetAggregateTimeseries: () => {
            factAggregateExecutions += 1;
            return 'ok';
          },
          budgetUatHeatmap: () => {
            factAggregateExecutions += 1;
            return 'ok';
          },
        },
      },
    });
    app = built.app;
    await app.ready();
  });

  afterAll(async () => {
    await app.close();
    if (previousNodeEnv === undefined) delete process.env['NODE_ENV'];
    else process.env['NODE_ENV'] = previousNodeEnv;
    if (previousAccessLog === undefined) delete process.env['TRANSPARENTA_API_ACCESS_LOG'];
    else process.env['TRANSPARENTA_API_ACCESS_LOG'] = previousAccessLog;
  });

  const query = async (source: string, expectedStatus = 200): Promise<GraphQLResponse> => {
    const response = await app.inject({
      method: 'POST',
      url: '/api/v1/graphql',
      payload: { query: source },
    });
    expect(response.statusCode).toBe(expectedStatus);
    return response.json<GraphQLResponse>();
  };

  it('records real GraphQL request metadata without client-controlled values', async () => {
    const log = vi.spyOn(app.log, 'info');
    try {
      const response = await app.inject({
        method: 'POST',
        url: '/api/v1/graphql?private=private-url-sentinel',
        headers: {
          host: 'api.transparenta.eu',
          'cf-connecting-ip': '203.0.113.123',
          authorization: 'Bearer private-token-sentinel',
          'x-transparenta-synthetic-request-id': 'private-id-sentinel',
        },
        payload: {
          operationName: 'CallerChosenIdentifier',
          query:
            'query CallerChosenIdentifier { ...Canary } query Unselected { securityTestFailure } fragment Canary on Query { CallerAlias: budgetAggregateByClassification budgetAggregateTimeseries @skip(if: true) }',
        },
      });
      expect(response.statusCode).toBe(200);
      expect(response.headers['x-transparenta-synthetic-request-id']).toBeUndefined();
      expect(log).toHaveBeenCalledWith(
        expect.objectContaining({
          event: 'transparenta.http.access',
          access: expect.objectContaining({
            'server.address': 'api.transparenta.eu',
            'http.request.method': 'POST',
            'http.route': '/api/v1/graphql',
            'http.response.status_code': 200,
            'graphql.operation.type': 'query',
            'graphql.outcome': 'success',
            'graphql.root_fields': 'budgetAggregateByClassification',
          }) as unknown,
        }),
        'HTTP access'
      );
      const captured = JSON.stringify(log.mock.calls);
      for (const sentinel of [
        'client.address',
        '203.0.113.123',
        'private-url-sentinel',
        'private-token-sentinel',
        'private-id-sentinel',
        'CallerChosenIdentifier',
        'CallerAlias',
      ]) {
        expect(captured).not.toContain(sentinel);
      }
    } finally {
      log.mockRestore();
    }
  });

  it('keeps GraphQL outcomes distinct from HTTP status', async () => {
    const log = vi.spyOn(app.log, 'info');
    try {
      await query('{ securityTestFailure }');
      await query('{ nonexistentCanaryField }', 400);
      expect(log.mock.calls.map(([record]) => record)).toEqual([
        expect.objectContaining({
          access: expect.objectContaining({
            'http.response.status_code': 200,
            'graphql.outcome': 'error',
            'graphql.root_fields': 'other',
          }) as unknown,
        }),
        expect.objectContaining({
          access: expect.objectContaining({
            'http.response.status_code': 400,
            'graphql.outcome': 'rejected',
            'graphql.root_fields': '',
          }) as unknown,
        }),
      ]);
    } finally {
      log.mockRestore();
    }
  });

  it('blocks introspection in production', async () => {
    const response = await query('{ __schema { queryType { name } } }');
    expect(response.data).toBeNull();
    // Validation errors are written for the client and pass through unredacted.
    expect(response.errors?.[0]?.message).toContain('introspection has been disabled');
    expect(response.errors?.[0]?.extensions).toBeUndefined();
  });

  it.each([
    ['courtAuditReports', 'courtAuditReports'],
    ['electionUatTable', 'electionUatTable'],
    ['legalSearch', 'legalSearch'],
    ['parliamentSpeechSearch', 'parliamentSpeechSearch'],
    ['parliamentStenogramSessions', 'parliamentStenogramSessions(q: "a")'],
  ])('allows four reads of %s in one operation, and other fields beside them', (name, field) => {
    const schema = buildSchema(
      'type Query { courtAuditReports: Int, electionUatTable: Int, legalSearch: Int, parliamentSpeechSearch: Int, parliamentStenogramSessions(q: String): Int, other: Int }'
    );
    const reads = (count: number) =>
      Array.from({ length: count }, (_, i) => `r${String(i)}: ${field}`).join(' ');
    const errors = (query: string) =>
      validate(schema, parse(query), makeGraphQLValidationRules(false)).map((e) => e.message);
    expect(errors(`{ ${reads(4)} a: other b: other c: other }`)).toEqual([]);
    expect(errors(`{ ${reads(3)} ...F } fragment F on Query { x: ${field} y: ${field} }`)).toEqual([
      `${name} allows at most 4 reads per operation.`,
    ]);
    // The list without a search is not limited, beside searches or alone.
    const lists = Array.from({ length: 9 }, (_, i) => `l${String(i)}: parliamentStenogramSessions`);
    expect(errors(`{ ${reads(4)} ${lists.join(' ')} }`)).toEqual([]);
  });

  it('blocks shallow alias fan-out before resolvers execute', async () => {
    const aliases = Array.from(
      { length: 51 },
      (_, index) => `health${String(index)}: health { overall }`
    ).join('\n');
    // mercurius answers validation failures with 400.
    const response = await query(`query AliasFanOut { ${aliases} }`, 400);
    expect(response.data).toBeNull();
    expect(response.errors?.[0]?.message).toBe('Query exceeds maximum alias count of 50.');
  });

  it('allows two heavy budget fields', () => {
    const schema = buildSchema(`type Query {
      budgetAggregateByClassification: String!
      budgetAggregateTimeseries: String!
    }`);
    const errors = validate(
      schema,
      parse(`query BoundedBudgetWork {
        first: budgetAggregateByClassification
        second: budgetAggregateTimeseries
      }`),
      makeGraphQLValidationRules(false)
    );
    expect(errors).toEqual([]);
  });

  it('keeps every configured heavy field tied to the budget SDL', () => {
    const document = parse(budgetTypeDefs);
    const queryFields = new Set(
      document.definitions.flatMap((definition) =>
        definition.kind === Kind.OBJECT_TYPE_EXTENSION && definition.name.value === 'Query'
          ? (definition.fields ?? []).map((field) => field.name.value)
          : []
      )
    );
    for (const fieldName of HEAVY_BUDGET_FIELD_NAMES) {
      expect(queryFields.has(fieldName), fieldName).toBe(true);
    }
  });

  it('blocks mixed heavy budget fields before execution', async () => {
    factAggregateExecutions = 0;
    const response = await query(
      `query FactFanOut {
      first: budgetAggregateByClassification
      second: budgetAggregateTimeseries
      third: budgetUatHeatmap
    }`,
      400
    );
    expect(response.data).toBeNull();
    expect(response.errors?.[0]?.message).toBe(
      'Query exceeds maximum heavy budget field count of 2.'
    );
    expect(factAggregateExecutions).toBe(0);
  });

  it('redacts internal resolver errors in production', async () => {
    const response = await query('{ securityTestFailure }');
    expect(response.errors?.[0]).toMatchObject({
      message: 'Internal server error',
      path: ['securityTestFailure'],
    });
    expect(JSON.stringify(response.errors)).not.toContain('sensitive database detail');
  });

  it('keeps the SERVICE_UNAVAILABLE message but strips the exception in production', async () => {
    // Fail-closed normalization/population errors are written for the client;
    // redacting them to "Internal server error" hid why a ranking was refused.
    const response = await query('{ securityTestUnavailable }');
    expect(response.errors?.[0]).toMatchObject({
      message: 'Per-capita population is unavailable for the selected scope',
      extensions: { code: 'SERVICE_UNAVAILABLE' },
    });
    expect(response.errors?.[0]?.extensions?.['exception']).toBeUndefined();
    expect(JSON.stringify(response.errors)).not.toContain('secret');
  });
});
