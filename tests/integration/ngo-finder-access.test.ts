/** Who may use the NGO finder, over the composed app; only the sign-in service's answer is a fake. */
import { afterEach, describe, expect, it, vi } from 'vitest';

import { createTestAuthProvider } from '@/modules/auth/index.js';

import { buildAllSourcesApp } from '../fixtures/all-sources-app.js';

import type { FastifyInstance } from 'fastify';

const { tokens, userIds } = createTestAuthProvider();
const ON = { NGO_FINDER_ENABLED: 'true', CLERK_SECRET_KEY: 'sk_test_none' };

/** The sign-in service: user1 has the permission, user2 has others. */
const signInService: typeof fetch = (input) => {
  const id = new Request(input).url.split('/').at(-1) ?? '';
  const permissions = id === userIds.user1 ? ['ngos:advanced'] : ['NGOS:ADVANCED', 'ngos'];
  return Promise.resolve(Response.json({ id, private_metadata: { permissions } }));
};

const apps: FastifyInstance[] = [];
/** Without the paging guard by default: it marks every signed-in answer private by itself. */
const build = async (
  settings: Readonly<Record<string, string | undefined>>,
  service: typeof fetch = signInService,
  pagingGuard = false
): Promise<FastifyInstance> => {
  vi.stubGlobal('fetch', service);
  const app = await buildAllSourcesApp(pagingGuard, undefined, settings);
  apps.push(app);
  return app;
};
afterEach(async () => {
  vi.unstubAllGlobals();
  await Promise.all(apps.splice(0).map((app) => app.close()));
});

const ask = async (app: FastifyInstance, token?: string) => {
  const response = await app.inject({
    method: 'POST',
    url: '/api/v1/graphql',
    headers: token === undefined ? {} : { authorization: `Bearer ${token}` },
    payload: { query: '{ ngoFinderAccess }' },
  });
  return { body: response.json<unknown>(), cache: response.headers['cache-control'] };
};
const answer = (value: boolean) => ({
  body: { data: { ngoFinderAccess: value } },
  cache: 'private, no-store',
});

describe('ngoFinderAccess', () => {
  it('is true only for a signed-in user with the permission', async () => {
    const app = await build(ON);
    expect(await ask(app, tokens.user1)).toEqual(answer(true));
    expect(await ask(app, tokens.user2)).toEqual(answer(false));
    expect(await ask(app, tokens.expired)).toEqual(answer(false));
    expect(await ask(app)).toEqual(answer(false));
  });

  it('is false, without an error, when the sign-in service fails', async () => {
    const app = await build(ON, () => Promise.reject(new Error('no route')));
    expect(await ask(app, tokens.user1)).toEqual(answer(false));
  });

  it("is false unless the setting is exactly 'true' and the service's key is there", async () => {
    for (const settings of [
      { ...ON, NGO_FINDER_ENABLED: undefined },
      { ...ON, NGO_FINDER_ENABLED: '1' },
      { ...ON, CLERK_SECRET_KEY: undefined },
    ]) {
      expect(await ask(await build(settings), tokens.user1)).toEqual(answer(false));
    }
  });
});

describe('ngoFinder', () => {
  it('gives everybody without the permission the same refusal, on a later page too', async () => {
    const query = `query ($after: String) { ngoFinder(first: 500, after: $after) { totalCount } }`;
    const refusal = async (app: FastifyInstance, token?: string, after: string | null = null) => {
      const response = await app.inject({
        method: 'POST',
        url: '/api/v1/graphql',
        headers: token === undefined ? {} : { authorization: `Bearer ${token}` },
        payload: { query, variables: { after } },
      });
      const { data, errors } = response.json<{
        data: unknown;
        errors: Record<string, unknown>[];
      }>();
      return {
        status: response.statusCode,
        cache: response.headers['cache-control'],
        data,
        errors: errors.map(({ message, extensions }) => ({ message, extensions })),
      };
    };
    const expected = {
      status: 200,
      cache: 'private, no-store',
      data: null,
      errors: [{ message: 'Requires a permission.', extensions: { code: 'FORBIDDEN' } }],
    };
    const on = await build(ON, signInService, true);
    const failing = await build(ON, () => Promise.reject(new Error('no route')), true);
    const off = await build({ ...ON, NGO_FINDER_ENABLED: undefined }, signInService, true);
    for (const after of [null, 'any'])
      for (const answer of [
        await refusal(on, undefined, after),
        await refusal(on, tokens.expired, after),
        await refusal(on, tokens.user2, after),
        await refusal(failing, tokens.user1, after),
        await refusal(off, tokens.user1, after),
      ])
        expect(answer).toEqual(expected);
    // The permission gets past the refusal: this page size is then what is wrong.
    expect((await refusal(on, tokens.user1)).errors).toEqual([
      expect.objectContaining({ message: 'first must be an integer from 1 to 100' }),
    ]);
  });

  it('is asked by POST only, so that no filter stands in an address', async () => {
    const app = await build(ON);
    const get = async (token: string) => {
      const response = await app.inject({
        url: '/api/v1/graphql',
        query: { query: '{ ngoFinder { totalCount } }' },
        headers: { authorization: `Bearer ${token}` },
      });
      const { data, errors } = response.json<{ data: unknown; errors: { message: string }[] }>();
      return { data, messages: errors.map(({ message }) => message) };
    };
    expect(await get(tokens.user1)).toEqual({ data: null, messages: ['Use POST.'] });
    expect(await get(tokens.user2)).toEqual({ data: null, messages: ['Requires a permission.'] });
  });
});
