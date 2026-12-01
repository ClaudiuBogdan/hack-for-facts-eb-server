import fastifyLib, { type FastifyInstance } from 'fastify';
import { exportSPKI, generateKeyPair, SignJWT } from 'jose';
import { afterEach, beforeAll, describe, expect, it } from 'vitest';

import { registerAuthDocumentRoute } from '@/app/auth-document-route.js';
import {
  clerkCookieScope,
  makeConfiguredJWTProvider,
  registerSessionCookieCache,
} from '@/modules/auth/index.js';
import { httpSessionExtractor } from '@/modules/auth/shell/extractors/http-extractor.js';

const ISSUER = 'https://test.clerk.accounts.dev';
const APP = 'https://app.example.test';
const KEY = 'pk_test_' + Buffer.from('test.clerk.accounts.dev$').toString('base64');
const STATE = '67916eb6-d7a6-42f3-b548-7124ad5b4b1f';
const RELAY_KEY = 'local_fixture_relay_key_0000000000000000000000';
const NOW = Math.floor(Date.now() / 1000);

let publicKey: string;
let sign: (
  userId?: string,
  issuer?: string,
  expiration?: number,
  issuedAt?: number
) => Promise<string>;
let provider: Awaited<ReturnType<typeof makeConfiguredJWTProvider>>;
const apps: FastifyInstance[] = [];

beforeAll(async () => {
  const keys = await generateKeyPair('RS256');
  publicKey = await exportSPKI(keys.publicKey);
  sign = (userId = 'user_clerk', issuer = ISSUER, expiration = NOW + 240, issuedAt = NOW - 10) =>
    new SignJWT({ azp: APP, sid: `session_${userId}` })
      .setProtectedHeader({ alg: 'RS256', kid: 'fixture' })
      .setIssuer(issuer)
      .setSubject(userId)
      .setIssuedAt(issuedAt)
      .setNotBefore(issuedAt)
      .setExpirationTime(expiration)
      .sign(keys.privateKey);
  provider = await makeConfiguredJWTProvider({
    jwtKey: publicKey,
    issuer: ISSUER,
    authorizedParties: [APP],
  });
});

afterEach(async () => {
  await Promise.all(apps.splice(0).map((app) => app.close()));
});

describe('Clerk document bridge', () => {
  it('uses the pinned SDK to send an expired session to Clerk with only the fixed auth callback', async () => {
    const app = fastifyLib();
    apps.push(app);
    registerAuthDocumentRoute(
      app,
      {
        issuer: ISSUER,
        jwtKey: publicKey,
        publishableKey: KEY,
        secretKey: 'sk_test_local_fixture',
        relayKey: RELAY_KEY,
        authorizedParties: [APP],
      },
      provider,
      () => true
    );

    const expired = await sign('user_clerk', ISSUER, NOW - 20, NOW - 60);
    const response = await app.inject({
      method: 'POST',
      url: '/api/v1/auth/document-session',
      headers: {
        'x-auth-document-key': RELAY_KEY,
        cookie: `__session=${expired}; __client_uat=${String(NOW - 60)}`,
      },
      payload: { origin: APP, query: `state=${STATE}` },
    });
    expect(response.statusCode).toBe(307);
    expect(response.headers['cache-control']).toBe('private, no-store');
    const location = new URL(String(response.headers.location));
    expect(location.origin).toBe(ISSUER);
    expect(location.pathname).toBe('/v1/client/handshake');
    expect(location.searchParams.get('redirect_url')).toBe(
      `${APP}/auth/session-callback?state=${STATE}`
    );
    expect(response.body).toBe('');
  });

  it('rejects unknown origins and does not let the caller choose a return destination', async () => {
    const app = fastifyLib();
    apps.push(app);
    registerAuthDocumentRoute(
      app,
      {
        issuer: ISSUER,
        jwtKey: publicKey,
        publishableKey: KEY,
        secretKey: 'sk_test_local_fixture',
        relayKey: RELAY_KEY,
        authorizedParties: [APP],
      },
      provider,
      () => true
    );
    const direct = await app.inject({
      method: 'POST',
      url: '/api/v1/auth/document-session',
      payload: { origin: APP, query: `state=${STATE}` },
    });
    expect(direct.statusCode).toBe(404);
    for (const payload of [
      { origin: 'https://unknown.example.test', query: `state=${STATE}` },
      { origin: APP, query: `state=${STATE}&redirect_url=https://unknown.example.test` },
    ]) {
      const response = await app.inject({
        method: 'POST',
        url: '/api/v1/auth/document-session',
        headers: { 'x-auth-document-key': RELAY_KEY },
        payload,
      });
      expect(response.statusCode).toBe(400);
      expect(response.headers.location).toBeUndefined();
    }
  });
});

describe('Clerk cookies across instances', () => {
  it('selects by issuer and the actual instance suffix while retaining bearer precedence', async () => {
    const app = fastifyLib();
    apps.push(app);
    const scope = clerkCookieScope(ISSUER, KEY);
    registerSessionCookieCache(app, scope);
    app.get('/inspect', async (request) => {
      const selected = httpSessionExtractor.extractToken(request);
      if (selected === null) return { user: null };
      const verified = await provider.verifyToken(selected);
      return { user: verified.isOk() ? verified.value.userId : null };
    });
    const good = await sign();
    const foreign = await sign('user_other', 'https://other.clerk.accounts.dev');
    const suffix = scope.suffix ?? '';
    const scoped = `__session_${suffix}=${good}`;
    const ask = (cookie: string, authorization?: string) =>
      app.inject({
        method: 'GET',
        url: '/inspect',
        headers: { cookie, ...(authorization === undefined ? {} : { authorization }) },
      });

    expect((await ask(`__session=${foreign}; ${scoped}; __client_uat=0`)).json()).toEqual({
      user: 'user_clerk',
    });
    expect((await ask(`__session=${good}; __client_uat=0`)).json()).toEqual({ user: null });
    expect(
      (
        await ask(`__session=${good}; __client_uat=0; __client_uat_${suffix}=${String(NOW - 20)}`)
      ).json()
    ).toEqual({ user: 'user_clerk' });
    expect((await ask(`__session=${foreign}`)).json()).toEqual({ user: null });
    expect((await ask(`${scoped}; __client_uat_${suffix}=0`)).json()).toEqual({ user: null });
    expect((await ask(`${scoped}; __client_uat_${suffix}=${String(NOW)}`)).json()).toEqual({
      user: null,
    });
    expect((await ask(`${scoped}; ${scoped}`)).json()).toEqual({ user: null });
    expect((await ask(scoped, 'Bearer unknown')).json()).toEqual({ user: null });
    expect((await ask(scoped)).headers['cache-control']).toBe('private, no-store');
  });
});
