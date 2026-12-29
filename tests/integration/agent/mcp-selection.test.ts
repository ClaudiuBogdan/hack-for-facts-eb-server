import { streamText, stepCountIs, type LanguageModel } from 'ai';
import { expect, it } from 'vitest';
import { z } from 'zod';

import { buildToolIndex } from '@/modules/agent/core/select-tools.js';
import { makeToolRouter } from '@/modules/agent/shell/tools/tool-turn.js';
import { withCnpMaskedOutput, type KernelMcpTool } from '@/modules/shared/index.js';

import { report, measure, catalogChecks } from '../../../scripts/mcp-eval/report.js';
import { buildAllSourcesApp } from '../../fixtures/all-sources-app.js';
import { readCatalog } from '../../fixtures/mcp-eval/catalog.js';
import metadata from '../../fixtures/mcp-eval/metadata.json' with { type: 'json' };

it('lets the host sandbox every card and retains the public link origin for ChatGPT', async () => {
  const app = await buildAllSourcesApp(true, undefined, {
    PROD_CLIENT_BASE_URL: 'https://client.example',
  });
  const rpc = async (method: string, params: object = {}) => {
    const response = await app.inject({
      method: 'POST',
      url: '/api/v1/mcp',
      headers: { accept: 'application/json, text/event-stream' },
      payload: { jsonrpc: '2.0', id: 1, method, params },
    });
    expect(response.statusCode).toBe(200);
    return response.json<{ result: { resources?: { uri: string }[]; contents?: unknown[] } }>()
      .result;
  };
  try {
    const widgets =
      (await rpc('resources/list')).resources?.filter((r) => r.uri.startsWith('ui://')) ?? [];
    expect(widgets).toHaveLength(9);
    for (const widget of widgets) {
      const { uri } = widget;
      expect(widget, uri).not.toHaveProperty('_meta.ui.domain');
      const [item] = (await rpc('resources/read', { uri })).contents ?? [];
      expect(item, uri).not.toHaveProperty('_meta.ui.domain');
      expect(item, uri).toMatchObject({
        uri,
        mimeType: 'text/html;profile=mcp-app',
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
    }
  } finally {
    await app.close();
  }
});

it('keeps every configured tool reachable, with or without legacy procurement, and all widget links', async () => {
  const tools = await readCatalog();
  const names = tools.map((t) => t.name);
  expect(new Set(names).size).toBe(names.length);
  const result = report(tools);
  expect(result.metadata.invalidIds).toEqual([]);
  expect(result.metadata.misses).toEqual([]);
  expect(Object.keys(metadata.before).sort()).toEqual(Object.keys(metadata.examples).sort());
  for (const [name, args] of Object.entries(metadata.examples)) {
    const tool = tools.find((entry) => entry.name === name);
    if (tool === undefined) throw new Error('Unregistered metadata example');
    expect(tool).toMatchObject({ annotations: { title: tool.title } });
    const schema = z.fromJSONSchema(tool.inputSchema);
    expect(schema.parse(args)).toEqual(args);
    if (name === 'get_legal_node') {
      expect(tool.inputSchema).toMatchObject({
        properties: { path: { description: expect.stringMatching(/exact node path/iu) } },
      });
    }
  }
  expect(result.metadata.discovery).toHaveLength(8);
  expect(result.metadata.confirmation.discovery).toHaveLength(8);
  expect(result.metadata.confirmation.discovery.every((r) => r.reachable)).toBe(true);
  expect(result.metadata.confirmation.misses.every((r) => r.reachable)).toBe(true);
  // A replay of the original labels must recover the recorded baseline ranks.
  const previous = tools.map((tool) => {
    const old = Object.entries(metadata.before).find(([name]) => name === tool.name)?.[1];
    return old === undefined ? tool : { ...tool, title: old.title, description: old.description };
  });
  const replay = report(previous).metadata;
  expect(result.metadata.discovery.map((r) => r.previousRank)).toEqual(
    replay.discovery.map((r) => r.rank)
  );
  expect(result.metadata.confirmation.discovery.map((r) => r.previousRank)).toEqual(
    replay.confirmation.discovery.map((r) => r.rank)
  );
  expect(result.metadata.discovery.every((r) => r.selected && r.reachable)).toBe(true);
  expect(result.descriptorTopThree).toBeGreaterThanOrEqual(7);
  expect(result.validationMisses).toEqual([]);
  expect(result.discovery.filter((row) => !row.selected || !row.reachable)).toEqual([]);
  expect(result.checks).toEqual({
    unregistered: [],
    unclassified: [],
    duplicateOwners: [],
    unreachable: [],
  });
  for (const score of result.scores) {
    expect(score.first * 100).toBeGreaterThanOrEqual(95 * score.questions);
    expect(score.reachable).toBe(score.questions);
    if (score.arm !== 'full') expect(score.maxInitial).toBeLessThanOrEqual(5);
  }
  const legacy = ['search_procurement_contracts', 'search_procurement_direct_acquisitions'];
  const standard = names.filter((name) => !legacy.includes(name));
  expect(catalogChecks(standard).unreachable).toEqual([]);
  expect(measure(standard).filter((r) => !r.reachable)).toEqual([]);
  expect(
    tools
      .filter((t) => t._meta?.ui?.resourceUri !== undefined)
      .map((t) => t.name)
      .sort()
  ).toEqual([
    'aggregate_budget_by_classification',
    'compare_budget_lines',
    'compare_ins_population',
    'get_budget_timeseries',
    'get_entity_snapshot',
    'get_legal_act_links',
    'get_pnrr_project_history',
    'rank_budget_entities',
    'search_entities',
  ]);
  const router = buildToolIndex(standard);
  // A single date needs the ordinary series and its two lookups, even when the
  // municipality name is also relevant to the institution directory.
  for (const prompt of [
    'Câți locuitori după domiciliu avea municipiul Sibiu la 1 ianuarie 2024?',
    'How many inhabitants by domicile did Sibiu municipality have on 1 January 2024?',
    'What was the population by domicile in Sibiu municipality on 1 January 2024?',
  ]) {
    expect(router.select(prompt).initial, prompt).toEqual(
      expect.arrayContaining(['search_ins_datasets', 'resolve_ins_territory', 'get_ins_series'])
    );
  }
  // Keep the first budget calculation available alongside discovery. A company or
  // a state appropriation can also report income, with a different source.
  for (const [tool, question] of [
    [
      'compare_ins_population',
      'Cum a evoluat populația după domiciliu pe județe între 2021 și 2026?',
    ],
    [
      'compare_ins_population',
      'Map the change in population by domicile for Cluj County localities in 2021 and 2026.',
    ],
    [
      'aggregate_budget_by_classification',
      'Care sunt primele trei capitole de cheltuieli din execuția bugetară anuală?',
    ],
    [
      'aggregate_budget_by_classification',
      'Show annual budget execution for transport by economic code.',
    ],
    [
      'get_budget_commitment_periods',
      'Care sunt intervalele de raportare pentru fiecare angajament bugetar?',
    ],
    [
      'get_budget_commitment_periods',
      "What is the latest month in the institution's commitment returns?",
    ],
    [
      'aggregate_budget_by_classification',
      'Care sunt cele mai mari trei grupe de cheltuieli din execuția bugetară?',
    ],
    [
      'aggregate_budget_by_classification',
      'Which expense categories account for most of the reported spending?',
    ],
    ['get_ins_series', 'The INS series for resident population in 2024.'],
    ['get_ins_series', 'Seria INS POP105A pentru populația rezidentă în 2024.'],
    ['get_company_financials', "Show total income in this firm's latest public accounts."],
    ['get_budget_approved_series', 'Plot approved state income across annual budget laws.'],
  ] as const) {
    expect(router.select(question).initial, question).toContain(tool);
  }
  for (const query of [
    'For legal acts, show the first two subject counts.',
    'List the missing NGO filings.',
    'What percentage of direct purchases have a published total?',
    'Primele două localități cu date lipsă despre populație.',
  ]) {
    expect(router.select(query).initial.some((name) => name.includes('_primarii_'))).toBe(false);
  }
  expect(router.select('Count distinct legal acts by subject.').initial).toContain(
    'count_legal_acts'
  );
  expect(names).not.toContain('expand_tools');
}, 120_000);

it('binds only the active set on the provider wire and uses the real SDK parser across steps', async () => {
  const invoked: string[] = [];
  const observed: string[][] = [];
  const names = [
    'search_entities',
    'get_entity_snapshot',
    'resolve_entity',
    'resolve_reference_filter',
    'search_reference_public_entities',
    'get_pnrr_status',
    'aggregate_pnrr_payments',
  ];
  const registry = names.map((name): KernelMcpTool =>
    withCnpMaskedOutput({
      name,
      description: name,
      inputShape: { q: z.string() },
      strictInput: true,
      handler: async ({ q }) => {
        invoked.push(name);
        return { ok: true, kind: 'status', item: { q }, link: 'https://transparenta.eu/' };
      },
    })
  );
  const router = makeToolRouter(registry, true);
  const question = 'Which municipality or county council?';
  const turn = router.start(question, []);
  const model: LanguageModel = {
    specificationVersion: 'v4',
    provider: 'fixture',
    modelId: 'wire',
    supportedUrls: {},
    doGenerate: async () => {
      throw new Error('unexpected generate');
    },
    doStream: async ({ tools, prompt }) => {
      const step = observed.length;
      observed.push(tools?.map((t) => t.name) ?? []);
      const evidence = JSON.stringify(prompt).includes('fixture-release');
      return {
        stream: new ReadableStream({
          start(controller) {
            if (step < 2) {
              controller.enqueue({
                type: 'tool-call',
                toolCallId: 'c' + String(step),
                toolName: step === 0 ? 'expand_tools' : 'get_pnrr_status',
                input: JSON.stringify(
                  step === 0 ? { pack: 'pnrr-projects' } : { q: 'fixture-release' }
                ),
              });
            } else {
              controller.enqueue({ type: 'text-start', id: 'final' });
              controller.enqueue({
                type: 'text-delta',
                id: 'final',
                delta: evidence ? 'Grounded.' : 'Missing.',
              });
              controller.enqueue({ type: 'text-end', id: 'final' });
            }
            controller.enqueue({
              type: 'finish',
              finishReason:
                step < 2
                  ? { unified: 'tool-calls', raw: 'tool_calls' }
                  : { unified: 'stop', raw: 'stop' },
              usage: {
                inputTokens: { total: 10, noCache: 7, cacheRead: 3, cacheWrite: 0 },
                outputTokens: { total: 1, text: 1, reasoning: 0 },
              },
            });
            controller.close();
          },
        }),
      };
    },
  };
  if (turn.prepareStep === undefined) throw new Error('selection missing');
  const result = streamText({
    model,
    tools: turn.tools,
    prepareStep: turn.prepareStep,
    prompt: question,
    stopWhen: stepCountIs(4),
  });
  expect(await result.text).toBe('Grounded.');
  expect((await result.usage).inputTokens).toBe(30);
  expect(observed[0]).toContain('expand_tools');
  expect(observed[0]).not.toContain('get_pnrr_status');
  expect(observed[1]).toContain('get_pnrr_status');
  expect(observed[1]).not.toContain('expand_tools');
  expect(observed.flat()).not.toContain('aggregate_pnrr_payments');
  expect(invoked).toEqual(['get_pnrr_status']);
});
