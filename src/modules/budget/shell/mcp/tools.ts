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
  budgetSeriesPath,
  BUDGET_ENDPOINT,
  EXECUTION_REPORT_ROUTES,
} from '@/common/utils/budget-series-link.js';
import {
  invalidInput,
  isWithheldOrganizationIdentifier,
  mcpToolError,
  normalizeCui,
  parseCuiLiteral,
  taxCodeOf,
  type FilterInput,
  type KernelMcpTool,
  type McpToolOutput,
} from '@/modules/shared/index.js';

import { nominalTotals, reportedInputError, reportedTransfers } from './reported-scope.js';
import {
  BUDGET_BREAKDOWN_WIDGET_URI,
  BUDGET_COMPARISON_WIDGET_URI,
  BUDGET_RANKING_WIDGET_URI,
  BUDGET_TIMESERIES_WIDGET_URI,
} from './widgets/resources.js';
import { benchmarkExpenses } from '../../core/benchmark.js';
import { compareBudgetLines } from '../../core/compare-lines.js';
import {
  ACCOUNT_CATEGORIES,
  BUDGET_FREQUENCIES,
  BUDGET_GRAIN_NOTE,
  BUDGET_NORMALIZATIONS,
  BUDGET_TRANSFER_EXCLUSIONS,
  EXECUTION_REPORT_TYPES,
  EXECUTION_REPORT_TYPE_LABELS,
  type AccountCategory,
  type BudgetFrequency,
  type BudgetNormalization,
  type CommitmentReportType,
  type ExecutionReportType,
} from '../../core/constants.js';
import { legacyDecimal, ZERO } from '../../core/legacy-analytics/decimal.js';
import { populationChange } from '../../core/population-change.js';
import {
  BUDGET_RESOLVE_DIMS,
  type EntityRankingQuery,
  type BudgetSeriesPoint,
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

// Whole identifiers only. Names with numbers belong in the resolver.
const budgetCui = (raw: unknown): string | null => {
  const code = parseCuiLiteral(raw);
  return code !== null && !isWithheldOrganizationIdentifier(code) ? code : null;
};
const optionalCui = (raw: unknown) => (raw === undefined ? undefined : budgetCui(raw));
const budgetCuis = (raw: unknown): string[] | undefined | null => {
  if (raw === undefined) return undefined;
  if (!Array.isArray(raw)) return null;
  const values = raw.map(budgetCui);
  return values.every((v) => v !== null) ? values : null;
};
const invalidCui = (kind: string) =>
  mcpToolError(
    kind,
    invalidInput(
      'Expected a complete CUI. Institution names can be searched with resolve_budget_filter.'
    )
  );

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

// Resolve explicit currency through the existing euro modes. Passing currency or
// inflationAdjusted to the repository would select a different factor pipeline.
const executionNormalization = (
  requested: BudgetNormalization,
  currency: 'RON' | 'EUR' | null | undefined
): BudgetNormalization | null => {
  if (currency == null) return requested;
  if (requested === 'PERCENT_GDP') return null;
  if (currency === 'RON') return requested.endsWith('EURO') ? null : requested;
  return requested.startsWith('PER_CAPITA') ? 'PER_CAPITA_EURO' : 'TOTAL_EURO';
};

const CLIENT_REPORT_TYPES: Readonly<Record<ExecutionReportType | CommitmentReportType, string>> = {
  ...EXECUTION_REPORT_ROUTES,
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
  // Empty inclusions match nothing here. The ranking page treats them as omitted.
  if ([q.entityCuis, q.countyCodes, q.regions].some((values) => values?.length === 0)) {
    return undefined;
  }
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
  // Keep the full period and filters. Colons and commas are safe in a query
  // value. Leave URL delimiters, quotes and Markdown punctuation escaped.
  const search = query
    .toString()
    .replaceAll('+', '%20')
    .replaceAll('%3A', ':')
    .replaceAll('%2C', ',');
  return `${base}/public-institutions?${search}`;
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
    title: 'Budget entities and classification codes',
    description:
      'Finds a budget code (clasificație) by prefix or Romanian words in any order, with or without diacritics. Functional codes describe spending purpose, economic codes describe type. Institutions by public name or CUI. A CUI can return a masked label. Territories by name (SIRUTA).',
    inputShape: {
      dim: z
        .enum(['entity', 'territory', 'functional', 'economic'])
        .describe('Which dimension to resolve.'),
      q: z.string().describe('Name, institution CUI or classification prefix.'),
      limit: z.number().int().min(1).max(25).optional().describe('Max hits (default 10).'),
    },
    async handler(args): Promise<McpToolOutput> {
      const dim = strArg(args, 'dim') as BudgetResolveDim;
      if (!BUDGET_RESOLVE_DIMS.includes(dim))
        return mcpToolError('resolution', invalidInput(`unknown dim '${dim}'`, 'dim'));
      const q = strArg(args, 'q');
      const res = await resolveBudgetFilter(discovery, dim, q, intArg(args, 'limit', 10));
      if (res.isErr()) return mcpToolError('resolution', res.error);
      // Never repeat free text that could itself contain a private name.
      const nameSearch = dim === 'entity' && taxCodeOf(q) === undefined;
      const codeSearch = dim === 'functional' || dim === 'economic';
      const note =
        codeSearch && res.value.length === 0
          ? ' No matching label or prefix. Catalog names are Romanian. This does not establish zero spending.'
          : codeSearch && res.value[0]?.ambiguous === true
            ? ' Multiple codes match.'
            : dim === 'entity' && res.value[0]?.ambiguous === true
              ? ' Multiple institutions match.'
              : '';
      return {
        ok: true,
        kind: 'resolution',
        query: nameSearch ? { dim } : { dim, q },
        // A padded catalog heading can also have direct bookings. Preserve the exact code.
        items: codeSearch
          ? res.value.map((hit) => {
              if (hit.hint !== null || !/^(?!00)\d{2}\.00\.00$/u.test(hit.value)) return hit;
              const prefix = hit.value.slice(0, 2);
              return {
                ...hit,
                hint: `${dim}Prefix="${prefix}" includes subcodes. ${dim}Codes=["${hit.value}"] matches this exact code only.`,
              };
            })
          : res.value,
        summary: nameSearch
          ? res.value.length === 0
            ? 'No matching public institution name. A full CUI may still resolve.'
            : `Returned ${n(res.value.length)} public institution match(es).${note}`
          : `Returned ${n(res.value.length)} match(es) for «${q}» as ${dim}.${note}`,
      };
    },
  };

  const positiveYear = z.number().int().positive().max(2_147_483_647);
  const snapshotInput = z.strictObject({
    ...nominalTotals,
    frequency: z.literal('YEAR').nullish(),
    cui: z.string().describe('The entity CUI/CIF (digits only).'),
    year: positiveYear
      .optional()
      .describe('Reporting year. The default comes from dataset-wide availability.'),
    reportType: z
      .enum(EXECUTION_REPORT_TYPES)
      .optional()
      .describe('Execution report type (default EXECUTION_DETAILED).'),
  });
  const entitySnapshot: KernelMcpTool = {
    name: 'get_budget_entity_snapshot',
    title: 'Annual budget execution by institution',
    description:
      'Annual budget snapshot by CUI (execuție, venituri și cheltuieli). The default year is dataset-wide and does not guarantee complete reporting for this entity. Defaults to own detailed execution. Principal aggregates include funded institutions. Execution and commitments are separate, up to 500 rows each. With more than one row, the displayed sample cannot establish the total. Combined execution is available in get_budget_timeseries. The link and meta.executionSource identify the source, reporting scope and publisher portal.',
    strictInput: true,
    inputShape: snapshotInput.shape,
    async handler(args): Promise<McpToolOutput> {
      const parsed = snapshotInput.safeParse(args);
      if (!parsed.success) return reportedInputError('entity_snapshot', parsed.error);
      const cui = budgetCui(parsed.data.cui);
      if (cui === null) return invalidCui('entity_snapshot');
      const { year, reportType = 'EXECUTION_DETAILED' } = parsed.data;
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
          summary: `No ${reportType} execution row or commitment row for CUI ${cui} in ${year === undefined ? 'the default reporting year' : n(year)}.`,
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

  const rankingInput = z.strictObject({
    ...reportedTransfers,
    currency: z
      .enum(['RON', 'EUR'])
      .nullish()
      .describe('EUR selects the euro mode. GDP shares have no currency.'),
    inflationAdjusted: z.literal(false).nullish(),
    year: positiveYear.describe('Reporting year.'),
    reportType: z.enum(EXECUTION_REPORT_TYPES).optional().describe('Default EXECUTION_DETAILED.'),
    frequency: z
      .enum(BUDGET_FREQUENCIES)
      .optional()
      .describe('Default YEAR. MONTH requires month and QUARTER requires quarter.'),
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
    countyCodes: z.array(z.string()).optional().describe('County abbreviations such as BV or TM.'),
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
  });
  const annualScope =
    'Months describe cumulative source reports. The summary amount has no confirmed cutoff and may lag. December alone cannot establish full-year coverage.';
  const peerLabels = z.array(z.string().trim().min(1).max(64)).min(1).max(16);
  const peerInput = z.strictObject({
    cui: z.string().describe('Target CUI. The rest of the selection remains in the comparison.'),
    year: z.number().int().min(1900).max(2300),
    countyCodes: peerLabels.optional().describe('County abbreviations such as BV or TM.'),
    regions: peerLabels.optional().describe('Development regions.'),
    minPopulation: z.number().int().positive().max(2147483647).optional(),
    maxPopulation: z.number().int().positive().max(2147483647).optional(),
  });
  const benchmark: KernelMcpTool = {
    name: 'benchmark_budget_expenses',
    title: 'Local expenses per inhabitant',
    description:
      'Position and ties for one authority among reporting UAT executives, plus their median. Optional county, region and population filters. Annual detailed expenses per inhabitant by domicile (cheltuieli pe locuitor), nominal RON with transfers.',
    strictInput: true,
    inputShape: peerInput.shape,
    async handler(args) {
      const kind = 'budget_peer_position';
      const parsed = peerInput.safeParse(args);
      if (!parsed.success)
        return mcpToolError(
          kind,
          invalidInput(
            'Expected one CUI, reporting year and optional geographic or population bounds.'
          )
        );
      const { cui, year, countyCodes, regions, minPopulation, maxPopulation } = parsed.data;
      const result = await benchmarkExpenses(repo, {
        cui,
        year,
        ...(countyCodes !== undefined && { countyCodes }),
        ...(regions !== undefined && { regions }),
        ...(minPopulation !== undefined && { minPopulation }),
        ...(maxPopulation !== undefined && { maxPopulation }),
      });
      if (result.isErr()) return mcpToolError(kind, result.error);
      const { scope, target, ...cohort } = result.value;
      const path =
        target === null ? undefined : budgetSeriesPath({ ...scope, cui: target.cui }, String(year));
      const link = rankingLink(clientBaseUrl, { ...scope, limit: 20 });
      return {
        ok: true,
        kind,
        query: scope,
        item:
          target === null
            ? null
            : { ...target, ...(path !== undefined && { entityLink: clientBaseUrl + path }) },
        meta: {
          cohort,
          basis:
            'Nominal RON including transfers. Sector halls count separately. Domicile population on 1 January, source year not provided. Equal unrounded amounts per inhabitant share a rank. The unweighted median includes the target if eligible.',
          coverage:
            'Source months apply only to the target. Peer months were not checked. Report dates do not certify amount cutoffs or a complete year.',
          linkPurpose:
            'The list opens related filters. The derived position and median are not printed there.',
        },
        ...(link !== undefined && { link }),
        summary:
          target === null
            ? 'No position available for this target in the public selection.'
            : 'Descending position by reported spending per inhabitant across the eligible selection.',
      };
    },
  };

  const rankBudget: KernelMcpTool = {
    name: 'rank_budget_entities',
    title: 'Clasament bugetar Transparenta.eu',
    ui: { resourceUri: BUDGET_RANKING_WIDGET_URI },
    description:
      'Ranks public entities by execution income, expenses (cheltuieli) or balance. Per-inhabitant modes (domicile on 1 January) rank by perCapita, others by amount. Ascending shows the smallest first. Reports declaring zero without financial lines can be absent.',
    strictInput: true,
    inputShape: rankingInput.shape,
    async handler(args): Promise<McpToolOutput> {
      const parsed = rankingInput.safeParse(args);
      if (!parsed.success) return reportedInputError('ranking', parsed.error);
      const {
        year,
        metric = 'EXPENSE',
        reportType = 'EXECUTION_DETAILED',
        frequency = 'YEAR',
        month,
        quarter,
        normalization: requested = 'TOTAL',
        currency,
        countyCodes,
        regions,
        isUat,
        isTerritorialExecutive,
        minPopulation,
        maxPopulation,
        ascending,
        limit = 20,
      } = parsed.data;
      if (
        (frequency === 'MONTH') !== (month !== undefined) ||
        (frequency === 'QUARTER') !== (quarter !== undefined)
      ) {
        return mcpToolError(
          'ranking',
          invalidInput('Month and quarter must match the ranking frequency.', 'frequency')
        );
      }
      if (
        minPopulation !== undefined &&
        maxPopulation !== undefined &&
        minPopulation > maxPopulation
      )
        return mcpToolError(
          'ranking',
          invalidInput('Minimum population exceeds maximum population.', 'minPopulation')
        );
      const normalization = executionNormalization(requested, currency);
      if (normalization === null)
        return mcpToolError(
          'ranking',
          invalidInput('Currency conflicts with normalization.', 'currency')
        );
      const entityCuis = budgetCuis(parsed.data.entityCuis);
      const mainCreditorCui = optionalCui(parsed.data.mainCreditorCui);
      const excludeEntityCuis = budgetCuis(parsed.data.excludeEntityCuis);
      if (entityCuis === null || mainCreditorCui === null || excludeEntityCuis === null)
        return invalidCui('ranking');
      const ranking: EntityRankingQuery = {
        year,
        reportType,
        frequency,
        ...(month !== undefined && { month }),
        ...(quarter !== undefined && { quarter }),
        metric,
        normalization,
        limit,
        ...(entityCuis !== undefined && { entityCuis }),
        ...(mainCreditorCui !== undefined && { mainCreditorCui }),
        ...(excludeEntityCuis !== undefined && { excludeEntityCuis }),
        ...(countyCodes !== undefined && { countyCodes }),
        ...(regions !== undefined && { regions }),
        ...(isUat !== undefined && { isUat }),
        ...(isTerritorialExecutive !== undefined && { isTerritorialExecutive }),
        ...(minPopulation !== undefined && { minPopulation }),
        ...(maxPopulation !== undefined && { maxPopulation }),
        ...(ascending !== undefined && { ascending }),
      };
      const res = await rankEntities(repo, {
        ...ranking,
        ...(frequency === 'YEAR' && { includeAnnualEvidence: true }),
      });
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
        meta: {
          rankField,
          unit: UNITS[normalization],
          ...(top?.annualEvidence !== undefined && { annualScope }),
        },
        summary:
          `${n(res.value.length)} entities by ${metric} (${normalization}), ${ascending === true ? 'smallest' : 'largest'} first, ${n(year)}` +
          (frequency === 'MONTH'
            ? ` month ${String(month)}`
            : frequency === 'QUARTER'
              ? ` Q${String(quarter)}`
              : '') +
          `, ${reportType}` +
          (top !== undefined
            ? `; #1 ${top.entityName ?? top.entityCui} = ${firstValue === null || firstValue === undefined ? 'unavailable' : `${firstValue} ${UNITS[normalization]}`}.`
            : '.'),
      };
    },
  };

  const exact = z.array(z.string().trim().min(1)).nonempty().optional();
  const prefix = z
    .string()
    .trim()
    .regex(/^\d+(?:\.\d+)*\.?$/u)
    .optional();
  const aggregateInput = z.strictObject({
    groupBy: z.enum(['pair', 'functional', 'economic', 'total']).optional(),
    excludeTransfers: z
      .boolean()
      .optional()
      .describe(
        `Excludes code prefixes. Expenses, economic ${BUDGET_TRANSFER_EXCLUSIONS.economicPrefixes.join(', ')}. Income, functional ${BUDGET_TRANSFER_EXCLUSIONS.functionalPrefixes.join(', ')}. This does not consolidate a group.`
      ),
    functionalCodes: exact.describe('Exact codes, e.g. 65.03.02.'),
    economicCodes: exact,
    functionalPrefix: prefix.describe('Code family, e.g. 65 for education.'),
    economicPrefix: prefix,

    // Existing callers may explicitly restate this operation's fixed scope.
    currency: z.literal('RON').nullish(),
    inflationAdjusted: z.literal(false).nullish(),
    normalization: z.literal('TOTAL').nullish(),
    frequency: z.literal('YEAR').nullish(),
    year: z.number().int().describe('Reporting year.'),
    reportType: z.enum(EXECUTION_REPORT_TYPES).optional().describe('Default EXECUTION_DETAILED.'),
    accountCategory: z
      .enum(ACCOUNT_CATEGORIES)
      .optional()
      .describe('INCOME or EXPENSE (default EXPENSE).'),
    entityCui: z.string().trim().min(1).optional().describe('Restrict to one entity CUI.'),
    minAmount: z.string().optional().describe('Minimum group total in RON.'),
    limit: z.number().int().min(1).max(100).optional(),
  });
  type Selection = Pick<
    z.infer<typeof aggregateInput>,
    'functionalCodes' | 'functionalPrefix' | 'economicCodes' | 'economicPrefix' | 'excludeTransfers'
  > & {
    year: number;
    reportType: ExecutionReportType;
    accountCategory: AccountCategory;
    entityCui: string;
  };
  const classificationFilter = ({
    year,
    reportType,
    accountCategory,
    entityCui,
    functionalCodes,
    functionalPrefix,
    economicCodes,
    economicPrefix,
    excludeTransfers: excluded,
  }: Selection): FilterInput => ({
    ...factFilter(year, reportType, accountCategory, entityCui),
    ...(excluded === true && { excludeTransfers: { eq: true } }),
    ...(functionalCodes !== undefined && { functionalCodes: { in: functionalCodes } }),
    ...(economicCodes !== undefined && { economicCodes: { in: economicCodes } }),
    ...(functionalPrefix !== undefined && { functionalPrefix: { prefix: functionalPrefix } }),
    ...(economicPrefix !== undefined && { economicPrefix: { prefix: economicPrefix } }),
  });
  const classificationLink = (
    {
      year,
      reportType,
      accountCategory,
      entityCui,
      functionalCodes,
      functionalPrefix,
      economicCodes,
      economicPrefix,
      excludeTransfers: excluded,
    }: Selection,
    page: string,
    threshold?: number
  ) => {
    const institution = entityCui !== '';
    const exclusions =
      accountCategory === 'EXPENSE'
        ? { economic_prefixes: BUDGET_TRANSFER_EXCLUSIONS.economicPrefixes }
        : { functional_prefixes: BUDGET_TRANSFER_EXCLUSIONS.functionalPrefixes };
    return `${clientBaseUrl}/${page}filter=${encodeURIComponent(
      JSON.stringify({
        ...budgetSelectionFilter(year, reportType, accountCategory),
        ...(entityCui !== '' && { entity_cuis: [entityCui] }),
        ...(excluded === true &&
          (institution ? { exclude: exclusions } : { exclude_transfers: true })),
        ...(functionalCodes !== undefined && { functional_codes: functionalCodes }),
        ...(economicCodes !== undefined && { economic_codes: economicCodes }),
        ...(functionalPrefix !== undefined && { functional_prefixes: [functionalPrefix] }),
        ...(economicPrefix !== undefined && { economic_prefixes: [economicPrefix] }),
        ...(threshold !== undefined && { aggregate_min_amount: threshold }),
      })
    )}`;
  };

  const aggregate: KernelMcpTool = {
    name: 'aggregate_budget_by_classification',
    // A discarded CUI, period or classification would broaden the amount returned.
    strictInput: true,
    title: 'Structură pe clasificații Transparenta.eu',
    ui: { resourceUri: BUDGET_BREAKDOWN_WIDGET_URI },
    description:
      'Annual execution in nominal RON. groupBy=total sums all matching lines without a group minimum. Functional (purpose), economic (type) and pair (default) rank groups with a subtotal for returned rows only. Transfers included by default.',
    inputShape: aggregateInput.shape,
    async handler(args): Promise<McpToolOutput> {
      // Direct calls must enforce the same selection as both adapters.
      const parsed = aggregateInput.safeParse(args);
      if (!parsed.success)
        return mcpToolError('aggregate', invalidInput('Invalid budget selection.'));
      const {
        year,
        reportType = 'EXECUTION_DETAILED',
        accountCategory = 'EXPENSE',
        entityCui: rawEntity,
        minAmount = '',
        limit = 50,
        // These assertions cannot alter the fixed scope or the evidence.
        currency,
        inflationAdjusted,
        normalization,
        frequency,
        ...scope
      } = parsed.data;
      void currency;
      void inflationAdjusted;
      void normalization;
      void frequency;
      if (year <= 0) return mcpToolError('aggregate', invalidInput('year is required', 'year'));
      const requestedCui = optionalCui(rawEntity);
      if (requestedCui === null) return invalidCui('aggregate');
      const entityCui = requestedCui ?? '';
      const {
        groupBy = 'pair',
        functionalCodes,
        economicCodes,
        functionalPrefix,
        economicPrefix,
      } = scope;
      if (
        (functionalCodes !== undefined && functionalPrefix !== undefined) ||
        (economicCodes !== undefined && economicPrefix !== undefined)
      ) {
        return mcpToolError(
          'aggregate',
          invalidInput('Use either exact codes or a prefix for the same dimension.')
        );
      }
      const total = groupBy === 'total';
      if (total && minAmount !== '') {
        return mcpToolError(
          'aggregate',
          invalidInput('A group minimum cannot be combined with a total.', 'minAmount')
        );
      }
      const excluded = scope.excludeTransfers === true;
      const transferCodes =
        accountCategory === 'EXPENSE'
          ? { economicPrefixes: BUDGET_TRANSFER_EXCLUSIONS.economicPrefixes }
          : { functionalPrefixes: BUDGET_TRANSFER_EXCLUSIONS.functionalPrefixes };
      const res = await aggregateByClassification(repo, {
        groupBy,
        filter: classificationFilter({ year, reportType, accountCategory, entityCui, ...scope }),
        normalization: 'TOTAL',
        limit,
        ...(minAmount !== '' && { minAmount }),
      });
      if (res.isErr()) return mcpToolError('aggregate', res.error);
      const top = res.value[0];
      const label = (code: string | null, name: string | null): string =>
        code === null ? 'unclassified' : name === null ? code : `${code} (${name})`;
      const topLabel =
        total || top === undefined
          ? undefined
          : [
              ...(groupBy === 'economic' ? [] : [label(top.functionalCode, top.functionalName)]),
              ...(groupBy === 'functional' ? [] : [label(top.economicCode, top.economicName)]),
            ].join(' × ');
      const subtotal =
        res.value.length === 0
          ? null
          : res.value.reduce((sum, row) => sum.plus(row.amount), ZERO).toFixed();
      // Entity analytics retains the selected codes. The national explorer resets them.
      const institution = entityCui !== '';
      const axis = groupBy === 'economic' && accountCategory === 'EXPENSE' ? 'ec' : 'fn';
      const page = institution
        ? `entity-analytics?view=line-items&treemapPrimary=${axis}&treemapDepth=paragraph&`
        : 'budget-explorer?';
      // The website groups pairs and sends the threshold as a GraphQL Float.
      // Keep all arithmetic in decimal. Only transport a value that survives the round trip.
      const threshold = groupBy === 'pair' && minAmount !== '' ? Number(minAmount) : undefined;
      const linkedMinimum =
        threshold !== undefined &&
        Number.isFinite(threshold) &&
        legacyDecimal(minAmount).equals(String(threshold));
      const beforeMinimum = minAmount !== '' && !linkedMinimum;
      const linkScope = !institution
        ? 'classification_explorer'
        : beforeMinimum
          ? 'classification_before_minimum'
          : 'classification_selection';
      return {
        ok: true,
        kind: 'aggregate',
        query: {
          ...scope,
          groupBy,
          year,
          reportType,
          accountCategory,
          entityCui: entityCui !== '' ? entityCui : null,
          limit,
          ...(minAmount !== '' && { minAmount }),
        },
        link: classificationLink(
          { year, reportType, accountCategory, entityCui, ...scope },
          page,
          linkedMinimum ? threshold : undefined
        ),
        items: res.value,
        meta: {
          linkScope,
          linkPurpose: 'navigation',
        },
        summary:
          (total ? 'Total of matching lines' : `${n(res.value.length)} classification group(s)`) +
          ` for ${n(year)} ${accountCategory}` +
          (entityCui !== '' ? ` (entity ${entityCui})` : ' (no entity filter)') +
          (excluded ? ' excluding transfer codes' : '') +
          (top === undefined
            ? '; no matching rows.'
            : total
              ? `: ${top.amount} RON.`
              : `; largest returned ${groupBy} ${topLabel ?? ''} = ${top.amount} RON.`),
        // catalog Core Rule fields:
        ...{
          value: subtotal,
          evidence: {
            entityCui: entityCui !== '' ? entityCui : null,
            ...scope,
            ...(excluded && { excludedTransferCodes: transferCodes }),
            groupBy,
            year,
            reportType,
            accountCategory,
          },
          coverage: {
            buckets: res.value.length,
            valueScope: total ? 'matching_lines' : 'returned_buckets',
            limit,
          },
          caveats: [
            ...(total
              ? []
              : ['The subtotal covers only the returned classification buckets, in nominal RON.']),
            excluded
              ? 'Transfer codes excluded. Internal and external transfers are not distinguished.'
              : 'Reported transfers are included.',
            'Annual execution may end before December.',
            ...(!institution
              ? [
                  'The national explorer can drop classification filters and is not an exact citation.',
                ]
              : []),
            ...(institution && !total
              ? [
                  beforeMinimum
                    ? 'The link shows underlying lines before the group minimum and row limit.'
                    : 'The link shows underlying lines, not the ranked page.',
                ]
              : []),
          ],
        },
      };
    },
  };

  const side = z.strictObject({
    entityCui: z.string().trim().min(1),
    year: z.number().int().positive().max(2147483647),
  });
  const comparisonInput = aggregateInput
    .pick({
      functionalCodes: true,
      economicCodes: true,
      functionalPrefix: true,
      economicPrefix: true,
      reportType: true,
      accountCategory: true,
      excludeTransfers: true,
    })
    .extend({
      from: side,
      to: side,
      groupBy: z.enum(['functional', 'economic', 'pair']),
      order: z
        .enum(['absolute', 'increase', 'decrease'])
        .optional()
        .describe('Largest absolute difference by default.'),
      limit: z
        .number()
        .int()
        .min(1)
        .max(25)
        .optional()
        .describe('Number of changes, 1–25, default 5.'),
    });
  const comparison: KernelMcpTool = {
    name: 'compare_budget_lines',
    ui: { resourceUri: BUDGET_COMPARISON_WIDGET_URI },
    title: 'Budget changes by classification',
    description:
      'Largest increases, decreases or differences in execution (diferențe de cheltuieli și venituri) by code. Two years for one CUI or two CUIs in one year. Signed change is to minus from, nominal RON. Codes missing on one side are unpaired.',
    strictInput: true,
    inputShape: comparisonInput.shape,
    async handler(args): Promise<McpToolOutput> {
      const kind = 'budget_comparison';
      const invalid = (reason: string) => mcpToolError(kind, invalidInput(reason));
      const parsed = comparisonInput.safeParse(args);
      if (!parsed.success)
        return invalid(
          'Expected two institution and year selections, a classification axis and common filters.'
        );
      const {
        from,
        to,
        groupBy,
        order = 'absolute',
        limit = 5,
        accountCategory = 'EXPENSE',
        reportType = 'EXECUTION_DETAILED',
        excludeTransfers = false,
        ...filters
      } = parsed.data;
      const left = budgetCui(from.entityCui),
        right = budgetCui(to.entityCui);
      if (left === null || right === null) return invalidCui(kind);
      if ((left === right) === (from.year === to.year))
        return invalid('Change either the CUI or the reporting year, keeping the other fixed.');
      if (
        (filters.functionalCodes !== undefined && filters.functionalPrefix !== undefined) ||
        (filters.economicCodes !== undefined && filters.economicPrefix !== undefined)
      )
        return invalid('Use either exact codes or a prefix for the same dimension.');
      const shared = { ...filters, reportType, accountCategory, excludeTransfers };
      const first = { entityCui: left, year: from.year, ...shared },
        second = { entityCui: right, year: to.year, ...shared };
      const read = await repo.readClassificationPair(
        classificationFilter(first),
        classificationFilter(second),
        groupBy
      );
      if (read.isErr()) return mcpToolError(kind, read.error);
      const { items, meta } = compareBudgetLines(
        read.value.from,
        read.value.to,
        groupBy,
        order,
        limit
      );
      const axis = groupBy === 'economic' && accountCategory === 'EXPENSE' ? 'ec' : 'fn';
      const page = `entity-analytics?view=line-items&treemapPrimary=${axis}&treemapDepth=paragraph&`;
      return {
        ok: true,
        kind,
        query: {
          from: { entityCui: left, year: from.year },
          to: { entityCui: right, year: to.year },
          ...shared,
          groupBy,
          order,
          limit,
        },
        items,
        meta: {
          ...meta,
          unit: 'RON',
          inflationAdjusted: false,
          linkScope: 'underlying_lines',
          fromLink: classificationLink(first, page),
          toLink: classificationLink(second, page),
        },
        summary:
          (meta.reason !== null
            ? `No ranking (${meta.reason}). `
            : `Showing ${n(items.length)} of ${n(meta.eligibleGroups)} matching groups. Change = to minus from in nominal RON. `) +
          (meta.reconciliation === null
            ? ''
            : 'Signed changes cover all matched codes before direction filters and display limits. ') +
          'Observed annual rows across all reporting creditors. End months do not establish full coverage. ' +
          (meta.allGroupsPaired
            ? ''
            : 'Unpaired amounts can include shared codes with uncertain labels. Missing rows do not imply zero. ') +
          (excludeTransfers
            ? 'Transfer codes excluded. This does not consolidate entities.'
            : 'Transfers included.'),
      };
    },
  };

  const reportingYear = positiveYear.nullish();
  const seriesScope = z.strictObject({
    explainPopulationChange: z
      .boolean()
      .nullish()
      .describe(
        'Split the reported expense change into population and per-person effects by symmetric midpoints. Requires yearFrom and yearTo in nominal RON, detailed expenses and all creditors. Includes the original population years.'
      ),
    period: z
      .string()
      .regex(BUDGET_ENDPOINT)
      .optional()
      .describe(
        'One reporting endpoint, YYYY-MM or YYYY-Q1 through YYYY-Q4. Sets year and frequency.'
      ),
    year: reportingYear.describe('One reporting year.'),
    yearFrom: reportingYear.describe('First reporting year, inclusive.'),
    yearTo: reportingYear.describe('Last reporting year, inclusive.'),
    currency: z.enum(['RON', 'EUR']).nullish(),
    inflationAdjusted: z.literal(false).nullish(),
    ...reportedTransfers,
    cui: z.string().describe('Entity CUI.'),
    mainCreditorCui: z.string().optional().describe('Omitted includes all main creditors.'),
    reportType: z.enum(EXECUTION_REPORT_TYPES).optional(),
    metric: z.enum(['INCOME', 'EXPENSE', 'BALANCE']).optional().describe('Default EXPENSE.'),
    frequency: z
      .enum(['MONTH', 'QUARTER', 'YEAR'])
      .optional()
      .describe('Default YEAR unless set by period.'),
    normalization: z.enum(BUDGET_NORMALIZATIONS).optional(),
  });
  const timeseries: KernelMcpTool = {
    name: 'get_budget_timeseries',
    strictInput: true,
    title: 'Evoluție bugetară Transparenta.eu',
    ui: { resourceUri: BUDGET_TIMESERIES_WIDGET_URI },
    description:
      'Execution income, spending or balance for one entity by month, quarter or year (serie lunară, trimestrială sau anuală). Defaults to annual expenses, own detailed execution and all main creditors. Nominal RON, EUR or GDP share, including transfers. The main link opens the last reported point. Monthly and quarterly amounts are movements that can span gaps.',
    inputShape: seriesScope.shape,
    async handler(args): Promise<McpToolOutput> {
      const parsed = seriesScope.safeParse(args);
      if (!parsed.success) return reportedInputError('timeseries', parsed.error);
      const cui = budgetCui(parsed.data.cui);
      const creditor = optionalCui(parsed.data.mainCreditorCui);
      if (cui === null || creditor === null) return invalidCui('timeseries');
      const {
        period,
        year,
        yearFrom,
        yearTo,
        currency,
        reportType = 'EXECUTION_DETAILED',
        metric = 'EXPENSE',
        normalization: requested = 'TOTAL',
      } = parsed.data;
      const periodYear = period === undefined ? undefined : Number(period.slice(0, 4));
      const periodFrequency =
        period === undefined ? undefined : period.includes('Q') ? 'QUARTER' : 'MONTH';
      const frequency = parsed.data.frequency ?? periodFrequency ?? 'YEAR';
      const from = yearFrom ?? year ?? periodYear;
      const to = yearTo ?? year ?? periodYear;
      if (
        (from != null && to != null && from > to) ||
        (year != null && (from !== year || to !== year)) ||
        (periodYear !== undefined &&
          (from !== periodYear || to !== periodYear || frequency !== periodFrequency))
      ) {
        return mcpToolError('timeseries', invalidInput('Conflicting reporting period.'));
      }
      const bounds = {
        ...(from != null && { yearFrom: from }),
        ...(to != null && { yearTo: to }),
      };
      const normalization = executionNormalization(requested, currency);
      if (normalization === null)
        return mcpToolError(
          'timeseries',
          invalidInput('Currency conflicts with normalization.', 'currency')
        );
      const explain = parsed.data.explainPopulationChange === true;
      if (
        explain &&
        (from == null ||
          to == null ||
          from >= to ||
          to > 9999 ||
          frequency !== 'YEAR' ||
          normalization !== 'TOTAL' ||
          reportType !== 'EXECUTION_DETAILED' ||
          metric !== 'EXPENSE' ||
          creditor !== undefined)
      )
        return mcpToolError(
          'timeseries',
          invalidInput(
            'Specify yearFrom before yearTo for detailed annual expenses in nominal RON, all creditors.',
            'explainPopulationChange'
          )
        );
      const res = await budgetTimeseries(repo, {
        ...(explain && { includePopulationChange: true }),
        ...bounds,
        ...(frequency === 'YEAR' && { includeAnnualEvidence: true }),
        entityCui: cui,
        ...(creditor !== undefined && { mainCreditorCui: creditor }),
        reportType,
        metric,
        frequency,
        normalization,
      });
      if (res.isErr()) return mcpToolError('timeseries', res.error);
      // A single endpoint reads at most one year's series. Never substitute the next observed point.
      const selected =
        period === undefined
          ? res.value
          : res.value.filter((point) => point.periodLabel === period);
      // The internal proof only gates arithmetic. Published points keep their existing shape.
      const items = !explain
        ? selected
        : selected.map(({ monthlyReconciled: _proof, ...point }) => point);
      const first = items[0];
      const last = items[items.length - 1];
      const query = {
        ...bounds,
        ...(explain && { explainPopulationChange: true }),
        ...(period !== undefined && { period }),
        cui,
        reportType,
        metric,
        frequency,
        normalization,
        ...(creditor !== undefined && { mainCreditorCui: creditor }),
      };
      const linkFor = (point: BudgetSeriesPoint | undefined) => {
        if (point === undefined) return undefined;
        const path = budgetSeriesPath(query, point.periodLabel);
        return path === undefined ? undefined : clientBaseUrl + path;
      };
      const link = linkFor(last);
      // A bounded annual comparison has two possible destinations. Never use an interior year for a missing bound.
      const fromLink =
        frequency === 'YEAR' &&
        from != null &&
        to != null &&
        from < to &&
        first?.period.year === from &&
        last?.period.year === to
          ? linkFor(first)
          : undefined;
      let summary = `${n(items.length)} point(s) of ${metric} (${normalization}) for ${cui}`;
      if (first !== undefined) summary += `, ${first.periodLabel}=${first.amount}`;
      else if (period !== undefined) summary += ` for ${period}`;
      if (last !== undefined && last !== first) summary += ` … ${last.periodLabel}=${last.amount}`;
      const change =
        explain && from != null && to != null ? populationChange(selected, from, to) : undefined;
      if (change !== undefined && 'reportedArithmetic' in change) {
        summary +=
          '. Conditional arithmetic for reported totals only. Monthly expenses sum to both annual figures. Reporting cutoffs, comparable coverage and causes are unverified';
      } else if (change !== undefined && 'periodEvidence' in change) {
        summary +=
          '. Population breakdown unavailable. ' +
          (change.periodEvidence === 'source_month_unverified'
            ? 'At least one reporting cutoff is unverified. The source months may or may not match'
            : change.periodEvidence === 'mixed_months_within_year'
              ? 'Sector months differ within at least one year. This does not verify the other cutoff'
              : 'Source reports end in different months across the two years');
      }
      return {
        ok: true,
        kind: 'timeseries',
        query,
        ...(link !== undefined && { link }),
        items,
        meta: {
          unit: UNITS[normalization],
          coverage:
            'Amounts include transfers. A reported 0 is an observation. Missing reports, population or conversion factors can leave gaps.',
          ...(period !== undefined &&
            items.length === 0 &&
            res.value.length > 0 && {
              otherPeriodsInYear: res.value.map((p) => p.periodLabel),
            }),
          ...(change !== undefined && { populationChange: change }),
          ...(first?.annualEvidence !== undefined && { annualScope }),
          ...(metric === 'BALANCE' && {
            balanceScope:
              'Income minus expenses. Cash reserves, arrears and debt are outside this measure.',
          }),
          ...(frequency !== 'YEAR' && {
            movementScope:
              'Each value is already the change since the preceding reporting boundary or year start. Gaps can extend it beyond one calendar period.',
          }),
          ...(fromLink !== undefined && { fromLink }),
          ...(link !== undefined &&
            last !== undefined && {
              linkScope: 'latest_returned_period',
              linkPeriod: last.periodLabel,
              linkPurpose: 'navigation',
            }),
        },
        summary: summary + '.',
      };
    },
  };

  return [resolveFilter, entitySnapshot, rankBudget, aggregate, timeseries, comparison, benchmark];
};
