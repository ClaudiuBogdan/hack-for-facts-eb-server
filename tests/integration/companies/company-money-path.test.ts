/** Synthetic cross-source investigation. Actual MCP dispatch and SQL compilation, no service. */
import { err, ok } from 'neverthrow';
import { expect, it } from 'vitest';
import { z } from 'zod';

import { COMPANY_FINANCIAL_METRICS } from '@/modules/companies/core/types.js';
import { diffRegistryEditions } from '@/modules/companies/core/usecases.js';
import { makeCompaniesMcpTools } from '@/modules/companies/shell/mcp/tools.js';
import { makeCompaniesRepo } from '@/modules/companies/shell/repo/companies-repo.js';
import { makePnrrMcpTools } from '@/modules/pnrr/shell/mcp/tools.js';
import { makePnrrRepo } from '@/modules/pnrr/shell/repo/pnrr-repo.js';
import {
  createMcpHttpDispatcher,
  kernelToolInputSchema,
  serviceUnavailable,
} from '@/modules/shared/index.js';
import { createKernelMcpServer } from '@/modules/shared/shell/mcp/server.js';

import { makeCapturingDb, type CapturedQuery } from '../../fixtures/capturing-db.js';
import example from '../../fixtures/mcp-eval/award-turnover.json' with { type: 'json' };
import editions from '../../fixtures/mcp-eval/registry-comparison.json' with { type: 'json' };
import { noNaturalPersonForms } from '../../fixtures/natural-person-forms.js';
import { statementSource } from '../../unit/companies/qualification-fixtures.js';
import { PUBLISHED_SCOPE, MOVED_SCOPE, recheckOf } from '../../unit/companies/registry-fixtures.js';
import { stubFlows, stubRepo } from '../../unit/companies/repo-fixtures.js';

const name = 'Meridian 73';
const firms = [
  { cui: '831111', name: 'Meridian 73 SRL', registry_county: 'Bacău' },
  { cui: '831112', name: 'Meridian 73 Laborator SRL', registry_county: 'Timiș' },
];
const filing = (year: number, turnover: string) => ({
  cui: '831112',
  year,
  turnover,
  source_system: 'anaf',
  source_snapshot_id: `anaf:bilant:${String(year)}`,
  source_url: 'https://webservicesp.anaf.ro/bilant',
  statement_profile_hash: 'b2'.repeat(32),
  metric_rule_version: 'anaf-bilant-metric-v1',
  net_profit: null,
  net_loss: null,
  employees: null,
  lines: null,
  q_release_id: '2',
  q_evaluator_version: 'sql-v1',
  q_assessment: 'assessed',
  q_statuses: COMPANY_FINANCIAL_METRICS.map((m) => (m === 'turnover' ? 'reported' : 'missing')),
});

it('carries the county-qualified CUI into an earlier filing and a later payment year', async () => {
  const captured: CapturedQuery[] = [];
  const db = makeCapturingDb(captured, {
    respond(sql, parameters) {
      if (sql.includes(' ilike ')) return firms;
      if (sql.includes('from companies_v2.onrc_published_profiles p'))
        return firms.map((f) => ({ ...f, p_legal_form: 'SRL', p_eligibility_reason: 'eligible' }));
      if (
        sql.includes('from "companies_v2"."financials" as "fin"') &&
        parameters.includes('831112')
      )
        return [filing(2025, '61000.10'), filing(2024, '53321.17')];
      if (sql.includes("to_regclass('etl.pnrr_releases')")) return [{ available: false }];
      if (sql.includes('etl.pnrr_projection_v2_runs'))
        return [
          {
            run_id: 'fixture',
            status: 'succeeded',
            source_snapshot_at: '2026-03-01T00:00:00Z',
            finished_at: '2026-03-02T00:00:00Z',
          },
        ];
      if (sql.includes('from "pnrr"."api_payments"') && parameters.includes('831112'))
        return [
          {
            key: '2025',
            cnt: '4',
            lei_cnt: '4',
            eur_cnt: '2',
            total_lei: '1152.32',
            total_eur: '190.00',
            gross_lei: '1250.37',
            reversal_lei: '98.05',
            zero_cnt: '1',
          },
        ];
      return [];
    },
  });
  const source = makeCompaniesRepo(db, noNaturalPersonForms);
  const clientBaseUrl = 'https://fixture.invalid';
  const tools = [
    ...makeCompaniesMcpTools({
      repo: stubRepo({ resolveByName: source.resolveByName, getFinancials: source.getFinancials }),
      flowsRepo: stubFlows(),
      meili: null,
      clientBaseUrl,
      hubStats: { get: async () => err(serviceUnavailable('unused')) },
    }),
    ...makePnrrMcpTools({ repo: makePnrrRepo(db), clientBaseUrl }),
  ];
  const dispatcher = createMcpHttpDispatcher(() => createKernelMcpServer(tools));
  const call = async (tool: string, args: Record<string, unknown>) => {
    const response = await dispatcher.dispatch({
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: { name: tool, arguments: args },
    });
    const body = (response?.result as { structuredContent?: unknown }).structuredContent;
    expect(body).toMatchObject({ ok: true });
    return body;
  };
  try {
    const resolved = await call('resolve_company_filter', { dim: 'name', q: name });
    expect(resolved).toMatchObject({
      meta: { ambiguous: true, degraded: true, registryScope: 'onrc:published:7:3:11' },
    });
    const items = z
      .object({ items: z.array(z.object({ cui: z.string(), registryCounty: z.string() })) })
      .parse(resolved).items;
    const [chosen] = items.filter((r) => r.registryCounty === 'Timiș');
    expect(chosen?.cui).toBe('831112');
    const cui = chosen?.cui;
    const result = await call('get_company_financials', { cui });
    expect(result).toMatchObject({
      link: statementSource(2025, '831112').url,
      item: {
        cui,
        years: [
          { year: 2025, turnover: '61000.10' },
          {
            year: 2024,
            turnover: '53321.17',
            source: { url: statementSource(2024, '831112').url },
            qualification: {
              metrics: expect.arrayContaining([{ metric: 'turnover', status: 'reported' }]),
            },
          },
        ],
      },
    });
    // This comparison deliberately queries the earlier edition.
    for (const bad of [{ year: 2024 }, { fiscalYear: '2024' }, { fiscalYear: 2024.25 }]) {
      const response = await dispatcher.dispatch({
        jsonrpc: '2.0',
        id: 2,
        method: 'tools/call',
        params: { name: 'get_company_financials', arguments: { cui, ...bad } },
      });
      expect(response?.result).toMatchObject({ isError: true });
    }
    const scoped = await call('get_company_financials', { cui, fiscalYear: 2024 });
    expect(scoped).toMatchObject({
      query: { cui, fiscalYear: 2024 },
      link: statementSource(2024, '831112').url,
      meta: { linkScope: 'selected_statement_publisher' },
      item: { cui, fiscalYear: 2024, years: [{ year: 2024, turnover: '53321.17' }] },
    });
    expect(scoped).not.toHaveProperty('item.trajectory');
    expect(scoped).not.toHaveProperty('item.latest');
    expect(JSON.stringify(scoped)).not.toContain('61000.10');
    expect(await call('get_company_financials', { cui, fiscalYear: null })).toEqual(result);
    const missing = await call('get_company_financials', { cui, fiscalYear: 2020 });
    expect(missing).toMatchObject({ item: { years: [], qualityFlags: null } });
    expect(missing).not.toHaveProperty('link');
    expect(JSON.stringify(missing)).not.toContain('61000.10');

    const paid = await call('aggregate_pnrr_payments', {
      groupBy: 'year',
      filter: { beneficiaryCui: { eq: cui }, year: { eq: 2025 } },
    });
    expect(paid).toMatchObject({
      items: [
        {
          key: '2025',
          count: 4,
          totalLei: '1152.32',
          grossLei: '1250.37',
          reversalLei: '98.05',
          zeroAdjustmentCount: 1,
          totalEur: '190.00',
          leiCount: 4,
          eurCount: 2,
        },
      ],
    });
    expect(paid).not.toHaveProperty('link');
    const payment = captured.find((q) => q.sql.includes('from "pnrr"."api_payments"'));
    expect(payment?.parameters).toEqual(
      expect.arrayContaining(['831112', '2025-01-01', '2025-12-31'])
    );
    expect(payment?.parameters).not.toContain('831111');
  } finally {
    await dispatcher.close();
    await db.destroy();
  }
});

it('selects statement-year evidence only after the parent recheck', async () => {
  const cui = '831112';
  const db = makeCapturingDb([], {
    respond: (sql) =>
      sql.includes('from "companies_v2"."financials" as "fin"')
        ? [
            filing(2025, '45300.40'),
            filing(2024, '0'),
            {
              ...filing(2023, '77777.77'),
              q_statuses: COMPANY_FINANCIAL_METRICS.map(() => 'missing'),
            },
          ]
        : [],
  });
  const real = makeCompaniesRepo(db, noNaturalPersonForms);
  const results: string[] = [];
  const flag = (year: number) => ({
    year,
    flagCode: 'test',
    metricName: 'turnover',
    severity: 'review',
    numericValue: null,
    thresholdValue: null,
  });
  const make = (mode = 'ok') =>
    makeCompaniesMcpTools({
      repo: stubRepo({
        getFinancials: real.getFinancials,
        getFinancialQualityAssessment: async () => {
          results.push('advisory');
          return mode === 'no-flags'
            ? err(serviceUnavailable('unavailable'))
            : ok({
                assessedAt: '2026-03-01',
                assessedYears: [2024, 2025],
                flags: [flag(2024), flag(2025)],
              });
        },
        confirmRegistryScope: async () => {
          results.push('recheck');
          return ok(
            recheckOf(
              mode === 'moved' ? MOVED_SCOPE : PUBLISHED_SCOPE,
              mode === 'withheld' ? [cui] : []
            )
          );
        },
        getLongFormOnlyStatements: async () =>
          ok(
            mode === 'unknown'
              ? null
              : [
                  {
                    year: 2016,
                    sourceSystem: 'mfp',
                    filerClass: 'ir',
                    sourceSnapshotId: 'mfp:sample:2016:ir',
                    resourceUrl: null,
                  },
                ]
          ),
        getIfrsFormSeries: async () =>
          ok(
            mode === 'unknown'
              ? null
              : {
                  years: [
                    {
                      year: 2016,
                      sourceSystem: 'mfp',
                      reportingForm: 'ifrs' as const,
                      formEvidence: 'mfp_filer_class_ir',
                      turnover: '882.18',
                      netProfit: null,
                      netLoss: null,
                      netResult: null,
                      employees: null,
                      sourceUrl: null,
                      sourceSnapshotId: 'mfp:sample:2016:ir',
                      sourceRowNumber: '9',
                      statementProfileHash: 'a2'.repeat(32),
                      metricRuleVersion: 'anaf-bilant-metric-v1',
                    },
                  ],
                  marks: [],
                }
          ),
      }),
      flowsRepo: stubFlows(),
      meili: null,
      clientBaseUrl: 'https://fixture.invalid',
      hubStats: { get: async () => err(serviceUnavailable('unused')) },
    }).find((t) => t.name === 'get_company_financials')!;
  const ask = { cui, fiscalYear: 2024 };
  try {
    for (const other of [
      { year: 2024 },
      { fiscalYear: '2024' },
      { fiscalYear: 0 },
      { fiscalYear: 2024.25 },
      { cui: 'Shop 831112' },
    ]) {
      expect(await make().handler({ ...ask, ...other })).toMatchObject({
        ok: false,
        errorCode: 'INVALID_INPUT',
      });
    }
    expect(results).toHaveLength(0);
    const zero = await make().handler(ask);
    expect(results).toEqual(['advisory', 'recheck']);
    expect(zero.summary).toContain('turnover 0 RON');
    expect(zero.item).toMatchObject({
      years: [{ turnover: '0' }],
      qualityFlags: [flag(2024)],
      longFormOnly: [],
      ifrsFormYears: [],
    });
    const notReported = await make().handler({ ...ask, fiscalYear: 2023 });
    expect(notReported.summary).toContain('n/a (missing)');
    expect(notReported.summary).not.toContain('77777');
    expect(notReported.item).toMatchObject({ qualityFlags: [] });
    expect(notReported.meta?.['qualification']).toContain('No flag means unassessed');
    const alternatives = await make().handler({ ...ask, fiscalYear: 2016 });
    expect(alternatives.item).toMatchObject({
      years: [],
      longFormOnly: [{ year: 2016 }],
      ifrsFormYears: [{ year: 2016, turnover: '882.18' }],
    });
    expect(alternatives.summary).toContain('unqualified');
    expect(alternatives.link).toBeUndefined();
    expect(alternatives.item).toMatchObject({ qualityFlags: null });
    expect((await make('no-flags').handler(ask)).item).toMatchObject({ qualityFlags: null });
    expect((await make('unknown').handler(ask)).item).toMatchObject({
      longFormOnly: null,
      ifrsFormYears: null,
    });
    for (const mode of ['moved', 'withheld']) {
      const refused = await make(mode).handler(ask);
      expect(refused).toMatchObject({ ok: false, errorCode: 'SERVICE_UNAVAILABLE' });
      expect(refused.item).toBeUndefined();
      expect(refused.link).toBeUndefined();
    }
  } finally {
    await db.destroy();
  }
});

it('does not attach a different year, trajectory or publisher to absent or ambiguous evidence', async () => {
  const make = (rows: readonly unknown[]) => {
    const db = makeCapturingDb([], {
      respond: (sql) => (sql.includes('from "companies_v2"."financials" as "fin"') ? rows : []),
    });
    const real = makeCompaniesRepo(db, noNaturalPersonForms);
    const tool = makeCompaniesMcpTools({
      repo: stubRepo({ getFinancials: real.getFinancials }),
      meili: null,
      flowsRepo: stubFlows(),
      clientBaseUrl: 'https://fixture.invalid',
      hubStats: { get: async () => err(serviceUnavailable('unused')) },
    }).find((t) => t.name === 'get_company_financials')!;
    return { tool, db };
  };
  const read = async (rows: readonly unknown[], year = 2024, cui = '831112') => {
    const { tool, db } = make(rows);
    try {
      return await tool.handler({ cui, fiscalYear: year });
    } finally {
      await db.destroy();
    }
  };
  const absent = await read([]);
  expect(absent.ok).toBe(true);
  expect(absent.item).toBeUndefined();
  expect(absent.link).toBeUndefined();
  const noUrl = await read([
    { ...filing(2024, '0'), source_url: null, resource_url: 'https://fixture.invalid/unrelated' },
  ]);
  expect(noUrl.link).toBeUndefined();
  expect(noUrl.summary).not.toContain('ANAF links');
  const two = await read([filing(2024, '46'), filing(2024, '37')]);
  expect(two.link).toBeUndefined();
  expect(two.summary).toContain('no unique');
  expect(two.item).not.toHaveProperty('latest');
  const resource = 'https://fixture.invalid/ministry/file';
  const bulk = await read(
    [{ ...filing(2017, '83'), source_system: 'mfp', source_url: null, resource_url: resource }],
    2017
  );
  expect(bulk).toMatchObject({ link: resource, meta: { linkScope: 'selected_resource_file' } });
  expect(bulk.summary).not.toContain('ANAF links');
  const chosen = await read(
    [{ ...filing(example.year, example.turnoverRon), cui: example.supplier }],
    example.year,
    example.supplier
  );
  expect(chosen).toMatchObject({
    link: statementSource(example.year, example.supplier).url,
    meta: { linkScope: 'selected_statement_publisher' },
    item: {
      cui: example.supplier,
      years: [
        {
          year: example.year,
          turnover: example.turnoverRon,
          qualification: {
            metrics: expect.arrayContaining([{ metric: 'turnover', status: 'reported' }]),
          },
        },
      ],
    },
  });
  expect(chosen.summary).toContain('ANAF links');
});

it('compares dated registration evidence without assigning a legal event date', async () => {
  const pair = editions[0];
  if (pair?.current === undefined) throw new Error('Missing comparison example');
  const { current, earlier, cui } = pair;
  const captured: CapturedQuery[] = [];
  const db = makeCapturingDb(captured, {
    respond(sql) {
      if (sql.includes('onrc_published_editions'))
        return [{ edition_id: earlier.id, source_published_at: earlier.date }];
      if (sql.includes('onrc_published_profiles'))
        return [earlier, current].map((row) => ({
          edition_id: row.id,
          p_legal_form: 'SRL',
          p_eligibility_reason: 'eligible',
        }));
      if (sql.includes('onrc_published_identity_observations')) {
        return [earlier, current].flatMap((row) => [
          { edition_id: row.id, field: 'legalName', key: row.name, display: null },
          {
            edition_id: row.id,
            field: 'county',
            key: row === earlier ? 'CJ' : 'AB',
            display: row.county,
          },
        ]);
      }
      return [];
    },
  });
  try {
    const repo = makeCompaniesRepo(db, noNaturalPersonForms);
    const data = await repo.getRegistrationDiffData(cui, PUBLISHED_SCOPE);
    if (data.isErr()) throw new Error(data.error.type);
    expect(captured[0]?.sql).toMatch(/e\.source_published_at\s+<\s*\(/u);
    expect(captured[0]?.sql).toMatch(
      /order by e\.source_published_at desc, e\.edition_id desc\s+limit 1\s*$/u
    );
    expect(captured).toHaveLength(3);
    expect(captured[0]?.parameters).toEqual([current.id, current.id]);
    expect(captured[1]?.sql).toContain('from companies_v2.onrc_published_profiles');
    expect(captured[2]?.sql).toContain('from companies_v2.onrc_published_identity_observations');
    for (const q of captured.slice(1)) {
      expect(q.parameters).toEqual(expect.arrayContaining([current.id, earlier.id, cui]));
    }
    expect(diffRegistryEditions(data.value)).toEqual({
      status: 'changed',
      reason: null,
      fromEditionId: earlier.id,
      toEditionId: current.id,
      fromCaptureDate: earlier.date,
      toCaptureDate: current.date,
      changes: [
        { field: 'legalName', from: earlier.name, to: current.name },
        { field: 'county', from: earlier.county, to: current.county },
      ],
    });
  } finally {
    await db.destroy();
  }
});

it('refuses unsupported edition selectors before reading a different edition', async () => {
  const request = editions[1];
  if (request?.requestedEdition === undefined) throw new Error('Missing registry example');
  const { cui, requestedEdition } = request;
  let reads = 0;
  const repo = stubRepo({
    captureRegistryScope: async () => {
      reads++;
      return ok(PUBLISHED_SCOPE);
    },
  });
  const tools = makeCompaniesMcpTools({
    repo,
    flowsRepo: stubFlows(),
    meili: null,
    clientBaseUrl: 'https://fixture.invalid',
    hubStats: { get: async () => err(serviceUnavailable('unused')) },
  });
  const api = createMcpHttpDispatcher(() => createKernelMcpServer(tools));
  const call = async (name: string, args?: Record<string, unknown>) =>
    api.dispatch({
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: { name, ...(args !== undefined && { arguments: args }) },
    });
  try {
    const listed = await api.dispatch({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} });
    for (const name of ['get_company_registry', 'get_company_snapshot']) {
      expect(listed?.result).toMatchObject({
        tools: expect.arrayContaining([
          expect.objectContaining({
            name,
            inputSchema: expect.objectContaining({ additionalProperties: false }),
          }),
        ]),
      });
    }
    const registry = tools.find((t) => t.name === 'get_company_registry');
    if (registry === undefined) throw new Error('Missing registry');
    // JavaScript callers of the zero-argument method can omit the argument entirely.
    expect(await Reflect.apply(registry.handler, registry, [null])).toMatchObject({
      ok: false,
      errorCode: 'INVALID_INPUT',
    });
    for (const [name, args] of [
      ['get_company_snapshot', { cui, editionId: requestedEdition }],
      ['get_company_snapshot', { cui, fromCaptureDate: '2026-03-16' }],
      ['get_company_snapshot', { cui, year: 2024 }],
      ['get_company_snapshot', { cui, compareToEdition: requestedEdition }],
      ['get_company_registry', { editionId: requestedEdition }],
      ['get_company_snapshot', { cui, editionId: null }],
      ['get_company_registry', { editionId: null }],
      ['get_company_registry', { fromCaptureDate: '2026-03-16' }],
      ['get_company_registry', { year: 2024 }],
      ['get_company_registry', { cui }],
    ] as const) {
      const tool = tools.find((t) => t.name === name);
      if (tool === undefined) throw new Error('Missing registry tool');
      expect(kernelToolInputSchema(tool).safeParse(args).success).toBe(false);
      expect(await tool.handler(args)).toMatchObject({ ok: false, errorCode: 'INVALID_INPUT' });
      expect((await call(name, args))?.result).toMatchObject({ isError: true });
    }
    expect(reads).toBe(0);
    expect(await Reflect.apply(registry.handler, registry, [])).toMatchObject({
      ok: true,
      kind: 'registry',
    });
    for (const args of [undefined, {}]) {
      expect((await call('get_company_registry', args))?.result).toMatchObject({
        structuredContent: { ok: true, kind: 'registry' },
      });
    }
    for (const id of [cui, 'RO ' + cui, 'CIF ' + cui]) {
      expect((await call('get_company_snapshot', { cui: id }))?.result).toMatchObject({
        structuredContent: { ok: true, kind: 'company' },
      });
    }
    expect(reads).toBe(6);
  } finally {
    await api.close();
  }
});
