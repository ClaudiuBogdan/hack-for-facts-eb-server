/**
 * The sitemap key lists over HTTP (`GET /api/v1/sitemap`, `GET /api/v1/sitemap/:type?part=n`):
 * the answers, their status codes and cache headers, the routes' own per-caller bucket, a full part
 * through the response hooks, a request with credentials, and both composed apps.
 *
 * A bare app wired as the composed one is (the CNP mask, the paging hooks, the routes), over the
 * real snapshot store with fake sources and guards and a clock moved by hand. Every code below
 * is invented.
 */
import fastifyLib, { type FastifyInstance } from 'fastify';
import { err, ok } from 'neverthrow';
import { afterEach, describe, expect, it } from 'vitest';

import { buildApp } from '@/app/build-app.js';
import { buildRedesignApp } from '@/app/build-redesign-app.js';
import { registerCnpMask } from '@/app/cnp-mask.js';
import {
  makePagingRegistry,
  registerPagingIdentity,
  registerPagingRoutes,
} from '@/app/paging-guard.js';
import { PAGED_SURFACES } from '@/app/paging-registry.js';
import { createTestAuthProvider } from '@/modules/auth/index.js';
import { serviceUnavailable } from '@/modules/shared/core/errors.js';
import { createRateLimiter } from '@/modules/shared/shell/middleware/rate-limiter.js';
import {
  registerSitemapRoutes,
  SITEMAP_RATE_LIMIT,
} from '@/modules/shared/shell/sitemap/routes.js';
import {
  makeSitemapStore,
  type SitemapStore,
} from '@/modules/shared/shell/sitemap/snapshot-store.js';

import { makeTestConfig } from '../fixtures/builders.js';
import { makeFakeBudgetDb, makeFakeDatasetRepo } from '../fixtures/fakes.js';
import {
  fakeSitemapGuards,
  fakeSitemapSource,
  manualTime,
  type ManualTime,
} from '../fixtures/sitemap.js';

import type { SitemapListSource } from '@/modules/shared/core/sitemap.js';

const { provider, tokens } = createTestAuthProvider();

const apps: FastifyInstance[] = [];
afterEach(async () => {
  await Promise.all(apps.splice(0).map((app) => app.close()));
});

const HOUR = 3_600_000;

interface Bare {
  readonly app: FastifyInstance;
  readonly store: SitemapStore;
  readonly time: ManualTime;
}

/** As the composed app wires it: the mask, the paging hooks, then the routes. */
const bare = async (
  sources: readonly SitemapListSource[],
  options: {
    readonly trustProxy?: boolean;
    readonly refuseHeader?: string;
    /** The routes' clock ahead of the store's (a list expiring while it is answered). */
    readonly routeAheadMs?: number;
  } = {}
): Promise<Bare> => {
  const time = manualTime();
  const app = fastifyLib({ logger: false, trustProxy: options.trustProxy === true });
  apps.push(app);
  registerCnpMask(app);
  registerPagingRoutes(app, makePagingRegistry(PAGED_SURFACES));
  registerPagingIdentity(app, provider);
  // As a legacy sign-in or global limit does: an answer given before the handler runs.
  const refuseHeader = options.refuseHeader;
  if (refuseHeader !== undefined) {
    app.addHook('onRequest', async (request, reply) => {
      if (request.headers[refuseHeader] !== undefined) {
        await reply.code(401).send({ ok: false });
      }
    });
  }
  const store = makeSitemapStore({
    sources,
    guards: fakeSitemapGuards(['9921001']),
    logger: { info: () => undefined, warn: () => undefined },
    now: time.now,
    draw: (max: number) => Math.floor(max / 2),
    timers: time.timers,
    options: { startStaggerMaxMs: 0 },
  });
  app.addHook('onClose', (_i, done) => {
    store.close();
    done();
  });
  registerSitemapRoutes(app, {
    store,
    // The routes' 60 tokens, refilled over a day here: no wall-clock refill within a test.
    limiter: createRateLimiter({ ...SITEMAP_RATE_LIMIT, windowMs: 86_400_000 }),
    now: () => time.now() + (options.routeAheadMs ?? 0),
  });
  await app.ready();
  return { app, store, time };
};

const get = (app: FastifyInstance, url: string, headers: Record<string, string> = {}) =>
  app.inject({ method: 'GET', url, headers });

const COURTS = fakeSitemapSource('courts', ['TRIB', 'CA12']);
const ENTITIES = fakeSitemapSource('entities', ['9921005', '9921001', '7']);

describe('sitemap routes: answers', () => {
  it('answers 503 until every type is built, then the index and each list', async () => {
    const { app, time } = await bare([COURTS, ENTITIES]);
    const first = await get(app, '/api/v1/sitemap');
    expect(first.statusCode).toBe(503);
    expect(first.headers['cache-control']).toBe('no-store');
    expect(Number(first.headers['retry-after'])).toBeGreaterThanOrEqual(1);
    expect(first.body).not.toContain('courts');

    await time.advance(0);
    const index = await get(app, '/api/v1/sitemap');
    expect(index.statusCode).toBe(200);
    expect(index.json()).toEqual({
      types: [
        { type: 'entities', parts: 1, total: 2 },
        { type: 'courts', parts: 1, total: 2 },
      ],
    });
    expect(index.headers['cache-control']).toBe('public, max-age=3600');

    const entities = await get(app, '/api/v1/sitemap/entities');
    expect(entities.statusCode).toBe(200);
    // The natural-person form is left out; the rest in numeric order.
    expect(entities.json()).toEqual({
      type: 'entities',
      part: 1,
      parts: 1,
      total: 2,
      keys: ['7', '9921005'],
    });
    const courts = await get(app, '/api/v1/sitemap/courts?part=1');
    expect(courts.json()).toEqual({
      type: 'courts',
      part: 1,
      parts: 1,
      total: 2,
      keys: ['CA12', 'TRIB'],
    });
  });

  it('answers the index without the companies while they build, briefly cached, and their parts 503', async () => {
    let answer: (() => void) | undefined;
    const reply = new Promise<void>((resolve) => {
      answer = resolve;
    });
    const companies = fakeSitemapSource('companies', async () => {
      await reply;
      return ok(['9921012', '9921004']);
    });
    const { app, time } = await bare([COURTS, companies]);
    // The first request starts the builds.
    expect((await get(app, '/api/v1/sitemap')).statusCode).toBe(503);
    await time.advance(0);
    const index = await get(app, '/api/v1/sitemap');
    expect(index.statusCode).toBe(200);
    expect(index.json()).toEqual({ types: [{ type: 'courts', parts: 1, total: 2 }] });
    // Incomplete: cached for five minutes at most, so the companies appear soon after.
    expect(index.headers['cache-control']).toBe('public, max-age=300');
    const part = await get(app, '/api/v1/sitemap/companies?part=1');
    expect(part.statusCode).toBe(503);
    expect(part.headers['cache-control']).toBe('no-store');
    expect(Number(part.headers['retry-after'])).toBeGreaterThanOrEqual(1);

    answer?.();
    await time.advance(0);
    const complete = await get(app, '/api/v1/sitemap');
    expect(complete.json()).toEqual({
      types: [
        { type: 'courts', parts: 1, total: 2 },
        { type: 'companies', parts: 1, total: 2 },
      ],
    });
    expect(complete.headers['cache-control']).toBe('public, max-age=3600');
  });

  it('answers 404 no-store, echoing nothing, for an unknown type, a bad part or a part out of range', async () => {
    const { app, time } = await bare([COURTS]);
    await get(app, '/api/v1/sitemap/courts');
    await time.advance(0);
    for (const url of [
      '/api/v1/sitemap/nope9921005',
      '/api/v1/sitemap/entities',
      '/api/v1/sitemap/courts?part=2',
      '/api/v1/sitemap/courts?part=0',
      '/api/v1/sitemap/courts?part=01',
      '/api/v1/sitemap/courts?part=abc9921005',
      '/api/v1/sitemap/courts?part=1&part=2',
      '/api/v1/sitemap/courts?part=1000000',
    ]) {
      const answer = await get(app, url);
      expect(answer.statusCode, url).toBe(404);
      expect(answer.headers['cache-control'], url).toBe('no-store');
      expect(answer.body, url).not.toContain('9921005');
      expect(answer.body, url).not.toContain('nope');
    }
  });

  it('serves a ready list while another type fails, and the index waits for every type', async () => {
    const failing = fakeSitemapSource('elections', async () => err(serviceUnavailable('down')));
    const { app, time } = await bare([COURTS, failing]);
    await get(app, '/api/v1/sitemap');
    await time.advance(0);
    expect((await get(app, '/api/v1/sitemap/courts')).statusCode).toBe(200);
    const elections = await get(app, '/api/v1/sitemap/elections');
    expect(elections.statusCode).toBe(503);
    expect(elections.headers['cache-control']).toBe('no-store');
    expect(elections.headers['retry-after']).toBeDefined();
    const index = await get(app, '/api/v1/sitemap');
    expect(index.statusCode).toBe(503);
  });

  it('caps the public lifetime at what is left of the list, and never serves it expired', async () => {
    const { app, time } = await bare([COURTS]);
    await get(app, '/api/v1/sitemap');
    await time.advance(0);
    time.move(23 * HOUR + 30 * 60_000);
    // The clock is moved, not advanced: the refresh timer of 20 hours does not run.
    const capped = await get(app, '/api/v1/sitemap/courts');
    expect(capped.statusCode).toBe(200);
    expect(Number(/max-age=(\d+)/u.exec(capped.headers['cache-control'] ?? '')?.[1])).toBe(1800);
    time.move(30 * 60_000);
    expect((await get(app, '/api/v1/sitemap/courts')).statusCode).toBe(503);
  });

  it('answers 503, not a 200 it may not keep, for a list that expired while it was answered', async () => {
    const { app, time } = await bare([COURTS], { routeAheadMs: 24 * HOUR });
    await get(app, '/api/v1/sitemap');
    await time.advance(0);
    const child = await get(app, '/api/v1/sitemap/courts');
    expect(child.statusCode).toBe(503);
    expect(child.headers['cache-control']).toBe('no-store');
    const index = await get(app, '/api/v1/sitemap');
    expect(index.statusCode).toBe(503);
  });

  it('serves a full part of 50,000 keys through the response hooks unchanged', async () => {
    const many = Array.from({ length: 50_000 }, (_, i) => String(i + 1));
    const { app, time } = await bare([fakeSitemapSource('ins-territories', many)]);
    await get(app, '/api/v1/sitemap');
    await time.advance(0);
    const answer = await get(app, '/api/v1/sitemap/ins-territories');
    expect(answer.statusCode).toBe(200);
    const body = answer.json<{ keys: string[]; total: number; parts: number }>();
    expect(body.total).toBe(50_000);
    expect(body.parts).toBe(1);
    expect(body.keys).toEqual(many);
  });
});

describe('sitemap routes: credentials and rate', () => {
  it('makes a request with credentials private and no-store', async () => {
    const { app, time } = await bare([COURTS]);
    await get(app, '/api/v1/sitemap');
    await time.advance(0);
    const signedIn = await get(app, '/api/v1/sitemap/courts', {
      authorization: `Bearer ${tokens.user1}`,
    });
    expect(signedIn.statusCode).toBe(200);
    expect(signedIn.headers['cache-control']).toBe('private, no-store');
    const anonymous = await get(app, '/api/v1/sitemap/courts');
    expect(anonymous.headers['cache-control']).toBe('public, max-age=3600');
    expect(String(anonymous.headers.vary)).toContain('Authorization');
  });

  it('keeps an answer an earlier hook gave before the handler uncached', async () => {
    const { app } = await bare([COURTS], { refuseHeader: 'x-refuse' });
    const refused = await get(app, '/api/v1/sitemap/courts', { 'x-refuse': '1' });
    expect(refused.statusCode).toBe(401);
    expect(refused.headers['cache-control']).toBe('no-store');
    const index = await get(app, '/api/v1/sitemap', { 'x-refuse': '1' });
    expect(index.headers['cache-control']).toBe('no-store');
  });

  it('answers 429 no-store with Retry-After past 60 requests a minute from one client', async () => {
    const { app } = await bare([COURTS]);
    const client = { 'cf-connecting-ip': '203.0.113.7' };
    for (let i = 0; i < 60; i += 1) {
      expect((await get(app, '/api/v1/sitemap/nope', client)).statusCode).toBe(404);
    }
    const limited = await get(app, '/api/v1/sitemap', client);
    expect(limited.statusCode).toBe(429);
    expect(limited.headers['cache-control']).toBe('no-store');
    expect(Number(limited.headers['retry-after'])).toBeGreaterThanOrEqual(1);
  });

  it('counts by the connecting address, whatever was forwarded', async () => {
    const { app } = await bare([COURTS], { trustProxy: true });
    const ask = async (address: string | undefined, forwarded: string) =>
      (
        await get(app, '/api/v1/sitemap/nope', {
          'x-forwarded-for': forwarded,
          ...(address !== undefined && { 'cf-connecting-ip': address }),
        })
      ).statusCode;
    for (let i = 0; i < 60; i += 1) {
      expect(await ask('203.0.113.7', `198.51.100.${String(i)}`)).toBe(404);
    }
    expect(await ask('203.0.113.7', '198.51.100.200')).toBe(429);
    expect(await ask('203.0.113.8', '198.51.100.200')).toBe(404);
    expect(await ask(undefined, '203.0.113.7')).toBe(404);
  });
});

const kernelConfig = {
  loadHiddenNames: () => Promise.resolve([]),
  prodDatabaseUrl: 'postgres://unused:unused@127.0.0.1:1/unused',
  meiliHost: '',
  meiliApiKey: '',
  opensearchUrl: '',
};

/** Every enabled type answers (503 here: its list cannot be built against no database). */
const expectRoutes = async (
  app: FastifyInstance,
  label: string,
  enabled: readonly string[],
  disabled: readonly string[]
) => {
  const unknown = await get(app, '/api/v1/sitemap/nope');
  expect(unknown.statusCode, label).toBe(404);
  expect(unknown.headers['cache-control'], label).toBe('no-store');
  for (const type of enabled) {
    const answer = await get(app, `/api/v1/sitemap/${type}`);
    expect(answer.statusCode, `${label} ${type}`).toBe(503);
    expect(answer.headers['retry-after'], `${label} ${type}`).toBeDefined();
  }
  for (const type of disabled) {
    expect((await get(app, `/api/v1/sitemap/${type}`)).statusCode, `${label} ${type}`).toBe(404);
  }
  expect((await get(app, '/api/v1/sitemap')).statusCode, label).toBe(503);
};

describe('sitemap routes: the composed apps', () => {
  it('are on the redesign app, one source per enabled module', async () => {
    const built = await buildRedesignApp({
      logLevel: 'silent',
      modules: [
        'reference',
        'legal',
        'judicial',
        'ins-native',
        'budget',
        'elections',
        'public-enterprises',
        'procurement',
      ],
      electionsEnabled: true,
      publicEnterprisesEnabled: true,
      // The buyer list reads the active money build: totals v2 over an (unreachable) ClickHouse.
      procurement: {
        totalsV2Enabled: true,
        clickhouse: { url: 'http://127.0.0.1:1', database: 'unused' },
      },
      procurementWarmCache: false,
      kernelConfig,
    });
    apps.push(built.app);
    await built.app.ready();
    await expectRoutes(
      built.app,
      'redesign',
      [
        'entities',
        'procurement-institutions',
        'public-enterprises',
        'public-enterprise-authorities',
        'courts',
        'ins-datasets',
        'ins-territories',
        'elections',
        'election-places',
      ],
      []
    );
  });

  it('are on the legacy app with the redesign surface mounted', async () => {
    const app = await buildApp({
      fastifyOptions: { logger: false },
      deps: {
        budgetDb: makeFakeBudgetDb(),
        datasetRepo: makeFakeDatasetRepo(),
        config: makeTestConfig(),
        redesignKernelConfig: kernelConfig,
      },
    });
    apps.push(app);
    await app.ready();
    // Public enterprises and elections are off by default; buyers have no source.
    await expectRoutes(
      app,
      'legacy',
      ['entities', 'courts', 'ins-datasets', 'ins-territories'],
      ['public-enterprises', 'elections', 'procurement-institutions']
    );
  });
});
