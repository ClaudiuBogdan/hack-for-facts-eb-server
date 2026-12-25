// eslint-disable-next-line import-x/no-unresolved -- SDK wildcard subpath exports
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
// eslint-disable-next-line import-x/no-unresolved -- SDK wildcard subpath exports
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { describe, expect, it } from 'vitest';

import { createApp } from '@/app/build-app.js';
import { buildRedesignApp } from '@/app/build-redesign-app.js';

import { makeTestConfig } from '../../fixtures/builders.js';
import { makeFakeBudgetDb, makeFakeDatasetRepo } from '../../fixtures/fakes.js';

import type { FastifyInstance } from 'fastify';

const endpoint = new URL('https://api.example.test/api/v1/mcp');
const clientOrigin = 'https://client.example.test';
const kernelConfig = {
  loadHiddenNames: () => Promise.resolve([]),
  prodDatabaseUrl: 'postgres://unused:unused@127.0.0.1:1/unused',
  meiliHost: '',
  meiliApiKey: '',
  opensearchUrl: '',
};

// Only HTTP I/O is replaced. Negotiation, headers, JSON-RPC correlation and
// result/schema validation run through the official SDK on both sides.
const injectFetch =
  (app: FastifyInstance) =>
  async (url: string | URL, init?: RequestInit): Promise<Response> => {
    const req = new Request(url, init);
    const res = await app.inject({
      method: req.method as 'GET' | 'POST' | 'DELETE',
      url: new URL(req.url).pathname,
      headers: Object.fromEntries(req.headers),
      ...(req.method === 'POST' ? { payload: await req.text() } : {}),
    });
    const headers = new Headers();
    for (const [name, value] of Object.entries(res.headers)) {
      if (value !== undefined) headers.set(name, String(value));
    }
    return new Response(res.body.length === 0 ? null : res.body, {
      status: res.statusCode,
      headers,
    });
  };

// The embedded case boots the full application graph, as in redesign-surface-mount.test.ts.
describe('MCP Streamable HTTP client', { timeout: 60_000 }, () => {
  it.each(['standalone', 'embedded'] as const)(
    'negotiates and reads tools and resources on the %s entrypoint',
    async (entrypoint) => {
      const app =
        entrypoint === 'standalone'
          ? (
              await buildRedesignApp({
                kernelConfig,
                modules: [],
                clientBaseUrl: clientOrigin,
                logLevel: 'silent',
              })
            ).app
          : await createApp({
              fastifyOptions: { logger: false },
              deps: {
                budgetDb: makeFakeBudgetDb(),
                datasetRepo: makeFakeDatasetRepo(),
                redesignKernelConfig: kernelConfig,
                config: makeTestConfig({
                  cors: { ...makeTestConfig().cors, clientBaseUrl: clientOrigin },
                }),
              },
            });
      const client = new Client({ name: 'transport-test', version: '1.0' });
      try {
        const preflight = await app.inject({
          method: 'OPTIONS',
          url: endpoint.pathname,
          headers: {
            origin: clientOrigin,
            'access-control-request-method': 'POST',
            'access-control-request-headers': 'mcp-protocol-version',
          },
        });
        expect(preflight.statusCode).toBe(204);
        expect(preflight.headers['access-control-allow-headers']).toContain('mcp-protocol-version');

        const transport = new StreamableHTTPClientTransport(endpoint, {
          fetch: injectFetch(app),
          requestInit: { headers: { origin: clientOrigin } },
        });
        // SDK 1.32 declares Transport.sessionId optional, but its stateless client exposes
        // a getter returning undefined. They are the SDK's own matching client and transport.
        await client.connect(transport as Parameters<Client['connect']>[0]);
        expect(transport.protocolVersion).toBeDefined();
        expect(client.getServerCapabilities()?.tools).toBeDefined();
        await client.ping();
        expect(client.getServerVersion()).toMatchObject({
          name: 'Transparenta.eu',
          title: 'Transparenta.eu',
          icons: [
            { src: 'https://transparenta.eu/logo.png', mimeType: 'image/png', sizes: ['415x395'] },
          ],
        });
        expect(client.getInstructions()).toContain('search_entities');
        expect(client.getServerCapabilities()?.tools?.listChanged).toBe(false);
        expect(client.getServerCapabilities()?.resources?.listChanged).toBe(false);
        const { tools } = await client.listTools();
        expect(tools.some((tool) => tool.name === 'search_entities')).toBe(true);
        // Empty discovery has a defined empty result and never needs a search backend.
        const empty = await client.callTool({ name: 'search_entities', arguments: { query: '' } });
        expect(empty.isError).not.toBe(true);
        expect(empty.structuredContent).toMatchObject({
          ok: true,
          kind: 'entity_search',
          items: [],
        });
        expect(empty.content).toEqual([
          { type: 'text', text: JSON.stringify(empty.structuredContent) },
        ]);
        const invalid = await client.callTool({ name: 'resolve_entity', arguments: {} });
        expect(invalid.isError).toBe(true);

        const { resources } = await client.listResources();
        const widget = resources.find((resource) => resource.name === 'entity-search-widget');
        if (widget === undefined) throw new Error('Expected the entity search widget');
        const { contents } = await client.readResource({ uri: widget.uri });
        expect(contents[0]?.mimeType).toBe('text/html;profile=mcp-app');

        for (const method of ['POST', 'GET', 'DELETE'] as const) {
          const denied = await app.inject({
            method,
            url: endpoint.pathname,
            headers: { origin: 'https://untrusted.example' },
            ...(method === 'POST' && { payload: { jsonrpc: '2.0', id: 2, method: 'ping' } }),
          });
          expect(denied.statusCode).toBe(403);
          expect(denied.headers['cache-control']).toBe('no-store');
        }
        const badVersion = await app.inject({
          method: 'POST',
          url: endpoint.pathname,
          headers: { 'mcp-protocol-version': 'unrecognized' },
          payload: { jsonrpc: '2.0', id: 3, method: 'ping' },
        });
        expect(badVersion.statusCode).toBe(400);
        expect(badVersion.json()).toMatchObject({ jsonrpc: '2.0', error: { code: -32000 } });
      } finally {
        await client.close();
        await app.close();
      }
    }
  );
});
