import { streamText, stepCountIs, type LanguageModel } from 'ai';
import { expect, it } from 'vitest';
import { z } from 'zod';

import { makeToolRouter } from '@/modules/agent/shell/tools/tool-turn.js';
import { withCnpMaskedOutput, type KernelMcpTool } from '@/modules/shared/index.js';

import { report, measure, catalogChecks } from '../../../scripts/mcp-eval/report.js';
import { readCatalog } from '../../fixtures/mcp-eval/catalog.js';

it('keeps every configured tool reachable, with or without legacy procurement, and all five widget links', async () => {
  const tools = await readCatalog();
  const names = tools.map((t) => t.name);
  expect(new Set(names).size).toBe(names.length);
  const result = report(tools);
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
    'get_budget_timeseries',
    'get_entity_snapshot',
    'rank_budget_entities',
    'search_entities',
  ]);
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
