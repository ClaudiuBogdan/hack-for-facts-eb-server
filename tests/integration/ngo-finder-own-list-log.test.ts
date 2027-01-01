/** What the composed app writes to its log for questions that carry the user's own list. */
import { symbols } from 'pino';
import { afterEach, expect, it, vi } from 'vitest';

import { createTestAuthProvider } from '@/modules/auth/index.js';

import { buildAllSourcesApp } from '../fixtures/all-sources-app.js';

import type { FastifyInstance } from 'fastify';

const { tokens, userIds } = createTestAuthProvider();
const CODE = '7604305218';
const LABEL = 'eticheta-de-proba';
let app: FastifyInstance | undefined;
afterEach(async () => {
  vi.unstubAllGlobals();
  await app?.close();
});

it('keeps codes and labels out of the log and out of its errors', async () => {
  vi.stubGlobal('fetch', () =>
    Promise.resolve(
      Response.json({ id: userIds.user1, private_metadata: { permissions: ['ngos:advanced'] } })
    )
  );
  const lines: string[] = [];
  app = await buildAllSourcesApp(
    true,
    ({ log }) => {
      Object.assign(log, {
        [symbols.streamSym]: { write: (text: string) => lines.push(text) },
      });
      log.level = 'trace';
    },
    { NGO_FINDER_ENABLED: 'true', CLERK_SECRET_KEY: 'sk_test_none' }
  );
  const send = async (url: string, payload: unknown) =>
    (
      await app?.inject({
        method: 'POST',
        url,
        headers: { authorization: `Bearer ${tokens.user1}`, 'content-type': 'application/json' },
        payload: typeof payload === 'string' ? payload : JSON.stringify(payload),
      })
    )?.body ?? '';
  const graphql = (query: string, variables: unknown) =>
    send('/api/v1/graphql', { query, variables });
  const list = 'query($l: [[String!]!]) { ngoFinder(ownList: $l) { totalCount } }';
  const check = 'query($c: [String!]!) { ngoFinderListCheck(codes: $c) { matched } }';
  const file = { ownList: [[CODE]], ownListLabels: [LABEL] };
  // There is no database here: the first three fail while they read. The others are refused.
  const answers = [
    await graphql(list, { l: [[CODE]] }),
    await graphql(check, { c: [CODE] }),
    await send('/api/v1/ngos/finder/export', file),
    await graphql(list, { l: [[`${CODE}x`]] }),
    await graphql(check, { c: [`${CODE}x`] }),
    await send('/api/v1/ngos/finder/export', { ...file, ownListLabels: [LABEL, LABEL] }),
    await send('/api/v1/ngos/finder/export', `{"ownList": [["${CODE}"]`),
  ];
  expect(answers.slice(0, 3).every((body) => body.includes('NGO finder read failed'))).toBe(true);
  expect(answers.join()).not.toMatch(new RegExp(`${CODE}|${LABEL}`, 'u'));
  expect(lines.length).toBeGreaterThan(0);
  expect(lines.join()).not.toMatch(new RegExp(`${CODE}|${LABEL}`, 'u'));
});
