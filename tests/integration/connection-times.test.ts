/**
 * How long the server keeps an unused connection. The proxies in front keep theirs for an hour and
 * must close first: a request sent while the server closes the connection is lost (503).
 */
import http from 'node:http';

import { expect, it } from 'vitest';

import { buildRedesignApp } from '@/app/build-redesign-app.js';

const PROXY_KEEPS_MS = 3_600_000;

const build = async () => {
  const { app } = await buildRedesignApp({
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
  return app;
};

it('keeps an unused connection for longer than the proxies in front', async () => {
  const app = await build();
  await app.ready();
  expect(app.server.keepAliveTimeout).toBeGreaterThan(PROXY_KEEPS_MS);
  await app.close();
});

it('does not wait for a connection whose last request ends during the shutdown', async () => {
  const app = await build();
  let started: () => void = () => undefined;
  const running = new Promise<void>((resolve) => (started = resolve));
  let finish: () => void = () => undefined;
  const finished = new Promise<void>((resolve) => (finish = resolve));
  app.get('/slow', async () => {
    started();
    await finished;
    return 'answered';
  });
  const address = await app.listen({ port: 0, host: '127.0.0.1' });
  const agent = new http.Agent({ keepAlive: true });
  const answer = new Promise<number | undefined>((resolve, reject) => {
    http
      .get(`${address}/slow`, { agent }, (response) => {
        response.resume();
        response.on('end', () => {
          resolve(response.statusCode);
        });
      })
      .on('error', reject);
  });
  await running;
  const closed = app.close().then(() => 'closed');
  await new Promise((resolve) => setTimeout(resolve, 50));
  finish();
  expect(await answer).toBe(200);
  const waited = new Promise((resolve) => setTimeout(resolve, 5_000, 'still open'));
  try {
    expect(await Promise.race([closed, waited])).toBe('closed');
  } finally {
    agent.destroy();
    await closed;
  }
});
