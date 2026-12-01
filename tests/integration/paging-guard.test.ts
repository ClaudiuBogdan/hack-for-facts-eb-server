/**
 * Paging access on each transport (owner decision, 1 Dec 2026), on small apps with fakes and the
 * in-memory verifier: identity (valid, expired, unknown token), the REST pre-handler, the GraphQL
 * field wrapper and its whole-operation refusal, the MCP gate, and the cache headers.
 */
import { makeExecutableSchema } from '@graphql-tools/schema';
import fastifyLib, { type FastifyInstance } from 'fastify';
import { GraphQLError } from 'graphql';
import mercuriusPlugin from 'mercurius';
import { afterEach, describe, expect, it } from 'vitest';
import { z } from 'zod';

import {
  guardSchemaPaging,
  makePagingRegistry,
  mcpGateFor,
  markPagingDenied,
  pagingIdentityOf,
  registerPagingGuard,
  registerPagingIdentity,
  registerPagingRoutes,
  withPagingDenialFormatter,
} from '@/app/paging-guard.js';
import { makeGraphQLErrorFormatter } from '@/infra/graphql/security.js';
import { createTestAuthProvider } from '@/modules/auth/index.js';
import { createMcpHttpDispatcher } from '@/modules/shared/shell/mcp/http-dispatch.js';
import { createKernelMcpServer } from '@/modules/shared/shell/mcp/server.js';

import type { PagedSurface } from '@/modules/shared/index.js';

const { provider, tokens } = createTestAuthProvider();
const bearer = (token: string) => ({ authorization: `Bearer ${token}` });

const SURFACES: PagedSurface[] = [
  {
    transport: 'rest',
    name: 'GET /list',
    access: 'gated',
    args: [
      { kind: 'page', path: 'query.page' },
      { kind: 'size', path: 'query.pageSize' },
    ],
  },
  {
    transport: 'graphql',
    name: 'Query.list',
    access: 'gated',
    args: [
      { kind: 'size', path: 'first' },
      { kind: 'cursor', path: 'after' },
    ],
  },
  {
    transport: 'graphql',
    name: 'Parent.items',
    access: 'gated',
    args: [
      { kind: 'size', path: 'first' },
      { kind: 'cursor', path: 'after' },
    ],
  },
  {
    transport: 'graphql',
    name: 'Query.chart',
    access: 'open',
    reason: 'a chart',
    args: [{ kind: 'size', path: 'topN' }],
  },
  {
    transport: 'mcp',
    name: 'list_things',
    access: 'gated',
    args: [
      { kind: 'page', path: 'page' },
      { kind: 'size', path: 'pageSize' },
    ],
  },
];
const registry = makePagingRegistry(SURFACES);

const apps: FastifyInstance[] = [];
afterEach(async () => {
  await Promise.all(apps.splice(0).map((app) => app.close()));
});

/** Reads the inner calls: the size each resolver and handler actually received. */
const seen: { list: unknown[]; items: unknown[]; rest: unknown[]; tool: unknown[] } = {
  list: [],
  items: [],
  rest: [],
  tool: [],
};

const buildApp = async (): Promise<FastifyInstance> => {
  seen.list = [];
  seen.items = [];
  seen.rest = [];
  seen.tool = [];
  const app = fastifyLib({ logger: false });
  apps.push(app);
  // As the composed app does: route hooks first, a route, then the identity hook.
  registerPagingRoutes(app, registry);
  app.get('/early', async (_request, reply) =>
    reply.header('cache-control', 'public, max-age=60').header('etag', '"e1"').send({})
  );
  registerPagingIdentity(app, provider);
  app.get('/validated', async (request, reply) => {
    if (request.headers['if-none-match'] === '"v1"') return reply.code(304).send();
    return reply
      .header('cache-control', 'public, max-age=60')
      .header('etag', '"v1"')
      .send({ rows: 1 });
  });
  app.get(
    '/list',
    {
      schema: {
        querystring: {
          type: 'object',
          properties: { page: { type: 'integer' }, pageSize: { type: 'integer' } },
        },
      },
    },
    async (request, reply) => {
      seen.rest.push((request.query as { pageSize?: number }).pageSize);
      return reply
        .header('cache-control', 'public, max-age=300')
        .header('etag', '"v1"')
        .send({ rows: [] });
    }
  );
  app.get('/public', async (_request, reply) =>
    reply.header('cache-control', 'public, max-age=60').header('vary', 'Accept-Encoding').send({})
  );
  app.get('/whoami', async (request) => ({ identity: pagingIdentityOf(request) }));
  const schema = guardSchemaPaging(
    makeExecutableSchema({
      typeDefs: `
        type Parent { name: String items(first: Int, after: String): [String!]! }
        type Query {
          list(first: Int, after: String): [String!]!
          sibling: String
          failing: String
          parent: Parent
          chart(topN: Int): [String!]!
        }`,
      resolvers: {
        Query: {
          list: (_s: unknown, args: { first?: number }) => {
            seen.list.push(args.first);
            return ['a'];
          },
          sibling: () => 'secret sibling',
          failing: () => {
            throw new GraphQLError('unavailable', {
              extensions: { code: 'TRANSCRIPT_UNAVAILABLE', session: { title: 'secret title' } },
            });
          },
          parent: () => ({ name: 'p' }),
          chart: () => ['c'],
        },
        Parent: {
          items: (_s: unknown, args: { first?: number }) => {
            seen.items.push(args.first);
            return ['i'];
          },
        },
      },
    }),
    registry
  );
  await app.register(mercuriusPlugin, {
    schema,
    path: '/graphql',
    errorFormatter: withPagingDenialFormatter(makeGraphQLErrorFormatter(true)),
  });
  const dispatcher = createMcpHttpDispatcher((context) =>
    createKernelMcpServer(
      [
        {
          name: 'list_things',
          description: 'things',
          inputShape: {
            page: z.number().int().optional(),
            pageSize: z.number().int().optional(),
            q: z.string().optional(),
          },
          handler: (args) => {
            seen.tool.push(args['pageSize']);
            return Promise.resolve({ ok: true, kind: 'things', items: ['row'] });
          },
        },
      ],
      {},
      [],
      { gate: mcpGateFor(registry)(context) }
    )
  );
  app.post('/mcp', async (request, reply) => {
    void reply.header('cache-control', 'no-store');
    return dispatcher.dispatch(request.body, {
      pagingIdentity: pagingIdentityOf(request),
      onDenied: () => {
        markPagingDenied(request);
      },
    });
  });
  await app.ready();
  return app;
};

const gql = async (
  app: FastifyInstance,
  query: string,
  headers: Record<string, string> = {},
  variables?: Record<string, unknown>
) => {
  const res = await app.inject({
    method: 'POST',
    url: '/graphql',
    headers: { 'content-type': 'application/json', ...headers },
    payload: JSON.stringify({ query, variables }),
  });
  return {
    res,
    body: res.json<{
      data: unknown;
      errors?: { message: string; extensions?: { code?: string } }[];
    }>(),
  };
};

const callTool = async (app: FastifyInstance, args: Record<string, unknown>, headers = {}) =>
  (
    await app.inject({
      method: 'POST',
      url: '/mcp',
      headers: { 'content-type': 'application/json', ...headers },
      payload: JSON.stringify({
        jsonrpc: '2.0',
        id: 41,
        method: 'tools/call',
        params: { name: 'list_things', arguments: args },
      }),
    })
  ).json<{
    id: number;
    result: {
      isError?: boolean;
      structuredContent: Record<string, unknown>;
      content: { text: string }[];
    };
  }>();

describe('identity', () => {
  it('is a user only for a verified token; a missing, expired or unknown one is anonymous', async () => {
    const app = await buildApp();
    const who = async (headers: Record<string, string>) =>
      (await app.inject({ method: 'GET', url: '/whoami', headers })).json<{ identity: string }>()
        .identity;
    expect(await who({})).toBe('anonymous');
    expect(await who(bearer(tokens.user1))).toBe('user');
    expect(await who(bearer(tokens.expired))).toBe('anonymous');
    expect(await who(bearer('forged'))).toBe('anonymous');
    expect(await who({ authorization: 'Basic abc' })).toBe('anonymous');
  });

  it('refuses to install without a verifier', () => {
    const app = fastifyLib({ logger: false });
    apps.push(app);
    expect(() => {
      registerPagingGuard(app, { registry, authProvider: undefined });
    }).toThrow();
  });
});

describe('REST', () => {
  it('refuses an anonymous later page with 401 AUTH_REQUIRED, no-store, before the handler', async () => {
    const app = await buildApp();
    for (const method of ['GET', 'HEAD'] as const) {
      const res = await app.inject({ method, url: '/list?page=2&pageSize=1' });
      expect(res.statusCode).toBe(401);
      expect(res.headers['cache-control']).toBe('private, no-store');
      if (method === 'GET') expect(res.json()).toMatchObject({ error: 'AUTH_REQUIRED' });
    }
    // A stale session reads like no session.
    expect(
      (await app.inject({ method: 'GET', url: '/list?page=2', headers: bearer(tokens.expired) }))
        .statusCode
    ).toBe(401);
    expect(seen.rest).toEqual([]);
  });

  it('trims an anonymous first page in the query the handler reads; a user keeps paging', async () => {
    const app = await buildApp();
    expect((await app.inject({ method: 'GET', url: '/list?pageSize=500' })).statusCode).toBe(200);
    expect((await app.inject({ method: 'GET', url: '/list?page=1&pageSize=40' })).statusCode).toBe(
      200
    );
    const signedIn = await app.inject({
      method: 'GET',
      url: '/list?page=3&pageSize=500',
      headers: bearer(tokens.user1),
    });
    expect(signedIn.statusCode).toBe(200);
    expect(seen.rest).toEqual([100, 40, 500]);
  });
});

describe('cache headers', () => {
  it('keeps a token answer private with no validators; varies public answers on Authorization and Cookie', async () => {
    const app = await buildApp();
    const withToken = await app.inject({
      method: 'GET',
      url: '/list',
      headers: bearer(tokens.user1),
    });
    expect(withToken.headers['cache-control']).toBe('private, no-store');
    expect(withToken.headers.etag).toBeUndefined();
    const withCookie = await app.inject({
      method: 'GET',
      url: '/list?page=2',
      headers: { cookie: `__session=${tokens.user1}`, 'if-none-match': '"any"' },
    });
    expect(withCookie.statusCode).toBe(200);
    expect(withCookie.headers['cache-control']).toBe('private, no-store');
    expect(withCookie.headers.etag).toBeUndefined();
    // An invalid token too: its answer must never reach a shared cache.
    const invalid = await app.inject({ method: 'GET', url: '/public', headers: bearer('forged') });
    expect(invalid.headers['cache-control']).toBe('private, no-store');
    const anonymous = await app.inject({ method: 'GET', url: '/public' });
    expect(anonymous.headers['cache-control']).toBe('public, max-age=60');
    expect(anonymous.headers.vary).toBe('Accept-Encoding, Authorization, Cookie');
    const gqlAnswer = await gql(app, '{ list }', bearer(tokens.user1));
    expect(gqlAnswer.res.headers['cache-control']).toBe('private, no-store');
  });
});

describe('GraphQL', () => {
  it('answers data: null with AUTH_REQUIRED for a refused list beside successful siblings', async () => {
    const app = await buildApp();
    const { res, body } = await gql(app, '{ sibling chart(topN: 500) list(after: "c") }');
    expect(res.statusCode).toBe(200);
    expect(body.data).toBeNull();
    expect(body.errors?.map((e) => [e.extensions?.code, e.message])).toEqual([
      ['AUTH_REQUIRED', 'Sign in to see more results.'],
    ]);
    expect(JSON.stringify(body)).not.toContain('secret sibling');
    expect(seen.list).toEqual([]);
    expect(res.headers['cache-control']).toBe('private, no-store');
  });

  it('refuses through aliases, fragments, variables and a nested nullable parent', async () => {
    const app = await buildApp();
    const nested = await gql(
      app,
      'query Q($c: String) { ok: sibling p: parent { name ...F } } fragment F on Parent { items(after: $c) }',
      {},
      { c: 'cursor' }
    );
    expect(nested.body.data).toBeNull();
    expect(nested.body.errors?.[0]?.extensions?.code).toBe('AUTH_REQUIRED');
    const aliased = await gql(app, '{ first: list x: list(after: "c") }');
    expect(aliased.body.data).toBeNull();
    expect(seen.items).toEqual([]);
  });

  it('trims an anonymous first page before the resolver and serves a user any page', async () => {
    const app = await buildApp();
    const first = await gql(
      app,
      '{ list(first: 500) parent { items(first: 250) } chart(topN: 500) }'
    );
    expect(first.body.errors).toBeUndefined();
    expect(seen.list).toEqual([100]);
    expect(seen.items).toEqual([100]);
    const user = await gql(app, '{ list(first: 500, after: "c") }', bearer(tokens.user1));
    expect(user.body.data).toEqual({ list: ['a'] });
    expect(seen.list).toEqual([100, 500]);
  });

  it('serves GET the same way', async () => {
    const app = await buildApp();
    const res = await app.inject({
      method: 'GET',
      url: `/graphql?query=${encodeURIComponent('{ sibling list(after: "c") }')}`,
    });
    expect(res.json<{ data: unknown }>().data).toBeNull();
  });
});

describe('MCP', () => {
  it('answers a refused later page as a tool error with AUTH_REQUIRED and no data, same id', async () => {
    const app = await buildApp();
    const answer = await callTool(app, { page: 2, pageSize: 1 });
    expect(answer.id).toBe(41);
    expect(answer.result.isError).toBe(true);
    expect(answer.result.structuredContent).toMatchObject({
      ok: false,
      errorCode: 'AUTH_REQUIRED',
    });
    expect(answer.result.structuredContent['items']).toBeUndefined();
    expect(answer.result.content[0]?.text).toContain('AUTH_REQUIRED');
    expect(seen.tool).toEqual([]);
  });

  it('trims an anonymous first page, serves a user, and keeps the CNP refusal first', async () => {
    const app = await buildApp();
    expect((await callTool(app, { pageSize: 900 })).result.isError).toBeUndefined();
    expect(
      (await callTool(app, { page: 4, pageSize: 900 }, bearer(tokens.user1))).result.isError
    ).toBeUndefined();
    expect(seen.tool).toEqual([100, 900]);
    // A synthetic CNP that passes the check digit, born 2099 (no real person): the existing
    // refusal answers, whatever the page.
    const cnp = await callTool(app, { page: 2, q: '5990101401234' });
    expect(cnp.result.structuredContent).toMatchObject({ errorCode: 'BAD_USER_INPUT' });
  });

  it('keeps tools/list working for an anonymous caller', async () => {
    const app = await buildApp();
    const res = await app.inject({
      method: 'POST',
      url: '/mcp',
      headers: { 'content-type': 'application/json' },
      payload: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
    });
    expect(res.json<{ result: { tools: unknown[] } }>().result.tools).toHaveLength(1);
  });
});

describe('review round 1 fixes', () => {
  it("answers a refused operation with its refusal only, never a sibling error's data", async () => {
    const app = await buildApp();
    const { body } = await gql(app, '{ failing list(after: "c") }');
    expect(body.data).toBeNull();
    expect(body.errors?.map((e) => e.extensions?.code)).toEqual(['AUTH_REQUIRED']);
    expect(JSON.stringify(body)).not.toContain('secret title');
    // Not refused: the sibling's error stays as it is.
    const plain = await gql(app, '{ failing list }');
    expect(plain.body.errors?.map((e) => e.extensions?.code)).toEqual(['TRANSCRIPT_UNAVAILABLE']);
  });

  it('answers a refused MCP call private, no-store', async () => {
    const app = await buildApp();
    const res = await app.inject({
      method: 'POST',
      url: '/mcp',
      headers: { 'content-type': 'application/json' },
      payload: JSON.stringify({
        jsonrpc: '2.0',
        id: 7,
        method: 'tools/call',
        params: { name: 'list_things', arguments: { page: 2 } },
      }),
    });
    expect(res.json<{ result: { isError?: boolean } }>().result.isError).toBe(true);
    expect(res.headers['cache-control']).toBe('private, no-store');
    const allowed = await app.inject({
      method: 'POST',
      url: '/mcp',
      headers: { 'content-type': 'application/json' },
      payload: JSON.stringify({
        jsonrpc: '2.0',
        id: 8,
        method: 'tools/call',
        params: { name: 'list_things', arguments: {} },
      }),
    });
    expect(allowed.headers['cache-control']).toBe('no-store');
  });

  it('never answers a token request 304 against a validator', async () => {
    const app = await buildApp();
    const anonymous = await app.inject({
      method: 'GET',
      url: '/validated',
      headers: { 'if-none-match': '"v1"' },
    });
    expect(anonymous.statusCode).toBe(304);
    const withToken = await app.inject({
      method: 'GET',
      url: '/validated',
      headers: { 'if-none-match': '"v1"', ...bearer(tokens.user1) },
    });
    expect(withToken.statusCode).toBe(200);
    expect(withToken.headers.etag).toBeUndefined();
    expect(withToken.headers['cache-control']).toBe('private, no-store');
  });

  it('covers a route declared before the identity hook', async () => {
    const app = await buildApp();
    const withToken = await app.inject({ method: 'GET', url: '/early', headers: bearer('stale') });
    expect(withToken.headers['cache-control']).toBe('private, no-store');
    expect(withToken.headers.etag).toBeUndefined();
    const anonymous = await app.inject({ method: 'GET', url: '/early' });
    expect(anonymous.headers.vary).toBe('Authorization, Cookie');
  });

  it('decides on what the route schema decoded: the value the handler reads', async () => {
    const app = await buildApp();
    // The schema coerces "02" and "+2" to page 2: refused, as the handler would read page 2.
    for (const query of ['page=02', 'page=%2B2']) {
      expect((await app.inject({ method: 'GET', url: `/list?${query}` })).statusCode, query).toBe(
        401
      );
    }
    // "0500" decodes to 500 rows: trimmed to 100 where the handler reads it.
    expect((await app.inject({ method: 'GET', url: '/list?pageSize=0500' })).statusCode).toBe(200);
    expect(seen.rest).toEqual([100]);
  });
});
