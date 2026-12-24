/**
 * MCP HTTP dispatcher: id-correlation, concurrent same-client-id isolation,
 * notification handling. Uses a stub McpServer that echoes via the transport.
 */

import { describe, expect, it, vi } from 'vitest';

import { createMcpHttpDispatcher } from '@/modules/shared/shell/mcp/http-dispatch.js';

interface StubTransport {
  onmessage?: (m: Record<string, unknown>) => void;
  send: (m: Record<string, unknown>) => Promise<void>;
}

/**
 * A stub MCP server: on connect it captures the transport, and for each
 * incoming message it (asynchronously) sends back a response echoing the id
 * with a deterministic result derived from the params — modeling the real
 * server's id round-trip.
 */
const makeStubServer = (delayMs = 0) => {
  let transport: StubTransport | undefined;
  return {
    connect: (t: StubTransport) => {
      transport = t;
      t.onmessage = (msg) => {
        const params = msg['params'] as { tag?: string } | undefined;
        setTimeout(() => {
          void transport?.send({
            jsonrpc: '2.0',
            id: msg['id'],
            result: { echoedTag: params?.tag ?? null },
          });
        }, delayMs);
      };
      return Promise.resolve();
    },
    close: () => Promise.resolve(),
  };
};

describe('the list elements and fields of one message', () => {
  const dispatch = async (message: unknown) => {
    let servers = 0;
    const dispatcher = createMcpHttpDispatcher(() => {
      servers += 1;
      return makeStubServer() as never;
    });
    const response = await dispatcher.dispatch(message);
    await dispatcher.close();
    return { response, servers };
  };
  const list = (length: number): number[] => Array.from({ length }, (_v, i) => i);
  const fields = (length: number): Record<string, number> =>
    Object.fromEntries(list(length).map((i) => [`f${String(i)}`, i]));
  const call = (args: unknown, method = 'tools/call') => ({
    jsonrpc: '2.0',
    id: 7,
    method,
    params: { name: 'any', arguments: args },
  });
  const refused = (id: number | string | null) => ({
    response: {
      jsonrpc: '2.0',
      id,
      error: {
        code: -32_600,
        message: 'Too many list elements or fields in the request (at most 1000 of each)',
      },
    },
    servers: 0,
  });

  it('are taken up to the limit, whatever holds them', async () => {
    for (const args of [
      { codes: list(1000) },
      { a: list(500), b: { c: [{ d: list(499) }] } },
      { text: 'x'.repeat(5000) },
      // Each kind has its own count: the message around them has seven fields.
      { codes: list(1000), ...fields(992) },
      undefined,
      null,
    ]) {
      const { response, servers } = await dispatch(call(args));
      expect(response?.error).toBeUndefined();
      expect(servers).toBe(1);
    }
  });

  it('are refused above it before a server is built, for every method and at any depth', async () => {
    let deep: unknown = 1;
    for (let i = 0; i < 60_000; i += 1) deep = [deep];
    for (const args of [
      { codes: list(1001) },
      { a: list(500), b: { c: [{ d: list(500) }] } },
      { rows: Array.from({ length: 40 }, () => list(25)) },
      { deep },
      fields(1001),
      { a: fields(500), b: [{ c: fields(500) }] },
    ])
      expect(await dispatch(call(args))).toEqual(refused(7));
    expect(await dispatch({ ...call({}, 'initialize'), id: 'a', params: list(1001) })).toEqual(
      refused('a')
    );
    // The whole message counts, and one without a usable id is answered without one.
    const notification = { ...call({ codes: list(1001) }), id: undefined };
    const extra = list(1001);
    for (const message of [
      notification,
      extra,
      ...[{}, 1.5, 1e20, Infinity].map((id) => ({ ...call({}), id, extra })),
    ])
      expect(await dispatch(message)).toEqual(refused(null));
  });
});

describe('createMcpHttpDispatcher', () => {
  it('correlates a response to its request and restores the client id', async () => {
    const dispatcher = createMcpHttpDispatcher(() => makeStubServer() as never);
    const res = (await dispatcher.dispatch({
      jsonrpc: '2.0',
      id: 7,
      method: 'tools/call',
      params: { tag: 'A' },
    })) as { id: number; result: { echoedTag: string } };
    expect(res.id).toBe(7);
    expect(res.result.echoedTag).toBe('A');
    await dispatcher.close();
  });

  it('isolates concurrent requests with a fresh server each (no cross-talk)', async () => {
    // Per-request server: each request gets its own server + transport, so two
    // requests reusing client id:1 never collide on protocol/pending state.
    const dispatcher = createMcpHttpDispatcher(() => makeStubServer(10) as never);
    const results = (await Promise.all([
      dispatcher.dispatch({
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/call',
        params: { tag: 'first' },
      }),
      dispatcher.dispatch({
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/call',
        params: { tag: 'second' },
      }),
    ])) as { id: number; result: { echoedTag: string } }[];
    const a = results[0];
    const b = results[1];
    expect(a?.id).toBe(1);
    expect(b?.id).toBe(1);
    expect(new Set([a?.result.echoedTag, b?.result.echoedTag])).toEqual(
      new Set(['first', 'second'])
    );
    await dispatcher.close();
  });

  it('ignores server-originated messages that carry a method (only resolves on responses)', async () => {
    // A server that emits a notification (with method) before the response must
    // not resolve the request early.
    const serverFactory = (): never => {
      let t: StubTransport | undefined;
      return {
        connect: (transport: StubTransport) => {
          t = transport;
          transport.onmessage = (msg) => {
            // Server-originated notification (has method) — must be ignored.
            void t?.send({ jsonrpc: '2.0', method: 'notifications/progress', params: {} });
            // Then the real response.
            void t?.send({ jsonrpc: '2.0', id: msg['id'], result: { ok: true } });
          };
          return Promise.resolve();
        },
        close: () => Promise.resolve(),
      } as never;
    };
    const dispatcher = createMcpHttpDispatcher(serverFactory);
    const res = (await dispatcher.dispatch({ jsonrpc: '2.0', id: 5, method: 'tools/list' })) as {
      id: number;
      result: { ok: boolean };
    };
    expect(res.id).toBe(5);
    expect(res.result.ok).toBe(true);
    await dispatcher.close();
  });

  it('returns null for a notification (no id)', async () => {
    const dispatcher = createMcpHttpDispatcher(() => makeStubServer() as never);
    const res = await dispatcher.dispatch({ jsonrpc: '2.0', method: 'notifications/initialized' });
    expect(res).toBeNull();
    await dispatcher.close();
  });

  it('accepts a client response without allocating a server in stateless mode', async () => {
    const serverFactory = vi.fn(() => makeStubServer() as never);
    const dispatcher = createMcpHttpDispatcher(serverFactory);
    expect(await dispatcher.dispatch({ jsonrpc: '2.0', id: 1, result: {} })).toBeNull();
    expect(serverFactory).not.toHaveBeenCalled();
    await dispatcher.close();
  });

  it.each([
    null,
    7,
    'request',
    [],
    {},
    { jsonrpc: '1.0', method: 'tools/list' },
    { jsonrpc: '2.0', id: 0.5, method: 'ping' },
    { jsonrpc: '2.0', id: 1, method: 'ping', params: [] },
  ])('rejects malformed input without constructing a server: %j', async (input) => {
    const serverFactory = vi.fn(() => makeStubServer() as never);
    const dispatcher = createMcpHttpDispatcher(serverFactory);

    expect(await dispatcher.dispatch(input)).toEqual({
      jsonrpc: '2.0',
      id: null,
      error: { code: -32_600, message: 'Invalid Request' },
    });
    expect(serverFactory).not.toHaveBeenCalled();
    await dispatcher.close();
  });

  it('clears the request timeout after a successful response', async () => {
    vi.useFakeTimers();
    try {
      const dispatcher = createMcpHttpDispatcher(() => {
        let transport: StubTransport | undefined;
        return {
          connect: (connected: StubTransport) => {
            transport = connected;
            connected.onmessage = (message) => {
              void transport?.send({ jsonrpc: '2.0', id: message['id'], result: { ok: true } });
            };
            return Promise.resolve();
          },
          close: () => Promise.resolve(),
        } as never;
      });

      await expect(
        dispatcher.dispatch({ jsonrpc: '2.0', id: 1, method: 'tools/list' })
      ).resolves.toMatchObject({ result: { ok: true } });
      expect(vi.getTimerCount()).toBe(0);
      await dispatcher.close();
    } finally {
      vi.useRealTimers();
    }
  });
});
