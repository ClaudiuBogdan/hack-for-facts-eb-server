/** Synthetic cross-source investigation. Actual MCP dispatch and SQL compilation, no service. */
import { err } from 'neverthrow';
import { expect, it } from 'vitest';
import { z } from 'zod';

import { COMPANY_FINANCIAL_METRICS } from '@/modules/companies/core/types.js';
import { makeCompaniesMcpTools } from '@/modules/companies/shell/mcp/tools.js';
import { makeCompaniesRepo } from '@/modules/companies/shell/repo/companies-repo.js';
import { makePnrrMcpTools } from '@/modules/pnrr/shell/mcp/tools.js';
import { makePnrrRepo } from '@/modules/pnrr/shell/repo/pnrr-repo.js';
import { createMcpHttpDispatcher, serviceUnavailable } from '@/modules/shared/index.js';
import { createKernelMcpServer } from '@/modules/shared/shell/mcp/server.js';

import { makeCapturingDb, type CapturedQuery } from '../../fixtures/capturing-db.js';
import { noNaturalPersonForms } from '../../fixtures/natural-person-forms.js';
import { statementSource } from '../../unit/companies/qualification-fixtures.js';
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
