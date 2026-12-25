import { createHash } from 'node:crypto';

import {
  auth,
  extractWWWAuthenticateParams,
  type OAuthClientProvider,
  // eslint-disable-next-line import-x/no-unresolved -- SDK wildcard export
} from '@modelcontextprotocol/sdk/client/auth.js';
import { exportSPKI, generateKeyPair, SignJWT } from 'jose';
import { afterEach, describe, expect, it } from 'vitest';
import { z } from 'zod';

import { buildRedesignApp } from '@/app/build-redesign-app.js';
import { makeMcpOAuth } from '@/app/mcp-oauth.js';
import { makeConfiguredJWTProvider } from '@/modules/auth/index.js';

import type { FastifyInstance } from 'fastify';

const path = '/api/v1/mcp';
const metadata = '/.well-known/oauth-protected-resource' + path;
const resource = 'https://api.example.test' + path;
const issuer = 'https://test.clerk.accounts.dev';
const client = 'https://app.example.test';
const name = 'check_mcp_connection';
const scope = 'profile';
const publicName = 'list_procurement_da_purchases';
const { privateKey, publicKey } = await generateKeyPair('RS256');
const config = { issuer, jwtKey: await exportSPKI(publicKey), authorizedParties: [client] };
const token = (claims: Record<string, unknown> = {}, typ = 'at+jwt', key = privateKey) =>
  new SignJWT({
    iss: issuer,
    sub: 'user_demo',
    client_id: 'test-client',
    azp: client,
    scope,
    aud: resource,
    exp: Math.floor(Date.now() / 1000) + 3600,
    ...claims,
  })
    .setProtectedHeader({ alg: 'RS256', typ })
    .sign(key);

const apps: FastifyInstance[] = [];
afterEach(async () => {
  await Promise.all(apps.splice(0).map((app) => app.close()));
});

async function harness(enabled = true, paging = false) {
  const { app, kernel } = await buildRedesignApp({
    kernelConfig: {
      loadHiddenNames: () => Promise.resolve([]),
      prodDatabaseUrl: 'postgres://unused:unused@127.0.0.1:1/unused',
      meiliHost: '',
      meiliApiKey: '',
      opensearchUrl: '',
    },
    logLevel: 'silent',
    modules: [],
    clientBaseUrl: client,
    authProvider: await makeConfiguredJWTProvider(config),
    pagingAuthEnforced: paging,
    ...(enabled && { mcpOAuth: await makeMcpOAuth(resource, config) }),
    mcpTools: [
      {
        name: publicName,
        description: 'Public fixture',
        inputShape: { page: z.number() },
        handler: async () => ({ ok: true, kind: 'list', items: [0] }),
      },
    ],
  });
  apps.push(app);
  const post = (method: string, params: Record<string, unknown>, access?: string) =>
    app.inject({
      method: 'POST',
      url: path,
      headers: access === undefined ? {} : { authorization: 'Bearer ' + access },
      payload: { jsonrpc: '2.0', id: 1, method, params },
    });
  const run = (tool: string, access?: string, args: Record<string, unknown> = {}) =>
    post('tools/call', { name: tool, arguments: args }, access);
  return { app, kernel, run, list: () => post('tools/list', {}) };
}

describe('Optional MCP account connection', { timeout: 60_000 }, () => {
  it('only extends the HTTP catalog when enabled and pins metadata to configuration', async () => {
    const off = await harness(false);
    const on = await harness();
    expect((await off.app.inject(metadata)).statusCode).toBe(404);
    const doc = await on.app.inject({
      url: metadata,
      headers: { host: 'other.invalid', 'x-forwarded-host': 'other.invalid' },
    });
    expect(doc.statusCode).toBe(200);
    expect(doc.json()).toEqual({
      resource,
      authorization_servers: [issuer],
      scopes_supported: [scope],
      bearer_methods_supported: ['header'],
    });
    const list = async (h: typeof on) =>
      (await h.list()).json<{ result: { tools: { name: string }[] } }>().result.tools;
    const tools = await list(on);
    expect(tools.filter((t) => t.name !== name)).toEqual(await list(off));
    expect(tools.filter((t) => t.name === name)).toMatchObject([
      { _meta: { securitySchemes: [{ type: 'oauth2', scopes: [scope] }] } },
    ]);
    expect(on.kernel.mcpTools.some((t) => t.name === name)).toBe(false);
    const bad = await on.run(name, undefined, { token: 'ignored' });
    expect(bad.json().result.isError).toBe(true);
    expect(bad.headers['www-authenticate']).toBeUndefined();
  });

  it('rejects unusable credentials only for the connection check', async () => {
    const h = await harness();
    for (const invalid of [
      'opaque',
      await token({ iss: 'https://other.invalid' }),
      await token({ aud: resource + '/other' }),
      await token({ aud: undefined }),
      await token({ exp: 1 }),
      await token({ exp: undefined }),
      await token({ sub: '' }),
      await token({ client_id: undefined }),
      await token({}, 'JWT'),
      await token({}, 'at+jwt', (await generateKeyPair('RS256')).privateKey),
    ]) {
      const r = await h.run(name, invalid);
      expect(r.statusCode).toBe(401);
      expect(r.headers['www-authenticate']).toContain('invalid_token');
      expect(r.json().result._meta['mcp/www_authenticate']).toEqual([
        r.headers['www-authenticate'],
      ]);
      expect(r.body).not.toContain(invalid);
      expect(r.headers['cache-control']).toContain('no-store');
    }
    const arrayScope = await h.run(name, await token({ scope: undefined, scp: ['profile'] }));
    expect(arrayScope.json().result.structuredContent.connected).toBe(true);
    const prefixed = await h.run(name, await token({}, 'application/at+jwt'));
    expect(prefixed.json().result.structuredContent.connected).toBe(true);
    for (const claims of [
      { scp: ['email'] },
      { scope: undefined },
      { scp: 'profile' },
      { scp: ['profile'], scope: 'email' },
      { scp: ['profile', 0] },
    ]) {
      expect((await h.run(name, await token(claims))).statusCode).toBe(403);
    }
    const narrow = await h.run(name, await token({ scope: 'profile:write' }));
    expect(narrow.statusCode).toBe(403);
    expect(narrow.headers['www-authenticate']).toContain('insufficient_scope');
    const [yes, no] = await Promise.all([
      h.run(name, await token({ scope: 'offline_access profile' })),
      h.run(name),
    ]);
    expect(yes.json().result.structuredContent).toEqual({ connected: true });
    expect(yes.body).not.toMatch(/user_demo|test-client/);
    expect(yes.headers['cache-control']).toContain('no-store');
    expect(no.statusCode).toBe(401);
  });

  it('keeps browser authentication and OAuth separate even with the same issuer, key and azp', async () => {
    const h = await harness(true, true);
    const browser = await token({ aud: undefined, client_id: undefined, scope: undefined }, 'JWT');
    for (const access of [
      undefined,
      'invalid',
      await token(),
      await token({}, 'application/at+jwt'),
      browser,
    ]) {
      const first = await h.run(publicName, access, { page: 1 });
      expect(first.json().result.structuredContent.items).toEqual([0]);
      const next = await h.run(publicName, access, { page: 2 });
      const session = await h.app.inject({
        url: '/api/v1/auth/session',
        headers: access === undefined ? {} : { authorization: 'Bearer ' + access },
      });
      expect(session.statusCode).toBe(access === browser ? 204 : 401);
      if (access === browser) expect(next.json().result.structuredContent.items).toEqual([0]);
      else expect(next.json().result.structuredContent.errorCode).toBe('AUTH_REQUIRED');
      expect(next.headers['www-authenticate']).toBeUndefined();
    }
    expect((await h.run(name, browser)).statusCode).toBe(401);
    expect((await h.run(name, await token())).json().result.structuredContent.connected).toBe(true);
  });
});

it('MCP SDK discovers the resource, uses PKCE and retries with the acquired bearer', async () => {
  const h = await harness();
  const first = await h.run(name);
  const challenge = extractWWWAuthenticateParams(
    new Response(first.body, {
      status: first.statusCode,
      headers: { 'www-authenticate': String(first.headers['www-authenticate']) },
    })
  );
  expect(challenge.resourceMetadataUrl?.pathname).toBe(
    '/.well-known/oauth-protected-resource/api/v1/mcp'
  );
  const redirectUrl = 'https://client.invalid/callback';
  let verifier = '',
    challengeHash = '',
    access = '';
  const provider: OAuthClientProvider = {
    redirectUrl,
    clientMetadata: { redirect_uris: [redirectUrl], token_endpoint_auth_method: 'none' },
    clientInformation: () => ({ client_id: 'test-client', issuer }),
    tokens: () => undefined,
    saveTokens: (tokens) => {
      access = tokens.access_token;
    },
    saveCodeVerifier: (v) => {
      verifier = v;
    },
    codeVerifier: () => verifier,
    redirectToAuthorization: (url) => {
      expect(url.origin).toBe(issuer);
      expect(url.searchParams.get('redirect_uri')).toBe(redirectUrl);
      expect(url.searchParams.get('resource')).toBe(resource);
      expect(url.searchParams.get('scope')).toBe(scope);
      expect(url.searchParams.get('code_challenge_method')).toBe('S256');
      challengeHash = url.searchParams.get('code_challenge') ?? '';
    },
  };
  // No network. A fixed synthetic approval replaces browser consent and a real Clerk issuer.
  const fetchFn = async (url: string | URL, init?: RequestInit) => {
    const u = new URL(url);
    if (u.href === challenge.resourceMetadataUrl?.href) {
      const reply = await h.app.inject({ method: 'GET', url: u.pathname });
      return Response.json(reply.json(), { status: reply.statusCode });
    }
    if (u.href === issuer + '/.well-known/oauth-authorization-server')
      return Response.json({
        issuer,
        authorization_endpoint: issuer + '/authorize',
        token_endpoint: issuer + '/token',
        response_types_supported: ['code'],
        code_challenge_methods_supported: ['S256'],
        grant_types_supported: ['authorization_code'],
        token_endpoint_auth_methods_supported: ['none'],
      });
    if (u.href === issuer + '/token') {
      const data = new URLSearchParams(
        typeof init?.body === 'string' || init?.body instanceof URLSearchParams ? init.body : ''
      );
      expect(data.get('client_id')).toBe('test-client');
      expect(data.get('resource')).toBe(resource);
      expect(data.get('code')).toBe('synthetic-consent');
      expect(data.get('redirect_uri')).toBe(redirectUrl);
      expect(
        createHash('sha256')
          .update(data.get('code_verifier') ?? '')
          .digest('base64url')
      ).toBe(challengeHash);
      return Response.json({ access_token: await token(), token_type: 'Bearer', expires_in: 3600 });
    }
    throw new Error('Unexpected discovery URL: ' + u.origin + u.pathname);
  };
  const opts = { serverUrl: resource, fetchFn, ...challenge };
  expect(await auth(provider, opts)).toBe('REDIRECT');
  expect(challengeHash).toHaveLength(43);
  expect(await auth(provider, { ...opts, authorizationCode: 'synthetic-consent' })).toBe(
    'AUTHORIZED'
  );
  expect((await h.run(name, access)).json().result.structuredContent.connected).toBe(true);
});
