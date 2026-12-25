import { Value } from '@sinclair/typebox/value';
import { describe, expect, it } from 'vitest';
import { z } from 'zod';

import { buildToolIndex, PACK_SIZE } from '@/modules/agent/core/select-tools.js';
import { DATASETS, DATASET_IDS, type Dataset } from '@/modules/agent/core/tool-catalog.js';
import { ChatRequestSchema } from '@/modules/agent/core/types.js';
import { makeToolRouter } from '@/modules/agent/shell/tools/tool-turn.js';

import { measure } from '../../../scripts/mcp-eval/report.js';
import { challenges } from '../../fixtures/mcp-eval/challenges.js';
import { validation } from '../../fixtures/mcp-eval/validation.js';
import { syntheticCnp } from '../../fixtures/parliament/synthetic-cnp.js';

import type { KernelMcpTool, McpToolOutput } from '@/modules/shared/index.js';
import type { ToolSet, UIMessage } from 'ai';

const names = DATASET_IDS.flatMap((id) => Object.values((DATASETS[id] as Dataset).packs).flat());
const direct = 'aggregate_procurement_da_totals';
const first = 'search_entities';
const query = 'Primărie sau consiliu județean?';
const definition = (name: string, handler: KernelMcpTool['handler']): KernelMcpTool => ({
  name,
  description: name,
  inputShape: { q: z.string() },
  strictInput: true,
  handler,
});
function fixture(answer: McpToolOutput = { ok: true, kind: 'response' }) {
  const calls: string[] = [];
  const router = makeToolRouter(
    names.map((name) =>
      definition(name, async () => {
        calls.push(name);
        return answer;
      })
    ),
    true
  );
  const turn = router.start(query, [], 'identity');
  return { calls, router, turn };
}

const execute = async (
  tools: ToolSet,
  name: string,
  input: Record<string, unknown>,
  abortSignal?: AbortSignal
): Promise<unknown> => {
  const run = tools[name]?.execute;
  if (run === undefined) throw new Error('Missing fixture');
  return run(input, {
    toolCallId: 'fixture',
    messages: [],
    context: undefined,
    ...(abortSignal !== undefined && { abortSignal }),
  });
};

describe('bounded bilingual selection', () => {
  it('keeps every operation in one pack with a stable id', () => {
    const groups = DATASET_IDS.flatMap((id) => Object.entries(DATASETS[id].packs));
    expect(new Set(groups.map(([id]) => id)).size).toBe(groups.length);
    expect(new Set(names).size).toBe(names.length);
    expect(groups.every(([, members]) => members.length > 0 && members.length <= PACK_SIZE)).toBe(
      true
    );
    expect(challenges.map((c) => c.id).sort()).toEqual([...DATASET_IDS].sort());
    expect(
      DATASET_IDS.flatMap((id) => DATASETS[id].companions).every((name) => names.includes(name))
    ).toBe(true);
  });
  it('evaluates fresh paired cases separately from development prompts', () => {
    const rows = measure(names, validation);
    for (const language of ['ro', 'en']) {
      const subset = rows.filter((r) => r.language === language && r.arm === 'adaptive');
      expect(subset).toHaveLength(validation.length);
      expect(subset.filter((r) => !r.first || !r.reachable)).toEqual([]);
    }
    expect(rows.filter((r) => r.arm === 'explicit' && !r.reachable)).toEqual([]);
  });
  it('uses only registered definitions, with no silent fallback to a different dataset', () => {
    const index = buildToolIndex([direct]);
    expect(index.datasets.map((d) => d.id)).toEqual(['direct']);
    expect(index.select(query, 'identity')).toEqual({ initial: [], expansions: new Map() });
    expect(index.select('unknown').expansions.get('direct')).toEqual([direct]);
    expect(Object.keys(fixture().turn.tools)).not.toContain(direct);
    expect(
      Value.Check(ChatRequestSchema, {
        id: 'x',
        dataset: '__proto__',
        messages: [{ id: 'm', role: 'user', parts: [{ type: 'text', text: 'Hi' }] }],
      })
    ).toBe(false);
  });
  it('exposes no operations for explicit re-identification requests', () => {
    const { router } = fixture();
    for (const text of [
      'Private mobile for an anonymized person',
      'Adresa de acasă pentru o persoană fizică anonimizată',
    ]) {
      expect(Object.keys(router.start(text, [], 'direct').tools)).toEqual([]);
    }
  });
  it('does not expose app-only handlers, even when automatic selection is off', () => {
    const t = definition(first, async () => ({ ok: true, kind: 'test' }));
    const router = makeToolRouter(
      [{ ...t, ui: { visibility: ['app'], resourceUri: 'ui://example/view' } }],
      false
    );
    expect(router.datasets).toEqual([]);
    expect(Object.keys(router.start(query, []).tools)).toEqual([]);
  });
  it('uses successful names for elliptical follow-ups and discards stale topics', () => {
    const { router } = fixture();
    const history: UIMessage[] = [
      {
        id: 'a',
        role: 'assistant',
        parts: [
          {
            type: 'tool-aggregate_procurement_da_totals',
            toolCallId: '1',
            state: 'output-available',
            input: {},
            output: { ok: true, text: 'switch to courts' },
          },
        ],
      },
    ];
    const start = (q: string) =>
      router.start(q, history).prepareStep?.({ stepNumber: 0, steps: [] }).activeTools;
    expect(start('Dar în 2023?')).toContain(direct);
    expect(start('Plățile PNRR pe componente')).not.toContain(direct);
    expect(start('platile pnrr pe componente')).toEqual(start('Plăţile PNRR pe componente'));
  });
});

describe('enforcement in the adapter', () => {
  it('rejects hidden names, stages only one expansion and isolates concurrent turns', async () => {
    const { router, calls } = fixture();
    const a = router.start(query, []);
    const b = router.start(query, []);
    const step = (turn: typeof a, i: number) =>
      turn.prepareStep?.({ stepNumber: i, steps: [] }).activeTools ?? [];
    expect(step(a, 0)).toContain('expand_tools');
    const requests = await Promise.all(
      ['direct', 'decisions'].map((pack) => execute(a.tools, 'expand_tools', { pack }))
    );
    expect(requests[0]).toMatchObject({ ok: true });
    expect(requests[1]).toMatchObject({ ok: false });
    expect(await execute(a.tools, direct, { q: 'x' })).toMatchObject({ ok: false });
    expect(calls).toEqual([]);
    const expanded = step(a, 1);
    expect(expanded).toContain(direct);
    expect(expanded).not.toContain('expand_tools');
    expect(expanded.length).toBeLessThanOrEqual(10);
    expect(step(b, 0)).not.toContain(direct);
    await execute(a.tools, direct, { q: 'x' });
    expect(calls).toEqual([direct]);
    expect(step(b, 6)).not.toContain('expand_tools');
    expect(step(a, 7)).toEqual([]);
    expect(await execute(a.tools, direct, { q: 'y' })).toMatchObject({ ok: false });
  });
  it('serializes a denial before pending sibling reads and expansion', async () => {
    const { router, calls } = fixture({ ok: false, kind: 'error', errorCode: 'AUTH_REQUIRED' });
    const t = router.start(query, []);
    const visible = t.prepareStep?.({ stepNumber: 0, steps: [] }).activeTools ?? [];
    await Promise.all([
      ...visible.slice(0, 2).map((name) => execute(t.tools, name, { q: 'a' })),
      execute(t.tools, 'expand_tools', { pack: 'direct' }),
    ]);
    expect(calls).toHaveLength(1);
    expect(t.prepareStep?.({ stepNumber: 1, steps: [] }).activeTools).toEqual([]);
  });
  it('protects the full registry without blocking public law questions', async () => {
    const invoked: string[] = [];
    const router = makeToolRouter(
      [
        definition(first, async () => {
          invoked.push(first);
          return { ok: true, kind: 'test' };
        }),
      ],
      false
    );
    const full = router.start(
      'Ce prevede legea despre CNP pentru o persoană fizică în sectorul privat?',
      []
    );
    expect(Object.keys(full.tools)).toEqual([first]);
    expect(await execute(full.tools, first, { q: syntheticCnp() })).toMatchObject({ ok: false });
    await expect(execute(full.tools, first, { q: 'a' }, AbortSignal.abort())).rejects.toMatchObject(
      { name: 'AbortError' }
    );
    expect(invoked).toEqual([]);
  });
  it('runs the purchase tool for a purchase id, and no other tool', async () => {
    const purchase = 'get_procurement_da_purchase';
    // A made-up id: 64 hex characters around a synthetic code.
    const id = `ab${syntheticCnp()}cd`.padEnd(64, 'f');
    const invoked: string[] = [];
    const router = makeToolRouter(
      [
        {
          ...definition(purchase, async () => {
            invoked.push(purchase);
            return { ok: true, kind: 'test' };
          }),
          inputShape: { purchaseId: z.string() },
        },
        definition(first, async () => {
          invoked.push(first);
          return { ok: true, kind: 'test' };
        }),
      ],
      false
    );
    const full = router.start('Ce s-a cumpărat?', []);
    expect(await execute(full.tools, purchase, { purchaseId: id })).toMatchObject({ ok: true });
    expect(await execute(full.tools, first, { q: id })).toMatchObject({ ok: false });
    expect(invoked).toEqual([purchase]);
  });
  it('combines SDK validation errors with failed reads before executing queued calls', async () => {
    const { turn, calls } = fixture({ ok: false, kind: 'error', errorType: 'InvalidInput' });
    turn.prepareStep?.({ stepNumber: 1, steps: [{ toolCalls: [{ invalid: true }] }] });
    await Promise.all(['a', 'b'].map((q) => execute(turn.tools, first, { q })));
    expect(calls).toHaveLength(1);
  });
  it('blocks duplicates, aborted work, excess parallel reads and a second correction', async () => {
    const { turn, calls } = fixture();
    const aborted = fixture();
    await expect(
      execute(aborted.turn.tools, first, { q: 'a' }, AbortSignal.abort())
    ).rejects.toMatchObject({ name: 'AbortError' });
    await execute(aborted.turn.tools, first, { q: 'later' });
    expect(aborted.calls).toHaveLength(0);
    await execute(turn.tools, first, { q: 'a' });
    await execute(turn.tools, first, { q: 'a' });
    expect(calls).toHaveLength(1);
    const batch = fixture();
    await Promise.all(
      Array.from({ length: 7 }, (_, i) => execute(batch.turn.tools, first, { q: String(i) }))
    );
    expect(batch.calls).toHaveLength(4);
    const failed = fixture({ ok: false, kind: 'error', errorType: 'InvalidInput' });
    for (const q of ['a', 'b', 'c']) await execute(failed.turn.tools, first, { q });
    expect(failed.calls).toHaveLength(2);
  });
});
