/**
 * Probe contract of the standalone (Chronos) entrypoint:
 *  - `/api/v1/live` answers without touching any dependency, so kubelet
 *    startup/liveness probes never restart a process because Postgres,
 *    Meilisearch or the user DB is slow or down;
 *  - `/api/v1/health` always answers 200 with the dependency report;
 *  - `/api/v1/ready` answers 503 while the serving DB is unreachable.
 *
 * The pool points at a closed port, so every dependency check fails fast.
 */

import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { rootCertificates } from 'node:tls';

import { err } from 'neverthrow';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

import { buildRedesignApp } from '@/app/build-redesign-app.js';
import { openTrackedDatabase, RECENT_READ_MS, type PoolCheck } from '@/infra/database/readiness.js';

import type { Kernel } from '@/modules/shared/index.js';
import type { FastifyInstance } from 'fastify';
import type pg from 'pg';

describe('redesign health probes', () => {
  let app: FastifyInstance | undefined;
  let kernel: Kernel | undefined;

  beforeAll(async () => {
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
    });
    app = built.app;
    kernel = built.kernel;
    await app.ready();
  }, 60_000);

  afterAll(async () => {
    await app?.close();
  });

  const inject = async (url: string) => {
    if (app === undefined) throw new Error('app not built');
    return app.inject({ method: 'GET', url });
  };

  it('answers /api/v1/live without acquiring a database connection', async () => {
    if (kernel === undefined) throw new Error('kernel not built');
    const res = await inject('/api/v1/live');
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ status: 'ok' });
    // No dependency was consulted: the pool never tried to open a socket.
    expect(kernel.pool.totalCount).toBe(0);
  });

  it('reports dependencies on /api/v1/health with 200 even when the serving DB is down', async () => {
    const res = await inject('/api/v1/health');
    expect(res.statusCode).toBe(200);
    const body = res.json<{ postgres: { status: string; reason?: string; error?: string } }>();
    expect(body.postgres.status).toBe('error');
    // The public body carries a coded reason, never the driver message (X/F14).
    expect(body.postgres.reason).toMatch(/^(error|timeout)$/u);
    expect(body.postgres.error).toBeUndefined();
  });

  it('gives GraphQL health the status and the reason of /api/v1/health', async () => {
    if (app === undefined) throw new Error('app not built');
    const res = await app.inject({
      method: 'POST',
      url: '/api/v1/graphql',
      payload: {
        query: '{ health { overall postgres { status error } meilisearch { status error } } }',
      },
    });
    const { health } = res.json<{
      data: {
        health: Record<'postgres' | 'meilisearch', { status: string; error: string | null }>;
      };
    }>().data;
    const rest = (await inject('/api/v1/health')).json<{
      postgres: { status: string; reason: string };
    }>();
    expect(rest.postgres).toMatchObject({ status: 'error', reason: 'error' });
    expect(health.postgres).toEqual({ status: 'error', error: rest.postgres.reason });
    expect(health.meilisearch).toEqual({ status: 'disabled', error: null });
  });

  it('gates /api/v1/ready on the serving DB', async () => {
    const res = await inject('/api/v1/ready');
    expect(res.statusCode).toBe(503);
    const body = res.json<{
      ready: boolean;
      postgres: { status: string; reason?: string; error?: string };
    }>();
    expect(body.ready).toBe(false);
    expect(body.postgres.status).toBe('error');
    // The public body carries a coded reason, never the driver message (X/F14).
    expect(body.postgres.reason).toMatch(/^(error|timeout)$/u);
    expect(body.postgres.error).toBeUndefined();
  });
});

const signingSecret = `whsec_${Buffer.from('fixture webhook secret').toString('base64')}`;
const ANSWERED: PoolCheck = { ok: true, reason: 'answered', ms: 1, lastReadMs: 1 };

describe('configured critical dependencies', () => {
  const unreachable = 'postgres://unused:unused@127.0.0.1:1/unused';

  it.each([undefined, 'procurementDatabase', 'queueRedis'] as const)(
    'gates readiness on the databases alone, with %s failing',
    async (failed) => {
      const fixture = await mkdtemp(join(tmpdir(), 'redesign-health-'));
      try {
        const caFile = join(fixture, 'ca.pem');
        await writeFile(caFile, rootCertificates.join('\n'));
        const built = await buildRedesignApp({
          logLevel: 'silent',
          modules: [],
          kernelConfig: {
            loadHiddenNames: () => Promise.resolve([]),
            prodDatabaseUrl: unreachable,
            ...(failed === 'procurementDatabase' && { procurementDatabaseUrl: unreachable }),
            meiliHost: '',
            meiliApiKey: '',
            opensearchUrl: '',
          },
          ...(failed === 'queueRedis' && {
            queueRedis: { url: 'rediss://127.0.0.1:1/0', password: 'unused', caFile },
          }),
        });
        try {
          built.kernel.servingDatabaseReady = async () => ANSWERED;
          let diagnosticCalls = 0;
          built.kernel.health = async () => {
            diagnosticCalls += 1;
            return {
              overall: 'degraded',
              postgres: { status: 'ok' },
              meilisearch: { status: 'error' },
              opensearch: { status: 'disabled' },
              synthetic: { status: 'disabled' },
            };
          };
          const response = await built.app.inject('/api/v1/ready');
          // The queue carries background work: its state is shown, and pages go on without it.
          const ready = failed !== 'procurementDatabase';
          expect(response.statusCode).toBe(ready ? 200 : 503);
          expect(response.json()).toMatchObject({
            ready,
            ...(failed !== undefined && { [failed]: { status: 'unhealthy' } }),
          });
          expect((await built.app.inject('/api/v1/live')).statusCode).toBe(200);
          expect(diagnosticCalls).toBe(0);
          expect(response.headers['cache-control']).toBe('no-store');
          expect((await built.app.inject('/api/v1/health')).statusCode).toBe(200);
        } finally {
          await built.app.close();
        }
      } finally {
        await rm(fixture, { recursive: true, force: true });
      }
    },
    60_000
  );
});

describe('a failed readiness check', () => {
  it('writes one line that says which pool failed and why, and no connection detail', async () => {
    const { app, kernel } = await buildRedesignApp({
      logLevel: 'silent',
      modules: [],
      kernelConfig: {
        loadHiddenNames: () => Promise.resolve([]),
        prodDatabaseUrl: 'postgres://reader:secret@127.0.0.1:1/unused',
        procurementDatabaseUrl: 'postgres://buyer:secret@127.0.0.1:1/unused',
        meiliHost: '',
        meiliApiKey: '',
        opensearchUrl: '',
      },
    });
    app.get('/api/v1/fails', (_request, reply) => reply.code(503).send());
    try {
      const warn = vi.spyOn(app.log, 'warn');
      const error = vi.spyOn(app.log, 'error');
      kernel.servingDatabaseReady = async () => ANSWERED;
      const response = await app.inject('/api/v1/ready');
      expect(response.statusCode).toBe(503);
      expect(response.json()).toMatchObject({
        ready: false,
        postgres: { status: 'ok' },
        procurementDatabase: { status: 'unhealthy' },
      });
      expect(warn.mock.calls).toEqual([
        [
          {
            event: 'ready_failed',
            postgres: ANSWERED,
            procurementDatabase: {
              ok: false,
              reason: 'error',
              ms: expect.any(Number),
              lastReadMs: null,
            },
          },
          'Readiness check failed',
        ],
      ]);
      expect(response.body).not.toMatch(/secret|127\.0\.0\.1|ECONNREFUSED/u);
      expect(error).not.toHaveBeenCalled();
      const line = [{ event: 'transparenta.http.5xx' }, 'HTTP server error'];
      expect((await app.inject('/api/v1/fails')).statusCode).toBe(503);
      expect(error.mock.calls).toEqual([line]);
      kernel.servingDatabaseReady = () => Promise.reject(new Error('unexpected'));
      expect((await app.inject('/api/v1/ready')).statusCode).toBe(500);
      expect(error.mock.calls.filter(([, text]) => text === line[1])).toHaveLength(2);
    } finally {
      await app.close();
    }
  });

  it('comes from the user data alone too, once no read of it succeeded any more', async () => {
    let works = true;
    const answer = () =>
      works ? Promise.resolve({ command: 'SELECT', rows: [] }) : Promise.reject(new Error('gone'));
    const pool = {
      options: {},
      connect: () => Promise.resolve({ query: answer, release: () => undefined }),
      query: answer,
      end: () => Promise.resolve(),
    };
    const { app, kernel } = await buildRedesignApp({
      logLevel: 'silent',
      modules: [],
      kernelConfig: {
        loadHiddenNames: () => Promise.resolve([]),
        prodDatabaseUrl: 'postgres://unused:unused@127.0.0.1:1/unused',
        meiliHost: '',
        meiliApiKey: '',
        opensearchUrl: '',
      },
      authProvider: {
        verifyToken: async () => err({ type: 'InvalidTokenError' as const, message: 'test' }),
      },
      userData: { db: openTrackedDatabase(pool as unknown as pg.Pool), signingSecret },
    });
    const clock = vi.spyOn(performance, 'now');
    try {
      kernel.servingDatabaseReady = async () => ANSWERED;
      works = false;
      // The start has read the user data: that shows for five seconds that they answer.
      expect((await app.inject('/api/v1/ready')).statusCode).toBe(200);
      const later = performance.now() + RECENT_READ_MS;
      clock.mockImplementation(() => later);
      const failed = await app.inject('/api/v1/ready');
      expect(failed.statusCode).toBe(503);
      expect(failed.json()).toMatchObject({
        postgres: { status: 'ok' },
        userDatabase: { status: 'unhealthy' },
      });
      works = true;
      expect((await app.inject('/api/v1/ready')).statusCode).toBe(200);
    } finally {
      clock.mockRestore();
      await app.close();
    }
  });
});
