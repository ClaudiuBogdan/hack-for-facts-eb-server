import { describe, expect, it } from 'vitest';

import {
  BUDGET_BREAKDOWN_WIDGET_URI,
  BUDGET_COMPARISON_WIDGET_URI,
  BUDGET_RANKING_WIDGET_URI,
  BUDGET_TIMESERIES_WIDGET_URI,
  makeBudgetMcpResources,
} from '@/modules/budget/shell/mcp/widgets/resources.js';
import {
  insPopulationWidgetUri,
  insPopulationWidgetHtml,
} from '@/modules/ins-native/shell/mcp/widgets/ins-population.gen.js';
import {
  legalReferencesWidgetUri,
  legalReferencesWidgetHtml,
} from '@/modules/legal/shell/mcp/widgets/legal-references.gen.js';
import {
  pnrrProgressWidgetUri,
  pnrrProgressWidgetHtml,
} from '@/modules/pnrr/shell/mcp/widgets/pnrr-progress.gen.js';
import { evidenceGuide } from '@/modules/shared/shell/mcp/guides.js';
import { createMcpHttpDispatcher } from '@/modules/shared/shell/mcp/http-dispatch.js';
import { createKernelMcpServer } from '@/modules/shared/shell/mcp/server.js';
import {
  ENTITY_SEARCH_WIDGET_URI,
  ENTITY_SNAPSHOT_WIDGET_URI,
  makeKernelMcpResources,
} from '@/modules/shared/shell/mcp/widgets/resources.js';

import { promptPlans } from '../../fixtures/mcp-eval/optional-prompts.js';

import type { KernelMcpResource, KernelMcpTool } from '@/modules/shared/shell/mcp/types.js';

const widgets = new Map([
  ['search_entities', ENTITY_SEARCH_WIDGET_URI],
  ['get_entity_snapshot', ENTITY_SNAPSHOT_WIDGET_URI],
  ['rank_budget_entities', BUDGET_RANKING_WIDGET_URI],
  ['aggregate_budget_by_classification', BUDGET_BREAKDOWN_WIDGET_URI],
  ['get_budget_timeseries', BUDGET_TIMESERIES_WIDGET_URI],
  ['compare_budget_lines', BUDGET_COMPARISON_WIDGET_URI],
  ['compare_ins_population', insPopulationWidgetUri],
  ['get_pnrr_project_history', pnrrProgressWidgetUri],
  ['get_legal_act_links', legalReferencesWidgetUri],
]);

// Exercise the real transport. Synthetic results isolate the text fallback from database availability.
function fixture() {
  let calls = 0;
  const names = new Set([...promptPlans.flatMap((p) => p.needs), ...widgets.keys()]);
  const tools: KernelMcpTool[] = [...names].map((name) => {
    const uri = widgets.get(name);
    return {
      name,
      description: name,
      inputShape: {},
      ...(uri !== undefined && { ui: { resourceUri: uri } }),
      handler: async () => {
        calls++;
        return {
          ok: true,
          kind: name,
          summary: 'Partial coverage',
          item: { amount: null },
          link: 'https://example.test/record',
        };
      },
    };
  });
  async function rpc(
    method: string,
    params: object = {},
    {
      registry = tools,
      resources = [],
      examples = true,
      deny = false,
    }: {
      registry?: KernelMcpTool[];
      resources?: readonly KernelMcpResource[];
      examples?: boolean;
      deny?: boolean;
    } = {}
  ) {
    const dispatcher = createMcpHttpDispatcher(() =>
      createKernelMcpServer(registry, { includeExamples: examples }, resources, {
        gate: (_name, args) => (deny ? { kind: 'deny' } : { kind: 'allow', args }),
      })
    );
    try {
      const response = await dispatcher.dispatch({ jsonrpc: '2.0', id: 1, method, params });
      expect(response).not.toBeNull();
      return response;
    } finally {
      await dispatcher.close();
    }
  }
  return { tools, rpc, calls: () => calls };
}

describe('optional MCP surfaces', () => {
  it('exposes bilingual examples only with their model-visible dependencies, without calling tools', async () => {
    const { tools, rpc, calls } = fixture();
    const list = async (registry: KernelMcpTool[]) => {
      const result = (await rpc('prompts/list', {}, { registry }))?.result as {
        prompts: { name: string }[];
      };
      return result.prompts.map((p) => p.name).sort();
    };
    expect(await list(tools)).toEqual(promptPlans.map((p) => p.name).sort());
    for (const { name, needs } of promptPlans) {
      expect(await list(tools.filter((t) => needs.includes(t.name)))).toEqual([name]);
      const get = (language: string) => ({ name, arguments: { language } });
      const ro = await rpc('prompts/get', get('ro'));
      const en = await rpc('prompts/get', get('en'));
      for (const response of [ro, en])
        expect(response?.result).toMatchObject({
          messages: [
            { role: 'user', content: { type: 'text', text: expect.stringMatching(/\S/u) } },
          ],
        });
      expect(ro?.result).not.toEqual(en?.result);
      expect((await rpc('prompts/get', get('fr')))?.error).toBeDefined();
      expect((await rpc('prompts/get', get('ro'), { examples: false }))?.error).toBeDefined();
      for (const dep of needs) {
        const hidden: KernelMcpTool[] = tools.map((t) =>
          t.name === dep
            ? { ...t, ui: { resourceUri: 'ui://test/hidden', visibility: ['app'] } }
            : t
        );
        for (const registry of [hidden, tools.filter((t) => t.name !== dep)]) {
          const expected = promptPlans.filter((p) => !p.needs.includes(dep));
          expect(await list(registry)).toEqual(expected.map((p) => p.name).sort());
          expect((await rpc('prompts/get', get('en'), { registry }))?.error).toBeDefined();
        }
      }
    }
    expect(calls()).toBe(0);
  });

  it('keeps every card result usable without reading resources and preserves refusals', async () => {
    const { rpc, calls } = fixture();
    const resources = [
      ...makeKernelMcpResources(),
      ...makeBudgetMcpResources(),
      evidenceGuide,
      { name: 'population', uri: insPopulationWidgetUri, text: insPopulationWidgetHtml },
      { name: 'projects', uri: pnrrProgressWidgetUri, text: pnrrProgressWidgetHtml },
      { name: 'references', uri: legalReferencesWidgetUri, text: legalReferencesWidgetHtml },
    ];
    const plain = { examples: false };
    expect(await rpc('tools/list', {}, plain)).toEqual(await rpc('tools/list', {}, { resources }));
    for (const uri of [...widgets.values(), evidenceGuide.uri]) {
      const unavailable = await rpc('resources/read', { uri }, plain);
      expect(unavailable?.error).toBeDefined();
      expect(unavailable?.result).toBeUndefined();
    }
    const missing = await rpc(
      'resources/read',
      { uri: 'transparenta://guides/unknown' },
      { resources }
    );
    expect(missing?.error).toBeDefined();
    expect(missing?.result).toBeUndefined();
    expect(calls()).toBe(0);
    for (const [name, uri] of widgets) {
      const args = { name, arguments: {} };
      const fallback = await rpc('tools/call', args, plain);
      const data = {
        ok: true,
        kind: name,
        summary: 'Partial coverage',
        item: { amount: null },
        link: 'https://example.test/record',
      };
      expect(fallback?.result).toEqual({
        content: [{ type: 'text', text: JSON.stringify(data) }],
        structuredContent: data,
      });
      expect((await rpc('resources/read', { uri }, { resources }))?.result).toMatchObject({
        contents: [{ uri, mimeType: 'text/html;profile=mcp-app' }],
      });
      expect(await rpc('tools/call', args, { resources })).toEqual(fallback);
      const denied = await rpc('tools/call', args, { resources, deny: true });
      expect(denied?.result).toMatchObject({
        isError: true,
        structuredContent: { ok: false, errorCode: 'AUTH_REQUIRED' },
      });
      expect(JSON.stringify(denied)).not.toContain(data.link);
      expect(await rpc('tools/call', args, { ...plain, deny: true })).toEqual(denied);
    }
    expect(calls()).toBe(2 * widgets.size);
  });
});
