/**
 * The production access log's paging and identity fields (owner decision, 5 Dec 2026), on a small
 * app composed in the order of the real one (paging routes, access log, identity hook, routes),
 * over the vetted registry entries of the procurement lists. The log is a real pino logger writing
 * to a captured stream (the container's stdout); the private channel is a fake.
 */
import { Writable } from 'node:stream';

import { makeExecutableSchema } from '@graphql-tools/schema';
import fastifyLib, { type FastifyInstance } from 'fastify';
import { GraphQLError } from 'graphql';
import mercuriusPlugin from 'mercurius';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';

import {
  accessIdentityChannelOver,
  type AccessIdentityChannel,
} from '@/app/access-identity-channel.js';
import { registerAccessLog, type AccessLogMode } from '@/app/access-log.js';
import { buildRedesignApp } from '@/app/build-redesign-app.js';
import {
  guardSchemaPaging,
  makePagingRegistry,
  markPagingDenied,
  mcpGateFor,
  pagingIdentityOf,
  recordPagingDecision,
  registerPagingIdentity,
  registerPagingRoutes,
  withPagingDenialFormatter,
} from '@/app/paging-guard.js';
import { PAGED_SURFACES } from '@/app/paging-registry.js';
import { makeObserver, type Observe } from '@/app/rate-observation.js';
import { makeGraphQLErrorFormatter } from '@/infra/graphql/security.js';
import { createTestToken, makeInMemoryAuthProvider } from '@/modules/auth/index.js';
import { createMcpHttpDispatcher } from '@/modules/shared/shell/mcp/http-dispatch.js';
import { createKernelMcpServer } from '@/modules/shared/shell/mcp/server.js';

/** A synthetic account ID in Clerk's shape (no real account). */
const ACCOUNT_ID = 'user_2TestOnlyAccount0000000000';
/** Verified by the test verifier, but not in Clerk's shape: never sent. */
const ODD_ACCOUNT_ID = 'user_test_1';
const TOKEN = createTestToken(ACCOUNT_ID);
const ODD_TOKEN = createTestToken(ODD_ACCOUNT_ID);
const provider = makeInMemoryAuthProvider({
  validTokens: new Map([
    [TOKEN, ACCOUNT_ID],
    [ODD_TOKEN, ODD_ACCOUNT_ID],
    ['expired-token', ACCOUNT_ID],
  ]),
  expiredTokens: new Set(['expired-token']),
});
const bearer = (token: string) => ({ authorization: `Bearer ${token}` });

const CURSOR = 'RAW-CURSOR-SENTINEL-c2VjcmV0';

const VETTED = new Set([
  'graphql Query.procurementRecords',
  'graphql Query.procurementSupplierRecords',
  'rest GET /api/v1/procurement/da/purchases',
  'mcp list_procurement_da_purchases',
]);
const registry = makePagingRegistry(
  PAGED_SURFACES.filter((surface) => VETTED.has(`${surface.transport} ${surface.name}`))
);

interface AccessRow {
  readonly event: string;
  readonly msg?: string;
  readonly access: Readonly<Record<string, unknown>>;
}

interface Harness {
  readonly app: FastifyInstance;
  /** Every line the app's logger wrote (the container's stdout). */
  readonly lines: string[];
  /** The access rows among them. */
  readonly stdoutRows: () => AccessRow[];
  /** The rows the private channel took. */
  readonly privateRows: AccessRow[];
  /** What the private channel saw, serialized. */
  readonly privateText: () => string;
}

const apps: FastifyInstance[] = [];
afterEach(async () => {
  await Promise.all(apps.splice(0).map((app) => app.close()));
});

const build = async (
  options: { mode?: AccessLogMode; channel?: 'open' | 'refusing' | 'none'; observe?: Observe } = {}
): Promise<Harness> => {
  const lines: string[] = [];
  const stream = new Writable({
    write(chunk: Buffer, _encoding, callback) {
      lines.push(chunk.toString('utf8'));
      callback();
    },
  });
  const privateRows: AccessRow[] = [];
  const privateLines: string[] = [];
  const channel: AccessIdentityChannel | undefined =
    options.channel === 'none'
      ? undefined
      : {
          write(record) {
            if (options.channel === 'refusing') return false;
            const text = JSON.stringify(record);
            privateLines.push(text);
            // eslint-disable-next-line no-restricted-syntax -- the test reads back what it serialized
            privateRows.push(JSON.parse(text) as AccessRow);
            return true;
          },
        };
  const app = fastifyLib({ logger: { level: 'info', stream }, disableRequestLogging: true });
  apps.push(app);
  // As `buildRedesignApp` composes: route hooks, the access log, then the identity hook.
  registerPagingRoutes(app, registry);
  const registerGraphqlAccessLog = registerAccessLog(app, options.mode ?? 'production', {
    ...(channel === undefined ? {} : { identityChannel: channel }),
    ...(options.observe === undefined ? {} : { observe: options.observe }),
  });
  registerPagingIdentity(app, provider);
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
      typeDefs: `
        type RecordsPage { page: Int items: [String!]! }
        type Query {
          procurementRecords(page: Int, pageSize: Int): RecordsPage
          procurementSupplierRecords(first: Int, after: String): [String!]!
          procurementStats: String
          procurementBreakdown: String
        }`,
      resolvers: {
        Query: {
          procurementRecords: (_s: unknown, args: { page?: number }) => ({
            page: args.page ?? 1,
            items: ['r'],
          }),
          procurementSupplierRecords: () => ['s'],
          procurementStats: () => 'stats',
          procurementBreakdown: (): never => {
            throw new GraphQLError('Not found.', { extensions: { code: 'NOT_FOUND' } });
          },
        },
      },
    }),
    registry
  );
  await app.register(mercuriusPlugin, {
    schema,
    path: '/api/v1/graphql',
    errorFormatter: withPagingDenialFormatter(makeGraphQLErrorFormatter(true)),
  });
  registerGraphqlAccessLog(schema);
  const dispatcher = createMcpHttpDispatcher((context) =>
    createKernelMcpServer(
      [
        {
          name: 'list_procurement_da_purchases',
          description: 'purchases',
          inputShape: {
            page: z.number().int().optional(),
            pageSize: z.number().int().optional(),
          },
          handler: () => Promise.resolve({ ok: true, kind: 'purchases', items: ['row'] }),
        },
      ],
      {},
      [],
      { gate: mcpGateFor(registry)(context) }
    )
  );
  // As `registerRedesignSurface` wires the MCP route.
  app.post('/api/v1/mcp', async (request) =>
    dispatcher.dispatch(request.body, {
      pagingIdentity: pagingIdentityOf(request),
      onDenied: () => {
        markPagingDenied(request);
      },
      onPagingDecision: (surface, args, decision) => {
        recordPagingDecision(request, surface, args, decision);
      },
    })
  );
  await app.ready();
  return {
    app,
    lines,
    stdoutRows: () =>
      lines
        .filter((line) => line.includes('"msg":"HTTP access"'))
        // eslint-disable-next-line no-restricted-syntax -- the test reads the log lines its own app wrote
        .map((line) => JSON.parse(line) as AccessRow),
    privateRows,
    privateText: () => privateLines.join('\n'),
  };
};

const gql = async (
  harness: Harness,
  query: string,
  headers: Record<string, string> = {},
  variables?: Record<string, unknown>
) =>
  harness.app.inject({
    method: 'POST',
    url: '/api/v1/graphql',
    headers: { 'content-type': 'application/json', ...headers },
    payload: JSON.stringify({ query, variables }),
  });

const callTool = async (harness: Harness, args: Record<string, unknown>, headers = {}) =>
  harness.app.inject({
    method: 'POST',
    url: '/api/v1/mcp',
    headers: { 'content-type': 'application/json', ...headers },
    payload: JSON.stringify({
      jsonrpc: '2.0',
      id: 3,
      method: 'tools/call',
      params: { name: 'list_procurement_da_purchases', arguments: args },
    }),
  });

const pagingOf = (row: AccessRow | undefined): Record<string, unknown> =>
  Object.fromEntries(
    Object.entries(row?.access ?? {}).filter(([key]) => key.startsWith('paging.'))
  );

const IDENTITY_KEYS = ['auth.state', 'enduser.id'];

describe('shared rate observation', () => {
  const ip = '192.0.2.21';
  const forwarded = { 'cf-connecting-ip': ip };
  const fixture = () => {
    const counts = new Map<string, number>();
    const observe = makeObserver((key, cost) => {
      const value = (counts.get(key) ?? 0) + cost;
      counts.set(key, value);
      return Promise.resolve([value, cost]);
    }, 'synthetic observer fixture');
    return { counts, observe };
  };

  it('shares a budget across replicas and origins, counts aliases and never blocks', async () => {
    const { counts, observe } = fixture();
    const first = await build({ observe });
    const second = await build({ observe });
    const query = '{ a: procurementStats b: procurementStats }';
    for (let i = 0; i < 16; i++) {
      const response = await gql(i % 2 === 0 ? first : second, query, {
        host:
          i % 2 === 0
            ? 'api.transparenta.eu'
            : 'hack-for-facts-eb-server.transparenta-eu-prod.svc.cluster.local',
        'cf-connecting-ip': i % 2 === 0 ? ip : '::ffff:192.0.2.21',
        'x-forwarded-for': '192.0.2.' + String(i),
      });
      expect(response.statusCode).toBe(200);
      expect(response.json<{ data: unknown }>().data).toEqual({ a: 'stats', b: 'stats' });
    }
    await vi.waitFor(() => {
      expect(second.stdoutRows()).toHaveLength(8);
    });
    expect(second.stdoutRows().at(-1)?.access).toMatchObject({
      'rate.cost': 2,
      'rate.group': 'heavy',
      'rate.ip_count': 32,
      'rate.outcome': 'would_limit',
    });
    expect(counts.size).toBe(1);
    expect([...counts.keys()][0]).toMatch(/^rl:prod:heavy:ip:[0-9a-f]{64}$/u);
    expect(first.lines.join('')).not.toContain(ip);
  });

  it('keeps verified account counters apart from IP counters and preserves the paging gate', async () => {
    const { counts, observe } = fixture();
    const h = await build({ observe });
    const query = '{ procurementRecords(page: 3) { page } }';
    expect((await gql(h, query, forwarded)).body).toContain('AUTH_REQUIRED');
    const response = await gql(h, query, { ...forwarded, ...bearer(TOKEN) });
    expect(response.json<{ data: unknown }>().data).toEqual({ procurementRecords: { page: 3 } });
    await vi.waitFor(() => {
      expect(h.privateRows).toHaveLength(1);
    });
    expect(h.privateRows[0]?.access).toMatchObject({
      'rate.ip_count': 2,
      'rate.account_count': 1,
      'auth.state': 'verified',
    });
    expect(h.stdoutRows()[0]?.access['rate.account_count']).toBeUndefined();
    expect(counts.size).toBe(2);
    expect([...counts.keys()].join('')).not.toContain(ACCOUNT_ID);
    expect(h.lines.join('')).not.toContain(ACCOUNT_ID);
  });

  it('shares the same ordinary read counter across REST and MCP and isolates other visitors', async () => {
    const { counts, observe } = fixture();
    const h = await build({ observe });
    await h.app.inject({
      method: 'GET',
      url: '/api/v1/procurement/da/purchases?page=1&pageSize=1',
      headers: forwarded,
    });
    await callTool(h, { page: 1, pageSize: 1 }, forwarded);
    await callTool(h, { page: 1, pageSize: 1 }, { 'cf-connecting-ip': '2001:0db8::1' });
    await callTool(h, { page: 1, pageSize: 1 }, { 'cf-connecting-ip': '2001:db8::1' });
    await vi.waitFor(() => {
      expect(h.stdoutRows()).toHaveLength(4);
    });
    expect([...counts.values()]).toEqual([2, 2]);
    expect(h.stdoutRows().every((row) => row.access['rate.group'] === 'read')).toBe(true);
  });

  it('reports bad attribution and Redis failures while returning the original response', async () => {
    const observe = makeObserver(
      () => Promise.reject(new Error('private driver details')),
      'fixture'
    );
    const h = await build({ observe });
    for (const headers of [
      { 'x-forwarded-for': ip },
      { 'cf-connecting-ip': ip + ', ' + ip },
      { 'cf-connecting-ip': 'fe80::1%eth0' },
      forwarded,
    ]) {
      const response = await gql(h, '{ procurementStats }', headers);
      expect(response.statusCode).toBe(200);
    }
    await vi.waitFor(() => {
      expect(h.stdoutRows()).toHaveLength(4);
    });
    expect(h.stdoutRows().map((row) => row.access['rate.outcome'])).toEqual([
      'unattributed',
      'unattributed',
      'unattributed',
      'unavailable',
    ]);
    expect(h.lines.join('')).not.toContain('private driver details');
  });
});

describe('paging fields on the production access row', () => {
  it('an anonymous refused later page: one ID-free row with its paging controls', async () => {
    const harness = await build();
    const res = await gql(
      harness,
      'query Q($p: Int) { procurementRecords(page: $p, pageSize: 1) { page } }',
      {},
      { p: 2 }
    );
    expect(res.json<{ data: unknown }>().data).toBeNull();
    const rows = harness.stdoutRows();
    expect(rows).toHaveLength(1);
    expect(rows[0]?.access).toMatchObject({
      'http.route': '/api/v1/graphql',
      'graphql.root_fields': 'procurementRecords',
    });
    expect(pagingOf(rows[0])).toEqual({
      'paging.surface': 'Query.procurementRecords',
      'paging.transport': 'graphql',
      'paging.decision': 'deny',
      'paging.attempts': 1,
      'paging.denied': 1,
      'paging.page': 2,
      'paging.page_size': 1,
    });
    for (const key of IDENTITY_KEYS) expect(rows[0]?.access).not.toHaveProperty(key);
    expect(harness.privateRows).toEqual([]);
  });

  it('a refused later page beside a failing sibling: the code of the answer, AUTH_REQUIRED', async () => {
    const harness = await build();
    // The formatter is handed both errors; the refusal's answer keeps only AUTH_REQUIRED, and the
    // access record reads that final answer, not MULTIPLE.
    const res = await gql(
      harness,
      '{ procurementRecords(page: 2, pageSize: 1) { page } procurementBreakdown }'
    );
    expect(
      res
        .json<{ errors: { extensions: { code: string } }[] }>()
        .errors.map((error) => error.extensions.code)
    ).toEqual(['AUTH_REQUIRED']);
    const rows = harness.stdoutRows();
    expect(rows).toHaveLength(1);
    expect(rows[0]?.access).toMatchObject({
      'graphql.outcome': 'error',
      'graphql.error.code': 'AUTH_REQUIRED',
    });
    // Each alone: the sibling's own code.
    await gql(harness, '{ procurementBreakdown }');
    expect(harness.stdoutRows()[1]?.access['graphql.error.code']).toBe('NOT_FOUND');
  });

  it('an authenticated later page: one row on the private channel with the verified account', async () => {
    const harness = await build();
    const res = await gql(
      harness,
      '{ procurementRecords(page: 3, pageSize: 500) { page } }',
      bearer(TOKEN)
    );
    expect(res.json<{ data: unknown }>().data).toEqual({ procurementRecords: { page: 3 } });
    expect(harness.stdoutRows()).toEqual([]);
    expect(harness.privateRows).toHaveLength(1);
    const row = harness.privateRows[0];
    expect(row?.event).toBe('transparenta.http.access');
    expect(row?.access).toMatchObject({
      'graphql.root_fields': 'procurementRecords',
      'auth.state': 'verified',
      'enduser.id': ACCOUNT_ID,
    });
    expect(pagingOf(row)).toEqual({
      'paging.surface': 'Query.procurementRecords',
      'paging.transport': 'graphql',
      'paging.decision': 'allow',
      'paging.attempts': 1,
      'paging.denied': 0,
      'paging.page': 3,
      'paging.page_size': 500,
    });
    // The account ID reaches no logger line, nor does the token.
    const stdout = harness.lines.join('\n');
    expect(stdout).not.toContain(ACCOUNT_ID);
    expect(stdout).not.toContain(TOKEN);
    expect(harness.privateText()).not.toContain(TOKEN);
  });

  it('an anonymous trimmed first page records the requested and the effective size', async () => {
    const harness = await build();
    await gql(harness, '{ procurementRecords(pageSize: 500) { page } }');
    expect(pagingOf(harness.stdoutRows()[0])).toEqual({
      'paging.surface': 'Query.procurementRecords',
      'paging.transport': 'graphql',
      'paging.decision': 'clamp',
      'paging.attempts': 1,
      'paging.denied': 0,
      'paging.page_size': 500,
      'paging.effective_page_size': 100,
    });
  });

  it('records only whether a cursor was sent, never the cursor', async () => {
    const harness = await build();
    await gql(
      harness,
      'query Q($c: String) { procurementSupplierRecords(first: 5, after: $c) }',
      {},
      { c: CURSOR }
    );
    await gql(
      harness,
      `{ procurementSupplierRecords(first: 5, after: "${CURSOR}") }`,
      bearer(TOKEN)
    );
    await gql(harness, '{ procurementSupplierRecords(first: 5) }');
    const rows = harness.stdoutRows();
    expect(rows.map((row) => pagingOf(row))).toEqual([
      expect.objectContaining({ 'paging.decision': 'deny', 'paging.cursor_present': true }),
      expect.objectContaining({ 'paging.decision': 'allow', 'paging.cursor_present': false }),
    ]);
    expect(pagingOf(harness.privateRows[0])).toMatchObject({
      'paging.decision': 'allow',
      'paging.cursor_present': true,
      'paging.surface': 'Query.procurementSupplierRecords',
    });
    expect(harness.lines.join('\n')).not.toContain(CURSOR);
    expect(harness.privateText()).not.toContain(CURSOR);
    expect(harness.privateText()).not.toContain('c2VjcmV0');
  });

  it('counts every gated read and represents the request by a refusal, then a later page, then a trim', async () => {
    const harness = await build();
    await gql(
      harness,
      '{ a: procurementRecords(pageSize: 500) { page } b: procurementSupplierRecords(first: 5) c: procurementRecords(page: 4) { page } d: procurementRecords { page } }'
    );
    await gql(
      harness,
      '{ a: procurementRecords(pageSize: 500) { page } b: procurementRecords(page: 4) { page } }',
      bearer(TOKEN)
    );
    await gql(harness, '{ a: procurementStats b: procurementRecords(pageSize: 500) { page } }');
    const [refused, trimmed] = harness.stdoutRows();
    expect(pagingOf(refused)).toMatchObject({
      'paging.decision': 'deny',
      'paging.page': 4,
      'paging.attempts': 4,
      'paging.denied': 1,
    });
    expect(pagingOf(harness.privateRows[0])).toMatchObject({
      'paging.decision': 'allow',
      'paging.page': 4,
      'paging.attempts': 2,
      'paging.denied': 0,
    });
    expect(pagingOf(trimmed)).toMatchObject({ 'paging.decision': 'clamp', 'paging.attempts': 1 });
    expect(trimmed?.access['graphql.root_fields']).toBe('procurementRecords,procurementStats');
  });

  it('REST and MCP refusals carry the static route and tool names', async () => {
    const harness = await build();
    const rest = await harness.app.inject({
      method: 'GET',
      url: `/api/v1/procurement/da/purchases?page=2&pageSize=7&q=${CURSOR}`,
    });
    expect(rest.statusCode).toBe(401);
    const tool = await callTool(harness, { page: 5, pageSize: 3 });
    expect(tool.json<{ result: { isError?: boolean } }>().result.isError).toBe(true);
    const userTool = await callTool(harness, { page: 5, pageSize: 3 }, bearer(TOKEN));
    expect(userTool.json<{ result: { isError?: boolean } }>().result.isError).toBeUndefined();
    const [restRow, toolRow] = harness.stdoutRows();
    expect(restRow?.access['http.route']).toBe('/api/v1/procurement');
    expect(pagingOf(restRow)).toEqual({
      'paging.surface': 'GET /api/v1/procurement/da/purchases',
      'paging.transport': 'rest',
      'paging.decision': 'deny',
      'paging.attempts': 1,
      'paging.denied': 1,
      'paging.page': 2,
      'paging.page_size': 7,
    });
    expect(toolRow?.access['http.route']).toBe('/api/v1/mcp');
    expect(pagingOf(toolRow)).toEqual({
      'paging.surface': 'list_procurement_da_purchases',
      'paging.transport': 'mcp',
      'paging.decision': 'deny',
      'paging.attempts': 1,
      'paging.denied': 1,
      'paging.page': 5,
      'paging.page_size': 3,
    });
    expect(pagingOf(harness.privateRows[0])).toMatchObject({
      'paging.surface': 'list_procurement_da_purchases',
      'paging.decision': 'allow',
      'paging.page': 5,
    });
    expect(harness.lines.join('\n')).not.toContain(CURSOR);
  });

  it('keeps an access row with no gated read free of paging fields', async () => {
    const harness = await build();
    await gql(harness, '{ procurementStats }');
    expect(pagingOf(harness.stdoutRows()[0])).toEqual({});
  });

  it('adds nothing to the synthetic row', async () => {
    const harness = await build({ mode: 'synthetic' });
    await gql(harness, '{ procurementRecords(page: 2) { page } }');
    await gql(harness, '{ procurementRecords(page: 2) { page } }', bearer(TOKEN));
    const rows = harness.lines
      .filter((line) => line.includes('transparenta.http.access.synthetic'))
      // eslint-disable-next-line no-restricted-syntax -- the test reads the log lines its own app wrote
      .map((line) => JSON.parse(line) as AccessRow);
    expect(rows).toHaveLength(2);
    for (const row of rows) {
      expect(
        Object.keys(row.access).filter((key) => /^(paging|auth|enduser)[.]/u.test(key))
      ).toEqual([]);
    }
    expect(harness.privateRows).toEqual([]);
  });
});

describe('the account ID', () => {
  it('is never sent for an invalid, expired, odd-shaped or caller-asserted identity', async () => {
    const harness = await build();
    const asserted = 'user_2CallerAssertedAccount000000';
    const attempts: Record<string, string>[] = [
      {},
      bearer('forged-token'),
      bearer('expired-token'),
      bearer(ODD_TOKEN),
      { authorization: `Bearer ${asserted}` },
      { 'x-clerk-user-id': asserted, 'x-user-id': asserted, 'x-auth-user': asserted },
      { cookie: `__session=${asserted}` },
    ];
    for (const headers of attempts) {
      await gql(harness, '{ procurementRecords { page } }', headers);
    }
    await gql(
      harness,
      'query Q($u: String) { procurementSupplierRecords(first: 1, after: $u) }',
      {},
      { u: asserted }
    );
    expect(harness.privateRows).toEqual([]);
    const rows = harness.stdoutRows();
    expect(rows).toHaveLength(attempts.length + 1);
    for (const row of rows) {
      for (const key of IDENTITY_KEYS) expect(row.access).not.toHaveProperty(key);
    }
    const stdout = harness.lines.join('\n');
    for (const value of [asserted, ODD_ACCOUNT_ID, ACCOUNT_ID]) expect(stdout).not.toContain(value);
  });

  it('falls back to the ID-free row when the channel refuses, and is sent nowhere without one', async () => {
    for (const channel of ['refusing', 'none'] as const) {
      const harness = await build({ channel });
      await gql(harness, '{ procurementRecords(page: 2) { page } }', bearer(TOKEN));
      const rows = harness.stdoutRows();
      expect(rows, channel).toHaveLength(1);
      expect(pagingOf(rows[0])).toMatchObject({ 'paging.decision': 'allow', 'paging.page': 2 });
      for (const key of IDENTITY_KEYS) expect(rows[0]?.access).not.toHaveProperty(key);
      expect(harness.lines.join('\n')).not.toContain(ACCOUNT_ID);
      expect(harness.privateRows).toEqual([]);
    }
  });

  it('goes with every access row of a verified session, paging or not', async () => {
    const harness = await build();
    await gql(harness, '{ procurementStats }', bearer(TOKEN));
    await harness.app.inject({ method: 'GET', url: '/api/v1/unknown', headers: bearer(TOKEN) });
    expect(harness.stdoutRows()).toEqual([]);
    expect(harness.privateRows.map((row) => row.access['enduser.id'])).toEqual([
      ACCOUNT_ID,
      ACCOUNT_ID,
    ]);
    expect(pagingOf(harness.privateRows[0])).toEqual({});
  });
});

describe('the private channel over a stream', () => {
  const sink = () => {
    const chunks: string[] = [];
    let release: (() => void) | undefined;
    const stream = new Writable({
      highWaterMark: 16,
      write(chunk: Buffer, _encoding, callback) {
        chunks.push(chunk.toString('utf8'));
        // Holds the first write: everything after it stays buffered (a launcher that is behind).
        release = callback;
      },
    });
    return { stream, chunks, release: () => release?.() };
  };

  it('writes one line per record, refuses an over-long one, and refuses once backed up', () => {
    const { stream, chunks } = sink();
    const channel = accessIdentityChannelOver(stream);
    expect(channel.write({ access: { a: 1 } })).toBe(true);
    expect(chunks).toEqual(['{"access":{"a":1}}\n']);
    expect(channel.write({ access: { long: 'x'.repeat(5000) } })).toBe(false);
    let accepted = 0;
    while (channel.write({ access: { filler: 'y'.repeat(3000) } })) accepted += 1;
    expect(accepted).toBeGreaterThan(0);
    expect(stream.writableLength).toBeGreaterThan(64 * 1024);
    expect(stream.writableLength).toBeLessThan(64 * 1024 + 4096);
  });

  it('refuses after the stream fails or closes', () => {
    const { stream } = sink();
    const channel = accessIdentityChannelOver(stream);
    stream.emit('error', new Error('EPIPE'));
    expect(channel.write({ access: {} })).toBe(false);
  });
});

describe('the composed app', () => {
  it('records the paging fields of its own GraphQL and MCP routes, with no ID on its logger', async () => {
    const previousNodeEnv = process.env['NODE_ENV'];
    const previousAccessLog = process.env['TRANSPARENTA_API_ACCESS_LOG'];
    process.env['NODE_ENV'] = 'production';
    process.env['TRANSPARENTA_API_ACCESS_LOG'] = 'production';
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
        authProvider: provider,
        pagingAuthEnforced: true,
        graphqlSlices: [
          {
            source: 'access-log-paging-test',
            typeDefs: 'extend type Query { procurementRecords(page: Int, pageSize: Int): String }',
          },
        ],
        graphqlResolvers: { Query: { procurementRecords: () => 'records' } },
        mcpTools: [
          {
            name: 'list_procurement_da_purchases',
            description: 'purchases',
            inputShape: {
              page: z.number().int().optional(),
              pageSize: z.number().int().optional(),
            },
            handler: () => Promise.resolve({ ok: true, kind: 'purchases', items: ['row'] }),
          },
        ],
      });
      apps.push(app);
      await app.ready();
      const log = vi.spyOn(app.log, 'info');
      try {
        const page = await app.inject({
          method: 'POST',
          url: '/api/v1/graphql',
          headers: { 'content-type': 'application/json' },
          payload: { query: '{ procurementRecords(page: 2, pageSize: 1) }' },
        });
        expect(page.json<{ data: unknown }>().data).toBeNull();
        const tool = await app.inject({
          method: 'POST',
          url: '/api/v1/mcp',
          headers: { 'content-type': 'application/json', accept: 'application/json' },
          payload: {
            jsonrpc: '2.0',
            id: 9,
            method: 'tools/call',
            params: { name: 'list_procurement_da_purchases', arguments: { page: 2 } },
          },
        });
        expect(tool.json<{ result: { isError?: boolean } }>().result.isError).toBe(true);
        // A verified session on the composed app (no launcher pipe in a test): its row is ID-free.
        const signedIn = await app.inject({
          method: 'POST',
          url: '/api/v1/graphql',
          headers: { 'content-type': 'application/json', ...bearer(TOKEN) },
          payload: { query: '{ procurementRecords(page: 2) }' },
        });
        expect(signedIn.json<{ data: unknown }>().data).toEqual({ procurementRecords: 'records' });
        const records = log.mock.calls
          .map(([record]) => record as AccessRow)
          .filter((record) => record.event === 'transparenta.http.access');
        expect(records.map((record) => record.access['graphql.root_fields'])).toEqual([
          'procurementRecords',
          undefined,
          'procurementRecords',
        ]);
        expect(records.map((record) => pagingOf(record))).toEqual([
          expect.objectContaining({
            'paging.surface': 'Query.procurementRecords',
            'paging.decision': 'deny',
            'paging.page': 2,
          }),
          expect.objectContaining({
            'paging.surface': 'list_procurement_da_purchases',
            'paging.transport': 'mcp',
            'paging.decision': 'deny',
            'paging.page': 2,
          }),
          expect.objectContaining({ 'paging.decision': 'allow', 'paging.page': 2 }),
        ]);
        expect(JSON.stringify(log.mock.calls)).not.toContain(ACCOUNT_ID);
      } finally {
        log.mockRestore();
      }
    } finally {
      if (previousNodeEnv === undefined) delete process.env['NODE_ENV'];
      else process.env['NODE_ENV'] = previousNodeEnv;
      if (previousAccessLog === undefined) delete process.env['TRANSPARENTA_API_ACCESS_LOG'];
      else process.env['TRANSPARENTA_API_ACCESS_LOG'] = previousAccessLog;
    }
  }, 60_000);
});
