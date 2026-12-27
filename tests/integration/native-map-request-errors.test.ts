/**
 * Fastify's own 400s on the native map routes: a failed request schema, or a
 * body that is not the JSON its content type claims. The map routes declare a
 * `{ ok: false, error, message }` 400 body (or none); Fastify's default error
 * body cannot satisfy the declared one, so the standalone (Chronos) server
 * answered these requests with an FST_ERR_FAILED_ERROR_SERIALIZATION 500. The
 * standalone map scope now answers them exactly as the embedding legacy server
 * (api.js) does in production, and every other answer stays as it was.
 */
import fastifyLib, { type FastifyInstance, type InjectOptions } from 'fastify';
import {
  DummyDriver,
  Kysely,
  PostgresAdapter,
  PostgresIntrospector,
  PostgresQueryCompiler,
  type QueryResult,
} from 'kysely';
import { err, ok } from 'neverthrow';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { createApp } from '@/app/build-app.js';
import { buildRedesignApp } from '@/app/build-redesign-app.js';
import { registerNativeMapRoutes } from '@/app/native-map-routes.js';
import { createTestAuthProvider } from '@/modules/auth/index.js';

import { makeTestConfig } from '../fixtures/builders.js';
import { makeFakeBudgetDb, makeFakeDatasetRepo, makeFakeKyselyDb } from '../fixtures/fakes.js';
import { makeFakeRepo as makeFakeInsNativeRepo } from '../fixtures/ins-native/fake-repo.js';

import type { UserDatabase } from '@/infra/database/user/types.js';
import type { ProdDatabase } from '@/modules/shared/index.js';

/** Every query answers `rows`; nothing connects. */
const fixedRowsDb = <T>(rows: readonly Record<string, unknown>[] = []): Kysely<T> => {
  class FixedRowsDriver extends DummyDriver {
    override async acquireConnection() {
      const connection = await super.acquireConnection();
      return {
        ...connection,
        executeQuery: async <R>(): Promise<QueryResult<R>> => ({ rows: rows as R[] }),
      };
    }
  }
  return new Kysely<T>({
    dialect: {
      createDriver: () => new FixedRowsDriver(),
      createAdapter: () => new PostgresAdapter(),
      createIntrospector: (database) => new PostgresIntrospector(database),
      createQueryCompiler: () => new PostgresQueryCompiler(),
    },
  });
};

// Bogus fast-fail endpoints: the kernel pool is lazy, so nothing connects
// unless a request reaches a kernel read.
const kernelConfig = {
  loadHiddenNames: () => Promise.resolve([]),
  prodDatabaseUrl: 'postgres://unused:unused@127.0.0.1:1/unused',
  meiliHost: '',
  meiliApiKey: '',
  opensearchUrl: '',
};
const signingSecret = `whsec_${Buffer.from('fixture webhook secret').toString('base64')}`;

const GROUPED = '/api/v1/advanced-map-analytics/grouped-series';
const MAPS = '/api/v1/advanced-map-analytics/maps';
const DATASETS = '/api/v1/advanced-map-datasets';

interface BadRequest {
  readonly method: 'GET' | 'POST' | 'PATCH' | 'PUT' | 'DELETE';
  readonly url: string;
  readonly payload?: string | Record<string, unknown>;
  readonly contentType?: string;
  /** The route's response schema has a 400 body, which drops `retryable` (as on api.js). */
  readonly declares400: boolean;
}

// Every map route whose request schema a request can fail (GET /maps and the
// multipart POST /advanced-map-datasets declare none; an empty path segment
// fails the `minLength: 1` id params).
const SCHEMA_FAILURES: readonly BadRequest[] = [
  { method: 'POST', url: GROUPED, payload: { x: 1 }, declares400: true },
  { method: 'POST', url: GROUPED, payload: 'x', contentType: 'text/plain', declares400: true },
  { method: 'POST', url: MAPS, payload: { visibility: 'secret' }, declares400: true },
  { method: 'GET', url: `${MAPS}/`, declares400: true },
  { method: 'PATCH', url: `${MAPS}/m1`, payload: { visibility: 'secret' }, declares400: true },
  { method: 'DELETE', url: `${MAPS}/`, declares400: false },
  { method: 'POST', url: `${MAPS}/m1/snapshots`, payload: {}, declares400: true },
  { method: 'GET', url: `${MAPS}//snapshots`, declares400: false },
  { method: 'GET', url: `${MAPS}/m1/snapshots/`, declares400: false },
  { method: 'GET', url: '/api/v1/advanced-map-analytics/public/', declares400: true },
  { method: 'POST', url: `${DATASETS}/json`, payload: {}, declares400: true },
  { method: 'GET', url: `${DATASETS}?limit=abc`, declares400: false },
  { method: 'GET', url: `${DATASETS}/not-a-uuid`, declares400: false },
  { method: 'PATCH', url: `${DATASETS}/not-a-uuid`, payload: {}, declares400: true },
  { method: 'POST', url: `${DATASETS}/not-a-uuid/file`, declares400: true },
  { method: 'PUT', url: `${DATASETS}/not-a-uuid/rows`, payload: { rows: [] }, declares400: true },
  { method: 'DELETE', url: `${DATASETS}/not-a-uuid`, declares400: true },
  { method: 'GET', url: `${DATASETS}/public?limit=abc`, declares400: false },
  { method: 'GET', url: `${DATASETS}/public/not-a-uuid`, declares400: false },
];

const json = 'application/json';
const UNPARSABLE_BODIES: readonly BadRequest[] = [
  { method: 'POST', url: GROUPED, payload: 'not json', contentType: json, declares400: true },
  { method: 'POST', url: GROUPED, payload: '', contentType: json, declares400: true },
  { method: 'POST', url: MAPS, payload: 'not json', contentType: json, declares400: true },
  { method: 'POST', url: `${DATASETS}/json`, payload: '{', contentType: json, declares400: true },
];

const toInject = (request: BadRequest): InjectOptions => ({
  method: request.method,
  url: request.url,
  ...(request.payload === undefined ? {} : { payload: request.payload }),
  ...(request.contentType === undefined
    ? {}
    : { headers: { 'content-type': request.contentType } }),
});

const envelope = (message: string, declares400: boolean): string =>
  JSON.stringify({
    ok: false,
    error: 'ValidationError',
    message,
    ...(declares400 ? {} : { retryable: false }),
  });

const validGroupedSeriesBody = {
  granularity: 'UAT',
  series: [
    {
      id: 's1',
      type: 'line-items-aggregated-yearly',
      filter: {
        account_category: 'ch',
        report_type: 'Executie bugetara agregata la nivel de ordonator principal',
        report_period: { type: 'YEAR', selection: { interval: { start: '2025', end: '2025' } } },
      },
    },
  ],
  payload: { format: 'csv_wide_matrix_v1', compression: 'none' },
};

describe('native map request errors: standalone server vs api.js', () => {
  let standalone: FastifyInstance;
  let legacy: FastifyInstance;

  beforeAll(async () => {
    ({ app: standalone } = await buildRedesignApp({
      kernelConfig,
      logLevel: 'silent',
      modules: ['budget', 'ins-native'],
      authProvider: {
        verifyToken: async () => err({ type: 'InvalidTokenError' as const, message: 'test' }),
      },
      userData: { db: fixedRowsDb<UserDatabase>(), signingSecret },
    }));
    legacy = await createApp({
      fastifyOptions: { logger: false },
      deps: {
        budgetDb: makeFakeBudgetDb(),
        datasetRepo: makeFakeDatasetRepo(),
        userDb: makeFakeKyselyDb<UserDatabase>(),
        authProvider: createTestAuthProvider().provider,
        config: makeTestConfig({
          server: {
            port: 3000,
            host: '0.0.0.0',
            isDevelopment: false,
            isProduction: true,
            isTest: false,
            trustProxy: undefined,
          },
        }),
        redesignKernelConfig: kernelConfig,
      },
    });
  }, 60_000);

  afterAll(async () => {
    await standalone.close();
    await legacy.close();
  });

  it.each(SCHEMA_FAILURES)(
    '$method $url: a failed request schema answers the api.js 400 envelope',
    async (request) => {
      const expected = envelope('Request validation failed', request.declares400);
      const answer = await standalone.inject(toInject(request));
      expect(answer.statusCode, answer.body).toBe(400);
      expect(answer.body).toBe(expected);
      const legacyAnswer = await legacy.inject(toInject(request));
      expect(legacyAnswer.statusCode, legacyAnswer.body).toBe(400);
      expect(legacyAnswer.body).toBe(expected);
    }
  );

  it.each(UNPARSABLE_BODIES)(
    '$method $url $payload: an unparsable JSON body answers the api.js 400 envelope',
    async (request) => {
      const expected = envelope('Invalid request', request.declares400);
      const answer = await standalone.inject(toInject(request));
      expect(answer.statusCode, answer.body).toBe(400);
      expect(answer.body).toBe(expected);
      const legacyAnswer = await legacy.inject(toInject(request));
      expect(legacyAnswer.statusCode, legacyAnswer.body).toBe(400);
      expect(legacyAnswer.body).toBe(expected);
    }
  );

  it('leaves valid requests and every other error answer as they were', async () => {
    const publicList = await standalone.inject({ method: 'GET', url: `${DATASETS}/public` });
    expect(publicList.statusCode).toBe(200);
    expect(publicList.body).toBe(
      '{"ok":true,"data":{"nodes":[],"pageInfo":{"totalCount":0,"hasNextPage":false,"hasPreviousPage":false}}}'
    );
    // A valid body reaches the route handler, which answers the bogus kernel
    // database in the route's own envelope.
    const groupedSeries = await standalone.inject({
      method: 'POST',
      url: GROUPED,
      payload: validGroupedSeriesBody,
    });
    expect(groupedSeries.statusCode).toBe(500);
    expect(groupedSeries.body).toBe(
      '{"ok":false,"error":"ProviderError","message":"Native map data is unavailable"}'
    );
    const anonymousWrite = await standalone.inject({ method: 'POST', url: MAPS, payload: {} });
    expect(anonymousWrite.statusCode).toBe(401);
    expect(anonymousWrite.body).toBe(
      '{"ok":false,"error":"AuthenticationRequiredError","message":"Authentication required"}'
    );
    // A framework error that is not a 400 falls through to Fastify's own answer.
    const mediaType = await standalone.inject({
      method: 'POST',
      url: GROUPED,
      payload: '<x/>',
      headers: { 'content-type': 'application/xml' },
    });
    expect(mediaType.statusCode).toBe(415);
    expect(mediaType.body).toBe(
      '{"statusCode":415,"code":"FST_ERR_CTP_INVALID_MEDIA_TYPE","error":"Unsupported Media Type","message":"Unsupported Media Type"}'
    );
  });
});

describe('native map scope: a valid grouped-series request', () => {
  it('answers the same 200 with and without the error handler', async () => {
    const answers: unknown[] = [];
    for (const installErrorHandler of [false, true]) {
      const app = fastifyLib({ logger: false });
      try {
        await registerNativeMapRoutes(app, {
          db: fixedRowsDb<ProdDatabase>([{ code: '1001', matches: '1' }]),
          userDb: fixedRowsDb<UserDatabase>(),
          budget: {
            repo: { yearlyAmounts: async (queries) => ok(queries.map(() => [])) },
            factors: { yearly: async () => ok(null) },
            population: { annualUnions: async () => ok([]) },
          },
          createInsReadSession: () => ({
            getRepo: async () => ok(makeFakeInsNativeRepo()),
            close: async () => ok(undefined),
          }),
          installErrorHandler,
        });
        const answer = await app.inject({
          method: 'POST',
          url: GROUPED,
          payload: validGroupedSeriesBody,
        });
        expect(answer.statusCode, answer.body).toBe(200);
        const body = answer.json<{ data: { manifest: { generated_at: string } } }>();
        // The only per-call field.
        body.data.manifest.generated_at = '<generated_at>';
        answers.push(body);
      } finally {
        await app.close();
      }
    }
    expect(answers[1]).toEqual(answers[0]);
    expect(answers[0]).toMatchObject({ ok: true, data: { payload: { mime: 'text/csv' } } });
  });
});
