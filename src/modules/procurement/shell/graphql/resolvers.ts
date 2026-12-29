/**
 * Procurement module — GraphQL resolvers. Thin: translate args → call the SAME
 * usecase the MCP tools call → unwrap `Result` into a `GraphQLError`.
 *
 * N+1 discipline. These fan-out points are batched through `makeBatchLoader` (one
 * statement per microtask tick):
 *   - `ProcurementContract.modifications` — a procedure detail selects up to 50
 *     contracts, and the supplier connection up to 100, each asking for its trail.
 *   - `ProcurementContractModification.parentContract` — a modifications page of
 *     100 rows would otherwise be 100 contract reads.
 *   - `elicitatiePage` on contracts, modifications, procedures and direct
 *     purchases (P33) — one statement per page of rows.
 *   - `isCanonical`/`dupGroupId` on procedures (P36) — one ClickHouse statement
 *     per tick of a request, on the procedure table of the build the request
 *     pinned.
 */

import { GraphQLError } from 'graphql';
import { err, ok, type Result } from 'neverthrow';

import { withLoggedReason } from '@/infra/graphql/security.js';
import {
  GRAPHQL_ERROR_CODE,
  invalidInput,
  isWithheldOrganizationIdentifier,
  makeBatchLoader,
  type ApiError,
  type BatchLoader,
  type SupplierDisclosurePort,
} from '@/modules/shared/index.js';

import { withDisplayTitles } from '../records-display.js';
import {
  translateAnalysisScope,
  translateSearchFilter,
  type RawAnalysisScopeInput,
  type RawSearchFilter,
} from './arg-translation.js';
import { hasDaSupplierName, markNoStore, tagDaSupplierName } from './no-store.js';
import {
  analysisBreakdown,
  analysisConcentration,
  analysisFacets,
  analysisRecords,
  analysisSeries,
  analysisShare,
  analysisStats,
  type AnalysisDeps,
} from '../../core/analysis-usecases.js';
import {
  PAGE_SIZE_DEFAULT,
  type BreakdownDimension,
  type MeasureId,
  type SeriesBucket,
} from '../../core/constants.js';
import { type ElicitatiePage } from '../../core/elicitatie-page.js';
import { publicPartyName } from '../../core/free-text-rule.js';
import {
  assertSortServeable,
  parseOffsetRequest,
  SEARCH_FACET_DIMS,
  type SearchGrain,
} from '../../core/search.js';
import {
  getContractDetail,
  getDirectAcquisitionBundle,
  getProcedureDetail,
  getSupplierRecords,
  listCpvDivisions,
  listCpvCodeLabels,
  resolveCpv,
} from '../../core/usecases.js';

import type {
  AnalysisRepo,
  BreakdownRanking,
  ProcedureCanonicality,
  ProcurementRepo,
} from '../../core/ports.js';
import type {
  DaDetailAvailability,
  DaItem,
  OffsetSearchResult,
  ProcedureDetail,
  ProcurementContract,
  ProcurementDirectAcquisition,
  ProcurementModification,
  ProcurementProcedure,
  SupplierRecord,
} from '../../core/types.js';

/** One request's pinned build and its batched canonicality reads (P36). */
interface ProcedureCanonicalityRequest {
  readonly build: Promise<string | null>;
  readonly loader: BatchLoader<string, ProcedureCanonicality | null>;
}

export interface ProcurementResolverDeps {
  readonly repo: ProcurementRepo;
  readonly analysis: AnalysisRepo;
  /** Site-wide D6 (bucket kinds, scope echo); absent means not enforced. */
  readonly supplierDisclosure?: SupplierDisclosurePort;
  /** Route override for alternate analytics backends (ClickHouse dev path). */
  readonly routeAnalysis?: AnalysisDeps['routeAnalysis'];
  /** The D6-gated names of DA supplier buckets (PROC-B51G). */
  readonly daSupplierNames?: AnalysisDeps['daSupplierNames'];
  /** PROC-DG0B: the names view's clearance (scope echo); absent, no supplier code is echoed. */
  readonly supplierClearance?: AnalysisDeps['supplierClearance'];
}

/**
 * `extensions.field` names the refused input: a client tells a stale analysis
 * `build` pin (re-read the active build, then repeat) from any other refusal.
 */
export const toGraphqlError = (error: ApiError): GraphQLError =>
  withLoggedReason(
    new GraphQLError(error.message, {
      extensions: {
        code: GRAPHQL_ERROR_CODE[error.type],
        type: error.type,
        ...(error.type === 'InvalidInput' && error.field !== undefined && { field: error.field }),
        ...(error.type === 'ServiceUnavailable' &&
          error.retryAfterSeconds !== undefined && { retryAfterSeconds: error.retryAfterSeconds }),
      },
    }),
    error.type === 'ServiceUnavailable' ? error.reason : undefined
  );

/** The optional analysis build pin, as the usecases take it. */
const pinOf = (build: string | null | undefined): { readonly build?: string } =>
  build === undefined || build === null ? {} : { build };

const unwrap = <T>(result: Result<T, ApiError>): T => {
  if (result.isErr()) throw toGraphqlError(result.error);
  return result.value;
};

/**
 * A party block. `displayName` prefers the source's own name over the bare CUI.
 *
 * A WITHHELD identifier never leaves this resolver. Over-10-digit identifiers
 * are CNP-shaped natural-person identifiers (kernel P0 containment,
 * 2026-07-22), and 1,184 canonical contract rows carry one — the API was
 * returning the personal number alongside the person's name, and
 * `displayName` fell back to printing the number when the source had no name.
 *
 * The CONTRACT stays public: this is public spending and the record, its value
 * and the supplier's name as the source published it are all still served. Only
 * the personal identifier is withheld, and with it the ability to use that
 * number as a key.
 */
type DisplayKind = 'authority' | 'company' | 'person_masked' | 'code_only' | 'natural_person';

const party = (
  cui: string | null,
  name: string | null,
  displayKind: DisplayKind | null = null
): {
  cui: string | null;
  name: string | null;
  displayName: string | null;
  displayKind: DisplayKind | null;
} => {
  // D6: a withheld supplier carries nothing that names it, whatever the row holds.
  if (displayKind === 'natural_person')
    return { cui: null, name: null, displayName: null, displayKind };
  const served = cui !== null && !isWithheldOrganizationIdentifier(cui) ? cui : null;
  // "Never a CNP": a name the source wrote with a personal numeric code is withheld whole.
  const shown = publicPartyName(name);
  return { cui: served, name: shown, displayName: shown ?? served, displayKind };
};

/**
 * A direct acquisition's supplier kind: set only while D6 is enforced. Null while it
 * is off (root, 2026-11-18): the client then shows no legacy DA supplier name.
 */
const daSupplierKind = (d: ProcurementDirectAcquisition): DisplayKind | null =>
  d.supplierDisplayKind ?? null;

/**
 * Validate requested facet dimensions against the grain's allow-list. An
 * unknown dimension is a caller bug — rejected, never silently ignored (a
 * dropped facet reads as "this dimension has no values").
 */
const parseFacetDims = (
  requested: readonly string[] | null | undefined,
  grain: SearchGrain
): Result<readonly string[], ApiError> => {
  if (requested === undefined || requested === null || requested.length === 0) return ok([]);
  const allowed = SEARCH_FACET_DIMS[grain];
  const bad = requested.find((dim) => !allowed.includes(dim));
  if (bad !== undefined) {
    return err(
      invalidInput(`facet dimension '${bad}' is not available on the ${grain} grain`, 'facets')
    );
  }
  return ok([...new Set(requested)]);
};

interface SearchArgs {
  filter?: RawSearchFilter | null;
  sort?: string;
  page?: number;
  pageSize?: number;
  facets?: readonly string[] | null;
}

/**
 * Enum value mapping (@graphql-tools/schema convention): keys are the GraphQL
 * enum NAMES, values are the internal representation the domain model emits.
 * graphql-tools matches an internal value back to its enum name through this
 * map — WITHOUT it, serializing the lowercase `'not_available_for_source'`
 * against `ProcurementDetailAvailability` finds no member and throws. That threw
 * on a NON-NULL field, so the null bubbled up and nulled the whole
 * `procurementDirectAcquisition` bundle: every seap_da / seap_dan detail page
 * (the majority of the DA grain) failed outright over a value that was correct.
 *
 * `Uppercase<DaDetailAvailability>` keys the map off the domain union itself, so
 * a new internal availability value fails to COMPILE here until it is mapped,
 * rather than failing at runtime on one source family's pages. The naming
 * convention it relies on — enum name = internal value uppercased — is pinned by
 * `tests/integration/procurement/detail-availability-graphql.test.ts`, which executes
 * the real schema once per value.
 */
const DETAIL_AVAILABILITY_ENUM: Record<Uppercase<DaDetailAvailability>, DaDetailAvailability> = {
  AVAILABLE: 'available',
  NOT_AVAILABLE_FOR_SOURCE: 'not_available_for_source',
  NOT_CAPTURED: 'not_captured',
  TEMPORARILY_UNAVAILABLE: 'temporarily_unavailable',
};

export const makeProcurementResolvers = (
  deps: ProcurementResolverDeps
): Record<string, unknown> => {
  const { repo, analysis } = deps;
  const analysisDeps = {
    analysisRepo: analysis,
    ...(deps.routeAnalysis !== undefined && { routeAnalysis: deps.routeAnalysis }),
    ...(deps.supplierDisclosure !== undefined && { supplierDisclosure: deps.supplierDisclosure }),
    ...(deps.daSupplierNames !== undefined && { daSupplierNames: deps.daSupplierNames }),
    ...(deps.supplierClearance !== undefined && { supplierClearance: deps.supplierClearance }),
  };

  const modificationsLoader = makeBatchLoader<readonly ProcurementModification[]>(
    async (contractIds) => unwrap(await repo.modificationsForContracts(contractIds)),
    []
  );

  const contractLoader = makeBatchLoader<ProcurementContract | null>(
    async (contractIds) => unwrap(await repo.contractsByIds(contractIds)),
    null
  );

  const contractPageLoader = makeBatchLoader<ElicitatiePage | null>(
    async (ids) => unwrap(await repo.elicitatiePagesForContracts(ids)),
    null
  );
  const modificationPageLoader = makeBatchLoader<ElicitatiePage | null>(
    async (ids) => unwrap(await repo.elicitatiePagesForModifications(ids)),
    null
  );
  const procedurePageLoader = makeBatchLoader<ElicitatiePage | null>(
    async (ids) => unwrap(await repo.elicitatiePagesForProcedures(ids)),
    null
  );
  const directAcquisitionPageLoader = makeBatchLoader<ElicitatiePage | null>(
    async (ids) => unwrap(await repo.elicitatiePagesForDirectAcquisitions(ids)),
    null
  );

  // A procedure's canonicality exists only in the ACTIVE analysis generation
  // (P36 rule A); PostgreSQL's procedures table carries none. The active build
  // is resolved ONCE per request (keyed by the request's GraphQL context), so
  // every procedure node and group of one response comes from the same build,
  // even across an activation. A procedure that build does not hold reads
  // null; a backend failure rejects, so the field is null WITH an error, never
  // a guessed `true`.
  const canonicalityByRequest = new WeakMap<object, ProcedureCanonicalityRequest>();
  const canonicalityFor = (context: unknown): ProcedureCanonicalityRequest => {
    // Mercurius gives every request its own context object; without one there
    // is nothing to pin to, so the read is resolved for this call alone.
    const key = typeof context === 'object' && context !== null ? context : {};
    const known = canonicalityByRequest.get(key);
    if (known !== undefined) return known;
    const build = analysis.procedureCanonicalityBuild().then(unwrap);
    const loader = makeBatchLoader<ProcedureCanonicality | null>(async (ids) => {
      const buildId = await build;
      if (buildId === null) return new Map();
      return unwrap(await analysis.procedureCanonicality(buildId, ids));
    }, null);
    const fresh = { build, loader };
    canonicalityByRequest.set(key, fresh);
    return fresh;
  };

  /** Parse `filter`/`sort`/`page`/`pageSize` once, the same way for every grain. */
  const searchArgs = (
    a: SearchArgs,
    dateField: 'publicationDate' | 'contractDate' | 'modificationDate',
    grain: SearchGrain
  ) => {
    const filter = unwrap(translateSearchFilter(a.filter, dateField, grain));
    const page = unwrap(parseOffsetRequest(a.page, a.pageSize ?? PAGE_SIZE_DEFAULT, a.sort));
    // `relevance` needs something to rank: reject it here, where the grain and
    // the filter are both known, instead of letting a repo pick another order.
    unwrap(assertSortServeable(grain, page.sort, filter));
    const facets = unwrap(parseFacetDims(a.facets, grain));
    return { filter, page, facets };
  };

  /**
   * The D6 key a legacy DA answer was served under: the decorator's final
   * decision; `off` while D6 is not enforced (no decorator); `unavailable` if
   * an enforced answer carries none (never cached).
   */
  const metaOf = (answer: { readonly disclosureKey?: string }) => ({
    disclosureKey:
      answer.disclosureKey ?? (deps.supplierDisclosure?.enforced === true ? 'unavailable' : 'off'),
  });

  const analysisScope = (raw: RawAnalysisScopeInput | null | undefined) =>
    unwrap(translateAnalysisScope(raw));
  /**
   * PROC-DG0B: an analysis answer scoped to a supplier code rests on the names view's clearance,
   * which no key covers, so it is never cacheable.
   */
  const scopeOf = (context: unknown, raw: RawAnalysisScopeInput | null | undefined) => {
    const code: unknown = raw?.['supplierCui'];
    if (code !== undefined && code !== null) markNoStore(context);
    return analysisScope(raw);
  };

  /** `{ items, total, estimated, … }` → the SDL's page shape. */
  const toPage = <T>(result: OffsetSearchResult<T>) => ({
    total: result.total,
    totalEstimated: result.estimated,
    items: result.items,
    facets: result.facets ?? null,
    highlights: result.highlights ?? null,
    provenance: result.provenance ?? null,
  });

  return {
    Query: {
      // ── search ──────────────────────────────────────────────────────────────
      procurementProcedures: async (_r: unknown, a: SearchArgs) => {
        const { filter, page, facets } = searchArgs(a, 'publicationDate', 'procedures');
        return toPage(unwrap(await repo.searchProceduresOffset(filter, page, facets)));
      },
      procurementContracts: async (_r: unknown, a: SearchArgs) => {
        const { filter, page, facets } = searchArgs(a, 'contractDate', 'contracts');
        return toPage(unwrap(await repo.searchContractsOffset(filter, page, facets)));
      },
      procurementDirectAcquisitions: async (_r: unknown, a: SearchArgs) => {
        // The DA filter's `publicationDate` facet binds to `finalization_date`.
        const { filter, page, facets } = searchArgs(a, 'publicationDate', 'direct_acquisitions');
        const result = unwrap(await repo.searchDirectAcquisitionsOffset(filter, page, facets));
        const answer = toPage(result);
        // PROC-VDWQ: a highlight's supplierName is a DA supplier name.
        return {
          ...answer,
          highlights:
            answer.highlights?.map((highlight) => tagDaSupplierName({ ...highlight })) ?? null,
          meta: metaOf(result),
        };
      },
      procurementModifications: async (_r: unknown, a: SearchArgs) => {
        const { filter, page } = searchArgs(a, 'modificationDate', 'modifications');
        return toPage(unwrap(await repo.searchModificationsOffset(filter, page)));
      },

      // ── detail bundles ──────────────────────────────────────────────────────
      procurementProcedure: async (_r: unknown, a: { id: string }) => {
        return unwrap(await getProcedureDetail(repo, a.id));
      },
      procurementContract: async (_r: unknown, a: { id: string }) => {
        return unwrap(await getContractDetail(repo, a.id));
      },
      procurementDirectAcquisition: async (_r: unknown, a: { id: string }) => {
        const bundle = unwrap(await getDirectAcquisitionBundle(repo, a.id));
        return bundle === null ? null : { ...bundle, meta: metaOf(bundle) };
      },

      // ── analysis surface (one scope, six shapes; design §5.3) ───────────────
      procurementStats: async (
        _r: unknown,
        a: { scope?: RawAnalysisScopeInput | null; build?: string | null },
        ctx: unknown
      ) =>
        unwrap(
          await analysisStats(analysisDeps, { scope: scopeOf(ctx, a.scope), ...pinOf(a.build) })
        ),
      procurementSeries: async (
        _r: unknown,
        a: {
          scope?: RawAnalysisScopeInput | null;
          bucket: SeriesBucket;
          measure: MeasureId;
          build?: string | null;
        },
        ctx: unknown
      ) =>
        unwrap(
          await analysisSeries(analysisDeps, {
            scope: scopeOf(ctx, a.scope),
            bucket: a.bucket,
            measure: a.measure,
            ...pinOf(a.build),
          })
        ),
      procurementBreakdown: async (
        _r: unknown,
        a: {
          scope?: RawAnalysisScopeInput | null;
          dimension: BreakdownDimension;
          topN?: number | null;
          rankBy?: BreakdownRanking | null;
          build?: string | null;
        },
        ctx: unknown
      ) =>
        unwrap(
          await analysisBreakdown(analysisDeps, {
            scope: scopeOf(ctx, a.scope),
            dimension: a.dimension,
            ...(a.topN !== undefined && a.topN !== null && { topN: a.topN }),
            ...(a.rankBy !== undefined && a.rankBy !== null && { rankBy: a.rankBy }),
            ...pinOf(a.build),
          })
        ),
      procurementShare: async (
        _r: unknown,
        a: {
          numerator: RawAnalysisScopeInput;
          denominator: RawAnalysisScopeInput;
          build?: string | null;
        },
        ctx: unknown
      ) =>
        unwrap(
          await analysisShare(analysisDeps, {
            numerator: scopeOf(ctx, a.numerator),
            denominator: scopeOf(ctx, a.denominator),
            ...pinOf(a.build),
          })
        ),
      procurementFacets: async (
        _r: unknown,
        a: {
          scope?: RawAnalysisScopeInput | null;
          dimensions: readonly BreakdownDimension[];
          topN?: number | null;
          rankBy?: BreakdownRanking | null;
          build?: string | null;
        },
        ctx: unknown
      ) =>
        unwrap(
          await analysisFacets(analysisDeps, {
            scope: scopeOf(ctx, a.scope),
            dimensions: a.dimensions,
            ...(a.topN !== undefined && a.topN !== null && { topN: a.topN }),
            ...(a.rankBy !== undefined && a.rankBy !== null && { rankBy: a.rankBy }),
            ...pinOf(a.build),
          })
        ),

      // ── analysis records (the rows one stats block counts) ──────────────────
      procurementRecords: async (
        _r: unknown,
        a: {
          scope: RawAnalysisScopeInput;
          build?: string | null;
          sort?: string | null;
          page?: number | null;
          pageSize?: number | null;
        },
        ctx: unknown
      ) => {
        const result = unwrap(
          await analysisRecords(analysisDeps, {
            scope: scopeOf(ctx, a.scope),
            ...pinOf(a.build),
            ...(a.sort !== undefined && a.sort !== null && { sort: a.sort }),
            ...(a.page !== undefined && a.page !== null && { page: a.page }),
            ...(a.pageSize !== undefined && a.pageSize !== null && { pageSize: a.pageSize }),
          })
        );
        // Display-only labels, after membership and money are fixed.
        const items = await withDisplayTitles(repo, result);
        // Contract-award winners and buyers come from a release that moves under a fixed build id,
        // gated by the names view and D6 per answer: never cacheable, as every contract-award
        // answer, an empty page included (Sol round 2: an empty page names nothing either way). The
        // legacy contract grain's rows (no detailsAvailable) keep their headers.
        if (
          result.grain === 'contract' &&
          (items.length === 0 || items.some((item) => item.detailsAvailable !== undefined))
        )
          markNoStore(ctx);
        return {
          ...result,
          items: items.map((item) => ({
            id: item.id,
            date: item.date,
            title: item.title,
            displayTitle: item.displayTitle,
            authority: party(item.authorityCui, item.authorityName, 'authority'),
            // D6 on the v3 DA grain: natural_person serves no cui or name.
            supplier:
              result.grain === 'direct_acquisition'
                ? // PROC-VDWQ: its name, when selected, makes the answer never cacheable.
                  tagDaSupplierName(
                    party(item.supplierCui, item.supplierName, item.supplierDisplayKind ?? null)
                  )
                : party(item.supplierCui, item.supplierName, item.supplierDisplayKind ?? null),
            valueRon: item.valueRon,
            status: item.status,
            recordKind: item.recordKind,
            contractKind: item.contractKind ?? null,
            valueKind: item.valueKind ?? null,
            cpvCode: item.cpvCode,
            cpvLabel: item.cpvLabel ?? null,
            detailsAvailable: item.detailsAvailable ?? null,
          })),
        };
      },

      // ── supplier records ────────────────────────────────────────────────────
      procurementSupplierRecords: async (
        _r: unknown,
        a: {
          supplierCui: string;
          first?: number;
          after?: string;
          includeCancelled?: boolean | null;
        }
      ) => {
        const connection = unwrap(
          await getSupplierRecords(
            repo,
            a.supplierCui,
            a.first ?? 20,
            a.after ?? undefined,
            a.includeCancelled ?? false
          )
        );
        return {
          total: connection.total,
          edges: connection.edges.map((edge) => ({ cursor: edge.cursor, node: nodeOf(edge.node) })),
          pageInfo: { hasNextPage: connection.hasNextPage, endCursor: connection.endCursor },
          meta: metaOf(connection),
        };
      },

      // ── meta ────────────────────────────────────────────────────────────────
      procurementCpvDivisions: async () =>
        unwrap(await listCpvDivisions(repo)).map((d) => ({
          divisionCode: d.code,
          labelEn: d.labelEn,
          labelRo: d.labelRo,
        })),
      procurementCpvCodes: async (_r: unknown, a: { codes: readonly string[] }) =>
        unwrap(await listCpvCodeLabels(repo, a.codes)).map((c) => ({
          cpvCode: c.code,
          labelRo: c.labelRo,
          labelEn: c.labelEn,
          divisionCode: c.divisionCode,
        })),
      procurementResolve: async (_r: unknown, a: { dim: string; q: string; limit?: number }) => {
        // This module owns CPV resolution; identity + territory dims resolve through
        // the kernel's own resolver.
        if (a.dim !== 'cpvDivision' && a.dim !== 'cpv') return [];
        const hits = unwrap(await resolveCpv(repo, a.q, a.limit ?? 10));
        return hits.map((m) => ({
          dim: a.dim,
          value: m.code,
          // `label` is non-null in the contract; `cpv_codes.label_ro` coverage is
          // poor, so an unlabelled code echoes its own code rather than inventing one.
          label: m.label ?? m.code,
          kind: m.level,
          score: m.confidence,
        }));
      },

      // ── concentration (generation-stamped analysis package) ────────────────
      procurementConcentration: async (
        _r: unknown,
        a: { scope?: RawAnalysisScopeInput | null; basis?: string | null; build?: string | null },
        ctx: unknown
      ) => {
        const basis = a.basis ?? undefined;
        if (basis !== undefined && basis !== 'value' && basis !== 'count') {
          throw toGraphqlError({
            type: 'InvalidInput',
            message: "basis must be 'value' or 'count'",
            field: 'basis',
          });
        }
        return unwrap(
          await analysisConcentration(analysisDeps, {
            scope: scopeOf(ctx, a.scope),
            ...(basis !== undefined && { basis }),
            ...pinOf(a.build),
          })
        );
      },
    },

    // ── node field resolvers (the surrogate PK is exposed as `id`) ────────────

    ProcurementProcedure: {
      id: (p: ProcurementProcedure) => p.procedureId,
      authority: (p: ProcurementProcedure) => party(p.authorityCui, p.authorityName, 'authority'),
      isCanonical: async (p: ProcurementProcedure, _a: unknown, context: unknown) =>
        (await canonicalityFor(context).loader.load(p.procedureId))?.isCanonical ?? null,
      dupGroupId: async (p: ProcurementProcedure, _a: unknown, context: unknown) =>
        (await canonicalityFor(context).loader.load(p.procedureId))?.dupGroupId ?? null,
      elicitatiePage: (p: ProcurementProcedure) => procedurePageLoader.load(p.procedureId),
    },
    ProcurementProcedureDetail: {
      // The group as the request's active build publishes it (P36), not the
      // repository's structurally empty list.
      duplicates: async (d: ProcedureDetail, _a: unknown, context: unknown) => {
        const buildId = await canonicalityFor(context).build;
        if (buildId === null) return null;
        return unwrap(await analysis.procedureDuplicates(buildId, d.procedure.procedureId));
      },
    },
    ProcurementContract: {
      id: (c: ProcurementContract) => c.contractId,
      authority: (c: ProcurementContract) => party(c.authorityCui, c.authorityName, 'authority'),
      supplier: (c: ProcurementContract) => party(c.supplierCui, c.supplierName),
      modifications: (c: ProcurementContract) => modificationsLoader.load(c.contractId),
      elicitatiePage: (c: ProcurementContract) => contractPageLoader.load(c.contractId),
    },
    ProcurementDirectAcquisition: {
      id: (d: ProcurementDirectAcquisition) => d.daId,
      authority: (d: ProcurementDirectAcquisition) =>
        party(d.authorityCui, d.authorityName, 'authority'),
      // PROC-VDWQ: its name, when selected, makes the answer never cacheable.
      supplier: (d: ProcurementDirectAcquisition) =>
        tagDaSupplierName(party(d.supplierCui, d.supplierName, daSupplierKind(d))),
      elicitatiePage: (d: ProcurementDirectAcquisition) => directAcquisitionPageLoader.load(d.daId),
    },
    ProcurementDaItem: {
      id: (item: DaItem) => item.daItemId,
    },
    // PROC-VDWQ: a DA supplier's name (tagged where built) makes the answer never cacheable; a
    // displayName that is only the code (no name) does not.
    ProcurementParty: {
      // PROC-DG0B: a DA supplier's code is shown only while the names view clears it, which no
      // key covers, so a served code makes the answer never cacheable too.
      cui: (p: { cui: string | null }, _a: unknown, context: unknown) => {
        if (p.cui !== null && hasDaSupplierName(p)) markNoStore(context);
        return p.cui;
      },
      name: (p: { name: string | null }, _a: unknown, context: unknown) => {
        if (p.name !== null && hasDaSupplierName(p)) markNoStore(context);
        return p.name;
      },
      displayName: (
        p: { name: string | null; displayName: string | null },
        _a: unknown,
        context: unknown
      ) => {
        // PROC-DG0B: a code-only displayName is the supplier's code, which the view clears too.
        if (p.displayName !== null && hasDaSupplierName(p)) markNoStore(context);
        return p.displayName;
      },
    },
    // "Never a CNP": a name fragment that may carry a personal code is withheld here too, whatever
    // repository served it (the markers fold to single separators, so a split code still matches).
    ProcurementSearchHighlight: {
      authorityName: (h: { authorityName?: string | null }) =>
        publicPartyName(h.authorityName ?? null),
      supplierName: (h: { supplierName?: string | null }, _a: unknown, context: unknown) => {
        const name = publicPartyName(h.supplierName ?? null);
        if (name !== null && hasDaSupplierName(h)) markNoStore(context);
        return name;
      },
    },
    ProcurementBreakdownBlock: {
      // A contract supplier breakdown from the money build shows codes the names view clears per
      // answer: a code_shown change moves no key, so such an answer is never cacheable (PROC-KB0Z).
      buckets: (
        block: {
          grain: string;
          dimension: string;
          buckets: readonly unknown[];
          meta: { dateBasis: string };
        },
        _a: unknown,
        context: unknown
      ) => {
        if (
          block.dimension === 'supplier' &&
          ((block.grain === 'contract' && block.meta.dateBasis.startsWith('award_day')) ||
            // PROC-DG0B: DA supplier keys are codes the names view clears per answer too.
            block.grain === 'direct_acquisition')
        )
          markNoStore(context);
        return block.buckets;
      },
    },
    ProcurementBreakdownBucket: {
      // PROC-VDWQ: a DA supplier bucket's name makes the answer never cacheable.
      displayName: (bucket: { displayName?: string | null }, _a: unknown, context: unknown) => {
        const name = bucket.displayName ?? null;
        if (name !== null) markNoStore(context);
        return name;
      },
    },
    ProcurementContractModification: {
      id: (m: ProcurementModification) => m.modificationId,
      authority: (m: ProcurementModification) =>
        party(m.authorityCui, m.authorityName, 'authority'),
      supplier: (m: ProcurementModification) => party(m.supplierCui, m.supplierName),
      parentContract: (m: ProcurementModification) =>
        m.contractId === null ? null : contractLoader.load(m.contractId),
      elicitatiePage: (m: ProcurementModification) => modificationPageLoader.load(m.modificationId),
    },

    ProcurementFlowRecord: {
      // The union members are the plain node objects; the surrogate PK discriminates.
      /* eslint-disable-next-line @typescript-eslint/naming-convention -- __resolveType is the GraphQL union discriminator hook */
      __resolveType: (node: Record<string, unknown>) =>
        'contractId' in node ? 'ProcurementContract' : 'ProcurementDirectAcquisition',
    },

    // GraphQL enum name → internal domain value (see DETAIL_AVAILABILITY_ENUM).
    ProcurementDetailAvailability: DETAIL_AVAILABILITY_ENUM,
  };
};

// ── helpers ────────────────────────────────────────────────────────────────────

/** Unwrap the grain-tagged union member into the node the SDL resolves. */
const nodeOf = (record: SupplierRecord): ProcurementContract | ProcurementDirectAcquisition =>
  record.grain === 'procurement_contract' ? record.contract : record.directAcquisition;
