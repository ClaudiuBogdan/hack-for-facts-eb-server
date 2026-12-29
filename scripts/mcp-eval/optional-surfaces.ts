/** Offline discovery from actual user-selected prompt text. Never execute a data tool. */
import assert from 'node:assert/strict';

import { buildToolIndex, PACK_SIZE } from '@/modules/agent/core/select-tools.js';

import { coverage } from './report.js';
import { buildAllSourcesApp } from '../../tests/fixtures/all-sources-app.js';
import { promptPlans } from '../../tests/fixtures/mcp-eval/optional-prompts.js';

import type { Descriptor } from '../../tests/fixtures/mcp-eval/catalog.js';

const bytes = (value: unknown) => Buffer.byteLength(JSON.stringify(value));
const app = await buildAllSourcesApp(true);
async function read<T>(
  method: 'tools/list' | 'prompts/list' | 'prompts/get' | 'resources/list' | 'resources/read',
  params: object = {}
) {
  const response = await app.inject({
    method: 'POST',
    url: '/api/v1/mcp',
    headers: { accept: 'application/json, text/event-stream' },
    payload: { jsonrpc: '2.0', id: 1, method, params },
  });
  const reply = response.json<{ result?: T }>();
  assert.equal(response.statusCode, 200);
  assert.ok(reply.result !== undefined, method);
  return reply.result;
}

try {
  const { tools } = await read<{ tools: Descriptor[] }>('tools/list');
  // This comparison assumes a full, model-visible catalog. Never credit app-only tools.
  for (const tool of tools) {
    const ui = tool._meta?.ui;
    if (ui !== undefined && 'visibility' in ui) {
      assert.ok(Array.isArray(ui.visibility) && ui.visibility.includes('model'), tool.name);
    }
  }
  const byName = new Map(tools.map((t) => [t.name, t]));
  assert.equal(byName.size, tools.length);
  for (const { needs } of promptPlans) {
    for (const name of needs) assert.ok(byName.has(name), name);
  }
  const index = buildToolIndex([...byName.keys()]);
  const size = (names: readonly string[]) => {
    const descriptors = names.map((name) => {
      const d = byName.get(name);
      assert.ok(d !== undefined, name);
      return d;
    });
    return {
      descriptorBytes: bytes(descriptors),
      descriptionBytes: bytes(descriptors.map((t) => t.description)),
    };
  };
  const prompts = await read<{ prompts: { name: string; title: string }[] }>('prompts/list');
  assert.deepEqual(
    prompts.prompts.map((p) => p.name).sort(),
    promptPlans.map((p) => p.name).sort()
  );
  const rows = [];
  for (const { name, dataset, needs } of promptPlans) {
    for (const language of ['ro', 'en']) {
      const prompt = await read<{
        messages: { role: string; content: { type: string; text: string } }[];
      }>('prompts/get', { name, arguments: { language } });
      const [message] = prompt.messages;
      assert.ok(
        message?.role === 'user' &&
          message.content.type === 'text' &&
          message.content.text.length > 0
      );
      const title = prompts.prompts.find((p) => p.name === name)?.title;
      assert.ok(title !== undefined && title.length > 0);
      for (const arm of ['adaptive', 'explicit', 'withTitle'] as const) {
        const view = index.select(
          arm === 'withTitle' ? title + ' ' + message.content.text : message.content.text,
          arm === 'explicit' ? dataset : undefined
        );
        assert.ok(view.initial.length <= PACK_SIZE);
        const missing = needs.filter((n) => !view.initial.includes(n));
        const { complete, reachable } = coverage(view, needs);
        const unavailable = missing.filter((n) => !coverage(view, [n]).reachable);
        rows.push({
          name,
          language,
          arm,
          dataset,
          initial: view.initial,
          missing,
          unavailable,
          complete,
          reachable,
          ...size(view.initial),
          promptBytes: bytes(prompt),
        });
      }
    }
  }
  const resources = await read<{ resources: { uri: string; mimeType: string }[] }>(
    'resources/list'
  );
  const widgets = tools.flatMap((t) =>
    t._meta?.ui?.resourceUri !== undefined ? [{ name: t.name, uri: t._meta.ui.resourceUri }] : []
  );
  assert.equal(new Set(widgets.map((w) => w.uri)).size, 9);
  assert.deepEqual(Object.fromEntries(widgets.map((w) => [w.name, w.uri.split('.')[0]])), {
    search_entities: 'ui://transparenta/entity-search',
    get_entity_snapshot: 'ui://transparenta/entity-snapshot',
    rank_budget_entities: 'ui://transparenta/budget-ranking',
    aggregate_budget_by_classification: 'ui://transparenta/budget-breakdown',
    get_budget_timeseries: 'ui://transparenta/budget-timeseries',
    compare_budget_lines: 'ui://transparenta/budget-comparison',
    compare_ins_population: 'ui://transparenta/ins-population',
    get_legal_act_links: 'ui://transparenta/legal-references',
    get_pnrr_project_history: 'ui://transparenta/pnrr-progress',
  });
  const guide = 'transparenta://guides/evidence';
  assert.deepEqual(
    resources.resources.map((r) => r.uri).sort(),
    [guide, ...widgets.map((w) => w.uri)].sort()
  );
  const reads = [];
  for (const { uri, mimeType } of resources.resources) {
    const body = await read<{ contents: { uri: string; mimeType: string; text: string }[] }>(
      'resources/read',
      { uri }
    );
    const [item] = body.contents;
    assert.ok(item?.uri === uri && item.mimeType === mimeType && item.text.length > 0);
    reads.push({ name: widgets.find((w) => w.uri === uri)?.name ?? 'guide', bytes: bytes(body) });
  }
  process.stdout.write(
    JSON.stringify(
      {
        full: { tools: tools.length, ...size([...byName.keys()]) },
        promptListBytes: bytes(prompts),
        resourceListBytes: bytes(resources),
        reads,
        rows,
      },
      null,
      2
    ) + '\n'
  );
} finally {
  await app.close();
}
