import { once } from 'node:events';

import { fastify, type FastifyInstance } from 'fastify';
import { afterEach, describe, expect, it } from 'vitest';

import { mcpHttpOptions } from '@/app/mcp-http.js';
import { startMcpShadow } from '@/app/mcp-shadow.js';

const flag = 'TRANSPARENTA_MCP_SHADOW';
const prior = process.env[flag];
const apps: FastifyInstance[] = [];
afterEach(async () => {
  if (prior === undefined) delete process.env['TRANSPARENTA_MCP_SHADOW'];
  else process.env[flag] = prior;
  for (const app of apps.splice(0)) await app.close();
});

function fixture(enabled = true, fail = false) {
  process.env[flag] = enabled ? '1' : '0';
  const app = fastify();
  apps.push(app);
  const rows: object[] = [];
  const shadow = startMcpShadow(app, [{ name: 'read' }, { name: 'count' }], (batch) => {
    if (fail) throw new Error('test sink unavailable');
    rows.push(...batch);
  });
  let release: () => void = () => undefined;
  const blocked = new Promise<void>((resolve) => {
    release = resolve;
  });
  let notify: () => void = () => undefined;
  const started = new Promise<void>((resolve) => {
    notify = resolve;
  });
  let closed: Promise<unknown> | undefined;
  app.post('/api/v1/mcp', mcpHttpOptions, async (req, reply) => {
    const observe = shadow?.(req, reply);
    const kind = req.headers['x-test'];
    if (kind === 'hold') {
      closed = once(reply.raw, 'close');
      notify();
      await blocked;
    }
    if (kind === 'limit') return reply.code(429).send({ error: 'limited' });
    if (kind === 'notification') return reply.code(202).send();
    const response =
      kind === 'rpc'
        ? { error: { message: 'private result' } }
        : {
            result: {
              isError: kind === 'inconsistent',
              structuredContent:
                kind === 'deny'
                  ? { ok: false, errorCode: 'AUTH_REQUIRED' }
                  : kind === 'error'
                    ? { ok: false, error: 'private error' }
                    : kind === 'empty'
                      ? { ok: true, items: [] }
                      : { ok: true, item: 0 },
            },
          };
    observe?.(response);
    return response;
  });
  const call = (name: string, kind = 'normal', probe = false) =>
    app.inject({
      method: 'POST',
      url: '/api/v1/mcp',
      headers: {
        'x-test': kind,
        authorization: 'Bearer private-token',
        'x-transparenta-mcp-probe': probe ? 'calibration-v1' : 'private-header',
      },
      payload: {
        method: kind === 'list' ? 'tools/list' : 'tools/call',
        jsonrpc: '2.0',
        ...(kind === 'notification' ? {} : { id: 'private-id' }),
        params: { name, arguments: { q: 'private input' } },
      },
    });
  return { app, call, rows, shadow, started, release, closed: () => closed };
}

describe('opt-in HTTP MCP observations', () => {
  it('preserves status, payload and cache policy, including failures and notifications', async () => {
    const off = fixture(false);
    const on = fixture();
    expect(off.shadow).toBeUndefined();
    for (const kind of [
      'normal',
      'error',
      'deny',
      'limit',
      'notification',
      'rpc',
      'list',
      'empty',
    ]) {
      const a = await off.call('read', kind);
      const b = await on.call('read', kind);
      expect(b.statusCode).toBe(a.statusCode);
      expect(b.body).toBe(a.body);
      expect(b.headers['cache-control']).toBe('no-store');
    }
    await off.app.close();
    await on.app.close();
    expect(off.rows).toHaveLength(0);
    expect(on.rows).toHaveLength(7);
    for (const outcome of ['ok', 'no_items', 'tool_error', 'rpc_error', 'rate_limited', 'denied'])
      expect(on.rows).toContainEqual(expect.objectContaining({ tool: 'read', outcome, calls: 1 }));
    expect(on.rows.at(-1)).toMatchObject({ rows: 6 });
  });

  it('aggregates only registered names and fixed dimensions. Never exports request or result fields', async () => {
    const h = fixture();
    const a = await h.call('read');
    await h.call('read');
    await h.call('read', 'normal', true);
    await h.call('private tool', 'error');
    await h.call('private other', 'error');
    await h.app.close();
    expect(h.rows).toContainEqual(
      expect.objectContaining({
        tool: 'read',
        traffic: 'unmarked',
        calls: 2,
        responseBytes: 2 * Buffer.byteLength(a.body),
        unknownBytes: 0,
        cpuSamples: 0,
      })
    );
    expect(h.rows).toContainEqual(
      expect.objectContaining({ tool: 'read', traffic: 'probe', calls: 1, cpuSamples: 1 })
    );
    expect(h.rows).toContainEqual(expect.objectContaining({ tool: '_unknown', calls: 2 }));
    expect(JSON.stringify(h.rows)).not.toContain('private');
  });

  it('keeps overlapping tools separate and excludes their shared CPU interval', async () => {
    const h = fixture();
    const first = h.call('read', 'hold', true).then((x) => x);
    await h.started;
    try {
      await h.call('count', 'normal', true);
    } finally {
      h.release();
      await first;
    }
    await h.app.close();
    for (const tool of ['read', 'count'])
      expect(h.rows).toContainEqual(
        expect.objectContaining({ tool, calls: 1, cpuSamples: 0, probeProcessUs: 0 })
      );
  });
  it('counts an interrupted response only once, without claiming delivered bytes', async () => {
    const h = fixture();
    const url = await h.app.listen({ host: '127.0.0.1', port: 0 });
    const controller = new AbortController();
    const request = fetch(url + '/api/v1/mcp', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-test': 'hold' },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 10,
        method: 'tools/call',
        params: { name: 'read' },
      }),
      signal: controller.signal,
    });
    await h.started;
    try {
      controller.abort();
      await expect(request).rejects.toMatchObject({ name: 'AbortError' });
      await h.closed();
    } finally {
      h.release();
    }
    await h.app.close();
    expect(h.rows).toHaveLength(2);
    expect(h.rows[0]).toMatchObject({
      outcome: 'aborted',
      calls: 1,
      responseBytes: 0,
      unknownBytes: 1,
    });
  });
  it('does not count error results as successes even with an item', async () => {
    const h = fixture();
    await h.call('read', 'inconsistent');
    await h.app.close();
    expect(h.rows[0]).toMatchObject({ outcome: 'tool_error', calls: 1 });
  });
  it('survives a broken output sink', async () => {
    const h = fixture(true, true);
    expect((await h.call('read')).statusCode).toBe(200);
    await h.app.close();
    expect(h.rows).toEqual([]);
  });
});
