/**
 * Procurement module — constants (plan §0, §2, §3a). Closed enums (verified live
 * 2026-06-17), the grain set, source-system tokens, and the kernel-registered
 * flow/doc types. NO partition-literal maps (procurement enums are stored as the
 * clean tokens themselves — unlike budget, whose columns store Romanian labels).
 */

export const PROCUREMENT_SOURCE = 'procurement' as const;

/**
 * `source_grain` = the kernel `flow_type` (NOT a SEAP/elicitatie distinction).
 * The generation quality verdicts are keyed by this; every analysis
 * answer is scoped to ONE grain and the two are never summed (§14.6).
 */
export const PROCUREMENT_GRAINS = ['direct_acquisition', 'procurement_contract'] as const;
export type ProcurementGrain = (typeof PROCUREMENT_GRAINS)[number];

/** Flow types this module registers into the kernel `FLOW_TYPES` enum (§4.4). */
export const PROCUREMENT_FLOW_TYPES = ['procurement_contract', 'direct_acquisition'] as const;

/** Doc types this module owns in `search.documents` (§9). */
export const PROCUREMENT_DOC_TYPES = [
  'procurement_procedure',
  'procurement_contract',
  'procurement_direct_acquisition',
] as const;

// ── status enums (verified live: every observed value is covered) ──────────────

export const PROCEDURE_STATUSES = [
  'published',
  'in_evaluation',
  'awarded',
  'cancelled',
  'suspended',
  'unknown',
] as const;
export type ProcedureStatus = (typeof PROCEDURE_STATUSES)[number];

export const CONTRACT_STATUSES = [
  'awarded',
  'in_progress',
  'closed',
  'cancelled',
  'unknown',
] as const;
export type ContractStatus = (typeof CONTRACT_STATUSES)[number];

export const DA_STATUSES = ['offered', 'awarded', 'finalized', 'cancelled', 'unknown'] as const;
export type DaStatus = (typeof DA_STATUSES)[number];

// ── source-system tokens (verified live) ───────────────────────────────────────

export const DA_SOURCE_SYSTEMS = ['elicitatie_da', 'seap_da', 'seap_dan'] as const;
export type DaSourceSystem = (typeof DA_SOURCE_SYSTEMS)[number];

// ── value-model resolution states (scrapper VALUE_RULES_VERSION 4) ────────────
// The closed per-row outcome set of the data layer's resolution engine.
// ACCEPTED states are the ONLY ones whose money enters served aggregates;
// `cross_source_exact` / `official_document_recovered` are reserved (not yet
// minted by the v4 engine) but part of the frozen contract.
export const ACCEPTED_VALUE_STATES = [
  'official_exact',
  'official_ron_equivalent',
  'cross_source_exact',
  'official_document_recovered',
] as const;
export const VALUE_STATES = [
  ...ACCEPTED_VALUE_STATES,
  'source_missing',
  'invalid_source_value',
  'foreign_currency_only',
  'ambiguous_grain',
  'conflicting_sources',
  'not_applicable',
] as const;
export type ValueState = (typeof VALUE_STATES)[number];
export const ACCEPTED_VALUE_STATE_SET: ReadonlySet<string> = new Set(ACCEPTED_VALUE_STATES);

export const VALUE_COMPARABLE_BASES = ['official', 'derived_bnr'] as const;

/**
 * Contract record kinds (serving convention 2026-07-23, scrapper
 * docs/procurement/PROCUREMENT_TYPES_AND_VALUES_EXPLAINED.md §5–§6): a
 * contract row is either a purchase record or a framework umbrella. Stamped
 * by value-rules v5 from the framework observation marker — orthogonal to
 * value_state (ambiguous_grain is NOT a framework marker). A NULL column
 * (pre-v5 data) reads as 'contract_award'.
 */
export const RECORD_KINDS = ['contract_award', 'framework_agreement'] as const;
export type RecordKind = (typeof RECORD_KINDS)[number];

/**
 * Framework role — the member-edge role of the framework spine, stamped per
 * contract row from the source-native markers (e-licitatie contractType, SEAP
 * framework observation).
 *
 * This is NOT a second record_kind. record_kind is minted from a SEAP-only
 * field, so it labels zero e-licitatie rows: 467,343 canonical e-licitatie
 * rows carrying 589.59 bn RON were served as ordinary awards even when they
 * are framework ceilings (an umbrella's maximum, never spent as such) or
 * call-offs (the purchases UNDER an umbrella, which are real but whose parent
 * ceiling must not be added to them). Counting ceilings as awards inflated
 * the 2016-2025 window by +20.8%.
 *
 * Serving therefore defaults the contract grain to PURCHASES ONLY. NULL means
 * the data layer has not stamped the row yet and is treated as a purchase —
 * absence of evidence, and the pre-stamp corpus is overwhelmingly standalone.
 */
export const FRAMEWORK_ROLES = ['standalone', 'framework_ceiling', 'call_off'] as const;
export type FrameworkRole = (typeof FRAMEWORK_ROLES)[number];

/**
 * Accepted `frameworkRole` scope values: the three roles, plus `all` — the
 * explicit opt-out of the purchases-only default. `all` is the ONLY way to
 * see ceiling money in an award total, and it is never the default.
 */
export const FRAMEWORK_ROLE_FILTERS = [...FRAMEWORK_ROLES, 'all'] as const;
export type FrameworkRoleFilter = (typeof FRAMEWORK_ROLE_FILTERS)[number];

/**
 * What the ACTIVE analysis generation can answer. Resolved at request time
 * from the live build (the ClickHouse fact table is probed once per build
 * id), never from a compile-time constant: build 8 lacks `framework_role`,
 * so contract analytics stay on the legacy unfiltered population — and the
 * moment a build that publishes the column goes active, the purchases-only
 * framework-role contract applies with no server change (review M/M06).
 */
export interface GenerationCapabilities {
  /** The contract fact table carries `framework_role`. */
  readonly frameworkRole: boolean;
  /**
   * Supplier registered-office geography may be served: the organization
   * registry classified every servable identifier as public at the last check
   * (kept ten minutes), so — with coverage proven for the published build
   * (build 13 only; see `shell/repo/supplier-geography-policy.ts`) — the
   * build's identifier guard selects public organizations. False (or an
   * unavailable check) withholds every supplier place filter and dimension.
   */
  readonly supplierGeography: boolean;
  /**
   * Direct acquisitions are answered from procurement_v3 (release 1, flag
   * PROCUREMENT_DA_V3_ENABLED): routing refuses at that grain what the source
   * cannot answer honestly (title search, supplier geography, status).
   * Absent means false.
   */
  readonly directAcquisitionV3?: boolean;
  /**
   * The v3 DA source is routed but its publication could not be read: the DA
   * grain abstains BEFORE any read, so it never takes down healthy grains of a
   * mixed-grain request.
   */
  readonly directAcquisitionV3Unavailable?: boolean;
  /**
   * Site-wide D6 is enforced while the DA grain is served from the LEGACY
   * ClickHouse facts (v3 off or rolled back). Those facts cannot apply the
   * supplier rule before grouping, so routing refuses at the DA grain what
   * could reveal a withheld supplier or withheld text: title search, supplier
   * geography and supplier-keyed analytics (supplier breakdowns, supplier
   * concentration, distinct suppliers). Records and supplier scopes are
   * filtered on read instead.
   */
  readonly daSupplierPrivacy?: boolean;
  /**
   * The contract grain is answered from the money build (PROC-KB0Z, flag
   * PROCUREMENT_CA_ANALYSIS_ENABLED): stats and series only for now; routing refuses the scope
   * fields it cannot apply and the usecases abstain on the other shapes. Absent means false.
   */
  readonly contractMoneyV3?: boolean;
  /**
   * The money-build contract source is routed but its build could not be read: the contract
   * grain abstains BEFORE any read.
   */
  readonly contractMoneyV3Unavailable?: boolean;
  /**
   * The ClickHouse generation could not be read while the v3 DA grain answers:
   * every other grain abstains BEFORE any read instead of failing the request.
   */
  readonly analysisBaseUnavailable?: boolean;
  /**
   * Set with `analysisBaseUnavailable` when the ClickHouse generation read was
   * refused as busy: a request for any other grain answers a retryable
   * ServiceUnavailable with this delay instead of abstaining.
   */
  readonly analysisBaseBusyRetryAfterSeconds?: number;
}

/** The capabilities a generation is assumed to have when nothing was probed (fail closed). */
export const NO_GENERATION_CAPABILITIES: GenerationCapabilities = {
  frameworkRole: false,
  supplierGeography: false,
};
export type ValueComparableBasis = (typeof VALUE_COMPARABLE_BASES)[number];

export const PROCEDURE_SOURCE_SYSTEMS = ['elicitatie', 'seap_notice'] as const;
export const CONTRACT_SOURCE_SYSTEMS = ['elicitatie_ca_award', 'seap_contracts'] as const;

// ── offset search (the client contract, graphql-api-spec.md §Pagination) ───────

/** `page * pageSize` may not exceed this — a deep OFFSET is a scan, not a seek. */
export const SEARCH_WINDOW_MAX = 10_000;
/**
 * The exact-count cap. We count `select 1 … limit CAP+1` in a subquery: ≤ CAP →
 * an exact `total`; CAP+1 → `total: null` + `totalEstimated: true` ("10000+").
 */
export const SEARCH_COUNT_CAP = 10_000;
export const PAGE_SIZE_MAX = 100;
export const PAGE_SIZE_DEFAULT = 20;

/** Free-text `q` bounds. Below the minimum an ILIKE `%x%` degenerates to a scan. */
export const Q_MIN_LENGTH = 3;
export const Q_MAX_LENGTH = 100;

/**
 * How the search engine interprets a multi-word `q`. Measured on the 1,555,900-doc
 * contracts index with `reparatii drumuri comunale`:
 *
 *   all    → 14 hits      every word must appear (the default)
 *   any    → 90,872 hits  any word, plus `fuzziness: AUTO` typo tolerance
 *   phrase → 1 hit        the words adjacent, in order
 *
 * `any` is what shipped first and it is unusable as a default: `servicii de paza`
 * returned 1,072,674 of 1.55M contracts (69% of the index) because one common word
 * carries the whole match. It survives as the deliberate "broaden this" control.
 *
 * Engine-only: the SQL path has one `ILIKE '%q%'` and cannot honour a mode.
 */
export const Q_MODES = ['all', 'any', 'phrase'] as const;
export type QMode = (typeof Q_MODES)[number];
export const DEFAULT_Q_MODE: QMode = 'all';

/**
 * The sorts the client offers. Mapped to a per-grain column in the repo, except
 * `relevance` — that is BM25 `_score`, which only the search engine computes, so
 * it is rejected on the SQL-only grain and when there is no `q` to score against.
 */
export const SEARCH_SORTS = [
  'date_desc',
  'date_asc',
  'value_desc',
  'value_asc',
  'relevance',
] as const;
export type SearchSort = (typeof SEARCH_SORTS)[number];
export const DEFAULT_SEARCH_SORT: SearchSort = 'date_desc';

/**
 * Direct acquisitions are 26M rows and `finalization_date` is NULL on 9.57M of
 * them, so `ORDER BY finalization_date DESC NULLS LAST` cannot be served by the
 * plain `das_finalization_date_idx` — the planner sorts whatever the WHERE clause
 * yields. Measured live 2026-07-09 against the 15s statement timeout:
 *   authority_cui eq         →   0.8s   ✓
 *   supplier_cui eq          →   6.4s   ✓ (a 312k-flow supplier; the worst case)
 *   bounded 366d window      →   6.5s   ✓
 *   cpv division range       →  16.6s   ✗ TIMES OUT (2.8M rows to sort)
 *   unique_code eq           →   8.0s   ✗ no index on unique_code — seq scan
 * So the OFFSET surface admits only the three qualifying dimensions below. CPV and
 * `q` still REFINE a qualifying filter; they just cannot drive one on their own.
 * (The legacy cursor surface keeps its own, looser `DA_SELECTIVE_FIELDS` rule.)
 */
export const DA_OFFSET_SELECTIVE_FIELDS = ['authorityCui', 'supplierCui'] as const;

// ── discovery dimensions (§7.6) ────────────────────────────────────────────────

export const PROCUREMENT_RESOLVE_DIMS = [
  'authority',
  'supplier',
  'cpvDivision',
  'cpv',
  'region',
  'county',
] as const;
export type ProcurementResolveDim = (typeof PROCUREMENT_RESOLVE_DIMS)[number];

// ── as-of / grain note surfaced to agents (§14.6) ──────────────────────────────

export const PROCUREMENT_GRAIN_NOTE =
  'Contract and direct-acquisition answers are reported on separate grains and never summed into one number.';

/**
 * The DA bare-date list window cap (days). A bare-date-only DA list is allowed but
 * its window must be ≤ this so the planner range-scans the finalization_date index
 * rather than walking the whole 20M-row table (§3a(1)). Env-tunable.
 */
export const DA_LIST_MAX_WINDOW_DAYS_DEFAULT = 366;

/** The MV minimum month — endpoints "across all time" still bound by this so the
 * dims index range-scans rather than seq-scanning the MV (§3a(2)). */
export const ROLLUP_MIN_MONTH = '2011-07-01' as const;

/** The grain that defaults when an aggregate request omits one (higher coverage). */
export const DEFAULT_GRAIN: ProcurementGrain = 'direct_acquisition';

// ── analysis package (design §3–§5; scraper-built rollups) ─────────────────────

/**
 * The analysis grains, in the DB vocabulary of `procurement.analysis_rollup_*`
 * (`grain` column). This is the ONE canonical TS vocabulary for the analysis
 * surface; the legacy `PROCUREMENT_GRAINS` ('procurement_contract' …) stays for
 * the flow-MV surfaces and the two never mix.
 */
export const ANALYSIS_GRAINS = [
  'procedure',
  'contract',
  'direct_acquisition',
  'framework',
  'calloff',
  'modification',
] as const;
export type AnalysisGrain = (typeof ANALYSIS_GRAINS)[number];

/**
 * The grains an IMPLICIT request (scope.grain absent) fans out over. The
 * value-basis wave populations (framework parents / call-offs / modification
 * events) are EXPLICIT-ONLY: they answer only when named — mixing a
 * framework-ceiling or call-off block into an implicit stats answer would
 * invite summing ceilings/call-offs with awards (double-counting framework
 * spend). Design v1.1: PROCUREMENT_VALUE_BASIS_SERVING_DESIGN.md.
 */
export const CORE_ANALYSIS_GRAINS = ['procedure', 'contract', 'direct_acquisition'] as const;

/** Measures the semantic policy table (core/policy.ts) declares entries for. */
export const MEASURE_IDS = [
  'recordCount',
  'withValueCount',
  'valueAwardedSum',
  'valueEstimatedSum',
  'valueCeilingSum',
  'valueModAdjustedSum',
  'valueAwardedMatchedSum',
  'avgValueAwarded',
  'distinctSuppliers',
  'distinctAuthorities',
  'distinctCountedSuppliers',
  'distinctCountedAuthorities',
] as const;
export type MeasureId = (typeof MEASURE_IDS)[number];

/**
 * The party a distinct measure counts. `counted`: only parties with a counted purchase, on direct
 * acquisitions release 1 (PROC-G0YS); otherwise a refused or an expired offer names a party too.
 */
export const DISTINCT_MEASURES: Readonly<
  Partial<Record<MeasureId, { readonly key: 'supplier' | 'authority'; readonly counted: boolean }>>
> = {
  distinctSuppliers: { key: 'supplier', counted: false },
  distinctAuthorities: { key: 'authority', counted: false },
  distinctCountedSuppliers: { key: 'supplier', counted: true },
  distinctCountedAuthorities: { key: 'authority', counted: true },
};

/**
 * Per-basis money serving floors (value-basis wave). Basis coverage comes
 * from the data layer's `meta_value_coverage_v2` rows; measured at freeze:
 * ceiling 0.927 (disclosed), mod_adjusted 0.9865 (allow), calloff_value
 * 0.9987 (allow), estimated procedures 0.9273 (disclosed) / DA 0.5859
 * (abstains) / contracts 0.1953 (abstains — v1 decision, parent-grain
 * replication). Mirrors the awarded spend gate's 0.95 strict / 0.75
 * disclosed philosophy.
 */
export const BASIS_ALLOW_FLOOR = 0.95;
export const BASIS_DISCLOSED_FLOOR = 0.75;

/** Breakdown dimensions ClickHouse facts can GROUP BY (design §6.2). */
export const BREAKDOWN_DIMENSIONS = [
  'authority',
  'supplier',
  'cpvDivision',
  'cpvGroup',
  'cpvClass',
  'cpvCategory',
  'cpvCode',
  'status',
  'procedureType',
  'recordKind',
  'frameworkRole',
  'buyerRegion',
  'buyerCounty',
  'buyerSiruta',
  'supplierRegion',
  'supplierCounty',
  'supplierSiruta',
] as const;
export type BreakdownDimension = (typeof BREAKDOWN_DIMENSIONS)[number];

/**
 * SIRUTA breakdown topN ceiling: full-country UAT painting needs every UAT
 * bucket (3,186 UATs / 2021 SIRUTA); every other dimension keeps the regular
 * topN cap (analysis-usecases.ts TOPN_MAX).
 */
export const TOPN_SIRUTA_MAX = 3300;

/** Series buckets. Storage is monthly; quarter/year are derived (additive laws only). */
export const SERIES_BUCKETS = ['month', 'quarter', 'year'] as const;
export type SeriesBucket = (typeof SERIES_BUCKETS)[number];

/**
 * Count/time answers degrade with disclosure down to this coverage floor and
 * abstain below it (design §5.4; provisional per §9.6). The scraper computes the
 * gate classes against it; `core/gate-v2.ts` interprets them.
 */
export const COUNT_TIME_DEGRADE_FLOOR = 0.5;

/**
 * Site-wide D6: the one breakdown key for every withheld (natural-person)
 * direct-acquisition supplier, on every source. Never a fiscal code.
 */
export const DA_NATURAL_PERSON_BUCKET = 'natural_person';
