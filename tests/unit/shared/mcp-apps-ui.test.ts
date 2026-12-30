/**
 * MCP Apps (SEP-1865) surface: a tool with `ui` advertises the widget in
 * `_meta` (standard + legacy + ChatGPT alias keys), the kernel serves the
 * `ui://` resource with the MCP Apps mimetype, and a tool without `ui` stays
 * unchanged. Runs the REAL kernel server through the HTTP dispatcher.
 */

import { createHash } from 'node:crypto';

import { describe, expect, it } from 'vitest';
import { z } from 'zod';

import { makeBudgetMcpResources } from '@/modules/budget/shell/mcp/widgets/resources.js';
import { evidenceGuide } from '@/modules/shared/shell/mcp/guides.js';
import { createMcpHttpDispatcher } from '@/modules/shared/shell/mcp/http-dispatch.js';
import { createKernelMcpServer } from '@/modules/shared/shell/mcp/server.js';
import {
  ENTITY_SEARCH_WIDGET_URI,
  makeKernelMcpResources,
} from '@/modules/shared/shell/mcp/widgets/resources.js';

import type { KernelMcpResource, KernelMcpTool } from '@/modules/shared/shell/mcp/types.js';

const uiTool: KernelMcpTool = {
  name: 'search_entities',
  title: 'Căutare entități',
  ui: { resourceUri: ENTITY_SEARCH_WIDGET_URI },
  description: 'test tool with a widget',
  inputShape: { query: z.string() },
  handler: () => Promise.resolve({ ok: true, kind: 'entity_search', items: [] }),
};

const plainTool: KernelMcpTool = {
  name: 'resolve_entity',
  description: 'test tool without a widget',
  inputShape: { query: z.string() },
  handler: () => Promise.resolve({ ok: true, kind: 'entity_resolution' }),
};

const makeDispatcher = (resources: readonly KernelMcpResource[] = makeKernelMcpResources()) =>
  createMcpHttpDispatcher(() => createKernelMcpServer([uiTool, plainTool], {}, resources));

const rpc = async (
  dispatcher: ReturnType<typeof makeDispatcher>,
  method: string,
  params?: unknown
): Promise<Record<string, unknown>> => {
  const res = await dispatcher.dispatch({
    jsonrpc: '2.0',
    id: 1,
    method,
    ...(params !== undefined ? { params } : {}),
  });
  expect(res?.error).toBeUndefined();
  return res?.result as Record<string, unknown>;
};

describe('kernel MCP Apps surface', () => {
  it('offers only applicable user-selected examples and a non-widget reference, without reading data', async () => {
    let calls = 0;
    const dispatcher = createMcpHttpDispatcher(() =>
      createKernelMcpServer(
        [
          {
            ...uiTool,
            handler: async () => {
              calls++;
              return { ok: true, kind: 'test' };
            },
          },
        ],
        { includeExamples: true },
        [evidenceGuide]
      )
    );
    try {
      const initialized = await rpc(dispatcher, 'initialize', {
        protocolVersion: '2025-06-18',
        capabilities: {},
        clientInfo: { name: 'example', version: '1' },
      });
      expect(initialized['capabilities']).toMatchObject({
        prompts: { listChanged: false },
        resources: { listChanged: false },
        tools: { listChanged: false },
      });
      const listed = await rpc(dispatcher, 'prompts/list');
      expect(listed['prompts']).toEqual([expect.objectContaining({ name: 'choose-locality' })]);
      for (const [language, part] of [
        ['ro', 'primăria'],
        ['en', 'town hall'],
      ] as const) {
        const result = await rpc(dispatcher, 'prompts/get', {
          name: 'choose-locality',
          arguments: { language },
        });
        expect(result['messages']).toEqual([
          {
            role: 'user',
            content: { type: 'text', text: expect.stringMatching(new RegExp(part, 'i')) },
          },
        ]);
      }
      const resource = await rpc(dispatcher, 'resources/read', { uri: evidenceGuide.uri });
      expect(resource['contents']).toEqual([
        { uri: evidenceGuide.uri, mimeType: 'text/markdown', text: evidenceGuide.text },
      ]);
      expect(calls).toBe(0);
    } finally {
      await dispatcher.close();
    }
  });

  it('advertises the resources capability only when resources exist', async () => {
    const withResources = await rpc(makeDispatcher(), 'initialize', {
      protocolVersion: '2025-06-18',
      capabilities: {},
      clientInfo: { name: 't', version: '0' },
    });
    expect((withResources['capabilities'] as Record<string, unknown>)['resources']).toBeDefined();

    const withoutResources = await rpc(makeDispatcher([]), 'initialize', {
      protocolVersion: '2025-06-18',
      capabilities: {},
      clientInfo: { name: 't', version: '0' },
    });
    expect(
      (withoutResources['capabilities'] as Record<string, unknown>)['resources']
    ).toBeUndefined();
  });

  it('publishes widget metadata on the UI tool: standard, legacy, and openai alias keys', async () => {
    const result = await rpc(makeDispatcher(), 'tools/list');
    const tools = result['tools'] as Record<string, unknown>[];

    const search = tools.find((t) => t['name'] === 'search_entities');
    const searchMeta = search?.['_meta'] as Record<string, unknown> | undefined;
    expect(search?.['title']).toBe('Căutare entități');
    expect(searchMeta?.['ui']).toEqual({ resourceUri: ENTITY_SEARCH_WIDGET_URI });
    expect(searchMeta?.['ui/resourceUri']).toBe(ENTITY_SEARCH_WIDGET_URI);
    expect(searchMeta?.['openai/outputTemplate']).toBe(ENTITY_SEARCH_WIDGET_URI);
    // The server is read-only by contract — UI tools must say so to hosts.
    expect(search?.['annotations']).toMatchObject({
      title: 'Căutare entități',
      readOnlyHint: true,
      destructiveHint: false,
    });

    const resolve = tools.find((t) => t['name'] === 'resolve_entity');
    expect(resolve?.['_meta']).toBeUndefined();
    expect(resolve?.['title']).toBe('Resolve Entity');
    expect(resolve?.['annotations']).toMatchObject({
      title: 'Resolve Entity',
      readOnlyHint: true,
      destructiveHint: false,
    });
  });

  it('serves the shared and budget widgets with the configured client origin and no network permissions', async () => {
    const base = 'https://client.example/test';
    const fixtures = [...makeKernelMcpResources(base), ...makeBudgetMcpResources(base)];
    const dispatcher = makeDispatcher(fixtures);
    const list = await rpc(dispatcher, 'resources/list');
    const listed = list['resources'] as { uri: string; mimeType: string }[];
    expect(listed.map((r) => r.uri).sort()).toEqual(fixtures.map((r) => r.uri).sort());
    for (const widget of listed) {
      expect(widget.mimeType).toBe('text/html;profile=mcp-app');
      const read = await rpc(dispatcher, 'resources/read', { uri: widget.uri });
      const contents = read['contents'] as { mimeType: string; text: string }[];
      expect(contents[0]).not.toHaveProperty('_meta.ui.domain');
      expect(contents[0]).toMatchObject({
        mimeType: widget.mimeType,
        _meta: {
          ui: {
            prefersBorder: false,
            csp: { connectDomains: [], resourceDomains: [] },
          },
          'openai/widgetDomain': 'https://client.example',
          'openai/ui': { availableDisplayModes: ['inline'] },
          'openai/widgetDescription': expect.any(String),
        },
      });
      const digest = createHash('sha256')
        .update(contents[0]?.text ?? '')
        .digest('hex')
        .slice(0, 12);
      expect(widget.uri.endsWith(`.${digest}.html`)).toBe(true);
      expect(contents[0]?.text).toContain('<script>');
      expect(contents[0]?.text).not.toMatch(/<(?:script|iframe)\s+src=/iu);
    }
  });

  it('reads the exact widget addresses retained in earlier tool descriptors', async () => {
    const previous = [
      ['entity-search-widget', 'ui://transparenta/entity-search.304ef05861e1.html'],
      ['entity-snapshot-widget', 'ui://transparenta/entity-snapshot.5e8ac73ab93a.html'],
      ['budget-ranking-widget', 'ui://transparenta/budget-ranking.33b248baa9e6.html'],
      ['budget-timeseries-widget', 'ui://transparenta/budget-timeseries.8656194e51a4.html'],
      ['budget-ranking-widget', 'ui://transparenta/budget-ranking.a7e9d5e91923.html'],
      ['budget-breakdown-widget', 'ui://transparenta/budget-breakdown.0eeecdb04b0f.html'],
      ['budget-timeseries-widget', 'ui://transparenta/budget-timeseries.4ba45cd1d206.html'],
      ['entity-search-widget', 'ui://transparenta/entity-search.53815a23bf40.html'],
      ['entity-search-widget', 'ui://transparenta/entity-search.115e086e845f.html'],
      ['entity-snapshot-widget', 'ui://transparenta/entity-snapshot.5fbd08633c62.html'],
      ['entity-snapshot-widget', 'ui://transparenta/entity-snapshot.17f45419cdd3.html'],
      ['entity-snapshot-widget', 'ui://transparenta/entity-snapshot.98fdcb08e17e.html'],
      ['budget-ranking-widget', 'ui://transparenta/budget-ranking.2f622c695905.html'],
      ['budget-ranking-widget', 'ui://transparenta/budget-ranking.36223f112e30.html'],
      ['budget-timeseries-widget', 'ui://transparenta/budget-timeseries.47d0f23a85bb.html'],
      ['budget-breakdown-widget', 'ui://transparenta/budget-breakdown.3ec08503ed43.html'],
    ] as const;
    const resources = [...makeKernelMcpResources(), ...makeBudgetMcpResources()];
    const dispatcher = makeDispatcher(resources);
    for (const [name, oldUri] of previous) {
      const current = resources.find((resource) => resource.name === name);
      expect(current?.uri).not.toBe(oldUri);
      const result = await rpc(dispatcher, 'resources/read', { uri: oldUri });
      expect(result['contents']).toEqual([
        expect.objectContaining({
          uri: oldUri,
          mimeType: 'text/html;profile=mcp-app',
          text: current?.text,
        }),
      ]);
    }
    const unknown = await dispatcher.dispatch({
      jsonrpc: '2.0',
      id: 1,
      method: 'resources/read',
      params: { uri: 'ui://transparenta/entity-search.000000000000.html' },
    });
    expect(unknown?.error).toBeDefined();
  });

  it('content-hashes the widget URI so a changed bundle changes the cache key', () => {
    expect(ENTITY_SEARCH_WIDGET_URI).toMatch(
      /^ui:\/\/transparenta\/entity-search\.[0-9a-f]{12}\.html$/
    );
  });
});

describe('kernel MCP tool error boundary', () => {
  it('returns safe failures in both representations and logs only the registered tool name', async () => {
    const failedTools: string[] = [];
    const cases: KernelMcpTool[] = [
      {
        ...plainTool,
        name: 'read_throw',
        handler: () => Promise.reject(new Error('fixture-private-detail')),
      },
      {
        ...plainTool,
        name: 'read_database',
        handler: () =>
          Promise.resolve({
            ok: false,
            kind: 'lookup',
            errorType: 'Database',
            error: 'fixture-private-detail',
            item: 'private row',
          }),
      },
      {
        ...plainTool,
        name: 'read_upstream',
        handler: () =>
          Promise.resolve({
            ok: false,
            kind: 'lookup',
            errorType: 'Upstream',
            error: 'fixture-private-detail',
          }),
      },
    ];
    const dispatcher = createMcpHttpDispatcher(() =>
      createKernelMcpServer(cases, {}, [], {
        onToolError: (name) => {
          failedTools.push(name);
        },
      })
    );
    try {
      for (const tool of cases) {
        const result = await rpc(dispatcher, 'tools/call', {
          name: tool.name,
          arguments: { query: 'fixture' },
        });
        expect(result['isError']).toBe(true);
        const structured = result['structuredContent'];
        expect(structured).toMatchObject({
          ok: false,
          errorCode: tool.name === 'read_upstream' ? 'BAD_GATEWAY' : 'INTERNAL_SERVER_ERROR',
        });
        expect(result['content']).toEqual([{ type: 'text', text: JSON.stringify(structured) }]);
        expect(JSON.stringify(result)).not.toMatch(/fixture-private-detail|private row/u);
      }
      expect(failedTools).toEqual(cases.map((tool) => tool.name));
    } finally {
      await dispatcher.close();
    }
  });
});
