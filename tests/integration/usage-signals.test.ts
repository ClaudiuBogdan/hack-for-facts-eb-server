/**
 * The API's usage signals: `Content-Signal` and `tdm-reservation` on every response of both apps,
 * set by one registration at the root, and the file that states the reservation for the host
 * (`/.well-known/tdmrep.json`). The app serves no `/robots.txt`.
 */

import { Readable } from 'node:stream';

import corsPlugin from '@fastify/cors';
import fastifyLib, { type FastifyInstance } from 'fastify';
import { afterEach, describe, expect, it } from 'vitest';

import { buildApp } from '@/app/build-app.js';
import { buildRedesignApp } from '@/app/build-redesign-app.js';
import { registerUsageSignals, usageSignalFrameworkErrors } from '@/app/usage-signals.js';
import { createTestAuthProvider } from '@/modules/auth/index.js';

import { makeTestConfig } from '../fixtures/builders.js';
import { makeFakeBudgetDb, makeFakeDatasetRepo, makeFakeKyselyDb } from '../fixtures/fakes.js';

import type { UserDatabase } from '@/infra/database/user/types.js';

// Written out, not imported: the test pins the values themselves.
const CONTENT_SIGNAL = 'search=yes, ai-input=yes, ai-train=no';
const TDMREP = [{ location: '/', 'tdm-reservation': 1 }];

interface Answer {
  readonly statusCode: number;
  readonly headers: Record<string, unknown>;
}

/** Both headers, each as one value (a header set twice would arrive as a list). */
const expectSignals = (res: Answer, where: string): void => {
  expect(res.headers['content-signal'], where).toBe(CONTENT_SIGNAL);
  expect(res.headers['tdm-reservation'], where).toBe('1');
};

const apps: FastifyInstance[] = [];
afterEach(async () => {
  await Promise.all(apps.splice(0).map((app) => app.close()));
});

const kernelConfig = {
  loadHiddenNames: () => Promise.resolve([]),
  prodDatabaseUrl: 'postgres://unused:unused@127.0.0.1:1/unused',
  meiliHost: '',
  meiliApiKey: '',
  opensearchUrl: '',
};

const JSON_HEADERS = {
  'content-type': 'application/json',
  accept: 'application/json, text/event-stream',
};

const PREFLIGHT_HEADERS = {
  origin: 'http://localhost:3000',
  'access-control-request-method': 'POST',
  'access-control-request-headers': 'content-type',
};

/**
 * The host's files, on any app: the reservation file with its type and the headers on it, and no
 * `/robots.txt` (the host's is managed at the edge; a second one from the app would add a group
 * that contradicts it).
 */
const expectFiles = async (app: FastifyInstance): Promise<void> => {
  const tdmrep = await app.inject({ method: 'GET', url: '/.well-known/tdmrep.json' });
  expect(tdmrep.statusCode).toBe(200);
  expect(tdmrep.headers['content-type']).toBe('application/json; charset=utf-8');
  expect(tdmrep.json()).toEqual(TDMREP);
  expectSignals(tdmrep, 'tdmrep.json');

  const head = await app.inject({ method: 'HEAD', url: '/.well-known/tdmrep.json' });
  expect(head.statusCode).toBe(200);
  expect(head.body).toBe('');
  expectSignals(head, 'HEAD tdmrep.json');

  const robots = await app.inject({ method: 'GET', url: '/robots.txt' });
  expect(robots.statusCode).toBe(404);
  expectSignals(robots, 'no robots.txt');
};

describe('one registration on a bare app', () => {
  const bare = async (): Promise<FastifyInstance> => {
    const app = fastifyLib({ logger: false, frameworkErrors: usageSignalFrameworkErrors });
    apps.push(app);
    registerUsageSignals(app);
    // After the signals, as in both apps: a preflight is answered from a request hook.
    await app.register(corsPlugin, { origin: true });
    app.get('/probe/json', () => ({ ok: true }));
    app.post('/probe/json', () => ({ ok: true }));
    app.get('/probe/throws', () => {
      throw new Error('probe');
    });
    app.get('/probe/stream', (_request, reply) =>
      reply.type('text/csv; charset=utf-8').send(Readable.from(['a,b\n', 'c,d\n']))
    );
    // The two ways the app's streamed routes write a response past the reply.
    app.get('/probe/hijack-write-head', (_request, reply) => {
      reply.hijack();
      reply.raw.writeHead(200, { 'content-type': 'text/plain', 'cache-control': 'no-store' });
      reply.raw.end('streamed');
    });
    app.get('/probe/hijack-set-header', (_request, reply) => {
      reply.hijack();
      reply.raw.setHeader('Content-Type', 'text/csv; charset=utf-8');
      reply.raw.write('a,b\n');
      reply.raw.end();
    });
    await app.ready();
    return app;
  };

  it('puts both headers on an answer, a stream, an error, a missing route and a HEAD', async () => {
    const app = await bare();
    const cases: [string, string, number][] = [
      ['GET', '/probe/json', 200],
      ['HEAD', '/probe/json', 200],
      ['GET', '/probe/stream', 200],
      ['GET', '/probe/throws', 500],
      ['GET', '/probe/missing', 404],
      ['DELETE', '/probe/json', 404],
    ];
    for (const [method, url, status] of cases) {
      const res = await app.inject({ method: method as 'GET', url });
      expect(res.statusCode, `${method} ${url}`).toBe(status);
      expectSignals(res, `${method} ${url}`);
    }
  });

  it('puts them on a refused body, a malformed URL and a preflight', async () => {
    const app = await bare();
    const badBody = await app.inject({
      method: 'POST',
      url: '/probe/json',
      headers: { 'content-type': 'application/json' },
      payload: '{"cut',
    });
    expect(badBody.statusCode).toBe(400);
    expectSignals(badBody, 'bad JSON body');

    // The router cannot decode it: answered outside every hook, by the framework-error handler.
    const badUrl = await app.inject({ method: 'GET', url: '/probe/%ZZ' });
    expect(badUrl.statusCode).toBe(400);
    expectSignals(badUrl, 'malformed URL');

    const preflight = await app.inject({
      method: 'OPTIONS',
      url: '/probe/json',
      headers: PREFLIGHT_HEADERS,
    });
    expect(preflight.statusCode).toBe(204);
    expect(preflight.headers['access-control-allow-origin']).toBe(PREFLIGHT_HEADERS.origin);
    expectSignals(preflight, 'preflight');
  });

  it('reaches a response written past the reply, with its own headers kept', async () => {
    const app = await bare();
    const writeHead = await app.inject({ method: 'GET', url: '/probe/hijack-write-head' });
    expect(writeHead.statusCode).toBe(200);
    expect(writeHead.body).toBe('streamed');
    expect(writeHead.headers['cache-control']).toBe('no-store');
    expectSignals(writeHead, 'hijacked, writeHead');

    const setHeader = await app.inject({ method: 'GET', url: '/probe/hijack-set-header' });
    expect(setHeader.statusCode).toBe(200);
    expect(setHeader.body).toBe('a,b\n');
    expect(setHeader.headers['content-type']).toBe('text/csv; charset=utf-8');
    expectSignals(setHeader, 'hijacked, setHeader');
  });

  it('serves the reservation file and no robots.txt', async () => {
    await expectFiles(await bare());
  });

  it('is registered once: a second call, on the app or on a child scope, adds nothing', async () => {
    const app = fastifyLib({ logger: false });
    apps.push(app);
    registerUsageSignals(app);
    registerUsageSignals(app);
    await app.register(async (child) => {
      registerUsageSignals(child);
      child.get('/probe/child', () => ({ ok: true }));
    });
    await app.ready();
    const res = await app.inject({ method: 'GET', url: '/probe/child' });
    expect(res.statusCode).toBe(200);
    expectSignals(res, 'child scope');
    await expectFiles(app);
  });
});

describe('the redesign app', () => {
  const boot = async (openaiAppsChallenge?: string): Promise<FastifyInstance> => {
    const built = await buildRedesignApp({
      ...(openaiAppsChallenge !== undefined && { openaiAppsChallenge }),
      logLevel: 'silent',
      modules: ['reference'],
      procurementWarmCache: false,
      kernelConfig,
    });
    apps.push(built.app);
    await built.app.ready();
    return built.app;
  };

  it('signals on REST, GraphQL and MCP, answers and errors alike', async () => {
    const app = await boot();

    const live = await app.inject({ method: 'GET', url: '/api/v1/live' });
    expect(live.statusCode).toBe(200);
    expectSignals(live, 'REST');

    const graphql = await app.inject({
      method: 'POST',
      url: '/api/v1/graphql',
      headers: JSON_HEADERS,
      payload: JSON.stringify({ query: '{ __typename }' }),
    });
    expect(graphql.statusCode).toBe(200);
    expectSignals(graphql, 'GraphQL');

    const graphqlError = await app.inject({
      method: 'POST',
      url: '/api/v1/graphql',
      headers: JSON_HEADERS,
      payload: JSON.stringify({ query: '{ noSuchField }' }),
    });
    expect(graphqlError.statusCode).toBe(400);
    expectSignals(graphqlError, 'GraphQL error');

    const mcp = await app.inject({
      method: 'POST',
      url: '/api/v1/mcp',
      headers: JSON_HEADERS,
      payload: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
    });
    expect(mcp.statusCode).toBe(200);
    expectSignals(mcp, 'MCP');

    const mcpError = await app.inject({
      method: 'POST',
      url: '/api/v1/mcp',
      headers: JSON_HEADERS,
      payload: JSON.stringify({ not: 'json-rpc' }),
    });
    expect(mcpError.json<{ error?: unknown }>().error).toBeDefined();
    expectSignals(mcpError, 'MCP error');

    const mcpGet = await app.inject({ method: 'GET', url: '/api/v1/mcp' });
    expect(mcpGet.statusCode).toBe(405);
    expectSignals(mcpGet, 'MCP method not allowed');
  });

  it('signals on what is refused before a route answers', async () => {
    const app = await boot();

    const missing = await app.inject({ method: 'GET', url: '/api/v1/no-such-route' });
    expect(missing.statusCode).toBe(404);
    expectSignals(missing, 'missing route');

    const badUrl = await app.inject({ method: 'GET', url: '/api/v1/%ZZ' });
    expect(badUrl.statusCode).toBe(400);
    expectSignals(badUrl, 'malformed URL');

    const badBody = await app.inject({
      method: 'POST',
      url: '/api/v1/graphql',
      headers: { 'content-type': 'application/json' },
      payload: '{"cut',
    });
    expect(badBody.statusCode).toBe(400);
    expectSignals(badBody, 'bad JSON body');

    const preflight = await app.inject({
      method: 'OPTIONS',
      url: '/api/v1/graphql',
      headers: PREFLIGHT_HEADERS,
    });
    expect(preflight.statusCode).toBe(204);
    expect(preflight.headers['access-control-allow-origin']).toBe(PREFLIGHT_HEADERS.origin);
    expectSignals(preflight, 'preflight');
  });

  it('serves the configured OpenAI domain challenge as exact public plain text', async () => {
    const challenge = 'sample_Verification-Token42';
    const app = await boot(challenge);
    const result = await app.inject({ method: 'GET', url: '/.well-known/openai-apps-challenge' });
    expect(result.statusCode).toBe(200);
    expect(result.headers['content-type']).toBe('text/plain; charset=utf-8');
    expect(result.headers['cache-control']).toBe('no-store');
    expect(result.rawPayload).toEqual(Buffer.from(challenge));
  });

  it('leaves the OpenAI domain challenge unregistered by default', async () => {
    const app = await boot();
    const result = await app.inject({ method: 'GET', url: '/.well-known/openai-apps-challenge' });
    expect(result.statusCode).toBe(404);
  });

  it('serves the reservation file and no robots.txt', async () => {
    await expectFiles(await boot());
  });
});

describe('the legacy app, with the redesign surface mounted', () => {
  const boot = async (signIn: boolean): Promise<FastifyInstance> => {
    const app = await buildApp({
      fastifyOptions: { logger: false },
      deps: {
        budgetDb: makeFakeBudgetDb(),
        datasetRepo: makeFakeDatasetRepo(),
        ...(signIn
          ? {
              userDb: makeFakeKyselyDb<UserDatabase>(),
              authProvider: createTestAuthProvider().provider,
            }
          : {}),
        config: makeTestConfig(),
        redesignKernelConfig: kernelConfig,
      },
    });
    apps.push(app);
    await app.ready();
    return app;
  };

  it('signals on REST, GraphQL and MCP, answers and errors alike', async () => {
    const app = await boot(false);

    const live = await app.inject({ method: 'GET', url: '/health/live' });
    expect(live.statusCode).toBe(200);
    expectSignals(live, 'legacy REST');

    const mountedLive = await app.inject({ method: 'GET', url: '/api/v1/live' });
    expect(mountedLive.statusCode).toBe(200);
    expectSignals(mountedLive, 'mounted REST');

    const graphql = await app.inject({
      method: 'POST',
      url: '/api/v1/graphql',
      headers: JSON_HEADERS,
      payload: JSON.stringify({ query: '{ __typename }' }),
    });
    expect(graphql.statusCode).toBe(200);
    expectSignals(graphql, 'GraphQL');

    const graphqlError = await app.inject({
      method: 'POST',
      url: '/api/v1/graphql',
      headers: JSON_HEADERS,
      payload: JSON.stringify({ query: '{ noSuchField }' }),
    });
    expect(graphqlError.statusCode).toBe(400);
    expectSignals(graphqlError, 'GraphQL error');

    const mcp = await app.inject({
      method: 'POST',
      url: '/api/v1/mcp',
      headers: JSON_HEADERS,
      payload: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
    });
    expect(mcp.statusCode).toBe(200);
    expectSignals(mcp, 'MCP');

    const mcpError = await app.inject({
      method: 'POST',
      url: '/api/v1/mcp',
      headers: JSON_HEADERS,
      payload: JSON.stringify({ not: 'json-rpc' }),
    });
    expect(mcpError.json<{ error?: unknown }>().error).toBeDefined();
    expectSignals(mcpError, 'MCP error');
  });

  it('signals on what is refused before a route answers', async () => {
    const app = await boot(false);

    // The app's own not-found handler.
    const missing = await app.inject({ method: 'GET', url: '/no-such-route' });
    expect(missing.statusCode).toBe(404);
    expect(missing.json<{ error: string }>().error).toBe('NotFoundError');
    expectSignals(missing, 'missing route');

    const badUrl = await app.inject({ method: 'GET', url: '/api/v1/%ZZ' });
    expect(badUrl.statusCode).toBe(400);
    expectSignals(badUrl, 'malformed URL');

    const badBody = await app.inject({
      method: 'POST',
      url: '/api/v1/graphql',
      headers: { 'content-type': 'application/json' },
      payload: '{"cut',
    });
    expect(badBody.statusCode).toBe(400);
    expectSignals(badBody, 'bad JSON body');

    const preflight = await app.inject({
      method: 'OPTIONS',
      url: '/api/v1/graphql',
      headers: PREFLIGHT_HEADERS,
    });
    expect(preflight.statusCode).toBeLessThan(300);
    expectSignals(preflight, 'preflight');
  });

  it('serves the reservation file and no robots.txt', async () => {
    await expectFiles(await boot(false));
  });

  it('with sign-in on: the file is served without a token, and a sign-in refusal is signalled too', async () => {
    const app = await boot(true);
    await expectFiles(app);

    // The file is not on the sign-in bypass list: a token that does not verify is refused here
    // as on any other path, and the refusal carries the signals.
    const refused = await app.inject({
      method: 'GET',
      url: '/.well-known/tdmrep.json',
      headers: { authorization: 'Bearer invalid-token' },
    });
    expect(refused.statusCode).toBe(401);
    expectSignals(refused, 'sign-in refusal');
  });
});
