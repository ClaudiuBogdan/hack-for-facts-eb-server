/** Offline route ceiling. A scripted operator can choose the right expansion and exact inputs. */
import assert from 'node:assert/strict';

import { z } from 'zod';

import { buildToolIndex, PACK_SIZE } from '@/modules/agent/core/select-tools.js';
import { makeToolRouter } from '@/modules/agent/shell/tools/tool-turn.js';

import { readCatalog } from '../../tests/fixtures/mcp-eval/catalog.js';
import fixture from '../../tests/fixtures/mcp-eval/law-stages.json' with { type: 'json' };

import type { UIMessage } from 'ai';

const schema = z.array(z.tuple([z.string(), z.record(z.string(), z.unknown())]));
const first = schema.parse(fixture.article);
const next = schema.parse(fixture.followup);
const catalog = (await readCatalog()).filter((t) => {
  const ui = t._meta?.ui;
  return (
    ui === undefined ||
    !('visibility' in ui) ||
    (Array.isArray(ui.visibility) && ui.visibility.includes('model'))
  );
});
const index = buildToolIndex(catalog.map((t) => t.name));
const tools = new Map(catalog.map((t) => [t.name, t]));
for (const [name, args] of [...first, ...next]) {
  const tool = tools.get(name);
  assert.ok(tool !== undefined);
  assert.deepEqual(z.fromJSONSchema(tool.inputSchema).parse(args), args);
}
// The adapter enforces its own step, expansion and read budgets. No source connections.
const router = makeToolRouter(
  catalog.map(({ name, description }) => ({
    name,
    description,
    inputShape: {},
    handler: () => Promise.resolve({ ok: true, kind: 'fixture' }),
  })),
  true
);
const expand = 'expand_tools';
const bytes = (names: readonly string[]) =>
  Buffer.byteLength(JSON.stringify(names.map((n) => tools.get(n))));
async function trial(question: string, plan: typeof first, prior: typeof first = []) {
  const history: UIMessage[] =
    prior.length === 0
      ? []
      : [
          {
            id: 'first',
            role: 'assistant',
            parts: prior.map(([name, input], i) => ({
              type: `tool-${name}` as const,
              toolCallId: String(i),
              state: 'output-available' as const,
              input,
              output: { ok: true },
            })),
          },
        ];
  const turn = router.start(question, history);
  const view = index.select(question, undefined, prior.map(([name]) => name).reverse());
  const active = (stepNumber: number) =>
    turn.prepareStep?.({ stepNumber, steps: [] }).activeTools ?? [];
  const start = active(0);
  assert.deepEqual(
    start.filter((n) => n !== expand),
    view.initial
  );
  assert.ok(view.initial.length <= PACK_SIZE);
  const missing = plan.map(([name]) => name).filter((n) => !start.includes(n));
  const pack =
    missing.length === 0
      ? undefined
      : [...view.expansions].find(([, names]) => missing.every((n) => names.includes(n)))?.[0];
  const initialBytes = bytes(view.initial);
  if (missing.length > 0 && pack === undefined) return { initialBytes, blocked: missing };
  let step = 0;
  let available = start;
  async function run(name: string, input: Record<string, unknown>) {
    assert.ok(available.includes(name), name);
    const execute = turn.tools[name]?.execute;
    assert.ok(execute !== undefined);
    const result: unknown = await execute(input, {
      toolCallId: String(step),
      messages: [],
      context: undefined,
    });
    assert.ok(
      result !== null && typeof result === 'object' && 'ok' in result && result.ok === true
    );
    available = active(++step);
  }
  if (pack !== undefined) await run(expand, { pack });
  const ready = available.filter((n) => n !== expand);
  for (const [name, input] of plan) {
    if (!available.includes(name))
      return { initialBytes, pack, stoppedAfter: step - Number(pack !== undefined) };
    await run(name, input);
  }
  return { initialBytes, readyBytes: bytes(ready), pack, reads: plan.length };
}
const rows = [];
for (const [i, pair] of [...fixture.questions, ...fixture.confirmation].entries()) {
  for (const language of ['ro', 'en'] as const) {
    const [whole, article, followup] = z
      .tuple([z.string(), z.string(), z.string()])
      .parse(pair[language]);
    const combined = await trial(whole, [...first, ...next]);
    // A one-turn partial alternative skips the node and incoming references.
    const partial = await trial(whole, [...first.slice(0, 2), ...next]);
    const stage1 = await trial(article, first);
    const stage2 = stage1.reads === first.length ? await trial(followup, next, first) : undefined;
    const anchored =
      stage1.reads === first.length
        ? await trial(fixture.citation + '. ' + followup, next, first)
        : undefined;
    rows.push({
      i,
      panel: i < fixture.questions.length ? 'pilot' : 'confirmation',
      language,
      combined,
      partial,
      stage1,
      stage2,
      anchored,
    });
  }
}
process.stdout.write(JSON.stringify({ rows }, null, 2) + '\n');
