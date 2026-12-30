/**
 * Budget module — MCP tools (plan §8). Each tool → the SAME usecase the GraphQL
 * resolver calls; output is the kernel `{ ok, kind, query?, link?, item|items,
 * summary?, ... }` object. Every aggregate carries the catalog Core Rule fields
 * (value/evidence/filters/coverage/caveats). The grain caveat (§14.6) rides in the
 * snapshot summary. PII-free (budget is public). Filters arrive as a plain JSON
 * object validated downstream by the kernel filter pipeline (the repo rejects bad
 * ops/values), with the §0.3 pruning triple enforced for fact tools.
 */

import { z } from 'zod';

import {
  invalidInput,
  mcpToolError,
  normalizeCui,
  type FilterInput,
  type KernelMcpTool,
  type McpToolOutput,
} from '@/modules/shared/index.js';

import {
  BUDGET_BREAKDOWN_WIDGET_URI,
  BUDGET_RANKING_WIDGET_URI,
  BUDGET_TIMESERIES_WIDGET_URI,
} from './widgets/resources.js';
import {
  ACCOUNT_CATEGORIES,
  BUDGET_FREQUENCIES,
  BUDGET_GRAIN_NOTE,
  BUDGET_NORMALIZATIONS,
  EXECUTION_REPORT_TYPES,
  EXECUTION_REPORT_TYPE_LABELS,
  type AccountCategory,
  type BudgetFrequency,
  type BudgetNormalization,
  type CommitmentReportType,
  type ExecutionReportType,
} from '../../core/constants.js';
import { ZERO } from '../../core/legacy-analytics/decimal.js';
import {
  BUDGET_RESOLVE_DIMS,
  type BudgetRankingMetric,
  type EntityRankingQuery,
  type BudgetResolveDim,
} from '../../core/types.js';
import {
  aggregateByClassification,
  budgetTimeseries,
  getEntityBudget,
  getEntityCommitments,
  rankEntities,
  resolveBudgetFilter,
} from '../../core/usecases.js';

import type { BudgetDiscoveryRepo, BudgetRepo } from '../../core/ports.js';

export interface BudgetMcpDeps {
  readonly repo: BudgetRepo;
  readonly discovery: BudgetDiscoveryRepo;
  readonly clientBaseUrl: string;
}

const strArg = (args: Record<string, unknown>, key: string): string => {
  const v = args[key];
  return typeof v === 'string' ? v : '';
};

const intArg = (args: Record<string, unknown>, key: string, dflt: number): number => {
  const v = args[key];
  const n = typeof v === 'number' ? v : Number(v);
  return Number.isFinite(n) ? Math.floor(n) : dflt;
};

const n = (x: number): string => String(x);

const UNITS: Readonly<Record<BudgetNormalization, string>> = {
  TOTAL: 'RON',
  TOTAL_EURO: 'EUR',
  PER_CAPITA: 'RON per inhabitant (domicile on 1 January)',
  PER_CAPITA_EURO: 'EUR per inhabitant (domicile on 1 January)',
  PERCENT_GDP: '% of GDP',
};

const CLIENT_REPORT_TYPES: Readonly<Record<ExecutionReportType | CommitmentReportType, string>> = {
  EXECUTION_DETAILED: 'DETAILED',
  EXECUTION_AGG_PRINCIPAL: 'PRINCIPAL_AGGREGATED',
  EXECUTION_AGG_SECONDARY: 'SECONDARY_AGGREGATED',
  COMMITMENT_DETAILED: 'COMMITMENT_DETAILED',
  COMMITMENT_AGG_PRINCIPAL: 'COMMITMENT_PRINCIPAL_AGGREGATED',
  COMMITMENT_AGG_SECONDARY: 'COMMITMENT_SECONDARY_AGGREGATED',
};

const budgetSelectionFilter = (
  year: number,
  reportType: ExecutionReportType,
  category: AccountCategory,
  frequency: BudgetFrequency = 'YEAR',
  month?: number,
  quarter?: number
) => {
  const period =
    frequency === 'MONTH'
      ? `${n(year)}-${String(month).padStart(2, '0')}`
      : frequency === 'QUARTER'
        ? `${n(year)}-Q${String(quarter)}`
        : n(year);
  return {
    report_period: { type: frequency, selection: { dates: [period] } },
    report_type: EXECUTION_REPORT_TYPE_LABELS[reportType],
    account_category: category === 'INCOME' ? 'vn' : 'ch',
    currency: 'RON',
    inflation_adjusted: false,
    normalization: 'total',
  };
};

// The client exposes income and expense rankings. A balance ranking has no matching page.
const rankingLink = (base: string, q: EntityRankingQuery): string | undefined => {
  if (q.metric === 'BALANCE') return undefined;
  const filter = {
    ...budgetSelectionFilter(q.year, q.reportType, q.metric, q.frequency, q.month, q.quarter),
    normalization: q.normalization.toLowerCase(),
    currency: q.normalization.endsWith('EURO') ? 'EUR' : 'RON',
    entity_cuis: q.entityCuis,
    main_creditor_cui: q.mainCreditorCui,
    county_codes: q.countyCodes,
    regions: q.regions,
    is_uat: q.isUat,
    is_territorial_executive: q.isTerritorialExecutive,
    min_population: q.minPopulation,
    max_population: q.maxPopulation,
    ...(q.excludeEntityCuis !== undefined && { exclude: { entity_cuis: q.excludeEntityCuis } }),
  };
  const query = new URLSearchParams({
    filter: JSON.stringify(filter),
    sortBy: q.normalization.startsWith('PER_CAPITA') ? 'per_capita_amount' : 'total_amount',
    sortOrder: q.ascending === true ? 'asc' : 'desc',
    pageSize: n(q.limit),
  });
  return `${base}/public-institutions?${query.toString().replaceAll('+', '%20')}`;
};

/** Read a string arg, falling back to a default when absent/empty (lint-safe). */
const strOr = (args: Record<string, unknown>, key: string, dflt: string): string => {
  const v = strArg(args, key);
  return v === '' ? dflt : v;
};

/** Build a fact FilterInput from the pruning-triple + optional entity scope. */
const factFilter = (
  year: number,
  reportType: ExecutionReportType,
  accountCategory: AccountCategory,
  entityCui?: string
): FilterInput => ({
  reportingYear: { eq: year },
  reportType: { eq: reportType },
  accountCategory: { eq: accountCategory },
  frequency: { eq: 'YEAR' },
  ...(entityCui !== undefined && entityCui !== '' && { entityCuis: { in: [entityCui] } }),
});

export const makeBudgetMcpTools = (deps: BudgetMcpDeps): readonly KernelMcpTool[] => {
  const { repo, discovery, clientBaseUrl } = deps;
  const entityLink = (cui: string): string =>
    `${clientBaseUrl}/entities/${encodeURIComponent((normalizeCui(cui) ?? cui).replace(/^0+(?=\d)/u, ''))}`;

  const resolveFilter: KernelMcpTool = {
    name: 'resolve_budget_filter',
    description:
      'Find a budget filter by name or code (clasificație bugetară). Use entity for an institution CUI and check subordinate matches. Use territory for locality or county SIRUTA. Use functional for spending by purpose, economic for spending by type.',
    inputShape: {
      dim: z
        .enum(['entity', 'territory', 'functional', 'economic'])
        .describe('Which dimension to resolve.'),
      q: z.string().describe('The free-text query (name or code prefix).'),
      limit: z.number().int().min(1).max(25).optional().describe('Max hits (default 10).'),
    },
    async handler(args): Promise<McpToolOutput> {
      const dim = strArg(args, 'dim') as BudgetResolveDim;
      if (!BUDGET_RESOLVE_DIMS.includes(dim))
        return mcpToolError('resolution', invalidInput(`unknown dim '${dim}'`, 'dim'));
      const q = strArg(args, 'q');
      const res = await resolveBudgetFilter(discovery, dim, q, intArg(args, 'limit', 10));
      if (res.isErr()) return mcpToolError('resolution', res.error);
      const caveats =
        (dim === 'functional' || dim === 'economic') && res.value.length === 0
          ? [
              'no matching classification found; try a code prefix or consult the classification breakdown',
            ]
          : [];
      return {
        ok: true,
        kind: 'resolution',
        query: { dim, q },
        items: res.value,
        summary: `Found ${n(res.value.length)} match(es) for «${q}» as ${dim}.${caveats.length > 0 ? ` (${caveats[0] ?? ''})` : ''}`,
      };
    },
  };

  const entitySnapshot: KernelMcpTool = {
    name: 'get_budget_entity_snapshot',
    description:
      'Annual budget snapshot by CUI (execuție, venituri și cheltuieli). Defaults to the latest complete year and EXECUTION_DETAILED for own execution. EXECUTION_AGG_PRINCIPAL includes funded institutions. Execution and commitments are separate, up to 500 rows per source. With multiple rows, the displayed row is a sample and cannot establish the entity total. Use get_budget_timeseries for combined execution. Cite the unchanged link, report scope and publisher’s portal in meta.executionSource.',
    inputShape: {
      cui: z.string().describe('The entity CUI/CIF (digits only).'),
      year: z.number().int().optional().describe('Reporting year (default: latest complete year).'),
      reportType: z
        .enum(EXECUTION_REPORT_TYPES)
        .optional()
        .describe('Execution report type (default EXECUTION_DETAILED).'),
    },
    async handler(args): Promise<McpToolOutput> {
      const cui = strArg(args, 'cui');
      const yearArg = args['year'];
      const year = typeof yearArg === 'number' ? Math.floor(yearArg) : undefined;
      const reportType = strOr(args, 'reportType', 'EXECUTION_DETAILED') as ExecutionReportType;
      const summaryQ = {
        frequency: 'YEAR' as BudgetFrequency,
        reportType,
        ...(year !== undefined && { year }),
      };
      const [execRes, commitRes] = await Promise.all([
        getEntityBudget(repo, cui, summaryQ),
        getEntityCommitments(repo, cui, { frequency: 'YEAR', ...(year !== undefined && { year }) }),
      ]);
      if (execRes.isErr()) return mcpToolError('entity_snapshot', execRes.error);
      if (commitRes.isErr()) return mcpToolError('entity_snapshot', commitRes.error);
      const exec = execRes.value[0];
      const commit = commitRes.value[0];
      const linkedRow = exec ?? commit;
      if (linkedRow === undefined) {
        return {
          ok: true,
          kind: 'entity_snapshot',
          query: { cui, year: year ?? null, reportType },
          item: { execution: null, commitments: null },
          summary: `No ${reportType} execution row or commitment row for CUI ${cui} in ${year === undefined ? 'the latest complete year' : n(year)}.`,
        };
      }
      const linkParams = new URLSearchParams({
        year: n(linkedRow.period.year),
        period: 'YEAR',
        report_type: CLIENT_REPORT_TYPES[linkedRow.reportType],
        normalization: 'total',
        currency: 'RON',
        inflation_adjusted: 'false',
        show_period_growth: 'false',
      });
      if (linkedRow.mainCreditorCui !== null)
        linkParams.set('main_creditor_cui', linkedRow.mainCreditorCui);
      if (exec === undefined) linkParams.set('view', 'commitments');
      const summary =
        (execRes.value.length > 1
          ? `${cui}: multiple execution rows by main creditor; one row shown. Use get_budget_timeseries for combined execution.`
          : exec !== undefined
            ? `${cui} (${exec.reportType}, ${n(exec.period.year)}): expense ${exec.totalExpense} RON, income ${exec.totalIncome} RON, balance ${exec.budgetBalance} RON.`
            : `${cui}: no execution summary.`) +
        (commitRes.value.length > 1
          ? ' Multiple commitment rows by main creditor or report type; one row shown.'
          : commit !== undefined
            ? ` Commitments: plati_trezor ${commit.platiTrezor === null ? 'unavailable' : `${commit.platiTrezor} RON`}.`
            : '') +
        ` ${BUDGET_GRAIN_NOTE}`;
      return {
        ok: true,
        kind: 'entity_snapshot',
        query: { cui, year: linkedRow.period.year, reportType },
        link: `${entityLink(linkedRow.entityCui)}?${linkParams.toString()}`,
        item: { execution: exec ?? null, commitments: commit ?? null },
        meta: {
          executionRowsRead: execRes.value.length,
          ...(exec !== undefined && {
            executionSource: {
              publisher: 'Ministerul Finanțelor',
              url: 'https://extranet.anaf.mfinante.gov.ro/anaf/extranet/EXECUTIEBUGETARA/Rapoarte_Forexe/',
              kind: 'reports-portal',
            },
          }),
          commitmentRowsRead: commitRes.value.length,
        },
        summary,
      };
    },
  };

  const rankBudget: KernelMcpTool = {
    name: 'rank_budget_entities',
    title: 'Clasament bugetar Transparenta.eu',
    ui: { resourceUri: BUDGET_RANKING_WIDGET_URI },
    description:
      'Rank entities by execution income, expense or balance for one period. month applies to MONTH and quarter to QUARTER. The ranking uses perCapita for per-inhabitant modes (domicile on 1 January) and amount otherwise. meta.rankField and meta.unit identify the field and its unit. Ascending returns the smallest values first.',
    inputShape: {
      year: z.number().int().describe('Reporting year.'),
      reportType: z.enum(EXECUTION_REPORT_TYPES).optional().describe('Default EXECUTION_DETAILED.'),
      frequency: z.enum(BUDGET_FREQUENCIES).optional().describe('Default YEAR.'),
      month: z.number().int().min(1).max(12).optional(),
      quarter: z.number().int().min(1).max(4).optional(),
      metric: z
        .enum(['INCOME', 'EXPENSE', 'BALANCE'])
        .optional()
        .describe('Ranking metric (default EXPENSE).'),
      normalization: z.enum(BUDGET_NORMALIZATIONS).optional(),
      entityCuis: z.array(z.string()).optional().describe('Restrict to these entity CUIs.'),
      mainCreditorCui: z.string().min(1).optional().describe('Restrict to one main creditor CUI.'),
      excludeEntityCuis: z.array(z.string()).optional().describe('Exclude these entity CUIs.'),
      countyCodes: z.array(z.string()).optional().describe('Restrict to these county codes.'),
      regions: z.array(z.string()).optional().describe('Restrict to these development regions.'),
      isUat: z.boolean().optional().describe('Filter UAT membership; false excludes UATs.'),
      isTerritorialExecutive: z
        .boolean()
        .optional()
        .describe('Filter geographic executive authorities; false excludes executives.'),
      minPopulation: z.number().int().optional(),
      maxPopulation: z.number().int().optional(),
      ascending: z.boolean().optional().describe('Sort smallest amount first.'),
      limit: z.number().int().min(1).max(100).optional().describe('Top-N (default 20).'),
    },
    async handler(args): Promise<McpToolOutput> {
      const year = intArg(args, 'year', 0);
      if (year <= 0) return mcpToolError('ranking', invalidInput('year is required', 'year'));
      const metric = strOr(args, 'metric', 'EXPENSE') as BudgetRankingMetric;
      const reportType = strOr(args, 'reportType', 'EXECUTION_DETAILED') as ExecutionReportType;
      const frequency = strOr(args, 'frequency', 'YEAR') as BudgetFrequency;
      const normalization = strOr(args, 'normalization', 'TOTAL') as BudgetNormalization;
      const entityCuis = Array.isArray(args['entityCuis'])
        ? (args['entityCuis'] as unknown[]).map(String)
        : undefined;
      const mainCreditorCuiValue = strArg(args, 'mainCreditorCui');
      const mainCreditorCui = mainCreditorCuiValue.length > 0 ? mainCreditorCuiValue : undefined;
      const excludeEntityCuis = Array.isArray(args['excludeEntityCuis'])
        ? (args['excludeEntityCuis'] as unknown[]).map(String)
        : undefined;
      const countyCodes = Array.isArray(args['countyCodes'])
        ? (args['countyCodes'] as unknown[]).map(String)
        : undefined;
      const regions = Array.isArray(args['regions'])
        ? (args['regions'] as unknown[]).map(String)
        : undefined;
      const isUat = typeof args['isUat'] === 'boolean' ? args['isUat'] : undefined;
      const isTerritorialExecutive =
        typeof args['isTerritorialExecutive'] === 'boolean'
          ? args['isTerritorialExecutive']
          : undefined;
      const minPopulation = intArg(args, 'minPopulation', Number.NaN);
      const maxPopulation = intArg(args, 'maxPopulation', Number.NaN);
      const ascending = typeof args['ascending'] === 'boolean' ? args['ascending'] : undefined;
      const month = intArg(args, 'month', Number.NaN);
      const quarter = intArg(args, 'quarter', Number.NaN);
      const ranking: EntityRankingQuery = {
        year,
        reportType,
        frequency,
        ...(Number.isInteger(month) && { month }),
        ...(Number.isInteger(quarter) && { quarter }),
        metric,
        normalization,
        limit: intArg(args, 'limit', 20),
        ...(entityCuis !== undefined && { entityCuis }),
        ...(mainCreditorCui !== undefined && { mainCreditorCui }),
        ...(excludeEntityCuis !== undefined && { excludeEntityCuis }),
        ...(countyCodes !== undefined && { countyCodes }),
        ...(regions !== undefined && { regions }),
        ...(isUat !== undefined && { isUat }),
        ...(isTerritorialExecutive !== undefined && { isTerritorialExecutive }),
        ...(Number.isFinite(minPopulation) && { minPopulation }),
        ...(Number.isFinite(maxPopulation) && { maxPopulation }),
        ...(ascending !== undefined && { ascending }),
      };
      const res = await rankEntities(repo, ranking);
      if (res.isErr()) return mcpToolError('ranking', res.error);
      const top = res.value[0];
      const rankField =
        normalization === 'PER_CAPITA' || normalization === 'PER_CAPITA_EURO'
          ? 'perCapita'
          : 'amount';
      const firstValue = top?.[rankField];
      const link = rankingLink(clientBaseUrl, ranking);
      return {
        ok: true,
        kind: 'ranking',
        query: ranking,
        ...(link !== undefined && { link }),
        items: res.value,
        meta: { rankField, unit: UNITS[normalization] },
        summary:
          `${n(res.value.length)} entities by ${metric} (${normalization}), ${ascending === true ? 'smallest' : 'largest'} first, ${n(year)}` +
          (frequency === 'MONTH'
            ? ` month ${n(month)}`
            : frequency === 'QUARTER'
              ? ` Q${n(quarter)}`
              : '') +
          `, ${reportType}` +
          (top !== undefined
            ? `; #1 ${top.entityName ?? top.entityCui} = ${firstValue === null || firstValue === undefined ? 'unavailable' : `${firstValue} ${UNITS[normalization]}`}.`
            : '.'),
      };
    },
  };

  const aggregate: KernelMcpTool = {
    name: 'aggregate_budget_by_classification',
    title: 'Structură pe clasificații Transparenta.eu',
    ui: { resourceUri: BUDGET_BREAKDOWN_WIDGET_URI },
    description:
      'Annual execution spending or income by functional and economic classification, optionally for one entity. The value is the exact RON subtotal of returned buckets after minAmount and limit (default 50). A capped list cannot establish the total for the entire scope. With no matching buckets the subtotal is null.',
    inputShape: {
      year: z.number().int().describe('Reporting year.'),
      reportType: z.enum(EXECUTION_REPORT_TYPES).optional().describe('Default EXECUTION_DETAILED.'),
      accountCategory: z
        .enum(ACCOUNT_CATEGORIES)
        .optional()
        .describe('INCOME or EXPENSE (default EXPENSE).'),
      entityCui: z.string().optional().describe('Restrict to one entity CUI.'),
      minAmount: z
        .string()
        .optional()
        .describe('Only buckets whose summed amount ≥ this (decimal string).'),
      limit: z.number().int().min(1).max(100).optional(),
    },
    async handler(args): Promise<McpToolOutput> {
      const year = intArg(args, 'year', 0);
      if (year <= 0) return mcpToolError('aggregate', invalidInput('year is required', 'year'));
      const reportType = strOr(args, 'reportType', 'EXECUTION_DETAILED') as ExecutionReportType;
      const accountCategory = strOr(args, 'accountCategory', 'EXPENSE') as AccountCategory;
      const entityCui = strArg(args, 'entityCui');
      const minAmount = strArg(args, 'minAmount');
      const limit = intArg(args, 'limit', 50);
      const res = await aggregateByClassification(repo, {
        filter: factFilter(year, reportType, accountCategory, entityCui),
        normalization: 'TOTAL',
        limit,
        ...(minAmount !== '' && { minAmount }),
      });
      if (res.isErr()) return mcpToolError('aggregate', res.error);
      const top = res.value[0];
      const subtotal =
        res.value.length === 0
          ? null
          : res.value.reduce((sum, row) => sum.plus(row.amount), ZERO).toFixed();
      return {
        ok: true,
        kind: 'aggregate',
        query: {
          year,
          reportType,
          accountCategory,
          entityCui: entityCui !== '' ? entityCui : null,
          limit,
          ...(minAmount !== '' && { minAmount }),
        },
        link: `${clientBaseUrl}/budget-explorer?filter=${encodeURIComponent(
          JSON.stringify({
            ...budgetSelectionFilter(year, reportType, accountCategory),
            ...(entityCui !== '' && { entity_cuis: [entityCui] }),
            ...(minAmount !== '' && { aggregate_min_amount: minAmount }),
          })
        )}`,
        items: res.value,
        meta: { linkScope: 'classification_explorer' },
        summary:
          `${n(res.value.length)} classification bucket(s) for ${n(year)} ${accountCategory}` +
          (entityCui !== '' ? ` (entity ${entityCui})` : '') +
          (top !== undefined
            ? `; top ${top.functionalName ?? top.functionalCode} = ${top.amount} RON.`
            : '.'),
        // catalog Core Rule fields:
        ...{
          value: subtotal,
          evidence: {
            entityCui: entityCui !== '' ? entityCui : null,
            year,
            reportType,
            accountCategory,
          },
          coverage: { buckets: res.value.length, valueScope: 'returned_buckets', limit },
          caveats: [
            'The subtotal covers only the returned classification buckets, in nominal RON.',
          ],
        },
      };
    },
  };

  const timeseries: KernelMcpTool = {
    name: 'get_budget_timeseries',
    title: 'Evoluție bugetară Transparenta.eu',
    ui: { resourceUri: BUDGET_TIMESERIES_WIDGET_URI },
    description:
      'Execution income, expenses or balance for one entity by month, quarter or year (serie lunară, trimestrială sau anuală). Defaults to yearly expenses and EXECUTION_DETAILED. Omit mainCreditorCui to include all main creditors. Check normalization for nominal RON, EUR, per inhabitant (domicile on 1 January) or percentage of GDP.',
    inputShape: {
      cui: z.string().describe('Entity CUI.'),
      mainCreditorCui: z
        .string()
        .optional()
        .describe('Optional main creditor CUI; omission includes all creditor rows.'),
      reportType: z.enum(EXECUTION_REPORT_TYPES).optional(),
      metric: z.enum(['INCOME', 'EXPENSE', 'BALANCE']).optional().describe('Default EXPENSE.'),
      frequency: z.enum(['MONTH', 'QUARTER', 'YEAR']).optional().describe('Default YEAR.'),
      normalization: z.enum(BUDGET_NORMALIZATIONS).optional(),
    },
    async handler(args): Promise<McpToolOutput> {
      const cui = strArg(args, 'cui');
      const reportType = strOr(args, 'reportType', 'EXECUTION_DETAILED') as ExecutionReportType;
      const metric = strOr(args, 'metric', 'EXPENSE') as BudgetRankingMetric;
      const frequency = strOr(args, 'frequency', 'YEAR') as BudgetFrequency;
      const normalization = strOr(args, 'normalization', 'TOTAL') as BudgetNormalization;
      const res = await budgetTimeseries(repo, {
        entityCui: cui,
        ...(typeof args['mainCreditorCui'] === 'string' && {
          mainCreditorCui: args['mainCreditorCui'],
        }),
        reportType,
        metric,
        frequency,
        normalization,
      });
      if (res.isErr()) return mcpToolError('timeseries', res.error);
      const first = res.value[0];
      const last = res.value[res.value.length - 1];
      const query = new URLSearchParams({
        period: frequency,
        report_type: CLIENT_REPORT_TYPES[reportType],
        normalization: normalization.startsWith('PER_CAPITA') ? 'per_capita' : 'total',
        currency: normalization.endsWith('EURO') ? 'EUR' : 'RON',
        inflation_adjusted: 'false',
        show_period_growth: 'false',
      });
      const creditor = normalizeCui(strArg(args, 'mainCreditorCui'));
      if (creditor !== null) query.set('main_creditor_cui', creditor);
      if (last !== undefined) {
        query.set('year', n(last.period.year));
        if (last.period.month !== null)
          query.set('month', String(last.period.month).padStart(2, '0'));
        if (last.period.quarter !== null) query.set('quarter', `Q${n(last.period.quarter)}`);
      }

      return {
        ok: true,
        kind: 'timeseries',
        query: {
          cui,
          reportType,
          metric,
          frequency,
          normalization,
          ...(typeof args['mainCreditorCui'] === 'string' && {
            mainCreditorCui: args['mainCreditorCui'],
          }),
        },
        ...(last !== undefined &&
          normalization !== 'PERCENT_GDP' && { link: `${entityLink(cui)}?${query.toString()}` }),
        items: res.value,
        meta: {
          unit: UNITS[normalization],
          ...(last !== undefined &&
            normalization !== 'PERCENT_GDP' && { linkScope: 'latest_returned_period' }),
        },
        summary:
          `${n(res.value.length)} point(s) of ${metric} (${normalization}) for ${cui}` +
          (first !== undefined && last !== undefined
            ? `; ${first.periodLabel}=${first.amount} … ${last.periodLabel}=${last.amount}.`
            : '.'),
      };
    },
  };

  return [resolveFilter, entitySnapshot, rankBudget, aggregate, timeseries];
};
