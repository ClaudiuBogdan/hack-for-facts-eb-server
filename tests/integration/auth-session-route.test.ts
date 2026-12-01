/**
 * `GET /api/v1/auth/session` (owner, 1 Dec 2026): 204 for a valid session, 401 `AUTH_REQUIRED`
 * otherwise; always private, no-store; no identity in any answer.
 */
import fastifyLib, { type FastifyInstance } from 'fastify';
import { afterEach, describe, expect, it } from 'vitest';

import { AUTH_SESSION_PATH, registerAuthSessionRoute } from '@/app/auth-session-route.js';
import { makePagingRegistry, registerPagingGuard } from '@/app/paging-guard.js';
import { createTestAuthProvider } from '@/modules/auth/index.js';

const { provider, tokens, userIds } = createTestAuthProvider();

const apps: FastifyInstance[] = [];
afterEach(async () => {
  await Promise.all(apps.splice(0).map((app) => app.close()));
});

const buildApp = async (): Promise<FastifyInstance> => {
  const app = fastifyLib({ logger: false });
  apps.push(app);
  registerAuthSessionRoute(app, provider);
  await app.ready();
  return app;
};

const ask = async (app: FastifyInstance, authorization?: string) =>
  app.inject({
    method: 'GET',
    url: AUTH_SESSION_PATH,
    headers: authorization === undefined ? {} : { authorization },
  });

describe('GET /api/v1/auth/session', () => {
  it('answers 204 with no body for a valid session', async () => {
    const app = await buildApp();
    const res = await ask(app, `Bearer ${tokens.user1}`);
    expect(res.statusCode).toBe(204);
    expect(res.body).toBe('');
    expect(res.headers['cache-control']).toBe('private, no-store');
    expect(res.body).not.toContain(userIds.user1);
  });

  it('accepts a same-origin session cookie and gives explicit authorization precedence', async () => {
    const app = await buildApp();
    const cookie = `theme=dark; __session=${tokens.user1}`;
    const askWith = (headers: Record<string, string>) =>
      app.inject({ method: 'GET', url: AUTH_SESSION_PATH, headers });
    expect((await askWith({ cookie, 'sec-fetch-site': 'same-origin' })).statusCode).toBe(204);
    expect((await askWith({ cookie, 'sec-fetch-site': 'same-site' })).statusCode).toBe(401);
    expect((await askWith({ cookie, origin: 'https://other.example.com' })).statusCode).toBe(401);
    expect((await askWith({ cookie, authorization: 'Bearer invalid' })).statusCode).toBe(401);
    expect((await askWith({ cookie: `__session=${tokens.expired}` })).statusCode).toBe(401);
    expect((await askWith({ cookie: `${cookie}; __session=${tokens.user1}` })).statusCode).toBe(
      401
    );
    expect((await askWith({ cookie, authorization: `Bearer ${tokens.user2}` })).statusCode).toBe(
      204
    );
  });

  it('answers 401 AUTH_REQUIRED for a missing, malformed, forged or expired token', async () => {
    const app = await buildApp();
    for (const authorization of [
      undefined,
      'Basic abc',
      'Bearer',
      'Bearer forged',
      `Bearer ${tokens.expired}`,
    ]) {
      const res = await ask(app, authorization);
      expect(res.statusCode, String(authorization)).toBe(401);
      expect(res.json()).toEqual({ ok: false, error: 'AUTH_REQUIRED' });
      expect(res.headers['cache-control']).toBe('private, no-store');
    }
  });

  it('answers 401 when the verifier itself fails', async () => {
    const app = fastifyLib({ logger: false });
    apps.push(app);
    registerAuthSessionRoute(app, {
      verifyToken: () => Promise.reject(new Error('verifier down')),
    });
    await app.ready();
    const res = await ask(app, `Bearer ${tokens.user1}`);
    expect(res.statusCode).toBe(401);
  });
});

describe('GET /api/v1/auth/session with the paging guard on', () => {
  const countingProvider = (failAfter: number) => {
    let calls = 0;
    return {
      calls: () => calls,
      provider: {
        verifyToken: (token: string) => {
          calls += 1;
          return calls > failAfter
            ? Promise.reject(new Error('verifier down'))
            : provider.verifyToken(token);
        },
      },
    };
  };

  const buildGuarded = async (verifier: typeof provider): Promise<FastifyInstance> => {
    const app = fastifyLib({ logger: false });
    apps.push(app);
    registerPagingGuard(app, { registry: makePagingRegistry([]), authProvider: verifier });
    registerAuthSessionRoute(app, verifier);
    await app.ready();
    return app;
  };

  it("verifies once and answers with the guard's verdict", async () => {
    // The verifier fails from its second call: the session check must not call it again.
    const counting = countingProvider(1);
    const app = await buildGuarded(counting.provider);
    const res = await ask(app, `Bearer ${tokens.user1}`);
    expect(res.statusCode).toBe(204);
    expect(counting.calls()).toBe(1);
    expect(res.headers['cache-control']).toBe('private, no-store');
  });

  it('answers HEAD and every bad header like GET, with no body on HEAD', async () => {
    const app = await buildGuarded(provider);
    for (const authorization of ['Bearer ', `bearer ${tokens.user1}`, `Bearer ${tokens.expired}`]) {
      const get = await ask(app, authorization);
      expect(get.statusCode, authorization).toBe(401);
      expect(get.json()).toEqual({ ok: false, error: 'AUTH_REQUIRED' });
      const head = await app.inject({
        method: 'HEAD',
        url: AUTH_SESSION_PATH,
        headers: { authorization },
      });
      expect(head.statusCode, authorization).toBe(401);
      expect(head.body).toBe('');
      expect(head.headers['cache-control']).toBe('private, no-store');
    }
    const head = await app.inject({
      method: 'HEAD',
      url: AUTH_SESSION_PATH,
      headers: { authorization: `Bearer ${tokens.user1}` },
    });
    expect(head.statusCode).toBe(204);
  });
});
