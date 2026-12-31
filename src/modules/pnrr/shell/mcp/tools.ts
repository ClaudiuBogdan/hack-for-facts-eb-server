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
  mcpToolError,
  serviceUnavailable,
  type FilterInput,
  type KernelMcpTool,
  type McpToolOutput,
} from '@/modules/shared/index.js';

import {
  PNRR_GRAIN_NOTE,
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

export interface PnrrMcpDeps {
  readonly repo: PnrrRepository;
  readonly clientBaseUrl: string;
}

const strArg = (args: Record<string, unknown>, key: string): string => {
  const v = args[key];
  return typeof v === 'string' ? v : '';
};

const filterArg = (args: Record<string, unknown>): FilterInput => {
  const v = args['filter'];
  return typeof v === 'object' && v !== null && !Array.isArray(v) ? (v as FilterInput) : {};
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
    description:
      'Get the current PNRR operational release and source-lane capabilities, including degraded and abstained states.',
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
    description:
      'Get source-separated PNRR program indicators, beneficiary payments, commitments, delivery coverage and caveats. Different grains and currencies are never combined.',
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
      const after = strArg(args, 'after');
      const result = await listPnrrProjects(
        repo,
        filterArg(args),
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
        query: { filter: filterArg(args), releaseId: release.releaseId },
        items: result.value.items,
        item: { next: result.value.next, releaseId: release.releaseId },
        link: projectsLink(clientBaseUrl, filterArg(args)),
        meta: { linkScope: 'dashboard_projects' },
        summary: `${n(result.value.items.length)} PNRR project(s); keys and cursor are bound to release ${release.releaseId}.`,
      };
    },
  };

  const getProjectFacets: KernelMcpTool = {
    name: 'get_pnrr_project_facets',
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
      const result = await getPnrrProjectFacets(repo, filterArg(args));
      if (result.isErr()) return mcpToolError('project_facets', result.error);
      const releaseAfter = await currentRelease(release.releaseId);
      if ('ok' in releaseAfter) return releaseAfter;
      return {
        ok: true,
        kind: 'project_facets',
        query: { filter: filterArg(args), releaseId: release.releaseId },
        item: result.value,
        link: projectsLink(clientBaseUrl, filterArg(args)),
        meta: { linkScope: 'dashboard_projects' },
        summary: `${n(result.value.totalCount)} project(s) in the filtered slice; facet counts use the identical server-owned filter kernel.`,
      };
    },
  };

  const getProjectHistory: KernelMcpTool = {
    name: 'get_pnrr_project_history',
    description:
      'Get collision-safe source observations for one current MIPE project key. Membership requires endpoint, item, beneficiary and commitment identity agreement.',
    inputShape: {
      key: z.string().min(1).max(512),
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
      return {
        ok: true,
        kind: 'project_history',
        query: { key, releaseId: release.releaseId },
        items: result.value,
        ...(result.value.length > 0 && {
          link: `${clientBaseUrl}/pnrr/proiecte/${encodeURIComponent(key)}`,
        }),
        summary: `${n(result.value.length)} collision-safe source observation(s) for ${key}.`,
      };
    },
  };

  const listSourceRecords: KernelMcpTool = {
    name: 'list_pnrr_source_records',
    description:
      'List one release-bound PNRR source collection: calls, applications, program revisions, catalog resources, or document metadata. Document content and OCR claims are not exposed.',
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
    description:
      'List canonical Romanian counties with source-role-separated PNRR payment, commitment and MIPE observation counts.',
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
    description:
      'Get source-role-qualified PNRR payment and commitment facts for one county SIRUTA. Source locality labels are count-only and are not resolved UATs.',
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
      return {
        ok: true,
        kind: 'county',
        query: { countySiruta },
        item: result.value,
        link: `${clientBaseUrl}/pnrr?view=map`,
        meta: { linkScope: 'county_map' },
        summary: `PNRR county ${countySiruta}: source-role-qualified facts; source locality labels are count-only and not treated as resolved UATs.`,
      };
    },
  };

  const getVerification: KernelMcpTool = {
    name: 'list_pnrr_verification_signals',
    description:
      'Get deterministic PNRR quality and coverage signal counts. Signals are not adjudicated findings.',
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
    description:
      'Resolve a free-text PNRR query to a filter value: entity/contractor name → CUI, label → component code, name → measure fenix reference, county name → SIRUTA.',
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
      const res = await resolvePnrrFilters(repo, dim, q, intArg(args, 'limit', 10));
      if (res.isErr()) return mcpToolError('resolve', res.error);
      const releaseAfter = await legacyReleaseAfter(release.releaseId);
      if (releaseAfter !== null) return releaseAfter;
      return {
        ok: true,
        kind: 'resolve',
        query: { dim, q },
        items: res.value,
        summary: `Found ${n(res.value.length)} match(es) for «${q}» as ${dim}.`,
      };
    },
  };

  const getEntity: KernelMcpTool = {
    name: 'get_pnrr_entity',
    description:
      'PNRR profile for an entity by CUI: payment totals (cash), commitment totals (obligations), and procurement (acquisitions and participant relationships; winning-role policy unresolved). Grains are reported separately and never summed.',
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
        `; ${n(profile.procurement.participantRelationCount)} procurement participant relation(s) (winning-role policy unresolved). ${PNRR_GRAIN_NOTE}`;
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

  const rankContractors: KernelMcpTool = {
    name: 'rank_pnrr_contractors',
    description:
      'Rank PNRR organizations with a CUI by participant-row count. All by options use that count, including the legacy aliases value and awards. A participant row is not necessarily a win. Amounts are unavailable; relationships with the same beneficiary and contractor CUI are excluded.',
    inputShape: {
      filter: z
        .record(z.string(), z.unknown())
        .optional()
        .describe('A PnrrContractors filter object (e.g. { role: { eq: "winning_bidder" } }).'),
      by: z
        .enum(['value', 'awards', 'relationships'])
        .optional()
        .describe(
          'Ranking basis. Value is retained for compatibility but money remains unavailable.'
        ),
      limit: z.number().int().min(1).max(100).optional().describe('Max rows (default 20).'),
      assertReleaseId: z.string().optional().describe('Optimistic consistency token.'),
    },
    async handler(args): Promise<McpToolOutput> {
      const release = await legacyRelease(strArg(args, 'assertReleaseId'));
      if ('ok' in release) return release;
      const byRaw = strArg(args, 'by');
      const by: PnrrContractorRankBy =
        byRaw === 'value' || byRaw === 'awards' ? byRaw : 'relationships';
      const res = await rankPnrrContractors(repo, filterArg(args), by, intArg(args, 'limit', 20));
      if (res.isErr()) return mcpToolError('ranking', res.error);
      const releaseAfter = await legacyReleaseAfter(release.releaseId);
      if (releaseAfter !== null) return releaseAfter;
      const top = res.value[0];
      return {
        ok: true,
        kind: 'ranking',
        query: { by, filter: filterArg(args) },
        meta: { rankField: 'participantRelationCount' },
        items: res.value,
        summary:
          `Top ${n(res.value.length)} PNRR organizations by participant-relation count (self-relations excluded; winning-role policy and money unavailable)` +
          (top !== undefined
            ? `; #1 ${top.contractorName ?? top.contractorCui ?? 'n/a'} (${n(top.participantRelationCount)} relation(s)).`
            : '.'),
      };
    },
  };

  const aggregatePayments: KernelMcpTool = {
    name: 'aggregate_pnrr_payments',
    description:
      'Aggregate PNRR cash payments by component, measure, county or year. Returns up to 500 groups ordered by net RON descending. A null total means no reported value in that currency. Needs a bounded window (paymentDate/year) or a driving predicate (beneficiaryCui/componentCode/measureFenix).',
    inputShape: {
      filter: z
        .record(z.string(), z.unknown())
        .optional()
        .describe(
          'E.g. {year:{eq:2024}} or {beneficiaryCui:{eq:"123456"}}. A date range uses paymentDate.between.from and .to (YYYY-MM-DD).'
        ),
      groupBy: z.enum(['component', 'measure', 'county', 'year']).describe('Grouping dimension.'),
      assertReleaseId: z.string().optional().describe('Optimistic consistency token.'),
    },
    async handler(args): Promise<McpToolOutput> {
      const release = await legacyRelease(strArg(args, 'assertReleaseId'));
      if ('ok' in release) return release;
      const groupBy = strArg(args, 'groupBy') as PnrrPaymentGroupBy;
      const res = await aggregatePnrrPayments(repo, filterArg(args), groupBy);
      if (res.isErr()) return mcpToolError('aggregate', res.error);
      const releaseAfter = await legacyReleaseAfter(release.releaseId);
      if (releaseAfter !== null) return releaseAfter;
      const top = res.value[0];
      return {
        ok: true,
        kind: 'aggregate',
        query: { groupBy, filter: filterArg(args) },
        items: res.value,
        summary:
          `PNRR payments grouped by ${groupBy}: ${n(res.value.length)} group(s)` +
          (top !== undefined
            ? top.totalLei === null
              ? '; net RON unavailable for all returned groups.'
              : `; top ${top.label ?? top.key} = ${top.totalLei} lei net cash.`
            : '.'),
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
    aggregatePayments,
  ];
};
