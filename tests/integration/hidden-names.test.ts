import { Readable } from 'node:stream';
import { gunzipSync } from 'node:zlib';

import fastifyLib, { type FastifyInstance } from 'fastify';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';

import { buildRedesignApp } from '@/app/build-redesign-app.js';
import { registerCnpMask } from '@/app/cnp-mask.js';
import { HIDDEN_SEARCH_WORD, makeHiddenNames } from '@/common/privacy/hidden-names.js';
import { legalAnalyticsEtag } from '@/modules/legal/shell/rest/analytics-routes.js';
import { withCnpMaskedOutput, type KernelConfig } from '@/modules/shared/index.js';

import cases from '../fixtures/hidden-names/cases.json' with { type: 'json' };
import typing from '../fixtures/hidden-names/searches.json' with { type: 'json' };

const name = 'Exemplescu Hadasa';
const masked = '[nume***********]';
const entry = { id: '1', requestNo: '2027-001', name, context: null, liftedOn: null };
const logs: unknown[] = [];
const kernelConfig = {
  prodDatabaseUrl: 'postgres://unused:unused@127.0.0.1:1/unused',
  meiliHost: '',
  meiliApiKey: '',
  opensearchUrl: '',
  logger: {
    info: (data: unknown) => logs.push(data),
    error: (data: unknown) => logs.push(data),
    debug: () => undefined,
    warn: () => undefined,
  },
};
const received: unknown[] = [];
const echo = (q: unknown) => {
  received.push(q);
  return typeof q === 'string' ? q : name;
};
const resolve = (_root: unknown, args: { q?: string }) => echo(args.q);
let instance: FastifyInstance | undefined;
afterEach(async () => {
  await instance?.close();
  instance = undefined;
  logs.length = 0;
  received.length = 0;
});

const build = async (loadHiddenNames: NonNullable<KernelConfig['loadHiddenNames']>) => {
  const built = await buildRedesignApp({
    logLevel: 'silent',
    modules: [],
    kernelConfig: { ...kernelConfig, loadHiddenNames },
    graphqlSlices: [
      {
        source: 'probe',
        typeDefs:
          'extend type Query { probe(q: String): String! } type Mutation { save(q: String): String! }',
      },
    ],
    graphqlResolvers: { Query: { probe: resolve }, Mutation: { save: resolve } },
    mcpTools: [
      {
        name: 'probe',
        description: 'Returns text',
        inputShape: { q: z.string().optional() },
        handler: (args) => {
          const item = echo(args['q']);
          if (args['q'] === undefined) return Promise.resolve({ ok: true, kind: 'probe', item });
          const encoded = Array.from(
            Buffer.from(item),
            (byte) => '%' + byte.toString(16).toUpperCase()
          ).join('');
          return Promise.resolve({
            ok: true,
            kind: 'probe',
            item,
            query: item,
            link: 'https://exemplu.ro/?q=' + encoded,
          });
        },
      },
    ],
  });
  const { app } = built;
  instance = app;
  app.get<{ Querystring: { q: string } }>('/search', (request) => ({
    q: echo(request.query.q),
    title: request.query.q.toUpperCase(),
    link: '/?q=' + request.query.q,
  }));
  for (const path of ['/api/v1/webhooks/probe', '/api/v1/agent/chat', '/other']) {
    app.post(path, (request) => ({ q: echo(request.body) }));
  }
  app.get('/text', () => name);
  app.get('/csv', (_request, reply) => reply.type('text/csv').send('1,' + name + ',ș'));
  app.get('/stream', (_request, reply) =>
    reply.type('text/plain').send(Readable.from(['ș Exem', 'plescu Hadasa']))
  );
  app.get('/large', () => ({ text: name + ' ș'.repeat(1024) }));
  await app.ready();
  return built;
};

describe('the list of hidden names', () => {
  it('loads the next list after 60 seconds', async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    try {
      let active = false;
      const { app } = await build(() => Promise.resolve(active ? [entry] : []));
      active = true;
      await vi.advanceTimersByTimeAsync(59999);
      expect((await app.inject('/text')).body).toBe(name);
      await vi.advanceTimersByTimeAsync(1);
      expect((await app.inject('/text')).body).toBe(masked);
      await app.close();
      instance = undefined;
    } finally {
      vi.useRealTimers();
    }
  });

  it('shares one list with the parent and logs only request numbers and a count', async () => {
    const lines: string[] = [];
    const app = fastifyLib({
      logger: {
        stream: {
          write: (line: string) => {
            lines.push(line);
          },
        },
      },
      disableRequestLogging: true,
    });
    instance = app;
    registerCnpMask(app);
    app.get('/parent', () => [name, name]);
    await app.register(async (child) => {
      const snapshot = { ...makeHiddenNames([entry]), version: 'v' };
      registerCnpMask(child).read = () => snapshot;
    });
    const answer = await app.inject('/parent');
    expect(answer.json()).toEqual([masked, masked]);
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain('"count":2');
    expect(lines[0]).toContain(entry.requestNo);
    expect(lines[0]).not.toContain(name);
  });

  it('skips the UTF-8 check when there are no hidden names', async () => {
    const app = fastifyLib();
    instance = app;
    const empty = { ...makeHiddenNames([]), version: 'v' };
    registerCnpMask(app).read = () => empty;
    const bytes = Buffer.from([0xff]);
    app.get('/buffer', (_request, reply) => reply.type('text/plain').send(bytes));
    const answer = await app.inject('/buffer');
    expect(answer.statusCode).toBe(200);
    expect(answer.rawPayload).toEqual(bytes);
  });

  it('loads the list with punctuation and skips entries without two words', async () => {
    const { app, kernel } = await build(() =>
      Promise.resolve([
        { ...entry, id: '2', name: 'Exemplescu{ Hadasa' },
        { ...entry, id: '3', name: '.. ..' },
        { ...entry, id: '4', name: 'Dasulescu Petroneta Eusebia' },
      ])
    );
    expect((await app.inject('/text')).body).toBe(masked);
    expect(kernel.hiddenNames.read().maskText('Dasulescu Petroneta Eusebia').count).toBe(1);
  });

  it('requires a first read and never reports the failed value', async () => {
    await expect(build(() => Promise.reject(new Error(name)))).rejects.toThrow(
      'list of hidden names'
    );
    expect(logs).toEqual(['Failed to read the list of hidden names']);
  });

  it('publishes a whole read, keeps it after a failure, and sees lifted entries', async () => {
    let calls = 0;
    let failed = false;
    let rows: (Omit<typeof entry, 'liftedOn'> & { liftedOn: string | null })[] = [];
    const { app, kernel } = await build(async () => {
      calls++;
      if (failed) throw new Error(name);
      return rows;
    });
    const { refresh, read } = kernel.hiddenNames;
    const tag = () => legalAnalyticsEtag('7', 'key', read().version);
    const get = async () => (await app.inject('/text')).body;
    const initial = tag();
    expect(await get()).toBe(name);
    rows = [entry];
    await Promise.all([refresh(), refresh()]);
    expect(calls).toBe(2);
    expect(await get()).toBe(masked);
    const active = tag();
    expect(active).not.toBe(initial);
    failed = true;
    await refresh();
    expect(await get()).toBe(masked);
    expect(tag()).toBe(active);
    expect(logs).toEqual(['Failed to read the list of hidden names']);
    failed = false;
    rows = [{ ...entry, liftedOn: '2027-01-02' }];
    await refresh();
    expect(tag()).not.toBe(active);
    expect(await get()).toBe(name);
    await app.close();
    instance = undefined;
    await refresh();
    expect(calls).toBe(4);
  });

  it('masks JSON, CSV, streams, compressed replies and both forms of a tool result', async () => {
    const { app, kernel } = await build(() => Promise.resolve([entry]));
    expect((await app.inject('/csv')).body).toBe('1,' + masked + ',ș');
    expect((await app.inject('/stream')).body).toBe('ș ' + masked);
    const zipped = await app.inject({ url: '/large', headers: { 'accept-encoding': 'gzip' } });
    expect(gunzipSync(zipped.rawPayload).toString()).toContain(masked);
    const gql = await app.inject({
      method: 'POST',
      url: '/api/v1/graphql',
      payload: { query: '{ probe }' },
    });
    expect(gql.json()).toEqual({ data: { probe: masked } });
    const rpc = await app.inject({
      method: 'POST',
      url: '/api/v1/mcp',
      payload: {
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/call',
        params: { name: 'probe', arguments: {} },
      },
    });
    expect(rpc.body.split(masked)).toHaveLength(3);
    expect(logs).toEqual([{ count: 1, requestNos: [entry.requestNo] }]);
    const tool = withCnpMaskedOutput(
      {
        name: 'probe',
        description: 'Returns text',
        inputShape: {},
        handler: () => Promise.resolve({ ok: true, kind: 'probe', items: [{ [name]: name }] }),
      },
      { hiddenNames: kernel.hiddenNames.read }
    );
    expect((await tool.handler({})).items).toEqual([{ [masked]: masked }]);
  });
});

describe('search inputs', () => {
  const post = (url: string, payload: object) => {
    if (instance === undefined) throw new Error('Missing app');
    return instance.inject({ method: 'POST', url, payload });
  };
  const gql = '/api/v1/graphql';
  const query = 'query Read($q:String){ probe(q:$q) }';

  const searches = [
    ...cases.searches,
    ...typing.searches.map((test) => ({ ...test, list: [entry] })),
    ...typing.threeWords.map((test) => ({
      ...test,
      list: [{ ...entry, name: 'Mureșulescu Iboya-Țina' }],
    })),
  ];
  it.each(searches)('$in through REST, GraphQL and MCP', async ({ list, in: q, out }) => {
    const { app } = await build(() => Promise.resolve(list.map((row) => ({ ...entry, ...row }))));
    const expected = out.replace('{T}', HIDDEN_SEARCH_WORD);
    const answers = [
      await app.inject('/search?q=' + encodeURIComponent(q)),
      await app.inject('/search?' + new URLSearchParams({ q }).toString()),
      await post(gql, { query, variables: { q } }),
      await post(gql, { query: '{ probe(q:' + JSON.stringify(q) + ') }' }),
      await app.inject(
        gql + '?' + new URLSearchParams({ query, variables: JSON.stringify({ q }) }).toString()
      ),
      await post('/api/v1/mcp', {
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/call',
        params: { name: 'probe', arguments: { q } },
      }),
    ];
    for (const response of answers) {
      expect(response.statusCode).toBe(200);
      expect(response.body.toLowerCase()).not.toContain(HIDDEN_SEARCH_WORD);
      expect(response.body).toContain(out.replace('{T}', '[nume]'));
    }
    expect(received).toEqual(answers.map(() => expected));
  });

  it('hides the echoed query and its encoded link in both tool outputs', async () => {
    await build(() => Promise.resolve([entry]));
    const response = await post('/api/v1/mcp', {
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: { name: 'probe', arguments: { q: typing.echo.in } },
    });
    const { query, link, encoded } = typing.echo;
    expect(received).toEqual([HIDDEN_SEARCH_WORD]);
    expect(response.body.toLowerCase()).not.toContain(HIDDEN_SEARCH_WORD);
    expect(response.body.toLowerCase()).not.toContain(encoded.toLowerCase());
    expect(response.json()).toMatchObject({
      result: {
        structuredContent: { query, link },
        content: [{ text: expect.stringContaining(link) }],
      },
    });
  });

  it('keeps mutation values, agent chat, webhooks and other POST bodies', async () => {
    await build(() => Promise.resolve([entry]));
    const mutation = 'mutation Write($q:String){ a:save(q:$q) b:save(q:"Exemplescu Hadasa") }';
    const result = await post(gql, {
      query: query + ' ' + mutation,
      operationName: 'Write',
      variables: { q: name },
    });
    expect(result.json()).toEqual({ data: { a: masked, b: masked } });
    for (const path of ['/api/v1/webhooks/probe', '/api/v1/agent/chat', '/other'])
      await post(path, { q: name });
    expect(received).toEqual([name, name, { q: name }, { q: name }, { q: name }]);
  });

  it('accepts accented and unaccented query links in both orders', async () => {
    const { app } = await build(() =>
      Promise.resolve([{ ...entry, name: 'Mureșulescu Iboya-Țina' }])
    );
    for (const q of ['MUREȘULESCU IBOYA-ȚINA', 'iboya tina muresulescu']) {
      const result = await app.inject('/search?' + new URLSearchParams({ q }).toString());
      expect(result.json()).toEqual({ q: '[nume]', title: '[nume]', link: '/?q=[nume]' });
    }
    expect(received).toEqual([HIDDEN_SEARCH_WORD, HIDDEN_SEARCH_WORD]);
  });
});
