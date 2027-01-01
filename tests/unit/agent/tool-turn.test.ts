import { Value } from '@sinclair/typebox/value';
import { describe, expect, it } from 'vitest';
import { z } from 'zod';

import { buildToolIndex, PACK_SIZE } from '@/modules/agent/core/select-tools.js';
import { DATASETS, DATASET_IDS, type Dataset } from '@/modules/agent/core/tool-catalog.js';
import { ChatRequestSchema } from '@/modules/agent/core/types.js';
import { makeToolRouter } from '@/modules/agent/shell/tools/tool-turn.js';

import { coverage, measure } from '../../../scripts/mcp-eval/report.js';
import analytical from '../../fixtures/mcp-eval/analytical.json' with { type: 'json' };
import { challenges } from '../../fixtures/mcp-eval/challenges.js';
import expenseBenchmark from '../../fixtures/mcp-eval/expense-benchmark.json' with { type: 'json' };
import groupComparison from '../../fixtures/mcp-eval/group-comparison.json' with { type: 'json' };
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
  it.each([
    ['What was the 2024 turnover of the company with CUI 123456?', 'get_company_financials'],
    ['Ce cifră de afaceri a avut firma cu CUI 123456 în 2024?', 'get_company_financials'],
    ['La votul senat:44-A, cum a votat grupul Nord?', 'get_parliament_vote'],
    ['Compare group voting cohesion in the Senate.', 'rank_parliament_vote_cohesion'],
    [
      'How often did parliamentary groups vote together on recorded divisions?',
      'compare_parliament_groups',
    ],
    [
      'De câte ori au votat la fel în Camera Deputaților cele două grupuri?',
      'compare_parliament_groups',
    ],
    ['Rezultatul votului din Senat pentru legea X', 'get_parliament_law_lineage'],
    ['Largest spending increase by economic code between 2022 and 2023?', 'compare_budget_lines'],
    ['Compară diferențele pe coduri în execuția detaliată de cheltuieli.', 'compare_budget_lines'],
    [
      'State budget revenue series of own-year approvals. Was there an increase?',
      'get_budget_approved_series',
    ],
    ['Cifra de afaceri din bilanțuri pe județe și ani', 'aggregate_companies'],
    [
      'Which supplier led by direct acquisition count? Are these payments?',
      'aggregate_procurement',
    ],
    ['Progres la ultima dată observată în istoricul PNRR', 'get_pnrr_project_history'],
  ])('keeps the requested operation on the initial menu: %s', (q, target) => {
    const current = buildToolIndex(names).select(q);
    expect(current.initial).toContain(target);
    expect(current.initial.length).toBeLessThanOrEqual(PACK_SIZE);
    expect(buildToolIndex(names.filter((n) => n !== target)).select(q).initial).not.toContain(
      target
    );
  });

  it('respects explicit datasets even when the question mentions a different analysis', () => {
    const index = buildToolIndex(names);
    for (const [q, dataset, other] of [
      ['Turnover for firms by county', 'statements', 'aggregate_companies'],
      ['Top supplier in direct acquisitions', 'direct', 'aggregate_procurement'],
      ['Vote cdep:901101', 'acts', 'get_parliament_vote'],
    ] as const) {
      const current = index.select(q, dataset);
      expect([...current.initial, ...[...current.expansions.values()].flat()]).not.toContain(other);
    }
  });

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
  it('admits a complete tool path for each bilingual analytical case', () => {
    const index = buildToolIndex(names);
    for (const { ro, en, paths } of [
      ...Object.values(analytical),
      ...groupComparison,
      ...expenseBenchmark,
    ]) {
      for (const question of [ro, en]) {
        const view = index.select(question);
        expect(view.initial.length).toBeLessThanOrEqual(PACK_SIZE);
        expect(
          paths.some((path) => coverage(view, path).reachable),
          question
        ).toBe(true);
      }
    }
  });

  it('keeps name lookup and NGO financial statements reachable in one expansion', () => {
    const index = buildToolIndex(names);
    for (const text of [
      'How did their revenue change?',
      'Cum au evoluat veniturile?',
      'Cheltuielile Fundației Exemplu în 2018',
    ]) {
      const { initial, expansions } = index.select(text);
      const required = ['list_ngo_registry_records', 'get_ngo_organization_profile'];
      expect(
        [...expansions.values()].some((pack) =>
          required.every((key) => initial.includes(key) || pack.includes(key))
        )
      ).toBe(true);
    }
    const limited = buildToolIndex(names.filter((name) => name !== 'get_ngo_organization_profile'));
    const view = limited.select('Fundația Exemplu, venituri și bilanț');
    expect([...view.initial, ...[...view.expansions.values()].flat()]).not.toContain(
      'get_ngo_organization_profile'
    );
  });

  it('keeps the historic observation lookup and an optional fiscal follow-up accessible', () => {
    const index = buildToolIndex(names);
    const history = index.select('Show the historical record of this nonprofit');
    expect(history.initial).toContain('get_ngo_registry_record');
    const question = index.select(
      'Câte înregistrări și numere de registru apar pentru ONG în județ? Sunt finanțate?'
    );
    expect(
      coverage(question, [
        'list_ngo_registry_records',
        'get_ngo_registry_profile',
        'get_ngo_organization_profile',
        'get_ngo_profile_overview',
      ]).reachable
    ).toBe(true);
  });

  it.each([
    [
      'Which authority oversees this AMEPIP enterprise and its arrears?',
      'get_public_enterprise_profile',
    ],
    ['Ce venituri a raportat acest ONG?', 'get_ngo_organization_profile'],
    ['Latest default INS values for a county', 'get_ins_territory_snapshot'],
    [
      'Municipal disclosure of organisation charts by town halls',
      'aggregate_primarii_transparency',
    ],
  ])('keeps the first page useful for %s', (text, needed) => {
    const choice = buildToolIndex(names).select(text);
    expect(choice.initial).toContain(needed);
    expect(choice.initial.length).toBeLessThanOrEqual(PACK_SIZE);
  });

  it('can follow observed multi-step routes within a single expansion', () => {
    const index = buildToolIndex(names);
    const cases = [
      {
        prompt: analytical.dates,
        steps: ['get_ngo_profile_overview', 'get_ngo_organization_profile'],
      },
      {
        prompt: analytical.pair,
        steps: [
          'list_election_events',
          'list_election_contests',
          'list_election_result_scopes',
          'get_election_result',
        ],
      },
    ];
    for (const { prompt, steps } of cases)
      for (const text of [prompt.en, prompt.ro]) {
        const view = index.select(text);
        expect(view.initial.length).toBeLessThanOrEqual(PACK_SIZE);
        expect(coverage(view, steps).reachable, text).toBe(true);
      }
  });
  it('does not redirect a company or expand outside the selected register', () => {
    const index = buildToolIndex(names);
    for (const text of [
      'Check an inactive company and its tax registration',
      'Inactivitatea fiscală a firmei Exemplu SRL',
    ]) {
      expect(index.select(text).initial).toContain('get_company_snapshot');
      expect(index.select(text).initial).not.toContain('get_ngo_organization_profile');
    }
    const explicit = index.select(analytical.dates.en, 'companies');
    expect([...explicit.initial, ...[...explicit.expansions.values()].flat()]).not.toContain(
      'get_ngo_organization_profile'
    );
  });

  it('keeps commercial and mixed questions focused while recognizing fiscal dates', () => {
    const index = buildToolIndex(names);
    for (const text of [
      'Verifică inactivitatea fiscală ANAF pentru Exemplu SA',
      'PFA Exemplu inactiv fiscal',
      'Is this supplier fiscally inactive?',
    ]) {
      expect(index.select(text).initial, text).not.toContain('get_ngo_organization_profile');
    }
    const ngo = index.select('Care este data inactivității fiscale pentru Asociația Exemplu?');
    expect(ngo.initial).toContain('get_ngo_organization_profile');
    const mixed = index.select(
      'Compare the INS population series in this county to the election votes.'
    );
    expect(mixed.initial).toEqual(
      expect.arrayContaining(['get_ins_series', 'resolve_ins_territory'])
    );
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
