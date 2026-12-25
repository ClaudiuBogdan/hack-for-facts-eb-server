/**
 * PROC-VDWQ on MCP: a tool result can carry a direct-acquisition supplier name
 * (a registry or masked name), so every reply of the kernel's MCP route is
 * `Cache-Control: no-store`, whatever the method or outcome.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { buildRedesignApp } from '@/app/build-redesign-app.js';

import type { FastifyInstance } from 'fastify';

const post = (app: FastifyInstance, payload: unknown) =>
  app.inject({
    method: 'POST',
    url: '/api/v1/mcp',
    headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
    payload: JSON.stringify(payload),
  });

describe('MCP replies are never cacheable', () => {
  let app: FastifyInstance;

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
    await app.ready();
  });

  afterAll(async () => {
    await app.close();
  });

  it('marks a result, a JSON-RPC error and a notification no-store', async () => {
    const listed = await post(app, { jsonrpc: '2.0', id: 1, method: 'tools/list' });
    expect(listed.statusCode).toBe(200);
    expect(listed.headers['cache-control']).toBe('no-store');

    const unknown = await post(app, {
      jsonrpc: '2.0',
      id: 2,
      method: 'tools/call',
      params: { name: 'no_such_tool', arguments: {} },
    });
    expect(unknown.headers['cache-control']).toBe('no-store');

    const notification = await post(app, { jsonrpc: '2.0', method: 'notifications/initialized' });
    expect(notification.statusCode).toBe(202);
    expect(notification.headers['cache-control']).toBe('no-store');

    // A valid JSON body that is not a JSON-RPC request: a top-level JSON-RPC error.
    const invalid = await post(app, { not: 'json-rpc' });
    expect(invalid.statusCode).toBe(400);
    expect(invalid.json()).toMatchObject({ jsonrpc: '2.0', error: { code: -32600 } });
    expect(invalid.headers['cache-control']).toBe('no-store');
  });

  it('takes a message up to its two limits and refuses a larger one with a JSON-RPC error', async () => {
    const LIMIT = 128 * 1024;
    const ofSize = (bytes: number): string => {
      const call = (text: string): string =>
        JSON.stringify({ jsonrpc: '2.0', id: 3, method: 'tools/list', params: { text } });
      return call('x'.repeat(bytes - call('').length));
    };
    const send = (payload: string) =>
      app.inject({
        method: 'POST',
        url: '/api/v1/mcp',
        headers: {
          'content-type': 'application/json',
          accept: 'application/json, text/event-stream',
        },
        payload,
      });
    expect((await send(ofSize(LIMIT))).statusCode).toBe(200);
    const larger = await send(ofSize(LIMIT + 1));
    expect(larger.statusCode).toBe(413);
    expect(larger.json()).toEqual({
      jsonrpc: '2.0',
      id: null,
      error: { code: -32_600, message: 'Request body too large' },
    });
    expect(larger.headers['cache-control']).toBe('no-store');

    // Too many list elements: refused with the id of the message, or as a bad request without one.
    const codes = Array.from({ length: 1001 }, () => '1');
    const listed = { jsonrpc: '2.0', id: 4, method: 'initialize', params: { codes } };
    const answered = await send(JSON.stringify(listed));
    expect(answered.statusCode).toBe(200);
    expect(answered.json()).toMatchObject({ id: 4, error: { code: -32_600 } });
    const unanswerable = await send(JSON.stringify({ ...listed, id: undefined }));
    expect(unanswerable.statusCode).toBe(400);
    expect(unanswerable.json()).toMatchObject({ id: null, error: { code: -32_600 } });
  });

  it('marks replies sent before the handler runs no-store: a body Fastify cannot parse', async () => {
    const malformed = await app.inject({
      method: 'POST',
      url: '/api/v1/mcp',
      headers: { 'content-type': 'application/json' },
      payload: '{"jsonrpc":',
    });
    expect(malformed.statusCode).toBe(400);
    expect(malformed.json()).toMatchObject({ jsonrpc: '2.0', error: { code: -32700 } });
    expect(malformed.headers['cache-control']).toBe('no-store');
    const unsupported = await app.inject({
      method: 'POST',
      url: '/api/v1/mcp',
      headers: { 'content-type': 'application/x-unknown' },
      payload: 'x',
    });
    expect(unsupported.statusCode).toBe(415);
    expect(unsupported.headers['cache-control']).toBe('no-store');
  });

  it('marks the method-not-allowed replies no-store', async () => {
    for (const method of ['GET', 'DELETE'] as const) {
      const res = await app.inject({ method, url: '/api/v1/mcp' });
      expect(res.statusCode).toBe(405);
      expect(res.headers['cache-control']).toBe('no-store');
    }
  });
});
