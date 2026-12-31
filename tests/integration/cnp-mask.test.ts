/**
 * The API's CNP mask on every route (owner decision of 30 Nov 2026): the response hook, its order
 * against the real compression plugin on both apps, the fail-closed paths and the input guard.
 * Every code here is synthetic (made-up digits with a computed checksum).
 */

import { request as httpRequest } from 'node:http';
import { Readable, Writable } from 'node:stream';
import { brotliDecompressSync, gunzipSync, gzipSync } from 'node:zlib';

import fastifyLib, { type FastifyInstance } from 'fastify';
import { afterEach, describe, expect, it } from 'vitest';

import { buildApp } from '@/app/build-app.js';
import { buildRedesignApp, registerCompression } from '@/app/build-redesign-app.js';
import { cnpSafeFrameworkErrors, registerCnpMask } from '@/app/cnp-mask.js';
import { CNP_PLACEHOLDER, inputHoldsCnp } from '@/common/privacy/cnp.js';
import { makeHiddenNames } from '@/common/privacy/hidden-names.js';
import { makeGraphQLPlugin } from '@/infra/graphql/index.js';
import { JsonPieces } from '@/infra/http/json-pieces.js';

import { makeTestConfig } from '../fixtures/builders.js';
import { makeFakeBudgetDb, makeFakeDatasetRepo } from '../fixtures/fakes.js';

/** Parses a body this test built or received (trusted test data). */
const parse = (text: string): unknown =>
  // eslint-disable-next-line no-restricted-syntax -- the test parses a body it just produced
  JSON.parse(text);

const A = '1800101401237';
const B = '2901230470013'; // county 47
const BIG = 'Lorem ipsum dolor sit amet. '.repeat(200); // past the 1 KiB compression threshold

const doc = () => ({
  text: `${BIG} Subsemnatul, CNP ${A}, martor ${B}. ${BIG}`,
  span: { charStart: BIG.length + 18, charEnd: BIG.length + 31 },
  number: Number(A),
  sha: `ab${A}cdef0123456789abcdef0123456789abcdef0123456789ab`,
});

const apps: FastifyInstance[] = [];
afterEach(async () => {
  await Promise.all(apps.splice(0).map((app) => app.close()));
});

interface LogLine {
  readonly msg?: string;
  readonly cnpMasked?: number;
  readonly reason?: string;
}

const capturingLogger = () => {
  const lines: string[] = [];
  const stream = new Writable({
    write(chunk: Buffer, _encoding, callback) {
      lines.push(chunk.toString('utf8'));
      callback();
    },
  });
  return { lines, logger: { level: 'info', stream } };
};

const probeRoutes = (app: FastifyInstance): void => {
  app.get('/probe/json', () => doc());
  app.get('/probe/buffer', (_request, reply) =>
    reply.type('text/plain; charset=utf-8').send(Buffer.from(`ăîș ${A} ţ`, 'utf8'))
  );
  app.get('/probe/stream', (_request, reply) =>
    reply
      .type('text/csv; charset=utf-8')
      .send(Readable.from([`a,${A.slice(0, 6)}`, `${A.slice(6)},b\n`]))
  );
  app.get('/probe/encoded', (_request, reply) =>
    reply
      .header('content-encoding', 'gzip')
      .type('application/json')
      .send(gzipSync(JSON.stringify({ a: A })))
  );
  app.get('/probe/binary', (_request, reply) =>
    reply.type('image/png').send(Buffer.from([0x89, 0x50, 0x4e, 0x47]))
  );
  app.get('/probe/items/:id', (request) => ({ id: (request.params as { id: string }).id }));
  app.get('/probe/search', () => ({ ok: true }));
  app.get('/api/v1/procurement/da/purchases/lookup', () => ({ ok: true }));
  app.post('/api/v1/graphql', () => ({ data: { ok: true } }));
  app.post('/api/v1/mcp', () => ({ jsonrpc: '2.0', id: 1, result: {} }));
  app.post('/api/v1/webhooks/clerk', () => ({ received: true }));
  app.post('/api/v1/webhooks/resend/:id', () => ({ received: true }));
  app.get('/probe/utf16-bom', (_request, reply) =>
    reply
      .type('application/xml')
      .send(Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(`<a>${A}</a>`, 'utf16le')]))
  );
  app.get('/probe/utf16-quoted', (_request, reply) =>
    reply
      .header('content-type', 'text/plain; note="x;charset=utf-8"; charset=utf-16le')
      .send(Buffer.from(A, 'utf16le'))
  );
  // No NUL byte in either: each check must stand on its own.
  app.get('/probe/charset-only', (_request, reply) =>
    reply.type('text/plain; charset=windows-1250').send(Buffer.from(`x ${A}`, 'latin1'))
  );
  app.get('/probe/bom-only', (_request, reply) =>
    reply
      .type('application/xml')
      .send(Buffer.concat([Buffer.from([0xfe, 0xff]), Buffer.from(`<a>${A}</a>`, 'latin1')]))
  );
  app.get('/probe/utf16', (_request, reply) =>
    reply.type('text/plain; charset=utf-16le').send(Buffer.from(A, 'utf16le'))
  );
  app.post('/probe/other', () => ({ stored: true }));
};

const bare = async (opts: { maskFirst: boolean; logger?: ReturnType<typeof capturingLogger> }) => {
  // Both apps turn Fastify's request logging off (the legacy one logs the path itself).
  const app = fastifyLib({
    logger: opts.logger?.logger ?? false,
    disableRequestLogging: true,
    frameworkErrors: cnpSafeFrameworkErrors,
  });
  apps.push(app);
  if (opts.maskFirst) registerCnpMask(app);
  await registerCompression(app);
  if (!opts.maskFirst) registerCnpMask(app);
  probeRoutes(app);
  await app.ready();
  return app;
};

describe('the response hook', () => {
  it('masks a JSON body: same length in strings, quoted bare numbers, hashes left, still JSON', async () => {
    const app = await bare({ maskFirst: true });
    const res = await app.inject({ method: 'GET', url: '/probe/json' });
    expect(res.statusCode).toBe(200);
    const body = res.json<ReturnType<typeof doc>>();
    expect(body.text).toBe(
      `${BIG} Subsemnatul, CNP ${CNP_PLACEHOLDER}, martor ${CNP_PLACEHOLDER}. ${BIG}`
    );
    expect(body.text.slice(body.span.charStart, body.span.charEnd)).toBe(CNP_PLACEHOLDER);
    expect(body.number).toBe(CNP_PLACEHOLDER);
    expect(body.sha).toBe(doc().sha);
  });

  it('masks before compression: a gzip and a br body decode to the masked text', async () => {
    const app = await bare({ maskFirst: true });
    for (const [encoding, decode] of [
      ['gzip', gunzipSync],
      ['br', brotliDecompressSync],
    ] as const) {
      const res = await app.inject({
        method: 'GET',
        url: '/probe/json',
        headers: { 'accept-encoding': encoding },
      });
      expect(res.statusCode).toBe(200);
      expect(res.headers['content-encoding']).toBe(encoding);
      const text = decode(res.rawPayload).toString('utf8');
      expect(text).toContain(CNP_PLACEHOLDER);
      expect(inputHoldsCnp(parse(text))).toBe(true); // only the hash-glued run
      expect(text).not.toContain(` ${A},`);
      expect(text).not.toContain(B);
    }
  });

  it('still masks first when registered after compression (compression is a route-level hook)', async () => {
    // @fastify/compress adds its onSend to each route (onRoute); Fastify runs instance hooks
    // before route hooks, so the mask cannot be ordered after it by accident.
    const app = await bare({ maskFirst: false });
    const res = await app.inject({
      method: 'GET',
      url: '/probe/json',
      headers: { 'accept-encoding': 'gzip' },
    });
    expect(res.statusCode).toBe(200);
    expect(res.headers['content-encoding']).toBe('gzip');
    const body = parse(gunzipSync(res.rawPayload).toString('utf8')) as ReturnType<typeof doc>;
    expect(body.number).toBe(CNP_PLACEHOLDER);
  });

  it('masks a Buffer (multibyte around the run) and a stream split mid-run', async () => {
    const app = await bare({ maskFirst: true });
    const buffer = await app.inject({ method: 'GET', url: '/probe/buffer' });
    expect(buffer.body).toBe(`ăîș ${CNP_PLACEHOLDER} ţ`);
    const stream = await app.inject({ method: 'GET', url: '/probe/stream' });
    expect(stream.statusCode).toBe(200);
    expect(stream.body).toBe(`a,${CNP_PLACEHOLDER},b\n`);
  });

  describe('an answer in pieces', () => {
    /** Codes and names in every place of a row, so also at the edges of each piece. */
    const rows = Array.from({ length: 1_700 }, (_, i) => {
      const kinds = [
        A,
        Number(B),
        `x ${B} y`,
        'Qvarzel Testescu',
        'Testescu',
        'Qvarzel',
        `${A}.45`,
      ];
      return {
        first: kinds[i % 7],
        text: `Lângă Testescu-Qvarzel ${String(i)}`,
        last: kinds[(i + 3) % 7],
      };
    });
    const names = {
      version: '1',
      ...makeHiddenNames([
        { requestNo: 'x1', name: 'Qvarzel Testescu', context: null },
        { requestNo: 'x2', name: 'Fictivescu Beta', context: null },
      ]),
    };
    const serve = async (
      value: Record<string, unknown>,
      logger?: ReturnType<typeof capturingLogger>
    ) => {
      const app = fastifyLib({ logger: logger?.logger ?? false });
      apps.push(app);
      await registerCompression(app);
      registerCnpMask(app).read = () => names;
      app.get('/whole', () => value);
      app.get('/pieces', (_request, reply) =>
        reply.type('application/json; charset=utf-8').send(new JsonPieces(value))
      );
      return app;
    };

    it('is masked as the whole is, to the byte, and as often', async () => {
      const log = capturingLogger();
      const app = await serve({ ok: true, data: { note: A, rows, end: B } }, log);
      const [whole, pieces] = [await app.inject('/whole'), await app.inject('/pieces')];
      expect(whole.body).toContain(CNP_PLACEHOLDER);
      expect(whole.body).toContain('[nume');
      expect(whole.body).not.toContain('Testescu-Qvarzel');
      expect(pieces.statusCode).toBe(200);
      expect(pieces.body).toBe(whole.body);
      for (const header of ['content-type', 'content-length', 'cache-control'])
        expect(pieces.headers[header], header).toBe(whole.headers[header]);
      const counted = log.lines
        .map((line) => parse(line) as Record<string, unknown>)
        .filter((line) => 'cnpMasked' in line || 'requestNos' in line)
        .map(({ cnpMasked, count, requestNos }) => ({ cnpMasked, count, requestNos }));
      expect(counted).toHaveLength(4);
      expect(counted.slice(2)).toEqual(counted.slice(0, 2));
    });

    it('is compressed after the mask', async () => {
      const app = await serve({ rows });
      const [whole, pieces] = [
        await app.inject('/whole'),
        await app.inject({ url: '/pieces', headers: { 'accept-encoding': 'gzip' } }),
      ];
      expect(pieces.headers['content-encoding']).toBe('gzip');
      expect(gunzipSync(pieces.rawPayload).toString('utf8')).toBe(whole.body);
    });

    /** Rows that say when they are written. */
    const watched = (n: number, onRow: (i: number) => void) =>
      Array.from({ length: n }, (_, i) => ({
        toJSON: () => {
          onRow(i);
          return { i, text: 'x'.repeat(200) };
        },
      }));

    it('lets others have the thread between any two parts of its rows', async () => {
      let turn = 0;
      let running = true;
      const count = (): void => {
        turn += 1;
        if (running) setImmediate(count);
      };
      const turnOf = new Map<number, number>();
      const app = await serve({ rows: watched(1_700, (i) => turnOf.set(i, turn)) });
      setImmediate(count);
      await app.inject('/pieces');
      running = false;
      const parts = [0, 500, 1_000, 1_500].map((i) => turnOf.get(i) ?? -1);
      for (const [n, at] of parts.entries())
        if (n > 0) expect(at).toBeGreaterThan(parts[n - 1] ?? 0);
      expect(turnOf.get(499)).toBe(turnOf.get(0));
    });

    it('stops when the caller has left', async () => {
      const N = 60_000;
      let written = 0;
      let leave = (): void => undefined;
      const app = await serve({
        rows: watched(N, (i) => {
          written += 1;
          if (i === 600) leave();
        }),
      });
      const address = new URL(await app.listen({ port: 0, host: '127.0.0.1' }));
      await new Promise<void>((resolve) => {
        const request = httpRequest({
          host: address.hostname,
          port: address.port,
          path: '/pieces',
        });
        request.on('error', () => {
          resolve();
        });
        leave = () => request.destroy(new Error('left'));
        request.end();
      });
      await expect.poll(() => written, { timeout: 5_000 }).toBeGreaterThan(600);
      let before = -1;
      while (before !== written) {
        before = written;
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
      expect(written).toBeLessThan(N);
    });

    it('tells the log when it comes near its cap, and only then', async () => {
      const near = 'cnp mask: answer in pieces near its cap';
      const long = 'x'.repeat(1_000_000);
      const ask = async (n: number) => {
        const log = capturingLogger();
        const app = await serve({ rows: Array.from({ length: n }, () => long) }, log);
        const answer = await app.inject('/pieces');
        return { answer, told: log.lines.filter((line) => line.includes(near)) };
      };
      expect((await ask(1)).told).toEqual([]);
      const large = await ask(51);
      expect(large.answer.statusCode).toBe(200);
      expect(large.told).toHaveLength(1);
      expect(parse(large.told[0] ?? '')).toMatchObject({
        level: 40,
        route: '/pieces',
        bytes: large.answer.rawPayload.length,
      });
      const over = await ask(68);
      expect(over.answer.statusCode).toBe(500);
      expect(over.told).toEqual([]);
    });

    it('is refused whole when one piece cannot be made', async () => {
      const own = {
        toJSON: () => {
          throw new Error(A);
        },
      };
      const app = await serve({ rows: [...rows, own] });
      const answer = await app.inject('/pieces');
      expect(answer.statusCode).toBe(500);
      expect(answer.headers['cache-control']).toBe('no-store');
      expect(answer.body).toContain('could not be checked');
      expect(answer.body).not.toContain('Lângă');
      expect(answer.body).not.toContain(A);
    });
  });

  it('fails closed on a body it cannot read: an encoded one, a binary type', async () => {
    const app = await bare({ maskFirst: true });
    for (const url of ['/probe/encoded', '/probe/binary']) {
      const res = await app.inject({ method: 'GET', url });
      expect(res.statusCode).toBe(500);
      expect(res.headers['cache-control']).toBe('no-store');
      expect(res.headers['content-encoding']).toBeUndefined();
      expect(res.json<{ error: string }>().error).toBe('INTERNAL_SERVER_ERROR');
    }
  });

  it('logs a live encoded body it refuses as an error', async () => {
    const log = capturingLogger();
    const app = await bare({ maskFirst: true, logger: log });
    const res = await app.inject({ method: 'GET', url: '/probe/encoded' });
    expect(res.statusCode).toBe(500);
    const lines = log.lines.map((line) => parse(line) as LogLine & { level?: number });
    expect(
      lines
        .filter((l) => l.msg?.startsWith('cnp mask:') === true)
        .map((l) => [l.level, l.msg, l.reason])
    ).toEqual([[50, 'cnp mask: body not readable, refused', 'encoded']]);
  });

  it('logs at info, still refusing, when the client left a compressed reply', async () => {
    const log = capturingLogger();
    // As production: the mask, then compression, then GraphQL, whose error handler answers a
    // failed reply again (with the first attempt's headers).
    const app = fastifyLib({ logger: log.logger, disableRequestLogging: true });
    apps.push(app);
    registerCnpMask(app);
    await registerCompression(app);
    await app.register(
      makeGraphQLPlugin({
        schema: ['type Query { slow: String! }'],
        resolvers: [
          {
            Query: {
              // Slow enough for the client to leave first, large enough to be compressed.
              slow: async () => {
                await new Promise((resolve) => setTimeout(resolve, 300));
                return 'x'.repeat(200_000);
              },
            },
          },
        ],
        isProduction: true,
        enableGraphiQL: false,
      }),
      { prefix: '/api/v1' }
    );
    await app.listen({ port: 0, host: '127.0.0.1' });
    const { port } = app.server.address() as { port: number };
    // The client asks for gzip and leaves before the reply is written (a deadline, a navigation).
    await new Promise<void>((resolve) => {
      const body = JSON.stringify({ query: '{ slow }' });
      const req = httpRequest({
        host: '127.0.0.1',
        port,
        path: '/api/v1/graphql',
        method: 'POST',
        headers: {
          'accept-encoding': 'gzip',
          'content-type': 'application/json',
          'content-length': Buffer.byteLength(body),
        },
      });
      req.on('error', () => {
        resolve();
      });
      req.end(body);
      setTimeout(() => {
        req.destroy();
        resolve();
      }, 100);
    });
    const cnpLines = async () => {
      for (let attempt = 0; attempt < 50; attempt += 1) {
        const lines = log.lines
          .map((line) => parse(line) as LogLine & { level?: number })
          .filter((l) => l.msg?.startsWith('cnp mask:') === true);
        if (lines.length > 0) return lines;
        await new Promise((resolve) => setTimeout(resolve, 20));
      }
      return [];
    };
    expect((await cnpLines()).map((l) => [l.level, l.msg, l.reason])).toEqual([
      [30, 'cnp mask: client gone, refused', 'encoded'],
    ]);
  });

  it('logs a per-route count only, never a value', async () => {
    const log = capturingLogger();
    const app = await bare({ maskFirst: true, logger: log });
    await app.inject({ method: 'GET', url: '/probe/json' });
    await app.inject({ method: 'GET', url: `/probe/items/${A}` });
    const lines = log.lines.map((line) => parse(line) as LogLine);
    expect(lines.filter((l) => l.msg === 'cnp mask: runs masked').map((l) => l.cnpMasked)).toEqual([
      3,
    ]);
    expect(log.lines.some((line) => line.includes(A) || line.includes(B))).toBe(false);
  });
});

describe('the input guard', () => {
  it('refuses a CNP in a path parameter or a query value (REST envelope, no-store)', async () => {
    const app = await bare({ maskFirst: true });
    for (const url of [`/probe/items/${A}`, `/probe/search?q=x%20${A}`, `/probe/search?cui=${B}`]) {
      const res = await app.inject({ method: 'GET', url });
      expect(res.statusCode).toBe(400);
      expect(res.headers['cache-control']).toBe('no-store');
      const body = res.json<{ error: string; message: string }>();
      expect(body.error).toBe('INVALID_INPUT');
      expect(body.message).not.toMatch(/[0-9]/u);
    }
    expect(
      (await app.inject({ method: 'GET', url: '/probe/search?cui=14841555' })).statusCode
    ).toBe(200);
  });

  it('refuses a CNP in GraphQL variables or query text, numbers too (GraphQL error shape)', async () => {
    const app = await bare({ maskFirst: true });
    for (const payload of [
      { query: 'query($c: String!){ company(cui: $c) { name } }', variables: { c: A } },
      { query: 'query($c: Float){ x(n: $c) }', variables: { c: Number(B) } },
      { query: `{ company(cui: "${A}") { name } }` },
    ]) {
      const res = await app.inject({ method: 'POST', url: '/api/v1/graphql', payload });
      expect(res.statusCode).toBe(400);
      expect(
        res.json<{ errors: { extensions: { code: string } }[] }>().errors[0]?.extensions.code
      ).toBe('BAD_USER_INPUT');
    }
    const get = await app.inject({
      method: 'GET',
      url: `/api/v1/graphql?query=${encodeURIComponent(`{ company(cui: "${A}") { name } }`)}`,
    });
    expect(get.statusCode).toBe(400);
  });

  it('refuses a numeric cui.eq in an MCP tool call (JSON-RPC error with the id)', async () => {
    const app = await bare({ maskFirst: true });
    const res = await app.inject({
      method: 'POST',
      url: '/api/v1/mcp',
      payload: {
        jsonrpc: '2.0',
        id: 7,
        method: 'tools/call',
        params: { name: 'search_companies', arguments: { filter: { cui: { eq: Number(A) } } } },
      },
    });
    expect(res.statusCode).toBe(400);
    expect(res.json()).toEqual({
      jsonrpc: '2.0',
      id: 7,
      error: { code: -32602, message: expect.not.stringMatching(/[0-9]/u) as unknown },
    });
  });

  it('reads a purchase id as an id where one is expected, and nowhere else', async () => {
    const app = await bare({ maskFirst: true });
    // A made-up id: 64 hex characters around a synthetic code.
    const id = `ab${A}cd`.padEnd(64, 'f');
    expect(inputHoldsCnp(id)).toBe(true);
    const lookup = '/api/v1/procurement/da/purchases/lookup';
    const read = 'procurementDaPurchase(purchaseId: $purchaseId) { purchase { purchaseId } }';
    const query = `query($purchaseId: ID!) { ${read} }`;
    const call = (name: string, args: unknown, method = 'tools/call') => ({
      jsonrpc: '2.0',
      id: 1,
      method,
      params: { name, arguments: args },
    });
    const get = async (url: string) => (await app.inject({ method: 'GET', url })).statusCode;
    const post = async (url: string, payload: object | string) =>
      (
        await app.inject({
          method: 'POST',
          url,
          payload,
          headers: { 'content-type': 'application/json' },
        })
      ).statusCode;
    const graphql = (payload: object | string) => post('/api/v1/graphql', payload);
    const mcp = (payload: object) => post('/api/v1/mcp', payload);
    const tool = 'get_procurement_da_purchase';

    expect(await get(`${lookup}?purchaseId=${id}`)).toBe(200);
    expect(await graphql({ query, variables: { purchaseId: id } })).toBe(200);
    expect(
      await graphql({
        query: `query($purchaseId: ID!) { a: ${read} procurementDaRelease { enabled } }`,
        variables: { purchaseId: id },
      })
    ).toBe(200);
    expect(await mcp(call(tool, { purchaseId: id }))).toBe(200);
    // A JSON escape is the same value once the body is parsed: still exactly the id.
    expect(
      await graphql(
        JSON.stringify({ query, variables: { purchaseId: id } }).replace(
          'ab1',
          String.raw`ab\u0031`
        )
      )
    ).toBe(200);

    for (const url of [
      `${lookup}?purchaseId=${A}`,
      `${lookup}?purchaseId=see%20${id}`,
      `${lookup}?purchaseId=${id.slice(1)}`,
      `${lookup}?purchaseId=${id}f`,
      `${lookup}?purchaseId=${id.toUpperCase()}`,
      `${lookup}?purchaseId=${id}&purchaseId=${id}`,
      `${lookup}?purchaseId=${id}&q=${A}`,
      `${lookup}?q=${id}`,
      `/probe/search?purchaseId=${id}`,
      `/probe/search?q=${id}`,
      `/probe/items/${id}`,
      `/api/v1/graphql?variables=${encodeURIComponent(JSON.stringify({ purchaseId: id }))}`,
    ])
      expect(await get(url), url.replaceAll(id, 'ID')).toBe(400);

    // The variable's name alone opens nothing: every use must be the purchase's own argument.
    for (const text of [
      'query($purchaseId: String!) { budgetEntitySummary(cui: $purchaseId) { name } }',
      `query($purchaseId: ID!) { ${read} budgetEntitySummary(cui: $purchaseId) { name } }`,
      `query($purchaseId: ID!) { ${read} ...more } fragment more on Query { company(cui: $purchaseId) { name } }`,
      'query($purchaseId: ID!) { procurementDaPurchase(purchaseId: [$purchaseId]) { purchase { purchaseId } } }',
      'query($purchaseId: ID!) { procurementDaPurchases(filter: { code: $purchaseId }) { total } }',
      'query($purchaseId: ID!) { company(cui: "1") @include(purchaseId: $purchaseId) { name } }',
      'query($purchaseId: ID!) { company(purchaseId: $purchaseId) { name } }',
      'query($purchaseId: ID!) { procurementDaRelease { enabled } }',
      `query($purchaseId: ID!) { ${read} staticChartAnalytics(seriesIds: [$purchaseId]) { __typename } }`,
      `query($purchaseId: ID!) { ${read}`,
    ])
      expect(await graphql({ query: text, variables: { purchaseId: id } }), text).toBe(400);

    for (const payload of [
      { variables: { purchaseId: id } },
      { query, variables: { id } },
      { query, variables: { filter: { purchaseId: id } } },
      { query, variables: { purchaseId: id, c: A } },
      { query, variables: { purchaseId: [id] } },
      { query, variables: { purchaseId: `${id}f` } },
      { query: `{ procurementDaPurchase(purchaseId: "${id}") { purchase { purchaseId } } }` },
      { query, purchaseId: id },
      [{ query, variables: { purchaseId: id } }],
    ])
      expect(await graphql(payload)).toBe(400);

    for (const payload of [
      call('list_procurement_da_purchases', { purchaseId: id }),
      call(tool, { purchaseId: id, note: A }),
      call(tool, { filter: { purchaseId: id } }),
      call(tool, { purchaseId: id }, 'prompts/get'),
      { ...call(tool, { purchaseId: id }), purchaseId: id },
      [call(tool, { purchaseId: id })],
    ])
      expect(await mcp(payload)).toBe(400);
  });

  it('leaves webhooks and other request bodies alone', async () => {
    const app = await bare({ maskFirst: true });
    expect(
      (await app.inject({ method: 'POST', url: '/api/v1/webhooks/clerk', payload: { phone: A } }))
        .statusCode
    ).toBe(200);
    expect(
      (await app.inject({ method: 'POST', url: '/probe/other', payload: { note: A } })).statusCode
    ).toBe(200);
  });
});

describe('round 1 fixes', () => {
  it('fails closed on a text body in a charset it cannot read (UTF-16)', async () => {
    const app = await bare({ maskFirst: true });
    const res = await app.inject({ method: 'GET', url: '/probe/utf16' });
    expect(res.statusCode).toBe(500);
    expect(res.rawPayload.includes(Buffer.from(A, 'utf16le'))).toBe(false);
  });

  it('fails closed on UTF-16 behind a BOM or a quoted parameter (self-read, after round 2)', async () => {
    const app = await bare({ maskFirst: true });
    for (const url of ['/probe/utf16-bom', '/probe/utf16-quoted']) {
      const res = await app.inject({ method: 'GET', url });
      expect(res.statusCode).toBe(500);
      expect(res.rawPayload.includes(Buffer.from(A, 'utf16le'))).toBe(false);
    }
  });

  it('fails closed on a declared non-UTF-8 charset alone, and on a BOM alone (no NUL bytes)', async () => {
    const app = await bare({ maskFirst: true });
    for (const url of ['/probe/charset-only', '/probe/bom-only']) {
      const res = await app.inject({ method: 'GET', url });
      expect(res.statusCode).toBe(500);
      expect(res.body).not.toContain(A);
    }
  });

  it('a webhook URL is not refused either', async () => {
    const app = await bare({ maskFirst: true });
    const res = await app.inject({
      method: 'POST',
      url: `/api/v1/webhooks/resend/${A}`,
      payload: {},
    });
    expect(res.statusCode).toBe(200);
  });

  it('an encoded path matching the MCP route still has its body checked', async () => {
    const app = await bare({ maskFirst: true });
    const res = await app.inject({
      method: 'POST',
      url: '/api/v1/%6dcp',
      payload: { jsonrpc: '2.0', id: 9, method: 'tools/call', params: { arguments: { q: A } } },
    });
    expect(res.statusCode).toBe(400);
    expect(res.json<{ id: number }>().id).toBe(9);
  });

  it('refuses a GraphQL literal written through a unicode escape or an exponent', async () => {
    const app = await bare({ maskFirst: true });
    for (const query of [
      `{ company(cui: "\\u0031${A.slice(1)}") { name } }`,
      `{ x(n: 1.${A.slice(1)}e12) }`,
    ]) {
      const res = await app.inject({ method: 'POST', url: '/api/v1/graphql', payload: { query } });
      expect(res.statusCode).toBe(400);
    }
  });

  it('a malformed URL is answered without echoing a code', async () => {
    const app = await bare({ maskFirst: true });
    const res = await app.inject({
      method: 'GET',
      url: `/probe/items/${A}%ZZ`,
      headers: { 'request-id': A },
    });
    expect(res.statusCode).toBeGreaterThanOrEqual(400);
    expect(res.body).not.toContain(A);
    expect(res.json()).not.toHaveProperty('meta');
  });
});

describe('both apps', () => {
  const kernelConfig = {
    loadHiddenNames: () => Promise.resolve([]),
    prodDatabaseUrl: 'postgres://unused:unused@127.0.0.1:1/unused',
    meiliHost: '',
    meiliApiKey: '',
    opensearchUrl: '',
  };

  it('redesign app: the mask runs before its compression (gzip and br decode masked)', async () => {
    const built = await buildRedesignApp({
      logLevel: 'silent',
      modules: ['reference'],
      procurementWarmCache: false,
      kernelConfig,
    });
    apps.push(built.app);
    // Added after the real surface: the same scope, so the real hook order applies.
    built.app.get('/probe/json', () => doc());
    await built.app.ready();
    for (const [encoding, decode] of [
      ['gzip', gunzipSync],
      ['br', brotliDecompressSync],
    ] as const) {
      const res = await built.app.inject({
        method: 'GET',
        url: '/probe/json',
        headers: { 'accept-encoding': encoding },
      });
      expect(res.statusCode).toBe(200);
      expect(res.headers['content-encoding']).toBe(encoding);
      const body = parse(decode(res.rawPayload).toString('utf8')) as ReturnType<typeof doc>;
      expect(body.number).toBe(CNP_PLACEHOLDER);
      expect(body.text).not.toContain(A);
    }
    const mcp = await built.app.inject({
      method: 'POST',
      url: '/api/v1/mcp',
      payload: {
        jsonrpc: '2.0',
        id: 'x',
        method: 'tools/call',
        params: { arguments: { cui: { eq: Number(A) } } },
      },
    });
    expect(mcp.statusCode).toBe(400);
    const bad = await built.app.inject({
      method: 'GET',
      url: `/api/v1/legal/documents/${A}%ZZ/render`,
    });
    expect(bad.statusCode).toBe(400);
    expect(bad.body).not.toContain(A);
  });

  it('legacy app: one mask at the root covers the mounted surface (registered once) and compresses masked', async () => {
    const app = await buildApp({
      fastifyOptions: { logger: false },
      deps: {
        budgetDb: makeFakeBudgetDb(),
        datasetRepo: makeFakeDatasetRepo(),
        config: makeTestConfig(),
        redesignKernelConfig: kernelConfig,
      },
    });
    apps.push(app);
    expect(app.hasDecorator('cnpMaskRegistered')).toBe(true);
    // The legacy topology: the mask at the root, compression in the mounted child scope (as
    // registerRedesignSurface registers it). Parent hooks run before the child's.
    await app.register(async (child) => {
      registerCnpMask(child); // finds the decorator: no second hook
      await registerCompression(child);
      child.get('/probe/json', () => doc());
    });
    await app.ready();
    const res = await app.inject({
      method: 'GET',
      url: '/probe/json',
      headers: { 'accept-encoding': 'gzip' },
    });
    expect(res.statusCode).toBe(200);
    expect(res.headers['content-encoding']).toBe('gzip');
    const body = parse(gunzipSync(res.rawPayload).toString('utf8')) as ReturnType<typeof doc>;
    expect(body.number).toBe(CNP_PLACEHOLDER);
    expect(body.text.slice(body.span.charStart, body.span.charEnd)).toBe(CNP_PLACEHOLDER);
    const mcp = await app.inject({
      method: 'POST',
      url: '/api/v1/mcp',
      payload: {
        jsonrpc: '2.0',
        id: 3,
        method: 'tools/call',
        params: { arguments: { q: `x ${A}` } },
      },
    });
    expect(mcp.statusCode).toBe(400);
    expect(mcp.json<{ id: number }>().id).toBe(3);
    const bad = await app.inject({ method: 'GET', url: `/probe/json/${A}%ZZ` });
    expect(bad.statusCode).toBe(400);
    expect(bad.body).not.toContain(A);
  });
});
