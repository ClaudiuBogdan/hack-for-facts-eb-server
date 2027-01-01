/** Optional anonymous release checks. No user arguments, response bodies or credentials in logs. */
import { createHash } from 'node:crypto';
import { setTimeout as pause } from 'node:timers/promises';
import { isDeepStrictEqual } from 'node:util';

import { Type } from '@sinclair/typebox';
import { Value } from '@sinclair/typebox/value';

import { catalogChecks } from './report.js';
import { readCatalog } from '../../tests/fixtures/mcp-eval/catalog.js';
import { promptPlans } from '../../tests/fixtures/mcp-eval/optional-prompts.js';

const target = process.argv[2];
if (target !== 'dev' && target !== 'prod') throw new Error('Choose dev or prod');

const Tool = Type.Object({
  name: Type.String(),
  title: Type.String(),
  description: Type.String(),
  inputSchema: Type.Object({ type: Type.Literal('object') }),
  annotations: Type.Object({ readOnlyHint: Type.Literal(true) }),

  _meta: Type.Optional(
    Type.Object({
      ui: Type.Object({ resourceUri: Type.String() }),
      'openai/outputTemplate': Type.String(),
      'ui/resourceUri': Type.String(),
    })
  ),
});
// A connection check can carry security metadata without a widget. It is not a data tool.
const OptionalConnection = Type.Object({
  name: Type.Literal('check_mcp_connection'),
  annotations: Type.Object({ readOnlyHint: Type.Literal(true) }),
  inputSchema: Type.Object({
    type: Type.Literal('object'),
    properties: Type.Object({}, { additionalProperties: false }),
  }),
  _meta: Type.Object({
    securitySchemes: Type.Tuple([
      Type.Object({ type: Type.Literal('oauth2'), scopes: Type.Tuple([Type.Literal('profile')]) }),
    ]),
  }),
});
const Catalog = Type.Object({
  result: Type.Object({ tools: Type.Array(Type.Union([Tool, OptionalConnection])) }),
});
const Prompts = Type.Object({
  result: Type.Object({ prompts: Type.Array(Type.Object({ name: Type.String() })) }),
});
const Example = Type.Object({
  result: Type.Object({
    messages: Type.Array(
      Type.Object({
        role: Type.Literal('user'),
        content: Type.Object({ type: Type.Literal('text'), text: Type.String() }),
      }),
      { minItems: 1, maxItems: 1 }
    ),
  }),
});
const Read = Type.Object({
  result: Type.Object({
    contents: Type.Array(
      Type.Object({
        uri: Type.String(),
        mimeType: Type.String(),
        text: Type.String({ minLength: 1 }),
      }),
      { minItems: 1, maxItems: 1 }
    ),
  }),
});
const Init = Type.Object({
  result: Type.Object({
    capabilities: Type.Object({
      tools: Type.Object({ listChanged: Type.Literal(false) }),
      prompts: Type.Object({ listChanged: Type.Literal(false) }),
      resources: Type.Object({ listChanged: Type.Literal(false) }),
    }),
  }),
});
const Lookup = Type.Object({
  result: Type.Object({
    isError: Type.Optional(Type.Literal(false)),
    structuredContent: Type.Object({ ok: Type.Literal(true), items: Type.Array(Type.Unknown()) }),
    content: Type.Array(
      Type.Object({ type: Type.Literal('text'), text: Type.String({ minLength: 1 }) }),
      { minItems: 1 }
    ),
  }),
});

function check(ok: boolean, label: string): asserts ok {
  if (!ok) throw new Error(label);
}
const reference = new Map((await readCatalog()).map((tool) => [tool.name, tool]));
const Envelope = Type.Object({
  jsonrpc: Type.Literal('2.0'),
  id: Type.Integer(),
  result: Type.Object({}),
  error: Type.Optional(Type.Never()),
});
async function verify(url: string) {
  let requests = 0;
  async function rpc(method: string, params: unknown = {}): Promise<unknown> {
    await pause(2500);
    const response = await fetch(url, {
      method: 'POST',
      credentials: 'omit',
      redirect: 'error',
      signal: AbortSignal.timeout(20000),
      headers: {
        'content-type': 'application/json',
        'mcp-protocol-version': '2025-06-18',
        accept: 'application/json, text/event-stream',
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: ++requests, method, params }),
    });
    check(
      response.ok && response.headers.get('cache-control')?.includes('no-store') === true,
      'transport'
    );
    check(
      response.headers.get('content-type')?.split(';')[0]?.trim().toLowerCase() ===
        'application/json',
      'content-type'
    );
    const body: unknown = await response.json();
    check(Value.Check(Envelope, body) && body.id === requests, 'rpc-envelope');
    return body;
  }
  check(
    Value.Check(
      Init,
      await rpc('initialize', {
        protocolVersion: '2025-06-18',
        capabilities: {},
        clientInfo: { name: 'release-check', version: '1' },
      })
    ),
    'initialize'
  );
  const catalog = await rpc('tools/list');
  check(Value.Check(Catalog, catalog), 'catalog');
  const connections = catalog.result.tools.filter((t) => t.name === 'check_mcp_connection');
  check(
    connections.length <= 1 && connections.every((t) => Value.Check(OptionalConnection, t)),
    'optional-connection'
  );
  const tools = catalog.result.tools.filter(
    (t): t is typeof Tool.static => t.name !== 'check_mcp_connection' && Value.Check(Tool, t)
  );
  check(tools.length + connections.length === catalog.result.tools.length, 'registry');
  const names = tools.map((t) => t.name);
  const checks = catalogChecks(names);
  check(
    new Set(names).size === names.length &&
      checks.unreachable.length === 0 &&
      checks.unclassified.length === 0 &&
      checks.unregistered.every((n) =>
        [
          'search_procurement_contracts',
          'search_procurement_direct_acquisitions',
          'list_cases_citing_act',
        ].includes(n)
      ),
    'coverage'
  );
  check(
    tools.every((t) => {
      const local = reference.get(t.name);
      if (local === undefined) return false;
      return (
        t.description === local.description &&
        t.title === local.title &&
        isDeepStrictEqual(t.inputSchema, local.inputSchema)
      );
    }),
    'local-contracts'
  );
  const prompts = await rpc('prompts/list');
  check(
    Value.Check(Prompts, prompts) &&
      isDeepStrictEqual(
        prompts.result.prompts.map((p) => p.name).sort(),
        promptPlans.map((p) => p.name).sort()
      ),
    'examples'
  );
  for (const language of ['ro', 'en']) {
    const example = await rpc('prompts/get', { name: 'choose-locality', arguments: { language } });
    check(
      Value.Check(Example, example) &&
        example.result.messages[0]?.content.text.includes(
          language === 'ro' ? 'județul' : 'county'
        ) === true,
      'language'
    );
  }
  const guide = await rpc('resources/read', { uri: 'transparenta://guides/evidence' });
  check(
    Value.Check(Read, guide) && guide.result.contents[0]?.mimeType === 'text/markdown',
    'guide'
  );
  const widgets = tools.filter((t) => t._meta !== undefined);
  check(
    widgets.length === 9 && new Set(widgets.map((t) => t._meta?.ui.resourceUri)).size === 9,
    'widget-count'
  );
  for (const t of widgets) {
    const metadata = t._meta;
    const uri = metadata?.ui.resourceUri;
    check(
      uri !== undefined &&
        reference.get(t.name)?._meta?.ui?.resourceUri === uri &&
        metadata?.['openai/outputTemplate'] === uri &&
        metadata['ui/resourceUri'] === uri,
      'widget-binding'
    );
    const read = await rpc('resources/read', { uri });
    check(
      Value.Check(Read, read) &&
        read.result.contents[0]?.uri === uri &&
        read.result.contents[0].mimeType === 'text/html;profile=mcp-app' &&
        uri.endsWith(
          `.${createHash('sha256').update(read.result.contents[0].text).digest('hex').slice(0, 12)}.html`
        ),
      'widget'
    );
  }
  const lookup = await rpc('tools/call', {
    name: 'search_entities',
    arguments: { query: 'Cluj-Napoca', isUat: true, limit: 2 },
  });
  check(
    Value.Check(Lookup, lookup) && lookup.result.structuredContent.items.length > 0,
    'text-fallback'
  );
  process.stdout.write(
    `${new URL(url).hostname} verified ${String(requests)} requests, ${String(tools.length)} tools, ${String(widgets.length)} widgets\n`
  );
  return [...tools].sort((a, b) => a.name.localeCompare(b.name, 'en'));
}
if (target === 'dev') await verify('https://dev-api.transparenta.eu/api/v1/mcp');
else {
  const api = await verify('https://api.transparenta.eu/api/v1/mcp');
  const apex = await verify('https://transparenta.eu/mcp');
  check(isDeepStrictEqual(api, apex), 'production-catalog-parity');
}
