/**
 * Procurement module — repo ports (plan §3). All methods return
 * `Result<T, ApiError>`. Two repos:
 *   - `ProcurementRepo`          — the 4 base tables (procedures/contracts/DAs/mods).
 *   - `AnalysisRepo`             — the scraper-built `procurement.analysis_*`
 *     generation + wave-1 rollups (the six-shape surface, design §5).
 * Source repos touch only `procurement.*` + read-only `core.*`; cross-source money
 * totals go through the kernel `FlowsRepo`, NOT here (§4.3/§14.6).
 */

import type { AnalysisScope } from './analysis-scope.js';
import type { AnalysisRoute } from './combinations.js';
import type {
  AnalysisGrain,
  GenerationCapabilities,
  MeasureId,
  SeriesBucket,
} from './constants.js';
import type { ElicitatiePage } from './elicitatie-page.js';
import type { BasisCoverageRow, GenerationQuality } from './gate-v2.js';
import type { ContractKind, ValueKind } from './money-totals.js';
import type { ProcurementSearchFilter } from './search.js';
import type { SourceCaptureReceipts } from './source-capture.js';
import type { ServedSupplierKind, SupplierNaming } from './supplier-naming.js';
import type {
  ContractDetail,
  CpvCodeLabel,
  CpvDivision,
  CpvMatch,
  DaCursorPage,
  DirectAcquisitionDetail,
  DuplicateRef,
  OffsetSearchRequest,
  OffsetSearchResult,
  ProcedureDetail,
  ProcurementContract,
  ProcurementDirectAcquisition,
  ProcurementModification,
  ProcurementProcedure,
  SupplierRecordConnection,
} from './types.js';
import type { ApiError, CursorPage, FilterInput } from '@/modules/shared/index.js';
import type { Result } from 'neverthrow';

/** A cursor page request (first + opaque after + sort key). */
export interface CursorPageRequest {
  readonly first: number;
  readonly after?: string;
  readonly sort?: string;
}

export interface ProcurementRepo {
  // ── procedures (cursor by (publication_date desc, procedure_id desc)) ──
  listProcedures(
    f: FilterInput,
    p: CursorPageRequest
  ): Promise<Result<CursorPage<ProcurementProcedure>, ApiError>>;
  getProcedure(id: string): Promise<Result<ProcurementProcedure | null, ApiError>>;
  getProcedureDetail(id: string): Promise<Result<ProcedureDetail | null, ApiError>>;

  // ── contracts (cursor by (contract_date desc, contract_id desc)) ──
  listContracts(
    f: FilterInput,
    p: CursorPageRequest
  ): Promise<Result<CursorPage<ProcurementContract>, ApiError>>;
  getContract(id: string): Promise<Result<ProcurementContract | null, ApiError>>;
  getContractDetail(id: string): Promise<Result<ContractDetail | null, ApiError>>;
  /** Per-contract modifications — bounded (capped, contract_id-indexed); no pagination needed. */
  getContractModifications(
    id: string
  ): Promise<Result<readonly ProcurementModification[], ApiError>>;

  // ── direct_acquisitions (cursor ONLY by (finalization_date desc, da_id desc);
  //    selective filter REQUIRED — runtime check, §3a(1)/§7.3) ──
  listDirectAcquisitions(
    f: FilterInput,
    p: CursorPageRequest
  ): Promise<Result<DaCursorPage, ApiError>>;
  getDirectAcquisition(id: string): Promise<Result<ProcurementDirectAcquisition | null, ApiError>>;
  getDirectAcquisitionDetail(id: string): Promise<Result<DirectAcquisitionDetail | null, ApiError>>;

  // ── modifications (cursor by (modification_date desc, modification_id desc)) ──
  listModifications(
    f: FilterInput,
    p: CursorPageRequest
  ): Promise<Result<CursorPage<ProcurementModification>, ApiError>>;
  /** PC-8: contracts modified by > pct — delta_pct computed + threshold pushed down. */
  listModificationsAboveDelta(
    pct: number,
    f: FilterInput,
    p: CursorPageRequest
  ): Promise<Result<CursorPage<ProcurementModification>, ApiError>>;

  // ── CPV discovery ──
  listCpvDivisions(): Promise<Result<readonly CpvDivision[], ApiError>>;
  listCpvCodeLabels(codes: readonly string[]): Promise<Result<readonly CpvCodeLabel[], ApiError>>;
  resolveCpv(q: string, limit: number): Promise<Result<readonly CpvMatch[], ApiError>>;

  // ── offset search (the client contract; ADDITIVE — the cursor lists above stay
  //    exactly as the MCP tools use them) ──
  searchProceduresOffset(
    f: ProcurementSearchFilter,
    p: OffsetSearchRequest,
    facets?: readonly string[]
  ): Promise<Result<OffsetSearchResult<ProcurementProcedure>, ApiError>>;
  searchContractsOffset(
    f: ProcurementSearchFilter,
    p: OffsetSearchRequest,
    facets?: readonly string[]
  ): Promise<Result<OffsetSearchResult<ProcurementContract>, ApiError>>;
  searchDirectAcquisitionsOffset(
    f: ProcurementSearchFilter,
    p: OffsetSearchRequest,
    facets?: readonly string[]
  ): Promise<Result<OffsetSearchResult<ProcurementDirectAcquisition>, ApiError>>;
  searchModificationsOffset(
    f: ProcurementSearchFilter,
    p: OffsetSearchRequest
  ): Promise<Result<OffsetSearchResult<ProcurementModification>, ApiError>>;

  // ── detail-bundle support (batched; DataLoader-backed at the resolver) ──
  modificationsForContracts(
    contractIds: readonly string[]
  ): Promise<Result<ReadonlyMap<string, readonly ProcurementModification[]>, ApiError>>;
  contractsByIds(
    contractIds: readonly string[]
  ): Promise<Result<ReadonlyMap<string, ProcurementContract>, ApiError>>;

  // ── P33: e-licitatie pages (batched; only linked ids are in the map) ──
  elicitatiePagesForContracts(
    contractIds: readonly string[]
  ): Promise<Result<ReadonlyMap<string, ElicitatiePage>, ApiError>>;
  elicitatiePagesForModifications(
    modificationIds: readonly string[]
  ): Promise<Result<ReadonlyMap<string, ElicitatiePage>, ApiError>>;
  elicitatiePagesForProcedures(
    procedureIds: readonly string[]
  ): Promise<Result<ReadonlyMap<string, ElicitatiePage>, ApiError>>;
  elicitatiePagesForDirectAcquisitions(
    daIds: readonly string[]
  ): Promise<Result<ReadonlyMap<string, ElicitatiePage>, ApiError>>;
  supplierRecords(
    supplierCui: string,
    first: number,
    after: string | undefined,
    includeCancelled: boolean,
    /** False leaves direct acquisitions out (D6: the code is not public). Default true. */
    includeDirectAcquisitions?: boolean
  ): Promise<Result<SupplierRecordConnection, ApiError>>;
}

// ── analysis package (design §5–§6.2) ──────────────────────────────────────────

/**
 * The ledger's view of the active generation (Postgres
 * `procurement.analysis_generations`): identity + quality, no knowledge of
 * what the ClickHouse build can answer.
 */
export interface PublishedGeneration {
  readonly buildId: string;
  readonly publishedAt: string | null;
  readonly quality: GenerationQuality;
  readonly matrixHash: string | null;
  /**
   * The source catalogue receipts of the loader stage runs before this build,
   * keyed by loaded table (catalogue recency, not loaded coverage). `null`:
   * none readable, stated as unknown; absent: this repository does not read
   * receipts.
   */
  readonly sourceCapture?: SourceCaptureReceipts | null;
  /**
   * Notes the source attaches to every envelope it answers (e.g. the money
   * basis of direct acquisitions served from procurement_v3).
   */
  readonly notes?: readonly string[];
}

/**
 * A grain answered by another source than the request's generation (direct
 * acquisitions on procurement_v3): its own generation (buildId, quality,
 * capabilities) and basis coverage, used for that grain's gates, envelope and
 * reads.
 */
export interface GrainSource {
  readonly generation: ActiveGeneration;
  readonly coverage: readonly BasisCoverageRow[];
}

/**
 * The single active serving generation, resolved ONCE per request: the ledger
 * row plus what the live build can answer (probed from the fact tables and
 * cached per build id by the analysis repo).
 */
export interface ActiveGeneration extends PublishedGeneration {
  readonly capabilities: GenerationCapabilities;
  /**
   * The D6 state the DA grain is served under: the supplier_privacy publication
   * (ISO UTC), or `unavailable` (enforced but unreadable: everyone withheld).
   * Absent while D6 is off. Envelopes carry it as `disclosureKey`.
   */
  readonly disclosureKey?: string;
  /**
   * True when `disclosureKey` is `unavailable` because the list of public suppliers could not be
   * READ for this request (PROC-GK3G), not because it is absent: nothing is said about a supplier.
   */
  readonly disclosureUnread?: true;
  /** Grains this request answers from another source; absent grains use this generation. */
  readonly grainSources?: Partial<Record<AnalysisGrain, GrainSource>>;
  /**
   * The money-build contract grain (PROC-KB0Z): the direct-acquisition publication whose names
   * gate decides which supplier codes its breakdowns may show. Absent: none can be shown.
   */
  readonly namesBuildId?: string;
  /**
   * The money-build contract grain only: the first award day its figures count (the release's
   * published floor, as in the build id). Envelopes carry it as `caAwardDayFrom`.
   */
  readonly caAwardDayFrom?: string;
}

/** One stats read — everything the stats block AND its envelope need. */
export interface AnalysisStatsRead {
  /** Nonadditive values from a contract selection containing framework ceilings. */
  readonly contractAmounts?: readonly {
    readonly contractKind: ContractKind;
    readonly valueKind: ValueKind;
    readonly recordCount: string;
    readonly withValueCount: string;
    readonly sumLei: string | null;
    readonly unattributedJointLei: string | null;
  }[];
  readonly rows: string;
  readonly withValue: string;
  readonly withEstimated: string;
  readonly valueAwardedSum: string | null;
  readonly valueEstimatedSum: string | null;
  /** Framework grain only: Σ attributed ceiling (null elsewhere). */
  readonly valueCeilingSum: string | null;
  /** Contract grain only: Σ modification-adjusted value (null elsewhere). */
  readonly valueModAdjustedSum: string | null;
  readonly valueAwardedMatchedSum: string | null;
  readonly minMonth: string | null;
  readonly maxMonth: string | null;
  /** The `month_start IS NULL` bucket under the same dimensions (design §3.2). */
  readonly undatedCount: string;
  readonly undatedValueRon: string | null;
  /**
   * Association-withheld mass (supplier-money reads only): Σ attributed −
   * Σ supplier over the same scope — the multi-member consortium money whose
   * internal split is unobservable. Null on attributed-basis reads AND when
   * the scope holds no attributed money; '0.00' means "nothing withheld".
   */
  readonly valueWithheldAssociationSum: string | null;
}

/** One monthly series row; `month: null` tags the undated bucket. */
export interface AnalysisSeriesRow {
  readonly month: string | null;
  /** The requested measure's value for this bucket. */
  readonly value: string | null;
  readonly recordCount: string;
  readonly withValue: string;
  readonly valueAwardedSum: string | null;
}

/** One query-time-bucketed distinct row; `bucket: null` tags the undated bucket. */
export interface AnalysisDistinctRow {
  readonly bucket: string | null;
  readonly value: string;
  readonly recordCount: string;
  readonly withValue: string;
  readonly valueAwardedSum: string | null;
}

export interface AnalysisBreakdownBucketRow {
  readonly kind: 'top' | 'other' | 'unknown';
  /** The dimension value; null for `other`/`unknown`. */
  readonly key: string | null;
  readonly recordCount: string;
  readonly withValue: string;
  readonly valueAwardedSum: string | null;
}

/** Buckets + the scope totals — from ONE statement, so they reconcile by construction. */
/**
 * What a breakdown is ranked and cut by: money, every record, or the counted purchases alone (direct
 * acquisitions release 1, PROC-NZ8X), the ranking to show beside withValueCount.
 */
export type BreakdownRanking = 'value' | 'count' | 'countedCount';

export interface AnalysisBreakdownRead {
  readonly buckets: readonly AnalysisBreakdownBucketRow[];
  readonly totals: AnalysisStatsRead;
  /**
   * The basis the buckets were ACTUALLY ranked and limited by. A requested
   * `value` ranking over a scope with no value-bearing rows on the read's money
   * basis would order an all-zero tie, so the repo re-ranks by record count
   * BEFORE applying top-N and reports `count` here. Never a relabeling: the
   * returned population is the count-ranked one.
   */
  readonly rankedBy: BreakdownRanking;
  /**
   * The money-build contract grain's supplier breakdowns: the naming of every ranked code, read
   * before ranking under the publication the answer is keyed by (no second lookup).
   */
  readonly names?: ReadonlyMap<string, SupplierNaming>;
  /** Set when the source cannot answer this breakdown safely: the block abstains with it. */
  readonly abstainCaveat?: string;
}

export interface ConcentrationRead {
  /** DISTINCT KNOWN suppliers in scope (zero-basis suppliers included). */
  readonly supplierCount: number;
  /** Those with a counted purchase; null on a source that does not count purchases (PROC-G0YS). */
  readonly countedSupplierCount: number | null;
  /** Known suppliers whose basis measure is strictly positive. */
  readonly positiveSupplierCount: number;
  /**
   * Exact positive-basis aggregates. Value-basis values are RON decimal
   * strings; count-basis values are record-count decimal strings.
   *
   * Returning these six scalars instead of one row per supplier keeps the
   * HTTP response bounded while leaving ratio/HHI calculation in core.
   */
  readonly measureTotal: string;
  readonly top1Measure: string;
  readonly top5Measure: string;
  /**
   * Sum of each positive supplier measure squared. Value basis is RON²;
   * count basis is records².
   */
  readonly measureSquaredSum: string;
  readonly totals: AnalysisStatsRead;
  /**
   * The basis measure held by records with an UNKNOWN (NULL) supplier — they
   * cannot enter the concentration and their weight is disclosed instead.
   */
  readonly unknownSupplierMeasure: string | null;
}

/** The orders an analysis record page can take (the pk breaks every tie). */
export const ANALYSIS_RECORDS_SORTS = ['date_desc', 'date_asc', 'value_desc', 'value_asc'] as const;
export type AnalysisRecordsSort = (typeof ANALYSIS_RECORDS_SORTS)[number];

/**
 * One counted fact row of an analysis scope — the row the stats `recordCount`
 * counts, as the pinned build holds it. `valueRon` is the grain's ANCHOR money
 * exactly as the figures sum it (accepted rows only; null when the row adds no
 * money), never a raw source value. Identifiers arrive unredacted; the core
 * usecase withholds them.
 */
export interface AnalysisRecordRow {
  readonly id: string;
  /** `date_basis` (YYYY-MM-DD); null for an undated row (all-time scopes only). */
  readonly date: string | null;
  readonly title: string | null;
  /**
   * True when the source held a title the free-text rule withholds (`title` is
   * then null): no display title may stand in for it. Absent otherwise.
   */
  readonly titleWithheld?: true;
  readonly authorityCui: string | null;
  readonly authorityName: string | null;
  readonly supplierCui: string | null;
  readonly supplierName: string | null;
  /**
   * Set by the records usecase when the supplier's code is a person's (longer than an
   * organization code): `supplierName` is then null, and only the display step may fill it, with
   * the masked name production serves for that contract. Never served. Absent otherwise.
   */
  readonly supplierPerson?: true;
  readonly valueRon: string | null;
  readonly status: string | null;
  /** Contract grain only. */
  readonly recordKind: string | null;
  /** Only on contract money rows. A call-off is an award, an agreement a ceiling. */
  readonly contractKind?: ContractKind | null;
  readonly valueKind?: ValueKind;
  readonly cpvCode: string | null;
  /**
   * Direct acquisitions on procurement_v3 only: how the supplier is served
   * under D6 — `company` (code, and its registry name when public),
   * `person_masked` (code and masked name), `code_only` (code, no name) or
   * `natural_person` (both null); null when the purchase names no supplier.
   * Absent on other sources.
   */
  readonly supplierDisplayKind?: ServedSupplierKind | 'natural_person' | null;
  /**
   * Direct acquisitions on procurement_v3 only: the CPV label as written,
   * shown in the title's place while free text is withheld (`title` is null).
   */
  readonly cpvLabel?: string | null;
  /**
   * Contract grain from the money build only (PROC-KB0Z): false when the published contract-award
   * views no longer hold this build record (its title, buyer and supplier are then null; its date,
   * value, status, kind and CPV are the build's). Absent on other grains.
   */
  readonly detailsAvailable?: boolean;
}

/** A record page and the exact size of its population (the stats `recordCount`). */
export interface AnalysisRecordsRead {
  readonly total: string;
  readonly rows: readonly AnalysisRecordRow[];
}

/**
 * A procedure's place in the ACTIVE published generation (P36). `isCanonical`
 * false marks a source observation counted through its group's canonical
 * member: `dupGroupId` is that member's procedure id (a canonical head carries
 * its own id; an ungrouped procedure null).
 */
export interface ProcedureCanonicality {
  readonly isCanonical: boolean;
  readonly dupGroupId: string | null;
}

/**
 * The public registry names of direct-acquisition supplier codes (PROC-B51G): a code is
 * present only when its supplier name is public (`party_public_names.supplier_name_public`).
 * Read per answer and never cached: names move without any publication key moving. Answered
 * only while publication `buildId` (the one the buckets were read from) is still current and
 * supplier_disclosure still readable, in one snapshot; otherwise a retryable ServiceUnavailable,
 * so a name never outlives the D6 state its bucket was decided under.
 */
export interface DaSupplierNamesPort {
  namesOf(
    buildId: string,
    codes: readonly string[]
  ): Promise<Result<ReadonlyMap<string, SupplierNaming>, ApiError>>;
}

/**
 * The names view's clearance of supplier codes for the money-build contract grain (PROC-KB0Z):
 * the naming of each code from `supplier_names_public` only (`code_shown` decides), read in the DA
 * publication `buildId` with supplier_disclosure readable; null when the view is not readable
 * (never a registry fallback). Retryable ServiceUnavailable when the publication moved.
 */
export interface CaSupplierNamesPort {
  /** Supplier filters need only the codes cleared in this publication. */
  clearedCodesOf(
    buildId: string,
    codes: readonly string[]
  ): Promise<Result<ReadonlySet<string>, ApiError>>;
  clearedNamesOf(
    buildId: string,
    codes: readonly string[]
  ): Promise<Result<ReadonlyMap<string, SupplierNaming> | null, ApiError>>;
}

/**
 * The analysis rollup reader. Every statement pins `build_id` to the generation
 * resolved by `activeGeneration()` — a mid-request cutover can never mix builds.
 */
export interface AnalysisRepo {
  /** null when no generation is active (package not yet published). */
  activeGeneration(): Promise<Result<ActiveGeneration | null, ApiError>>;
  /**
   * Per-basis coverage rows for the build (value-basis wave; the data layer's
   * `meta_value_coverage_v2`). Gates every non-awarded money basis and the new
   * populations' time/geo verdicts; cached per build (immutable).
   */
  basisCoverage(buildId: string): Promise<Result<readonly BasisCoverageRow[], ApiError>>;
  statsFor(
    route: AnalysisRoute,
    scope: AnalysisScope,
    generation: ActiveGeneration
  ): Promise<Result<AnalysisStatsRead, ApiError>>;
  seriesFor(
    route: AnalysisRoute,
    scope: AnalysisScope,
    generation: ActiveGeneration,
    measure: MeasureId
  ): Promise<Result<readonly AnalysisSeriesRow[], ApiError>>;
  /**
   * Per-bucket COUNT(DISTINCT key) — the repo buckets; core never re-buckets distincts.
   * `counted`: only keys with a counted purchase, on direct acquisitions release 1 (PROC-G0YS).
   */
  distinctSeriesFor(
    route: AnalysisRoute,
    scope: AnalysisScope,
    generation: ActiveGeneration,
    key: 'supplier' | 'authority',
    bucket: SeriesBucket,
    counted: boolean
  ): Promise<Result<readonly AnalysisDistinctRow[], ApiError>>;
  breakdownFor(
    route: AnalysisRoute,
    scope: AnalysisScope,
    generation: ActiveGeneration,
    dimension: string,
    topN: number,
    rankBy: BreakdownRanking
  ): Promise<Result<AnalysisBreakdownRead, ApiError>>;
  concentrationFor(
    route: AnalysisRoute,
    scope: AnalysisScope,
    generation: ActiveGeneration,
    basis: 'value' | 'count'
  ): Promise<Result<ConcentrationRead, ApiError>>;
  /**
   * A page of the rows `statsFor` counts — the SAME compiled scope and dated
   * predicate on the SAME build table — and their exact total.
   */
  recordsFor(
    route: AnalysisRoute,
    scope: AnalysisScope,
    generation: ActiveGeneration,
    page: { readonly sort: AnalysisRecordsSort; readonly offset: number; readonly limit: number }
  ): Promise<Result<AnalysisRecordsRead, ApiError>>;
  /**
   * The ACTIVE build whose procedure table answers procedure canonicality, or
   * null when nothing is published. Resolve it ONCE per request and pass it to
   * both reads below, so one response never mixes builds across an activation.
   */
  /**
   * Optional (the money-build contract grain, PROC-KB0Z): whether a supplier scope reads nothing
   * from the grain's source (its code is not public now, or has no public id in the build). Its
   * answers then abstain instead of serving zeros.
   */
  supplierScopeWithheld?(
    route: AnalysisRoute,
    scope: AnalysisScope,
    generation: ActiveGeneration
  ): Promise<Result<boolean, ApiError>>;
  procedureCanonicalityBuild(): Promise<Result<string | null, ApiError>>;
  /**
   * Procedure canonicality as build `buildId` publishes it, read from that
   * build's own procedure table (never the unversioned facts a prepared,
   * not-yet-active generation rewrites). Only public procedures answer: an id
   * absent from the map is not a public procedure of that build. A group whose
   * canonical procedure is not public reports no `dupGroupId`.
   */
  procedureCanonicality(
    buildId: string,
    procedureIds: readonly string[]
  ): Promise<Result<ReadonlyMap<string, ProcedureCanonicality>, ApiError>>;
  /**
   * The other public members of a procedure's group in build `buildId`, read
   * with the procedure itself in one statement on one table (capped). null when
   * the procedure is not a public procedure of that build; [] when ungrouped.
   */
  procedureDuplicates(
    buildId: string,
    procedureId: string
  ): Promise<Result<readonly DuplicateRef[] | null, ApiError>>;
}
