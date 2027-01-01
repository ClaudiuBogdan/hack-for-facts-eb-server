/** Check projected inputs against the wire schema and local handlers, without a live data source. */
import { z } from 'zod';

import { approvedVariants } from './approved-inputs.js';
import { buildAllSourcesApp } from '../../tests/fixtures/all-sources-app.js';
import confirmation from '../../tests/fixtures/mcp-eval/arguments-confirm.json' with { type: 'json' };
import argumentCases from '../../tests/fixtures/mcp-eval/arguments.json' with { type: 'json' };
import { readCatalog } from '../../tests/fixtures/mcp-eval/catalog.js';
import company from '../../tests/fixtures/mcp-eval/company.json' with { type: 'json' };
import purchases from '../../tests/fixtures/mcp-eval/direct-purchases.json' with { type: 'json' };
import cases from '../../tests/fixtures/mcp-eval/execution.json' with { type: 'json' };
import pilot from '../../tests/fixtures/mcp-eval/metadata.json' with { type: 'json' };

const prior = new Set([
  ...Object.keys(pilot.before),
  ...Object.keys(company.before),
  ...purchases.map((row) => row.tool),
]);
const tools = await readCatalog();
const remaining = new Map(tools.filter((t) => !prior.has(t.name)).map((t) => [t.name, t]));
if (tools.length !== prior.size + remaining.size || remaining.size !== Object.keys(cases).length) {
  throw new Error('Review coverage across the four execution fixtures.');
}
const probes: [string, { args: object }][] = [];
const extra = [...Object.entries(argumentCases), ...Object.entries(confirmation)].flatMap(
  ([name, examples]) => examples.map((example) => [name, example] as const)
);
// Exercise the alternative spellings admitted by the semantic scorer on the wire.
const alternatives: [string, { args: object }][] = [];
for (const args of [...approvedVariants(false), ...approvedVariants(true)].flat()) {
  alternatives.push(['get_budget_approved_totals', { args }]);
}
for (const [name, example] of extra) {
  const args = example.args;
  const add = (patch: object) => alternatives.push([name, { args: { ...args, ...patch } }]);
  if ('input' in args) {
    const scalar = Object.fromEntries(
      Object.entries(args.input).map(([k, v]) => [k, Array.isArray(v) ? v[0] : v])
    );
    add({ input: { ...scalar, unit: scalar['unit'] ?? null, authorityCodes: null } });
    add({ input: { unit: 'THOUSAND_LEI', ...args.input } });
  } else if ('datasetCode' in args) {
    add({
      datasetCode: ' ' + args.datasetCode + ' ',
      classificationValueCodes: ['TOTAL'],
      offset: 0,
      limit: 200,
      ...('classificationValueCodes' in args
        ? { classificationValueCodes: args.classificationValueCodes }
        : {}),
    });
  } else if ('cui' in args) {
    add({
      frequency: 'YEAR',
      metric: 'EXPENSE',
      reportType: 'EXECUTION_DETAILED',
      normalization: 'TOTAL',
      ...args,
    });
  } else if ('buyerFiscalCode' in args) {
    add({ sort: 'awardDayDesc', page: 1, pageSize: 20, ...args });
  } else if ('dim' in args) {
    add({ limit: 10 });
    if (name === 'resolve_judicial_decision_filters') add({ limit: null });
    if (args.dim === 'status' || args.dim === 'validationStatus')
      add({ q: ' ' + args.q.toUpperCase() + ' ' });
  }
}
for (const [name, probe] of [...Object.entries(cases), ...extra, ...alternatives]) {
  const descriptor = remaining.get(name);
  if (descriptor === undefined) throw new Error('Missing tool ' + name);
  const schema = descriptor.inputSchema as {
    properties?: Record<
      string,
      {
        type?: string;
        default?: unknown;
        minimum?: number;
        maximum?: number;
        exclusiveMinimum?: number;
        exclusiveMaximum?: number;
        enum?: unknown[];
      }
    >;
    required?: string[];
  };
  const validator = z.fromJSONSchema(descriptor.inputSchema);
  const variants: object[] = [probe.args];
  for (const [key, position] of [
    ['page', 1],
    ['offset', 0],
  ] as const) {
    const prop = schema.properties?.[key];
    if (
      (prop?.type === 'integer' || prop?.type === 'number') &&
      (prop.default === undefined || prop.default === position) &&
      (prop.minimum === undefined || prop.minimum <= position) &&
      (prop.maximum === undefined || prop.maximum >= position) &&
      (prop.exclusiveMinimum === undefined || prop.exclusiveMinimum < position) &&
      (prop.exclusiveMaximum === undefined || prop.exclusiveMaximum > position) &&
      (prop.enum === undefined || prop.enum.includes(position)) &&
      schema.required?.includes(key) !== true &&
      !(key in probe.args)
    ) {
      variants.push({ ...probe.args, [key]: position });
    }
  }
  for (const args of variants) {
    if (!validator.safeParse(args).success) throw new Error('Invalid projected input for ' + name);
    probes.push([name, { args }]);
  }
}

// Recheck new projections even when the ordinary call has its own pilot.
const optIns: [string, { args: object }][] = [
  ['get_company_financials', { args: { cui: '870202', fiscalYear: 2024 } }],
  ['get_legal_node', { args: { documentId: 'f9711', path: 'a4', includeText: true } }],
  ['get_legal_node', { args: { documentId: 'f9711', articleNumber: '4' } }],
  ['get_legal_node', { args: { documentId: 'f9711', articleNumber: 4, paragraphNumber: 1 } }],
  [
    'get_legal_node',
    { args: { documentId: 'f9711', articleNumber: 4, paragraphNumber: '1', includeText: true } },
  ],
  ['resolve_pnrr_filters', { args: { dim: 'county', q: 'Mureș', limit: 1 } }],
  ['get_pnrr_project_history', { args: { key: 'PR77', view: 'progress' } }],
  [
    'get_budget_timeseries',
    {
      args: {
        cui: '8300140',
        yearFrom: 2023,
        yearTo: 2024,
        metric: 'EXPENSE',
        reportType: 'EXECUTION_DETAILED',
        frequency: 'YEAR',
        normalization: 'TOTAL',
        includeTransfers: true,
        explainPopulationChange: true,
      },
    },
  ],
];
for (const [name, probe] of optIns) {
  const descriptor = tools.find((t) => t.name === name);
  if (
    descriptor === undefined ||
    !z.fromJSONSchema(descriptor.inputSchema).safeParse(probe.args).success
  )
    throw new Error('Invalid opt-in request for ' + name);
  probes.push([name, probe]);
}

// Fresh test app per batch. Leave the transport rate limit and paging checks enabled.
const batchSize = 20;
const observed = new Map<string, number>();
for (let start = 0; start < probes.length; start += batchSize) {
  const app = await buildAllSourcesApp(true);
  try {
    for (const [name, probe] of probes.slice(start, start + batchSize)) {
      const response = await app.inject({
        method: 'POST',
        url: '/api/v1/mcp',
        headers: { accept: 'application/json, text/event-stream' },
        payload: {
          jsonrpc: '2.0',
          id: 1,
          method: 'tools/call',
          params: { name, arguments: probe.args },
        },
      });
      if (response.statusCode !== 200)
        throw new Error('HTTP ' + String(response.statusCode) + ' for ' + name);
      const value = response.json<{
        result?: {
          structuredContent?: {
            ok?: boolean;
            kind?: string;
            errorType?: string;
            errorCode?: string;
            error?: string;
          };
        };
      }>().result?.structuredContent;
      const kind = value?.ok === true ? 'localResult' : (value?.errorType ?? value?.errorCode);
      const expectedBackend =
        // The supplier publication cannot be checked on the dummy DB. Keep disclosure enabled.
        (name === 'search_procurement_direct_acquisitions' &&
          value?.ok === false &&
          value.kind === 'da_list' &&
          value.errorType === 'ServiceUnavailable' &&
          value.errorCode === 'SERVICE_UNAVAILABLE' &&
          value.error === 'this part could not be read; repeat the request') ||
        (kind === 'INTERNAL_SERVER_ERROR' && name === 'aggregate_budget_by_classification') ||
        (kind === 'SEARCH_UNAVAILABLE' && name === 'search_parliament_speeches') ||
        (kind === 'TRANSCRIPT_UNAVAILABLE' &&
          [
            'search_parliament_stenogram_sessions',
            'get_parliament_stenogram_session',
            'get_parliament_speech_context',
          ].includes(name));
      if (
        kind === undefined ||
        (!expectedBackend && !['Database', 'Upstream', 'localResult'].includes(kind))
      ) {
        throw new Error('Unexpected local transport result for ' + name);
      }
      observed.set(kind, (observed.get(kind) ?? 0) + 1);
    }
  } finally {
    await app.close();
  }
}
process.stdout.write(
  JSON.stringify({
    checkedTools: remaining.size,
    checkedInputs: probes.length,
    argumentCases: extra.length,
    alternativeInputs: alternatives.length,
    optionalInputs: optIns.length,
    priorTools: prior.size,
    localOutcomes: Object.fromEntries(observed),
    note: 'Dummy backends. These outcomes do not establish retrieval or data availability.',
  }) + '\n'
);
