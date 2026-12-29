import { generateText } from 'ai';
import { describe, expect, it } from 'vitest';
import { z } from 'zod';

import { kernelToolsToAiTools } from '@/modules/agent/index.js';
import { makeLegalMcpTools, type LegalMcpDeps } from '@/modules/legal/shell/mcp/tools.js';
import {
  makeParliamentMcpTools,
  type ParliamentMcpDeps,
} from '@/modules/parliament/shell/mcp/tools.js';
import { makePnrrMcpTools, type PnrrMcpDeps } from '@/modules/pnrr/shell/mcp/tools.js';
import {
  createMcpHttpDispatcher,
  hasEmptyMcpCondition,
  kernelToolInputSchema,
  type KernelMcpTool,
} from '@/modules/shared/index.js';
import { createKernelMcpServer } from '@/modules/shared/shell/mcp/server.js';

const strictTool = (onCall: () => void): KernelMcpTool => ({
  name: 'strict_test_tool',
  description: 'Strict transport validation fixture.',
  strictInput: true,
  inputShape: {
    shape: z.literal('stats'),
    scope: z.object({ authorityCui: z.string().optional() }).strict().optional(),
  },
  handler: () => {
    onCall();
    return Promise.resolve({ ok: true, kind: 'test' });
  },
});

const toolCallModel = (input: Readonly<Record<string, unknown>>, toolName = 'strict_test_tool') =>
  ({
    specificationVersion: 'v3',
    provider: 'test',
    modelId: 'invalid-tool-input',
    supportedUrls: {},
    doGenerate: () =>
      Promise.resolve({
        content: [
          {
            type: 'tool-call',
            toolCallId: 'call-1',
            toolName,
            input: JSON.stringify(input),
          },
        ],
        finishReason: { unified: 'tool-calls', raw: 'tool_calls' },
        usage: {
          inputTokens: { total: 1, noCache: 1, cacheRead: 0, cacheWrite: 0 },
          outputTokens: { total: 1, text: 0, reasoning: 0 },
        },
        warnings: [],
      }),
    doStream: () => Promise.reject(new Error('streaming is not used by this fixture')),
  }) as never;

describe('kernel MCP input schema', () => {
  it('rejects unknown keys when a tool opts into strict input', () => {
    const schema = kernelToolInputSchema({
      inputShape: { authorityCui: z.string() },
      strictInput: true,
    });

    expect(schema.safeParse({ authorityCui: '4267117' }).success).toBe(true);
    expect(schema.safeParse({ authorityCui: '4267117', authorityCUI: 'typo' }).success).toBe(false);
  });

  it.each([
    ['list_pnrr_projects', { first: 2, filter: { componentCode: { eq: 'C5' } } }],
    ['get_pnrr_project_facets', { filter: { componentCode: { eq: 'C5' } } }],
    ['rank_pnrr_contractors', { filter: { contractorCui: { eq: '83001' } } }],
    ['get_pnrr_firm_participation', { cui: '83001' }],
    ['aggregate_pnrr_payments', { groupBy: 'year', filter: { year: { eq: 2025 } } }],
    ['count_legal_acts', { groupBy: 'act_type' }],
    ['search_legal_acts', { q: 'burse' }],
    ['resolve_parliament_filters', { dim: 'person', q: 'Miron', limit: 1 }],
    ['get_parliament_law_lineage', { actId: '91001', roles: ['all'] }],
    ['get_parliament_member_activity', { personId: '703', limit: 1 }],
    ['rank_parliament_vote_cohesion', { billKey: '7401', group: 'Est' }],
    ['search_parliament_speeches', { q: 'burse', sort: 'best_match', limit: 1 }],
    ['search_parliament_stenogram_sessions', { year: 2023, limit: 1 }],
  ] as const)(
    'rejects misplaced filters before dispatching %s on both transports',
    async (name, base) => {
      const deps = { clientBaseUrl: 'https://example.test' };
      const parliament = name.includes('parliament');
      const tools = name.includes('pnrr')
        ? makePnrrMcpTools(deps as PnrrMcpDeps)
        : parliament
          ? makeParliamentMcpTools(deps as ParliamentMcpDeps)
          : makeLegalMcpTools(deps as LegalMcpDeps);
      const tool = tools.find((t) => t.name === name)!;
      const calls: Record<string, unknown>[] = [];
      const guarded = {
        ...tool,
        handler: (args: Record<string, unknown>) => {
          calls.push(args);
          return Promise.resolve({ ok: true, kind: 'test' });
        },
      };
      const dispatcher = createMcpHttpDispatcher(() => createKernelMcpServer([guarded]));
      try {
        for (const extra of [
          { assertReleaseID: 'synthetic-value' },
          { beneficiaryCui: '82001' },
          name === 'search_parliament_stenogram_sessions'
            ? { speaker: 'synthetic-value' }
            : { year: 2021 },
          { filters: { year: { eq: 2021 } } },
          { filter: { year: { eq: 2021 } }, issuerSlug: 'synthetic-value' },
        ]) {
          const input = { ...base, ...extra };
          const response = await dispatcher.dispatch({
            jsonrpc: '2.0',
            id: 1,
            method: 'tools/call',
            params: { name, arguments: input },
          });
          expect(response).toMatchObject({ result: { isError: true } });
          expect(JSON.stringify(response)).toContain('Unrecognized key');
          expect(JSON.stringify(response)).not.toContain('synthetic-value');
          const result = await generateText({
            model: toolCallModel(input, name),
            tools: kernelToolsToAiTools([guarded]),
            prompt: 'Call the supplied tool.',
          });
          expect(result.toolCalls[0]).toMatchObject({ invalid: true });
        }
        expect(calls).toHaveLength(0);
        const valid =
          'filter' in tool.inputShape ? { ...base, filter: { year: { eq: 2021 } } } : base;
        await dispatcher.dispatch({
          jsonrpc: '2.0',
          id: 2,
          method: 'tools/call',
          params: { name, arguments: valid, _meta: { progressToken: 1 } },
        });
        await generateText({
          model: toolCallModel(valid, name),
          tools: kernelToolsToAiTools([guarded]),
          prompt: 'Call the supplied tool.',
        });
        expect(calls).toEqual([valid, valid]);
      } finally {
        await dispatcher.close();
      }
    }
  );

  it('preserves the existing strip behavior for tools that do not opt in', () => {
    const schema = kernelToolInputSchema({ inputShape: { q: z.string() } });
    const parsed = schema.safeParse({ q: 'test', extra: true });

    expect(parsed.success).toBe(true);
    if (parsed.success) expect(parsed.data).toEqual({ q: 'test' });
  });

  it.each([
    { shape: 'stats', topn: 10 },
    { shape: 'stats', scope: { authorityCUI: '4267117' } },
  ])('rejects unknown keys through the MCP tools/call transport: %j', async (args) => {
    let calls = 0;
    const dispatcher = createMcpHttpDispatcher(() =>
      createKernelMcpServer([strictTool(() => (calls += 1))])
    );

    const response = await dispatcher.dispatch({
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: { name: 'strict_test_tool', arguments: args },
    });

    expect(response).toMatchObject({
      result: { isError: true },
    });
    expect(JSON.stringify(response)).toContain('MCP error -32602');
    expect(JSON.stringify(response)).toContain('Unrecognized key');
    expect(calls).toBe(0);
    await dispatcher.close();
  });

  it.each([
    { shape: 'stats', topn: 10 },
    { shape: 'stats', scope: { authorityCUI: '4267117' } },
  ])('rejects unknown keys through the in-process AI tool parser: %j', async (args) => {
    let calls = 0;
    const result = await generateText({
      model: toolCallModel(args),
      tools: kernelToolsToAiTools([strictTool(() => (calls += 1))]),
      prompt: 'Call the strict test tool.',
    });

    expect(result.toolCalls[0]).toMatchObject({ invalid: true });
    expect(calls).toBe(0);
  });
});

it('distinguishes an empty MCP field from a deliberate empty selection', () => {
  expect(hasEmptyMcpCondition({ county: {} })).toBe(true);
  expect(hasEmptyMcpCondition({ exclude: { county: {} } })).toBe(true);
  expect(hasEmptyMcpCondition({ county: { in: [] }, exclude: {} })).toBe(false);
  expect(hasEmptyMcpCondition({ currentOnly: { eq: false }, amount: { gte: 0 } })).toBe(false);
});
