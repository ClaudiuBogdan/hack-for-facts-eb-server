/**
 * Every per-caller limit of the server, through the real app: it counts requests by the connecting
 * address. The sitemap routes have the same cases in sitemap-routes.test.ts.
 */
import {
  DummyDriver,
  Kysely,
  PostgresAdapter,
  PostgresIntrospector,
  PostgresQueryCompiler,
} from 'kysely';
import { err } from 'neverthrow';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { buildRedesignApp } from '@/app/build-redesign-app.js';
import { MAP_OWNER_RATE_LIMIT, PUBLIC_MAP_READ_RATE_LIMIT } from '@/app/native-map-routes.js';
import { loadRedesignConfig } from '@/infra/config/redesign-env.js';

import type { UserDatabase } from '@/infra/database/user/types.js';
import type { FastifyInstance } from 'fastify';

/** The kernel's own bucket, which the assistant endpoint uses: 30 a minute. */
const KERNEL_LIMIT = 30;

const emptyDb = <T>(): Kysely<T> =>
  new Kysely<T>({
    dialect: {
      createDriver: () => new DummyDriver(),
      createAdapter: () => new PostgresAdapter(),
      createIntrospector: (database) => new PostgresIntrospector(database),
      createQueryCompiler: () => new PostgresQueryCompiler(),
    },
  });

interface Caller {
  readonly address?: string;
  readonly forwarded?: string;
}

const headersOf = (caller: Caller): Record<string, string> => ({
  ...(caller.address !== undefined && { 'cf-connecting-ip': caller.address }),
  ...(caller.forwarded !== undefined && { 'x-forwarded-for': caller.forwarded }),
});

const askTools = async (app: FastifyInstance, caller: Caller): Promise<number> =>
  (
    await app.inject({
      method: 'POST',
      url: '/api/v1/mcp',
      headers: {
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
        ...headersOf(caller),
      },
      payload: { jsonrpc: '2.0', id: 1, method: 'tools/list' },
    })
  ).statusCode;

const askInvalidDatasetRequest = async (app: FastifyInstance, caller: Caller): Promise<number> =>
  (
    await app.inject({
      method: 'POST',
      url: '/api/ins/dataset-requests',
      headers: headersOf(caller),
      payload: {},
    })
  ).statusCode;

const askGet =
  (url: string) =>
  async (app: FastifyInstance, caller: Caller): Promise<number> =>
    (await app.inject({ method: 'GET', url, headers: headersOf(caller) })).statusCode;

const askSearch = async (app: FastifyInstance, caller: Caller): Promise<number> => {
  const response = await app.inject({
    method: 'POST',
    url: '/api/v1/graphql',
    headers: { 'content-type': 'application/json', ...headersOf(caller) },
    payload: { query: '{ searchEntities(q: "test") { degraded } }' },
  });
  // GraphQL answers 200 with the refusal in its errors.
  return response.body.includes('RATE_LIMITED') ? 429 : response.statusCode;
};

let app: FastifyInstance | undefined;

// The clock stands still, so that no bucket refills during a burst, however slow the machine.
beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] });
});

afterEach(async () => {
  vi.useRealTimers();
  await app?.close();
  app = undefined;
});

/** Production's proxy setting: the variable is absent, so the config's own default applies. */
const build = async (): Promise<FastifyInstance> => {
  const config = loadRedesignConfig({
    PROD_DATABASE_URL: 'postgres://unused:unused@127.0.0.1:1/unused',
  });
  expect(config.trustProxy).toBe(true);
  ({ app } = await buildRedesignApp({
    kernelConfig: { ...config.kernel, loadHiddenNames: () => Promise.resolve([]) },
    trustProxy: config.trustProxy,
    logLevel: 'silent',
    modules: ['budget', 'ins-native'],
    clientBaseUrl: 'https://dev.example.com',
    authProvider: {
      verifyToken: async () => err({ type: 'InvalidTokenError' as const, message: 'test' }),
    },
    userData: {
      db: emptyDb<UserDatabase>(),
      signingSecret: `whsec_${Buffer.from('fixture webhook secret').toString('base64')}`,
    },
  }));
  return app;
};

describe.each([
  ['the assistant endpoint', KERNEL_LIMIT, askTools],
  ['the general search', KERNEL_LIMIT, askSearch],
  [
    'the map owner routes',
    MAP_OWNER_RATE_LIMIT.maxTokens,
    askGet('/api/v1/advanced-map-analytics/maps'),
  ],
  [
    'the public map reads',
    PUBLIC_MAP_READ_RATE_LIMIT.maxTokens,
    askGet('/api/v1/advanced-map-analytics/public/abc'),
  ],
  ['the dataset requests', 10, askInvalidDatasetRequest],
  ['the subscription numbers', 60, askGet('/api/v1/campaigns/funky/subscription-stats')],
  ['the user routes', 300, askGet('/api/v1/short-links/abcdefghijklmnop')],
])('per-caller limit of %s', (_name, limit, ask) => {
  it('counts one address whatever was forwarded, and another address on its own', async () => {
    const server = await build();
    for (let i = 0; i < limit; i += 1) {
      const status = await ask(server, {
        address: '203.0.113.7',
        forwarded: `198.51.100.${String(i % 200)}`,
      });
      expect(status, String(i)).not.toBe(429);
    }
    expect(await ask(server, { address: '203.0.113.7', forwarded: '198.51.100.200' })).toBe(429);
    expect(await ask(server, { address: '203.0.113.8', forwarded: '198.51.100.200' })).not.toBe(
      429
    );
  });

  it('counts the addresses of one IPv6 /64 together', async () => {
    const server = await build();
    for (let i = 0; i < limit; i += 1) {
      expect(await ask(server, { address: `2001:db8:1:2::${String(i + 1)}` })).not.toBe(429);
    }
    expect(await ask(server, { address: '2001:db8:1:2:ffff::1' })).toBe(429);
    expect(await ask(server, { address: '2001:db8:1:3::1' })).not.toBe(429);
  });

  it('does not refuse requests without the address header', async () => {
    const server = await build();
    for (let i = 0; i < limit + 5; i += 1) {
      expect(await ask(server, { forwarded: '203.0.113.7' })).not.toBe(429);
    }
  });
});
