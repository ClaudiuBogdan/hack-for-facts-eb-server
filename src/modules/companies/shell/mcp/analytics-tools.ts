/**
 * Companies analytics — MCP tools. Same usecases, same arguments and the same
 * answer objects as GraphQL (`item` is exactly what the GraphQL root returns),
 * so the two surfaces cannot drift. Zod types the transport only; ranges,
 * caps and release rules are validated in core, so both surfaces return the
 * same typed `InvalidInput` (errorType/errorCode/field) for the same input.
 */

import { z } from 'zod';

import {
  invalidInput,
  mcpShapeIssue,
  type KernelMcpTool,
  type McpToolOutput,
} from '@/modules/shared/index.js';

import {
  COMPANY_ANALYSIS_ACTIVITY_BASES,
  COMPANY_ANALYSIS_ACTIVITY_SOURCES,
  COMPANY_ANALYSIS_MAIN_ACTIVITY_STATUSES,
  COMPANY_ANALYSIS_CAEN_BASES,
  COMPANY_ANALYSIS_COHORT_MODES,
  COMPANY_ANALYSIS_DIMENSIONS,
  COMPANY_ANALYSIS_DIRECTIONS,
  COMPANY_ANALYSIS_FILING,
  COMPANY_ANALYSIS_FLAG_VALUES,
  COMPANY_ANALYSIS_METRICS,
  COMPANY_ANALYSIS_RANKINGS,
  COMPANY_ANALYSIS_RECORD_SORTS,
  COMPANY_ANALYSIS_SIZE_BANDS,
  companyAnalysisErrorCode,
  type CompanyAnalysisError,
} from '../../core/analytics-types.js';
import {
  companyAnalysisBreakdown,
  companyAnalysisRecords,
  companyAnalysisRelease,
  companyAnalysisSeries,
  companyCountySeries,
  companyAnalysisStats,
  type CompanyAnalysisContext,
} from '../../core/analytics-usecases.js';

import type { Result } from 'neverthrow';

export interface CompanyAnalysisMcpDeps {
  readonly analytics: CompanyAnalysisContext;
  readonly clientBaseUrl: string;
}

const keyFilter = z
  .object({ in: z.array(z.string()).optional(), includeUnknown: z.boolean().optional() })
  .strict();

const onrcFilter = z
  .object({
    status: z.array(z.string()).optional(),
    county: z.array(z.string()).optional(),
    caenCode: z.array(z.string()).optional(),
    onrcCaen: z.array(z.string()).optional(),
    exclude: z
      .object({
        status: z.array(z.string()).optional(),
        caenCode: z.array(z.string()).optional(),
        county: z.array(z.string()).optional(),
        legalForm: z.array(z.string()).optional(),
      })
      .strict()
      .optional(),
  })
  .strict();

/** Field names equal `CompanyAnalysisScopeInput` (parity test). */
export const COMPANY_ANALYSIS_SCOPE_ZOD_SHAPE = {
  fiscalYear: z
    .number()
    .optional()
    .describe('Defaults to the release default year (2024 when offered).'),
  cuis: z.array(z.string()).optional().describe('Selected CUIs (CUIs, not company names).'),
  county: keyFilter
    .optional()
    .describe(
      'County CONSENSUS bucket of the pinned ONRC edition: { in: [county code… or "(multiple_values)", "(partial_observations)", "(missing)", "(unresolved)"], includeUnknown = every basis bucket }'
    ),
  uat: keyFilter
    .optional()
    .describe('UAT consensus bucket: { in: [SIRUTA… or "(<basis>)"], includeUnknown }'),
  legalForms: z.array(z.string()).optional(),
  observedStatus: keyFilter
    .optional()
    .describe(
      'Complete status CONSENSUS bucket (status code or "(<basis>)"); not "currently active" and not an observation filter (onrc.status is the observation filter).'
    ),
  onrc: onrcFilter
    .optional()
    .describe(
      'ONRC observation filters on ONE public identifier: status, county, caenCode (v3 releases: qualified class observations only, never short tokens, unknown revisions or unlabeled keys; v2: every observation, unknown revision included), onrcCaen ("rev2:6201", exact). exclude { status, caenCode, county, legalForm } needs complete evidence (unparsed or unknown-revision CAEN rows make coverage partial); in v3 exclude.caenCode means no qualified class match, not that no source row carries the code; exclude.onrcCaen is refused.'
    ),
  vatPayer: z.array(z.enum(COMPANY_ANALYSIS_FLAG_VALUES)).optional(),
  fiscallyInactive: z.array(z.enum(COMPANY_ANALYSIS_FLAG_VALUES)).optional(),
  mainCaen: z
    .array(z.object({ code: z.string(), revision: z.string().optional() }).strict())
    .optional()
    .describe('revision is absent for codes whose revision ANAF did not publish.'),
  mainCaenBasis: z.array(z.enum(COMPANY_ANALYSIS_CAEN_BASES)).optional(),
  filing: z.enum(COMPANY_ANALYSIS_FILING).optional(),
  financialRanges: z
    .array(
      z
        .object({
          metric: z.enum(COMPANY_ANALYSIS_METRICS),
          min: z.string().optional(),
          max: z.string().optional(),
        })
        .strict()
    )
    .optional()
    .describe(
      'Bounds on REPORTED values of the fiscal year (decimal strings; integers for EMPLOYEES).'
    ),
  employeeSizeBands: z.array(z.enum(COMPANY_ANALYSIS_SIZE_BANDS)).optional(),
  activity: z
    .array(
      z
        .object({
          source: z.enum(COMPANY_ANALYSIS_ACTIVITY_SOURCES),
          code: z.string(),
          revision: z.string().optional(),
        })
        .strict()
    )
    .optional()
    .describe(
      'Releases listing ACTIVITY only: exact derived-activity selectors. ONRC needs revision (rev0..rev3) and matches only ONRC-selected companies; ANAF forbids it (ANAF publishes none) and matches only ANAF_FISCAL_CODE companies.'
    ),
  activityBasis: z
    .array(z.enum(COMPANY_ANALYSIS_ACTIVITY_BASES))
    .optional()
    .describe('Releases listing ACTIVITY only: activity selection bases.'),
  mainActivity: z
    .array(z.object({ revision: z.string(), code: z.string() }).strict())
    .optional()
    .describe(
      'Releases listing MAIN_ACTIVITY only (v4, staged: none is served yet): exact ONRC keys (revision rev0..rev3 + 4-digit code) of the ANAF-assumed main activity. Never a bare code; a different question from activity and mainCaen.'
    ),
  mainActivityStatus: z
    .array(z.enum(COMPANY_ANALYSIS_MAIN_ACTIVITY_STATUSES))
    .optional()
    .describe('Releases listing MAIN_ACTIVITY only (v4, staged): main-activity outcome statuses.'),
} as const;

const release = z
  .union([z.string(), z.number()])
  .optional()
  .describe(
    'A release id an earlier answer carried, to pin; an unavailable pin is refused, never switched.'
  );

/**
 * The same code vocabulary as GraphQL (`companyAnalysisErrorCode`). `errorType`
 * exists only for the kernel variants; the module-owned capability refusal
 * carries its field, capability and release in `meta`.
 */
const errorOut = (kind: string, error: CompanyAnalysisError): McpToolOutput => ({
  ok: false,
  kind: error.type === 'Timeout' ? 'timeout' : kind,
  ...(error.type !== 'ReleaseCapabilityUnavailable' && { errorType: error.type }),
  errorCode: companyAnalysisErrorCode(error),
  error: error.message,
  ...(error.type === 'InvalidInput' &&
    error.field !== undefined && { meta: { field: error.field } }),
  ...(error.type === 'ReleaseCapabilityUnavailable' && {
    meta: {
      field: error.field,
      capability: error.capability,
      releaseId: error.releaseId,
      schemaVersion: error.schemaVersion,
    },
  }),
});

const pick = (args: Record<string, unknown>, keys: readonly string[]): Record<string, unknown> =>
  Object.fromEntries(keys.filter((key) => args[key] !== undefined).map((key) => [key, args[key]]));

const SHAPE_ARGS = {
  stats: ['release', 'scope', 'metrics'],
  breakdown: ['release', 'scope', 'dimension', 'metric', 'rankBy', 'topN'],
  series: ['release', 'scope', 'metric', 'cohortMode', 'fromYear', 'toYear'],
  records: ['release', 'scope', 'sort', 'sortMetric', 'direction', 'metrics', 'first', 'after'],
} as const;
type Shape = keyof typeof SHAPE_ARGS;

export const makeCompanyAnalysisMcpTools = (
  deps: CompanyAnalysisMcpDeps
): readonly KernelMcpTool[] => {
  const link = `${deps.clientBaseUrl}/companies/analytics`;

  const respond = <T extends { readonly release: { readonly releaseId: string } }>(
    kind: string,
    query: Record<string, unknown>,
    result: Result<T, CompanyAnalysisError>,
    summary: (value: T) => string,
    meta: (value: T) => Record<string, unknown> = () => ({})
  ): McpToolOutput => {
    if (result.isErr()) return errorOut(kind, result.error);
    return {
      ok: true,
      kind,
      query,
      link: `${link}?editie=${encodeURIComponent(result.value.release.releaseId)}`,
      item: result.value,
      meta: {
        linkScope: 'analysis_release',
        releaseId: result.value.release.releaseId,
        ...meta(result.value),
      },
      summary: summary(result.value),
    };
  };

  const releaseTool: KernelMcpTool = {
    name: 'get_company_analysis_release',
    title: 'Company analytics releases and coverage',
    description:
      'Identifies the active or selected analytics release, ONRC edition, available years, metric coverage, dimensions, limits and defaults. ACTIVITY is derived, MAIN_CAEN is a fiscal code and MAIN_ACTIVITY is assumed. Availability varies by release. These fields are distinct.',
    strictInput: true,
    inputShape: { release },
    async handler(args): Promise<McpToolOutput> {
      const result = await companyAnalysisRelease(deps.analytics, pick(args, ['release']));
      return respond(
        'company_analysis_release',
        pick(args, ['release']),
        result,
        (r) =>
          `Release ${r.release.releaseId}: ${r.companies} companies, ${r.companyYears} statements, fiscal years ${String(r.fiscalYears[0] ?? '')}–${String(r.fiscalYears.at(-1) ?? '')}; default FY${String(r.defaults.fiscalYear)} ${r.defaults.metric}.`
      );
    },
  };

  const aggregateTool: KernelMcpTool = {
    name: 'aggregate_companies',
    title: 'Company statistics, trends and rankings',
    description:
      'Totals, group breakdowns, year series or ranked firms in one analytics release. Equal counts can represent different filers. All years share registry attributes from one edition. onrcRecordedDate records an ONRC entry and cannot establish a founding date. Money is exact RON. EMPLOYEES sums average headcounts. Headcounts and balances are nonadditive over years. MAIN_CAEN is ANAF’s fiscal code without a published revision. ACTIVITY is derived, with unclassified firms outside sector rankings. Neither establishes principal activity. CAEN labels are catalog candidates and cannot establish a revision.',
    strictInput: true,
    inputShape: {
      shape: z.enum(['stats', 'breakdown', 'series', 'records']),
      release,
      scope: z.object(COMPANY_ANALYSIS_SCOPE_ZOD_SHAPE).strict().optional(),
      metrics: z
        .array(z.enum(COMPANY_ANALYSIS_METRICS))
        .optional()
        .describe('Stats and records accept a list. Breakdown and series take one measure.'),
      dimension: z
        .enum(COMPANY_ANALYSIS_DIMENSIONS)
        .optional()
        .describe(
          'Breakdown groups in one scope.fiscalYear. Series with dimension COUNTY reports 2–5 uppercase scope.county.in codes, one explicit metric and cohortMode, fromYear to toYear (up to 5 years).'
        ),
      metric: z
        .enum(COMPANY_ANALYSIS_METRICS)
        .optional()
        .describe('Measure for breakdown or series.'),
      rankBy: z
        .enum(COMPANY_ANALYSIS_RANKINGS)
        .optional()
        .describe('Breakdown ranking, descending.'),
      topN: z.number().optional().describe('breakdown: 1–100, default 10.'),
      cohortMode: z
        .enum(COMPANY_ANALYSIS_COHORT_MODES)
        .optional()
        .describe(
          'EACH_YEAR reapplies filters. REFERENCE_YEAR follows filers selected in scope.fiscalYear. Series without a dimension pools the scope.'
        ),
      fromYear: z.number().optional(),
      toYear: z.number().optional(),
      sort: z.enum(COMPANY_ANALYSIS_RECORD_SORTS).optional().describe('Records only.'),
      sortMetric: z.enum(COMPANY_ANALYSIS_METRICS).optional(),
      direction: z.enum(COMPANY_ANALYSIS_DIRECTIONS).optional().describe('Records only.'),
      first: z.number().optional().describe('records: 1–100, default 25.'),
      after: z.string().optional().describe('records: the endCursor of the previous page.'),
    },
    async handler(args): Promise<McpToolOutput> {
      const rawShape = args['shape'];
      if (typeof rawShape !== 'string' || !Object.hasOwn(SHAPE_ARGS, rawShape))
        return errorOut('company_analysis', {
          type: 'InvalidInput',
          message: 'shape must be one of stats, breakdown, series, records',
          field: 'shape',
        });
      const shape = rawShape as Shape;
      const kind = `company_analysis_${shape}`;
      // A one-element list has an unambiguous meaning for a single-measure read.
      // Keep any disagreement for validation. Never silently pick a first element.
      const fields = { ...args };
      const metrics = args['metrics'];
      if (Array.isArray(metrics) && metrics.length === 1) {
        if (shape === 'breakdown' || shape === 'series') {
          if (args['metric'] === undefined || args['metric'] === metrics[0]) {
            fields['metric'] = metrics[0];
            delete fields['metrics'];
          }
        } else if (args['metric'] === metrics[0]) delete fields['metric'];
      }
      // A breakdown evaluates the selected population for exactly one fiscal year.
      const scope = args['scope'];
      if (
        shape === 'breakdown' &&
        args['cohortMode'] === 'EACH_YEAR' &&
        typeof scope === 'object' &&
        scope !== null &&
        'fiscalYear' in scope &&
        typeof scope.fiscalYear === 'number'
      ) {
        delete fields['cohortMode'];
      }
      const split = shape === 'series' && fields['dimension'] === 'COUNTY';
      if (split) delete fields['dimension'];
      const issue = mcpShapeIssue(fields, shape, SHAPE_ARGS);
      if (issue !== null) return errorOut(kind, invalidInput(issue.message, issue.field));
      const input = pick(fields, SHAPE_ARGS[shape]);
      const query = { shape, ...input };
      switch (shape) {
        case 'stats':
          return respond(
            kind,
            query,
            await companyAnalysisStats(deps.analytics, input),
            (s) =>
              `FY${String(s.fiscalYear)}: ${s.companies} companies in scope, ${s.filers} with a statement` +
              s.metrics
                .map(
                  (m) =>
                    `; ${m.metric} ${m.sum ?? 'n/a'} ${m.unit} over ${m.contributors} contributors`
                )
                .join('') +
              '.',
            (s) => ({ scopeHash: s.scopeHash })
          );
        case 'breakdown':
          return respond(
            kind,
            query,
            await companyAnalysisBreakdown(deps.analytics, input),
            (b) => {
              const top = b.groups[0];
              return (
                `${String(b.groupCount)} ${b.dimension} group(s), ranked by ${b.rankedBy}` +
                (top === undefined
                  ? ''
                  : `; top ${top.key ?? ''}${top.label === null ? '' : ` · ${top.label}`}${top.caen?.descriptionStatus === 'CONFLICT' || top.activity?.descriptionStatus === 'CONFLICT' ? ' (descriptions differ by catalog revision)' : ''} (${top.companies} companies)`) +
                `; unknown ${b.unknown.companies}, other ${b.other.companies}` +
                (b.unclassified.length === 0
                  ? '.'
                  : `; unclassified (never ranked): ${b.unclassified.map((u) => `${u.key ?? ''} ${u.companies}`).join(', ')}. ACTIVITY is a derived selection, never a principal activity.`)
              );
            },
            (b) => ({ scopeHash: b.scopeHash, groupCount: b.groupCount })
          );
        case 'series':
          if (split) {
            const result = await companyCountySeries(deps.analytics, input);
            if (result.isErr()) return errorOut(kind, result.error);
            const first = result.value[0];
            if (first === undefined) return errorOut(kind, invalidInput('No county.', 'scope'));
            const groups = result.value.map((row) => ({
              county: row.county,
              scopeHash: row.scopeHash,
              cohortCompanies: row.cohortCompanies,
              points: row.points,
            }));
            return {
              ok: true,
              kind: 'company_analysis_county_series',
              query: { ...query, dimension: 'COUNTY' },
              item: {
                release: first.release,
                metric: first.metric,
                unit: first.unit,
                cohortMode: first.cohortMode,
                referenceYear: first.referenceYear,
                fromYear: first.fromYear,
                toYear: first.toYear,
                groups,
                caveats: first.caveats,
              },
              meta: { linkScope: 'analysis_release' },
              link: `${link}?editie=${encodeURIComponent(first.release.releaseId)}`,
              summary: `${first.metric}, ${String(groups.length)} counties, ${first.cohortMode}. Contributor counts refer to reported values. A fixed cohort can have a different set of contributors each year.`,
            };
          }
          return respond(
            kind,
            query,
            await companyAnalysisSeries(deps.analytics, input),
            (s) => {
              const gaps = s.points.filter((p) => !p.available);
              return (
                `${s.metric} ${String(s.fromYear)}–${String(s.toYear)} (${s.cohortMode}): ${String(s.points.length)} point(s), ${String(gaps.length)} gap(s)` +
                (gaps.length === 0
                  ? '.'
                  : ` (${gaps.map((p) => `${String(p.fiscalYear)} ${p.gapReason ?? ''}`).join(', ')}); a gap has no figure, never a zero.`)
              );
            },
            (s) => ({
              scopeHash: s.scopeHash,
              gaps: s.points
                .filter((p) => !p.available)
                .map((p) => ({ fiscalYear: p.fiscalYear, gapReason: p.gapReason })),
            })
          );
        case 'records':
          return respond(
            kind,
            query,
            await companyAnalysisRecords(deps.analytics, input),
            (r) =>
              `${String(r.edges.length)} of ${r.totalCount} companies` +
              (r.pageInfo.hasNextPage
                ? '; more available (pass after = pageInfo.endCursor).'
                : '.'),
            (r) => ({
              scopeHash: r.scopeHash,
              totalCount: r.totalCount,
              endCursor: r.pageInfo.endCursor,
              hasNextPage: r.pageInfo.hasNextPage,
            })
          );
      }
    },
  };

  return [releaseTool, aggregateTool];
};
