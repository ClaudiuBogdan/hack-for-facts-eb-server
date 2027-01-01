/**
 * PNRR module — MCP tools (plan §8). Each tool → the SAME usecase the GraphQL
 * resolver calls; output is the kernel `{ ok, kind, query?, link?, item|items,
 * summary?, ... }` object. PII never returned. The grain caveat (§14.6) rides in
 * the entity tool's `summary`. Filters arrive as a plain JSON object validated by
 * the kernel filter pipeline downstream (the repo rejects bad ops/values).
 */

import { Decimal } from 'decimal.js';
import { z } from 'zod';

import {
  invalidInput,
  isWithheldOrganizationIdentifier,
  parseCuiLiteral,
  mcpToolError,
  serviceUnavailable,
  type FilterInput,
  type KernelMcpTool,
  type McpToolOutput,
} from '@/modules/shared/index.js';

import { pnrrProgressWidgetUri } from './widgets/pnrr-progress.gen.js';
import {
  PNRR_GRAIN_NOTE,
  PNRR_PAYMENT_COUNTY_NOTE,
  PAYMENT_GROUP_LIMIT,
  PROJECT_HISTORY_LIMIT,
  type PnrrProject,
  PNRR_RESOLVE_DIMS,
  type PnrrContractorRankBy,
  type PnrrPaymentGroupBy,
  type PnrrResolveDim,
  type PnrrAnalysisScope,
} from '../../core/types.js';
import {
  aggregatePnrrPayments,
  getPnrrEntity,
  getPnrrEntityProfile,
  getPnrrCapabilities,
  getPnrrCurrentRelease,
  getPnrrOverview,
  getPnrrPlaceProfile,
  getPnrrProject,
  getPnrrProjectFacets,
  getPnrrProjectHistory,
  getPnrrVerification,
  listPnrrFirmContracts,
  listPnrrPlaces,
  listPnrrProjects,
  listPnrrFundingApplicationListings,
  listPnrrFundingCalls,
  listPnrrCatalogResources,
  listPnrrDocumentReferences,
  listPnrrProgramRevisions,
  rankPnrrContractors,
  resolvePnrrFilters,
} from '../../core/usecases.js';

import type { PnrrRepository } from '../../core/ports.js';

const percent = (value: number | null) =>
  value === null ? null : new Decimal(value).times(100).toFixed();

/** Reported captures, not event dates. A source order cannot break a same-day tie. */
const progressEndpoints = (rows: readonly PnrrProject[]) => {
  const first = rows[0],
    last = rows.at(-1);
  const boundary = (date: string) => rows.filter((r) => r.snapshotDate === date);
  const starts = first === undefined ? [] : boundary(first.snapshotDate);
  const ends = last === undefined ? [] : boundary(last.snapshotDate);
  const reason =
    first === undefined || last === undefined
      ? 'no_observation'
      : rows.length >= PROJECT_HISTORY_LIMIT
        ? 'history_limit'
        : rows.some(
              (r) =>
                r.projectKeyVersion !== 'project_key_v1' ||
                r.projectKey !== first.projectKey ||
                r.endpointName !== first.endpointName
            )
          ? 'identity_unconfirmed'
          : starts.length > 1 || ends.length > 1
            ? 'multiple_observations_on_boundary'
            : first.snapshotDate >= last.snapshotDate
              ? 'one_date'
              : null;
  const endpoints = first?.snapshotDate === last?.snapshotDate ? starts : [...starts, ...ends];
  // Reserve room for both dates when many captures share a boundary.
  const sample =
    endpoints.length <= 6 ? endpoints : [...endpoints.slice(0, 3), ...endpoints.slice(-3)];
  const items = sample.map((row) => ({
    sourceObservationId: row.sourceObservationId,
    projectKey: row.projectKey,
    projectKeyVersion: row.projectKeyVersion,
    snapshotDate: row.snapshotDate,
    snapshotId: row.snapshotId,
    retrievedAt: row.retrievedAt,
    contractNumber: row.contractNumber,
    status: row.status,
    sourceUrl: row.sourceUrl,
    physicalPercent: percent(row.physicalProgressRatio),
    financialPercent: percent(row.financialProgressRatio),
    // Financial progress and amounts reported by the source are separate observations.
    receivedAmountRon: row.receivedAmountRon,
    receivedEur: row.receivedEur,
    paidEur: row.paidEur,
    paymentCount: row.paymentCount,
  }));
  const change = (a: number | null, b: number | null) =>
    a === null || b === null || reason !== null
      ? null
      : new Decimal(b).minus(a).times(100).toFixed();
  return {
    items,
    meta: {
      observationsRead: rows.length,
      limitReached: rows.length >= PROJECT_HISTORY_LIMIT,
      endpointObservations: endpoints.length,
      shown: items.length,
      reason,
      physicalChangePoints: change(
        first?.physicalProgressRatio ?? null,
        last?.physicalProgressRatio ?? null
      ),
      financialChangePoints: change(
        first?.financialProgressRatio ?? null,
        last?.financialProgressRatio ?? null
      ),
      linkScope: 'project',
    },
  };
};

function progressSummary({
  reason,
  physicalChangePoints,
  financialChangePoints,
}: ReturnType<typeof progressEndpoints>['meta']) {
  switch (reason) {
    case 'no_observation':
      return 'No source observation was returned.';
    case 'history_limit':
      return 'The available page cannot establish an endpoint change.';
    case 'identity_unconfirmed':
      return 'The observations cannot be tied to the same project and source.';
    case 'one_date':
      return 'Only one observation date. No trend can be established.';
    case 'multiple_observations_on_boundary':
      return 'Multiple observations share a boundary date. Retrieval order cannot resolve them.';
  }
  if (physicalChangePoints === null && financialChangePoints === null)
    return 'Both changes are unavailable because endpoint values are missing.';
  if (physicalChangePoints === null)
    return 'Physical change is unavailable. Financial change is in percentage points.';
  if (financialChangePoints === null)
    return 'Financial change is unavailable. Physical change is in percentage points.';
  return 'Observed endpoint changes in percentage points.';
}

export interface PnrrMcpDeps {
  readonly repo: PnrrRepository;
  readonly clientBaseUrl: string;
}

const strArg = (args: Record<string, unknown>, key: string): string => {
  const v = args[key];
  return typeof v === 'string' ? v : '';
};

const filterArg = (args: Record<string, unknown>): FilterInput | null => {
  const v = args['filter'];
  if (v === undefined) return {};
  return typeof v === 'object' && v !== null && !Array.isArray(v) ? (v as FilterInput) : null;
};

// The dashboard groups project observations and has its own page numbers. Carry the shared
// beneficiary and component filters. Never translate an observation cursor to a dashboard page.
const projectsLink = (base: string, filter: FilterInput): string => {
  const raw = filter['beneficiaryCui']?.['eq'];
  const match =
    typeof raw === 'string' || typeof raw === 'number'
      ? /^(?:RO)?([0-9]{2,10})$/iu.exec(String(raw).trim())
      : null;
  const query = new URLSearchParams({ view: 'projects' });
  if (match?.[1] !== undefined) query.set('beneficiaryCui', match[1]);
  const components = filter['componentCode'];
  const codes = components?.['eq'] === undefined ? components?.['in'] : [components['eq']];
  if (
    Array.isArray(codes) &&
    codes.length > 0 &&
    codes.every((code) => typeof code === 'string' && /^C(?:[1-9]|1[0-6])$/u.test(code))
  )
    query.set('components', JSON.stringify(codes));
  return `${base}/pnrr?${query.toString()}`;
};

const intArg = (args: Record<string, unknown>, key: string, dflt: number): number => {
  const v = args[key];
  const n = typeof v === 'number' ? v : Number(v);
  return Number.isFinite(n) ? Math.floor(n) : dflt;
};

/** Stringify a number for safe template interpolation (no implicit number→string). */
const n = (x: number): string => String(x);

export const makePnrrMcpTools = (deps: PnrrMcpDeps): readonly KernelMcpTool[] => {
  const { repo, clientBaseUrl } = deps;
  const entityLink = (cui: string): string =>
    `${clientBaseUrl}/pnrr/organizatii/${encodeURIComponent(cui)}`;
  const scope = (
    grain: PnrrAnalysisScope['grain'],
    measure: PnrrAnalysisScope['measure']
  ): PnrrAnalysisScope => ({
    grain,
    measure,
    componentCode: null,
    beneficiaryCui: null,
    countySiruta: null,
    from: null,
    to: null,
    timeRole: 'snapshot_date',
    geographyRole: 'implementation_county',
    currency: null,
    resolutionPolicyVersion: 'pnrr-resolution-v1',
  });
  const currentRelease = async (
    expected?: string
  ): Promise<{ releaseId: string } | McpToolOutput> => {
    const release = await getPnrrCurrentRelease(repo);
    if (release.isErr()) return mcpToolError('pnrr_release', release.error);
    if (release.value.state === 'abstained') {
      return mcpToolError(
        'pnrr_release',
        serviceUnavailable('PNRR_UNAVAILABLE: no validated serving release')
      );
    }
    if (expected !== undefined && expected !== '' && release.value.releaseId !== expected) {
      return {
        ...mcpToolError(
          'pnrr_release',
          invalidInput(
            `RELEASE_MISMATCH: expected ${expected}, current ${release.value.releaseId}`,
            'assertReleaseId'
          )
        ),
        errorCode: 'RELEASE_MISMATCH',
      };
    }
    return { releaseId: release.value.releaseId };
  };
  const legacyRelease = async (
    expected?: string
  ): Promise<{ releaseId: string | null } | McpToolOutput> => {
    if (expected === undefined || expected === '') return { releaseId: null };
    return currentRelease(expected);
  };
  const legacyReleaseAfter = async (releaseId: string | null): Promise<McpToolOutput | null> => {
    if (releaseId === null) return null;
    const result = await currentRelease(releaseId);
    return 'ok' in result ? result : null;
  };

  const getStatus: KernelMcpTool = {
    name: 'get_pnrr_status',
    title: 'PNRR release status',
    description:
      'Current PNRR release (ediție) and availability by source, including degraded or withheld results.',
    inputShape: {},
    async handler(): Promise<McpToolOutput> {
      const release = await getPnrrCurrentRelease(repo);
      if (release.isErr()) return mcpToolError('pnrr_status', release.error);
      const capabilities = await getPnrrCapabilities(repo);
      if (capabilities.isErr()) return mcpToolError('pnrr_status', capabilities.error);
      const releaseAfter = await getPnrrCurrentRelease(repo);
      if (releaseAfter.isErr()) return mcpToolError('pnrr_status', releaseAfter.error);
      if (
        releaseAfter.value.releaseId !== release.value.releaseId ||
        capabilities.value.some((capability) => capability.releaseId !== release.value.releaseId)
      ) {
        return {
          ...mcpToolError(
            'pnrr_status',
            serviceUnavailable(
              'RELEASE_MISMATCH: the PNRR release changed while reading capabilities'
            )
          ),
          errorCode: 'RELEASE_MISMATCH',
        };
      }
      return {
        ok: true,
        kind: 'pnrr_status',
        item: { release: release.value, capabilities: capabilities.value },
        summary: `PNRR release ${release.value.releaseId} is ${release.value.state}; capability limitations are explicit per lane.`,
      };
    },
  };

  const getOverview: KernelMcpTool = {
    name: 'get_pnrr_overview',
    title: 'PNRR programme overview',
    description:
      'PNRR indicators, payments (plăți), commitments and coverage by source. Amounts with different scopes or currencies stay separate.',
    inputShape: {
      assertReleaseId: z.string().optional().describe('Optimistic consistency token.'),
    },
    async handler(args): Promise<McpToolOutput> {
      const release = await currentRelease(strArg(args, 'assertReleaseId'));
      if ('ok' in release) return release;
      const result = await getPnrrOverview(repo, scope('program', 'amount'));
      if (result.isErr()) return mcpToolError('pnrr_overview', result.error);
      const releaseAfter = await currentRelease(release.releaseId);
      if ('ok' in releaseAfter) return releaseAfter;
      return {
        ok: true,
        kind: 'pnrr_overview',
        item: result.value,
        link: `${clientBaseUrl}/pnrr`,
        summary:
          'PNRR overview returned as separate program, payment, commitment and delivery sections; no cross-grain total was computed.',
      };
    },
  };

  const getProject: KernelMcpTool = {
    name: 'get_pnrr_project',
    title: 'PNRR project details',
    description:
      "One current PNRR project (fișa proiectului) by its key in the selected release. totalValueRon, euContributionRon, nationalPublicValueRon, vatRon and ineligibleValueRon are the sums of the project's rows in the ministry's list (sourceRowCount). Any other value is null when the rows differ; only the title, the locality and the source ids then come from one of the rows. get_pnrr_project_history gives every row.",
    inputShape: {
      key: z
        .string()
        .min(1)
        .max(512)
        .describe("The project's key (projectKey), as list_pnrr_projects gives it."),
      assertReleaseId: z.string().optional().describe('Optimistic consistency token.'),
    },
    async handler(args): Promise<McpToolOutput> {
      const expected = strArg(args, 'assertReleaseId');
      const release = await currentRelease(expected);
      if ('ok' in release) return release;
      const key = strArg(args, 'key');
      const result = await getPnrrProject(repo, key);
      if (result.isErr()) return mcpToolError('project', result.error);
      const after = await currentRelease(release.releaseId);
      if ('ok' in after) return after;
      return {
        ok: true,
        kind: 'project',
        query: { key },
        ...(result.value === null
          ? {}
          : {
              link: `${clientBaseUrl}/pnrr/proiecte/${encodeURIComponent(result.value.projectKey)}`,
              item: result.value,
            }),
        summary:
          result.value === null
            ? `No current PNRR project record for ${key}.`
            : `Current PNRR project ${key}, from ${n(result.value.sourceRowCount)} row(s) of the ministry's list.`,
      };
    },
  };

  const listProjects: KernelMcpTool = {
    name: 'list_pnrr_projects',
    strictInput: true,
    title: 'Current PNRR projects',
    description:
      "Lists current PNRR projects (proiecte PNRR) from the ministry's progress list. totalValueRon, euContributionRon, nationalPublicValueRon, vatRon and ineligibleValueRon are the sums of a project's rows (sourceRowCount). Any other value is null when the rows differ; only the title, the locality and the source ids then come from one of the rows. A project is found when one of its rows matches the whole filter. Each cursor belongs to one release.",
    inputShape: {
      filter: z
        .record(z.string(), z.unknown())
        .optional()
        .describe(
          'For example {componentCode:{eq:"C5"}}. Also supports beneficiaryCui, contractNumber, measureCode, status, countySiruta and snapshotDate.'
        ),
      first: z.number().int().min(1).max(100).optional().describe('Page size (default 20).'),
      after: z.string().optional().describe('Opaque release-bound cursor.'),
      assertReleaseId: z.string().optional().describe('Optimistic consistency token.'),
    },
    async handler(args): Promise<McpToolOutput> {
      const release = await currentRelease(strArg(args, 'assertReleaseId'));
      if ('ok' in release) return release;
      const filter = filterArg(args);
      if (filter === null)
        return mcpToolError('projects', invalidInput('Expected a filter object', 'filter'));
      const after = strArg(args, 'after');
      const result = await listPnrrProjects(
        repo,
        filter,
        {
          first: intArg(args, 'first', 20),
          ...(after !== '' && { after }),
        },
        release.releaseId
      );
      if (result.isErr()) return mcpToolError('projects', result.error);
      const releaseAfter = await currentRelease(release.releaseId);
      if ('ok' in releaseAfter) return releaseAfter;
      return {
        ok: true,
        kind: 'projects',
        query: { filter, releaseId: release.releaseId },
        items: result.value.items,
        item: { next: result.value.next, releaseId: release.releaseId },
        link: projectsLink(clientBaseUrl, filter),
        meta: { linkScope: 'dashboard_projects' },
        summary: `${n(result.value.items.length)} PNRR project(s); keys and cursor are bound to release ${release.releaseId}.`,
      };
    },
  };

  const getProjectFacets: KernelMcpTool = {
    name: 'get_pnrr_project_facets',
    strictInput: true,
    title: 'PNRR project counts',
    description:
      'Project counts by component (componentă), measure, status and county under the same filters as the PNRR project list. A project counts once under every value that one of its matching rows has.',
    inputShape: {
      filter: z
        .record(z.string(), z.unknown())
        .optional()
        .describe('The PNRR project-list filter shape, e.g. {componentCode:{eq:"C5"}}.'),
      assertReleaseId: z.string().optional().describe('Optimistic consistency token.'),
    },
    async handler(args): Promise<McpToolOutput> {
      const release = await currentRelease(strArg(args, 'assertReleaseId'));
      if ('ok' in release) return release;
      const filter = filterArg(args);
      if (filter === null)
        return mcpToolError('project_facets', invalidInput('Expected a filter object', 'filter'));
      const result = await getPnrrProjectFacets(repo, filter);
      if (result.isErr()) return mcpToolError('project_facets', result.error);
      const releaseAfter = await currentRelease(release.releaseId);
      if ('ok' in releaseAfter) return releaseAfter;
      return {
        ok: true,
        kind: 'project_facets',
        query: { filter, releaseId: release.releaseId },
        item: result.value,
        link: projectsLink(clientBaseUrl, filter),
        meta: { linkScope: 'dashboard_projects' },
        summary: `${n(result.value.totalCount)} project(s) in the filtered slice; facet counts use the identical server-owned filter kernel.`,
      };
    },
  };

  const getProjectHistory: KernelMcpTool = {
    name: 'get_pnrr_project_history',
    ui: { resourceUri: pnrrProgressWidgetUri },
    title: 'PNRR project history',
    strictInput: true,
    description:
      'Dated public MIPE observations (istoric PNRR) for one project key. Source ratios use 1 = 100%. The progress view compares the first and last observed dates in percentage points when supported.',
    inputShape: {
      key: z.string().min(1).max(512),
      view: z
        .enum(['records', 'progress'])
        .optional()
        .describe(
          'Full observations by default. Progress returns up to six endpoint observations and the comparison status.'
        ),
      assertReleaseId: z.string().optional(),
    },
    async handler(args): Promise<McpToolOutput> {
      const release = await currentRelease(strArg(args, 'assertReleaseId'));
      if ('ok' in release) return release;
      const key = strArg(args, 'key');
      const result = await getPnrrProjectHistory(repo, key);
      if (result.isErr()) return mcpToolError('project_history', result.error);
      const releaseAfter = await currentRelease(release.releaseId);
      if ('ok' in releaseAfter) return releaseAfter;
      const progress = args['view'] === 'progress';
      const limited = result.value.length >= PROJECT_HISTORY_LIMIT;
      const note = limited
        ? ' The oldest-first history limit was reached. The latest observation is not established.'
        : '';
      const common = {
        ok: true as const,
        kind: 'project_history',
        query: { key, releaseId: release.releaseId, ...(progress && { view: 'progress' }) },
        ...(result.value.length > 0 && {
          link: `${clientBaseUrl}/pnrr/proiecte/${encodeURIComponent(key)}`,
        }),
      };
      if (!progress)
        return {
          ...common,
          items: result.value,
          ...(limited && { meta: { limitReached: true } }),
          summary: `${n(result.value.length)} collision-safe source observation(s) for ${key}.${note}`,
        };
      const endpoints = progressEndpoints(result.value);
      return {
        ...common,
        ...endpoints,
        summary:
          progressSummary(endpoints.meta) +
          (endpoints.items.length > 0
            ? ' Snapshot and retrieval dates do not date the work. Progress alone proves neither completion nor payment. Financial progress is separate from settlement. A null amount or count means that figure is unknown.'
            : '') +
          (endpoints.items.some((item) => item.physicalPercent === '0')
            ? ' Reported 0% physical progress cannot rule out delivery.'
            : '') +
          note,
      };
    },
  };

  const listSourceRecords: KernelMcpTool = {
    name: 'list_pnrr_source_records',
    title: 'PNRR source records',
    description:
      'Lists calls, applications (cereri), programme revisions, catalog resources or document metadata from one PNRR release. Document text and OCR are excluded.',
    inputShape: {
      source: z.enum([
        'calls',
        'applications',
        'program_revisions',
        'catalog_resources',
        'documents',
      ]),
      first: z.number().int().min(1).max(100).optional(),
      after: z.string().optional().describe('Opaque release-bound cursor.'),
      assertReleaseId: z.string().optional().describe('Optimistic consistency token.'),
    },
    async handler(args): Promise<McpToolOutput> {
      const release = await currentRelease(strArg(args, 'assertReleaseId'));
      if ('ok' in release) return release;
      const source = strArg(args, 'source');
      const after = strArg(args, 'after');
      const page = {
        first: intArg(args, 'first', 20),
        ...(after !== '' && { after }),
      };
      const result =
        source === 'calls'
          ? await listPnrrFundingCalls(repo, page, release.releaseId)
          : source === 'applications'
            ? await listPnrrFundingApplicationListings(repo, page, release.releaseId)
            : source === 'program_revisions'
              ? await listPnrrProgramRevisions(repo, page, release.releaseId)
              : source === 'catalog_resources'
                ? await listPnrrCatalogResources(repo, page, release.releaseId)
                : await listPnrrDocumentReferences(repo, page, release.releaseId);
      if (result.isErr()) return mcpToolError('pnrr_source_records', result.error);
      const releaseAfter = await currentRelease(release.releaseId);
      if ('ok' in releaseAfter) return releaseAfter;
      return {
        ok: true,
        kind: 'pnrr_source_records',
        query: { source, releaseId: release.releaseId },
        items: result.value.items,
        item: { next: result.value.next, releaseId: release.releaseId },
        link: `${clientBaseUrl}/pnrr`,
        meta: { linkScope: 'program_overview' },
        summary: `${n(result.value.items.length)} ${source} record(s); collection and cursor are bound to release ${release.releaseId}.`,
      };
    },
  };

  const listCounties: KernelMcpTool = {
    name: 'list_pnrr_counties',
    title: 'PNRR activity across counties',
    description:
      'All Romanian counties (județe) with PNRR payment, commitment and MIPE record counts by source and role.',
    inputShape: {
      assertReleaseId: z.string().optional(),
    },
    async handler(args): Promise<McpToolOutput> {
      const release = await currentRelease(strArg(args, 'assertReleaseId'));
      if ('ok' in release) return release;
      const result = await listPnrrPlaces(repo, scope('place', 'amount'));
      if (result.isErr()) return mcpToolError('counties', result.error);
      const releaseAfter = await currentRelease(release.releaseId);
      if ('ok' in releaseAfter) return releaseAfter;
      return {
        ok: true,
        kind: 'counties',
        items: result.value,
        link: `${clientBaseUrl}/pnrr?view=map`,
        summary: `${n(result.value.length)} canonical counties with source-role-separated PNRR facts.`,
      };
    },
  };

  const getCounty: KernelMcpTool = {
    name: 'get_pnrr_county',
    strictInput: true,
    title: 'PNRR payments and commitments by county',
    description:
      'County totals by SIRUTA across all dates. Payments (plăți) and commitments (angajamente) are separate. Payment date filters are available in aggregate_pnrr_payments. Locality labels do not resolve to UATs.',
    inputShape: {
      countySiruta: z
        .string()
        .regex(/^[0-9]+$/)
        .describe('County SIRUTA code.'),
      assertReleaseId: z.string().optional().describe('Optimistic consistency token.'),
    },
    async handler(args): Promise<McpToolOutput> {
      const release = await currentRelease(strArg(args, 'assertReleaseId'));
      if ('ok' in release) return release;
      const countySiruta = strArg(args, 'countySiruta');
      const result = await getPnrrPlaceProfile(repo, countySiruta, {
        ...scope('place', 'amount'),
        countySiruta,
      });
      if (result.isErr()) return mcpToolError('county', result.error);
      const releaseAfter = await currentRelease(release.releaseId);
      if ('ok' in releaseAfter) return releaseAfter;
      const profile = result.value;
      const count = profile?.paymentCount;
      const payment = (field: string, total = count) =>
        profile?.meta.coverage.find((entry) => entry.field === field && entry.total === total)
          ?.covered;
      const lei = payment('payment.amountLei');
      const dated = payment('payment.paymentDate');
      const undated = count != null && dated !== undefined ? count - dated : undefined;
      const undatedLei = payment('payment.undatedAmountLei', undated);
      const summary =
        profile === null
          ? 'No county profile returned.'
          : count == null
            ? 'Payment figures are unavailable in this release.'
            : count === 0
              ? 'No payment rows in this selection.'
              : 'Payment records across all dates.' +
                (lei === undefined ? '' : ` ${n(lei)} of ${n(count)} rows report RON.`) +
                (undated === undefined
                  ? ''
                  : ` ${n(undated)} undated${undatedLei === undefined ? '' : ` (${n(undatedLei)} with RON)`}.`);
      return {
        ok: true,
        kind: 'county',
        query: { countySiruta },
        item: profile,
        link: `${clientBaseUrl}/pnrr?view=map`,
        meta: {
          linkScope: 'county_map',
          linkPurpose: 'navigation',
          ...(count != null && { paymentGeography: 'payment_record_county' }),
        },
        summary: `PNRR county ${countySiruta}. ${summary} Locality labels are counts only. The link opens the general map.`,
      };
    },
  };

  const getVerification: KernelMcpTool = {
    name: 'list_pnrr_verification_signals',
    title: 'PNRR data quality and coverage',
    description:
      'PNRR quality and coverage signal counts (verificări). Signals are unconfirmed and require interpretation.',
    inputShape: {
      assertReleaseId: z.string().optional().describe('Optimistic consistency token.'),
    },
    async handler(args): Promise<McpToolOutput> {
      const release = await currentRelease(strArg(args, 'assertReleaseId'));
      if ('ok' in release) return release;
      const result = await getPnrrVerification(repo, scope('verification', 'count'));
      if (result.isErr()) return mcpToolError('verification', result.error);
      const releaseAfter = await currentRelease(release.releaseId);
      if ('ok' in releaseAfter) return releaseAfter;
      return {
        ok: true,
        kind: 'verification',
        item: result.value,
        link: `${clientBaseUrl}/pnrr?view=anomalies`,
        summary: 'Deterministic PNRR quality signal counts; no review verdict is implied.',
      };
    },
  };

  const resolveFilters: KernelMcpTool = {
    name: 'resolve_pnrr_filters',
    title: 'PNRR codes and identifiers',
    description:
      'Matches names to beneficiary or contractor CUIs, component codes, measure references (măsuri) and county SIRUTA codes.',
    inputShape: {
      dim: z
        .enum(['entity', 'component', 'measure', 'county', 'contractor'])
        .describe('Which dimension to resolve.'),
      q: z.string().describe('The free-text query (name or label).'),
      limit: z.number().int().min(1).max(50).optional().describe('Max hits (default 10).'),
      assertReleaseId: z.string().optional().describe('Optimistic consistency token.'),
    },
    async handler(args): Promise<McpToolOutput> {
      const release = await legacyRelease(strArg(args, 'assertReleaseId'));
      if ('ok' in release) return release;
      const dim = strArg(args, 'dim') as PnrrResolveDim;
      if (!PNRR_RESOLVE_DIMS.includes(dim))
        return mcpToolError('resolve', invalidInput(`unknown dim '${dim}'`, 'dim'));
      const q = strArg(args, 'q');
      const limit = intArg(args, 'limit', 10);
      const res = await resolvePnrrFilters(repo, dim, q, limit);
      if (res.isErr()) return mcpToolError('resolve', res.error);
      const releaseAfter = await legacyReleaseAfter(release.releaseId);
      if (releaseAfter !== null) return releaseAfter;
      return {
        ok: true,
        kind: 'resolve',
        query: { dim, q },
        items: res.value,
        summary:
          res.value.length < limit
            ? `Found ${n(res.value.length)} match(es) for «${q}» as ${dim}.`
            : `The first ${n(res.value.length)} match(es) for «${q}» as ${dim}; there may be more.`,
      };
    },
  };

  const getEntity: KernelMcpTool = {
    name: 'get_pnrr_entity',
    title: 'PNRR entity profile',
    description:
      'PNRR organization by CUI. Beneficiary payments (plăți), commitments (angajamente), purchases as buyer and participation across all roles, including self-relations.',
    inputShape: {
      cui: z.string().describe('The entity CUI/CIF (digits only).'),
      assertReleaseId: z.string().optional().describe('Optimistic consistency token.'),
    },
    async handler(args): Promise<McpToolOutput> {
      const release = await legacyRelease(strArg(args, 'assertReleaseId'));
      if ('ok' in release) return release;
      const cui = strArg(args, 'cui');
      const [entityRes, profileRes] = await Promise.all([
        getPnrrEntity(repo, cui),
        getPnrrEntityProfile(repo, cui),
      ]);
      if (entityRes.isErr()) return mcpToolError('entity', entityRes.error);
      if (profileRes.isErr()) return mcpToolError('entity', profileRes.error);
      const releaseAfter = await legacyReleaseAfter(release.releaseId);
      if (releaseAfter !== null) return releaseAfter;
      const entity = entityRes.value;
      const profile = profileRes.value;
      if (entity === null || profile === null) {
        return {
          ok: true,
          kind: 'entity',
          query: { cui },
          summary: `No PNRR entity for CUI ${cui}.`,
        };
      }
      const name = entity.name ?? cui;
      const pay = profile.payments;
      const summary =
        `${name} (${cui}): ${n(pay.count)} payment(s)` +
        (pay.totalLei !== null ? ` = ${pay.totalLei} lei net` : '') +
        (pay.reversalLei !== null && !new Decimal(pay.reversalLei).isZero()
          ? ` (gross disbursements ${pay.grossLei === null ? 'unavailable' : `${pay.grossLei} lei`}, reversals ${pay.reversalLei} lei)`
          : '') +
        (pay.totalEur !== null ? ` / ${pay.totalEur} eur` : '') +
        `; ${n(profile.commitments.count)} commitment(s)` +
        (profile.commitments.unresolvedCount > 0
          ? ` (${n(profile.commitments.unresolvedCount)} without summable value)`
          : '') +
        `; ${n(profile.procurement.participantRelationCount)} participation rows on ${n(profile.procurement.distinctAcquisitionCount)} distinct acquisitions, including any where this organization is the buyer. ${PNRR_GRAIN_NOTE}`;
      return {
        ok: true,
        kind: 'entity',
        query: { cui },
        link: entityLink(entity.cui),
        item: { entity, profile },
        summary,
      };
    },
  };

  // The buyer capture has its own date and access rules. Never substitute it for a ranking.
  const firmParticipation: KernelMcpTool = {
    name: 'get_pnrr_firm_participation',
    strictInput: true,
    title: 'PNRR participation for one firm',
    description:
      'PNRR participation rows and distinct purchases for one CUI in buyer declarations across all roles. Independent of project data. Excludes purchases by the firm itself. No win or payment totals.',
    inputShape: { cui: z.string().describe('One firm’s fiscal code (CUI/CIF).') },
    async handler(args): Promise<McpToolOutput> {
      const cui = parseCuiLiteral(strArg(args, 'cui'));
      if (cui === null || isWithheldOrganizationIdentifier(cui))
        return mcpToolError(
          'participation',
          invalidInput('Expected one public fiscal code', 'cui')
        );

      // The first page carries full-scope counts. Return only those counts and the capture date.
      const result = await listPnrrFirmContracts(repo, cui, { first: 1 });
      if (result.isErr()) return mcpToolError('participation', result.error);
      const { totalCount, distinctAcquisitionCount, capturedAt } = result.value;
      return {
        ok: true,
        kind: 'participation',
        query: { cui },
        item: { participantRelationCount: totalCount, distinctAcquisitionCount, capturedAt },
        meta: { source: 'pnrrFirmContracts', excludesSelf: true },
        summary:
          (totalCount === 0
            ? 'No matching public participation rows. Other activity is unknown.'
            : `${n(totalCount)} participation rows on ${n(distinctAcquisitionCount)} distinct purchases.`) +
          ' Counts exclude self-relations. capturedAt is the latest capture date of the buyer declarations. Wins and receipts remain unknown.',
      };
    },
  };

  const rankContractors: KernelMcpTool = {
    name: 'rank_pnrr_contractors',
    strictInput: true,
    title: 'PNRR contractors by participation',
    description:
      'PNRR contractors (contractori) by participation rows or distinct acquisitions (achiziții distincte). Counts per firm and across the selection. Excludes missing contractor CUIs and self-relations. Participation alone cannot establish wins or payments.',
    inputShape: {
      filter: z
        .record(z.string(), z.unknown())
        .optional()
        .describe('For example {contractorCui:{in:["123","456"]},role:{eq:"subcontractor"}}.'),
      by: z
        .enum(['value', 'awards', 'relationships', 'acquisitions'])
        .optional()
        .describe(
          'acquisitions counts distinct purchases. relationships (default), awards and value count participation rows.'
        ),
      limit: z.number().int().min(1).max(100).optional().describe('Max rows (default 20).'),
      assertReleaseId: z.string().optional().describe('Optimistic consistency token.'),
    },
    async handler(args): Promise<McpToolOutput> {
      const release = await legacyRelease(strArg(args, 'assertReleaseId'));
      if ('ok' in release) return release;
      const filter = filterArg(args);
      if (filter === null)
        return mcpToolError('ranking', invalidInput('Expected a filter object', 'filter'));
      const byRaw = strArg(args, 'by');
      const by: PnrrContractorRankBy =
        byRaw === 'value' || byRaw === 'awards' || byRaw === 'acquisitions'
          ? byRaw
          : 'relationships';
      const res = await rankPnrrContractors(repo, filter, by, intArg(args, 'limit', 20));
      if (res.isErr()) return mcpToolError('ranking', res.error);
      const releaseAfter = await legacyReleaseAfter(release.releaseId);
      if (releaseAfter !== null) return releaseAfter;
      const rankField =
        by === 'acquisitions' ? 'distinctAcquisitionCount' : 'participantRelationCount';
      const selection = res.value[0]?.selection ?? {
        contractorCount: 0,
        distinctAcquisitionCount: 0,
      };
      const last = res.value.at(-1);
      const omittedAtCutoff =
        last === undefined
          ? 0
          : last.tiedContractorCount -
            res.value.filter((row) => row[rankField] === last[rankField]).length;
      return {
        ok: true,
        kind: 'ranking',
        query: { by, filter, ...(release.releaseId !== null && { releaseId: release.releaseId }) },
        meta: { rankField, selection, omittedAtCutoff },
        items: res.value.map(({ selection: _selection, ...row }) => row),
        summary:
          `Showing ${n(res.value.length)} of ${n(selection.contractorCount)} PNRR contractors by ${by === 'acquisitions' ? 'distinct acquisitions' : 'participation rows'}. ${n(selection.distinctAcquisitionCount)} distinct acquisitions across all matching firms before the limit, counting shared acquisitions once.` +
          (omittedAtCutoff > 0 ? ` ${n(omittedAtCutoff)} more tied at the cutoff.` : '') +
          (filter['role'] !== undefined
            ? ' Only matching roles are shown. Firms can have other roles.'
            : '') +
          ' Self-relations excluded. awardCount counts rows. Wins and payments are unverified.',
      };
    },
  };

  const aggregatePayments: KernelMcpTool = {
    name: 'aggregate_pnrr_payments',
    strictInput: true,
    title: 'PNRR cash payments by group',
    description:
      'PNRR beneficiary payments by year, component, measure or county. Net of reversals. Requires a period, beneficiary, component or measure. Up to 500 groups by descending net RON. leiCount and eurCount count rows reporting each currency. Sums cover only those rows.',
    inputShape: {
      filter: z
        .record(z.string(), z.unknown())
        .optional()
        .describe(
          'E.g. {beneficiaryCui:{eq:"123456"},year:{eq:2024}}. Payment date ranges use paymentDate.between.from and .to (YYYY-MM-DD).'
        ),
      groupBy: z.enum(['component', 'measure', 'county', 'year']).describe('Grouping dimension.'),
      assertReleaseId: z.string().optional().describe('Optimistic consistency token.'),
    },
    async handler(args): Promise<McpToolOutput> {
      const release = await legacyRelease(strArg(args, 'assertReleaseId'));
      if ('ok' in release) return release;
      const filter = filterArg(args);
      if (filter === null)
        return mcpToolError('aggregate', invalidInput('Expected a filter object', 'filter'));
      const groupBy = strArg(args, 'groupBy') as PnrrPaymentGroupBy;
      const res = await aggregatePnrrPayments(repo, filter, groupBy);
      if (res.isErr()) return mcpToolError('aggregate', res.error);
      const releaseAfter = await legacyReleaseAfter(release.releaseId);
      if (releaseAfter !== null) return releaseAfter;
      const rows = res.value;
      const partialLei = rows.some((r) => r.leiCount !== undefined && r.leiCount < r.count);
      let leiSummary = '';
      if (rows.length > 0) {
        const only = rows.length === 1 ? rows[0] : undefined;
        if (rows.every((r) => r.totalLei === null))
          leiSummary = ' No lei amounts reported (net RON unavailable).';
        else if (partialLei) leiSummary = ' RON coverage is partial (leiCount of count).';
        else if (only !== undefined && only.totalLei !== null)
          leiSummary = ` ${only.label ?? only.key} = ${only.totalLei} lei net cash.`;
        else leiSummary = ' Each net amount covers one group.';
      }
      const partialEur =
        rows.some((r) => r.totalEur !== null) &&
        rows.some((r) => r.eurCount !== undefined && r.eurCount < r.count);
      return {
        ok: true,
        kind: 'aggregate',
        query: {
          groupBy,
          filter,
          ...(release.releaseId !== null && { releaseId: release.releaseId }),
        },
        items: rows,
        summary:
          `PNRR payments grouped by ${groupBy}: ${n(rows.length)} group(s).` +
          (rows.length >= PAYMENT_GROUP_LIMIT
            ? ' Group limit reached. More groups may exist.'
            : '') +
          leiSummary +
          (partialEur ? ' EUR coverage is partial (eurCount of count).' : '') +
          ((partialLei || partialEur) &&
          rows.some((r) => r.totalLei !== null && r.totalEur !== null)
            ? ' RON and EUR are separate group totals. The same row can contribute to both.'
            : '') +
          (groupBy === 'county' || filter['countySiruta'] !== undefined
            ? ' ' + PNRR_PAYMENT_COUNTY_NOTE
            : ''),
      };
    },
  };

  return [
    getStatus,
    getOverview,
    listProjects,
    getProjectFacets,
    getProject,
    getProjectHistory,
    listSourceRecords,
    listCounties,
    getCounty,
    getVerification,
    resolveFilters,
    getEntity,
    rankContractors,
    firmParticipation,
    aggregatePayments,
  ];
};
