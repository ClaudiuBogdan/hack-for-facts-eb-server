/**
 * Shared Kernel — Domain types & scalars (foundation §4, §14.1).
 *
 * Scalar representation contract (§14.1) — resolves the bigint/precision trap:
 *   org_id   bigint        -> string   (GraphQL BigInt)   never JS number
 *   cui      text          -> string   (GraphQL CUI)      cross-source link key
 *   siruta   text/integer  -> string   (GraphQL SIRUTA)   canonicalized to text
 *   money    numeric(18,2) -> string   (GraphQL Money)    nullable; never float
 *   date     date          -> string   (GraphQL Date)     'YYYY-MM-DD'
 *   ts       timestamptz   -> string   (GraphQL DateTime) ISO 8601
 *
 * The cross-source link & DataLoader key is **CUI**, not org_id.
 */

// ─────────────────────────────────────────────────────────────────────────────
// Scalar aliases (intent-documenting; all are `string` at runtime)
// ─────────────────────────────────────────────────────────────────────────────

/** A normalized Romanian fiscal code (digits only, RO stripped). */
export type Cui = string;
/** A SIRUTA territorial code, canonicalized to text. */
export type Siruta = string;
/** A bigint id rendered as a decimal string (no precision loss). */
export type BigIntString = string;
/** A `numeric(18,2)` money amount as a string. Nullable where the column is. */
export type Money = string;
/** An ISO date 'YYYY-MM-DD'. */
export type IsoDate = string;
/** An ISO 8601 datetime with timezone. */
export type IsoDateTime = string;

// ─────────────────────────────────────────────────────────────────────────────
// CUI normalization (mirrors SQL core.normalize_cui())
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Normalize a Romanian CUI/CIF: uppercase, strip a leading `RO`, keep digits.
 * Returns null when nothing usable remains OR the result is longer than 13 digits
 * — the DB CHECK is `^[0-9]{1,13}$`, so a 14+-digit "CUI" is malformed, never a
 * real fiscal code. Enforcing the cap here validates UNIFORMLY across every CUI
 * entry point (entity, company, filters, …) so the two surfaces can't disagree on
 * whether an input is acceptable (audit M12).
 */
/** A Romanian company code (CUI) has at most 10 digits, the check digit included. */
const PADDED_CUI = /^\d{1,10}$/u;

/**
 * The data platform's fiscal-code form (procurement_v3, supplier_privacy): a
 * normalized code without leading zeros. Legacy rows and clients may keep
 * them; codes are compared in this form (procurement-prod measured, 18 Nov).
 *
 * Zeros are dropped only while the code is still a CUI's length: '0014399840'
 * compares as '14399840', but a longer padded string such as '0000014399840'
 * is no company code and is kept as written, so it matches no platform code.
 */
export const withoutLeadingZeros = (code: string): string =>
  PADDED_CUI.test(code) ? code.replace(/^0+(?=\d)/u, '') : code;

/**
 * Fiscal codes held in the platform's form, whose membership test accepts a
 * padded company code (see withoutLeadingZeros). Every set of public supplier
 * codes, including one narrowed by a later check, is one of these, so each
 * decision compares codes the same way.
 */
export class FiscalCodeSet extends Set<string> implements PublicSupplierCodes {
  /**
   * The supplier_privacy publication the set was read from (ISO UTC); null when
   * none was readable (everyone withheld); undefined when not a published set.
   */
  readonly asOf: string | null | undefined;

  constructor(codes?: Iterable<string>, asOf?: string | null) {
    super(codes);
    this.asOf = asOf;
  }

  override has(code: string): boolean {
    return super.has(withoutLeadingZeros(code));
  }
}

/**
 * The public supplier codes and the publication they were read from: an answer
 * scrubbed with this set is served under `disclosureKeyOf(set)`.
 */
export interface PublicSupplierCodes extends ReadonlySet<string> {
  readonly asOf?: string | null | undefined;
}

/**
 * The D6 key an answer was served under: the publication's timestamp, or
 * `unavailable` (no publication readable: everyone withheld; never cache).
 */
export const disclosureKeyOf = (codes: PublicSupplierCodes): string =>
  typeof codes.asOf === 'string' ? codes.asOf : 'unavailable';

export const normalizeCui = (raw: string): Cui | null => {
  const result = raw
    .toUpperCase()
    .trim()
    .replace(/^RO/u, '')
    .replace(/[^0-9]/gu, '');
  return result.length > 0 && result.length <= 13 ? result : null;
};

// A full identifier may be formatted. Digits inside an organization name are not a CUI.
const CUI_LITERAL =
  /^(?:(?:CUI|CIF|C\.U\.I\.?|C\.I\.F\.?)\s*:?\s*)?(?:RO[\s.-]*)?[0-9]+(?:[\p{Zs}\t.-]+[0-9]+)*$/iu;
export const parseCuiLiteral = (raw: unknown): Cui | null => {
  if (typeof raw === 'number')
    return Number.isSafeInteger(raw) && raw >= 0 ? normalizeCui(String(raw)) : null;
  if (typeof raw !== 'string' || !CUI_LITERAL.test(raw.trim())) return null;
  return normalizeCui(raw);
};

/**
 * Served organization identifiers are at most 10 digits. Longer ones are
 * CNP-shaped natural-person identifiers (personal data — P0 containment,
 * 2026-07-22).
 *
 * MEASURED on prod 2026-07-25, not assumed: all 117,688 such identifiers carry a
 * natural-person legal form in `companies_v2.registrations` — PF 116,628, AF 823,
 * PFA 233, II 3, IF 1 — and zero are SRL/SA. Their `core.organizations.kind` is
 * nevertheless `'company'`, because they arrive through the ONRC *company*
 * registry; that label is descriptive, not evidence of legal personality
 * (CORE_ENTITIES.md §5, B015(a)). Do not weaken this rule on the basis of `kind`.
 *
 * This lives in the KERNEL, not in the companies module, because the identity
 * spine is the thing that must be contained: `core.organizations` carries
 * `privacy_class='public'` on all 4,022,143 rows including 117,688 >10-digit
 * identifiers, so `privacy_class` provides no containment on its own. Before
 * this predicate moved here, `companies` refused such an identifier while
 * `referenceOrganization` and `entity` happily returned its name, kind and ONRC
 * identifiers — the same policy decided in two places, one of which said no.
 *
 * Callers pass a NORMALIZED cui (`normalizeCui`); the raw form may carry an `RO`
 * prefix or separators that make a length test meaningless.
 */
export const MAX_SERVED_CUI_DIGITS = 10;

export const isWithheldOrganizationIdentifier = (cui: string): boolean =>
  cui.length > MAX_SERVED_CUI_DIGITS;

// ─────────────────────────────────────────────────────────────────────────────
// Flow & document type registries (§4.3, §4.5) — kept in sync with prod
// ─────────────────────────────────────────────────────────────────────────────

/**
 * `flows.money_flows.flow_type` values. The first group is live (verified against
 * prod); `budget_execution` is DECLARED by the budget module but not yet projected
 * into `flows.money_flows` (the budget contributor is capability-gated empty for
 * flows — plan 02 §4.1/§13.1).
 */
export const FLOW_TYPES = [
  'direct_acquisition',
  'procurement_contract',
  'pnrr_payment',
  'pnrr_commitment',
  'pnrr_subcontract',
  'budget_execution',
] as const;
export type FlowType = (typeof FLOW_TYPES)[number];

/**
 * Kinds of flow that no read of the flows repository returns, in no amount and no count: the source
 * gives the value of the whole contract and does not say how it divides among the parties, so the
 * value of one party is not known.
 */
export const UNALLOCATED_FLOW_TYPES: readonly FlowType[] = ['pnrr_subcontract'];

/** `search.documents.doc_type` values (live + planned, foundation §4.5/§15.1). */
export const DOC_TYPES = [
  'legal_act',
  'portal_section',
  'mo_act',
  'mo_section',
  'mo_section_metadata',
  'procurement_procedure',
  'procurement_contract',
  'procurement_direct_acquisition',
  'pnrr_entity',
  'pnrr_announcement',
  'pnrr_acquisition',
  'pnrr_contractor',
  'pnrr_measure',
  'parliament_bill_dossier',
  'parliament_bill_law_link',
  'parliament_control_item',
  'parliament_speech_segment',
  'judicial_case',
  'primarii_transparency_entity',
  // DECLARED by the budget module; not yet written to search.documents (gated).
  'budget_entity',
  'budget_report',
] as const;
export type DocType = (typeof DOC_TYPES)[number];

// ─────────────────────────────────────────────────────────────────────────────
// Kernel domain value objects (grounded in the live core/flows/search schema)
// ─────────────────────────────────────────────────────────────────────────────

/** `core.organizations` — the CUI-keyed identity hub (§4.1). */
export interface Organization {
  readonly orgId: BigIntString;
  readonly cui: Cui | null;
  readonly registrationNumber: string | null;
  readonly kind: string; // 'public_entity' | 'company' | 'ngo' | ...
  readonly name: string;
  readonly normalizedName: string | null;
  readonly countyName: string | null;
  readonly localityName: string | null;
  readonly sirutaCode: Siruta | null;
  readonly firstSeenSource: string;
  readonly attrs: Record<string, unknown>;
}

/** `core.organization_identifiers`. */
export interface OrgIdentifier {
  readonly scheme: string;
  readonly value: string;
  readonly source: string;
}

/** A name-search match (Meili-primary, pg fallback) — §15.7. */
export interface OrgNameMatch {
  readonly orgId: BigIntString;
  readonly cui: Cui | null;
  readonly name: string;
  readonly normalizedName: string | null;
  readonly countyName: string | null;
  readonly kind: string;
  readonly score?: number;
}

/** `core.territories` — canonical geographic nodes with optional source identifiers. */
export interface Territory {
  readonly id: number;
  readonly level: string | null;
  readonly kind: string | null;
  readonly territoryKey: string | null;
  readonly parentId: number | null;
  readonly nutsCode: string | null;
  readonly territorialSirutaCode: Siruta | null;
  readonly sirutaCode: Siruta | null;
  readonly countySirutaCode: Siruta | null;
  readonly uatCode: string | null;
  readonly name: string;
  readonly countyCode: string | null;
  readonly countyName: string | null;
  readonly region: string | null;
  readonly population: number | null;
}

export interface CountyRef {
  readonly countyCode: string;
  readonly countyName: string;
}

/** `core.classification_codes`. */
export interface ClassificationCode {
  readonly system: string;
  readonly code: string;
  readonly label: string | null;
  readonly parentCode: string | null;
}

/** A single `flows.money_flows` row (cross-source money graph, §4.3). */
export interface MoneyFlow {
  readonly flowId: BigIntString;
  readonly flowType: string;
  readonly sourceId: string | null;
  readonly sourceRef: string | null;
  readonly payerCui: Cui | null;
  readonly payerName: string | null;
  readonly payerOrgId: BigIntString | null;
  readonly payeeCui: Cui | null;
  readonly payeeName: string | null;
  readonly payeeOrgId: BigIntString | null;
  readonly amountRon: Money | null;
  readonly amountEur: Money | null;
  readonly currency: string | null;
  readonly flowDate: IsoDate | null;
  readonly flowYear: number | null;
  readonly title: string | null;
  readonly classificationSystem: string | null;
  readonly classificationCode: string | null;
  readonly countyName: string | null;
}

export type FlowDirection = 'in' | 'out';

export interface FlowTypeBreakdown {
  readonly flowType: string;
  readonly count: number;
  readonly knownAmountCount: number;
  readonly totalAmountRon: Money;
}

/**
 * What a payment count represents in this year of a company profile. The
 * projection identifies how the flows were formed, never a shared ledger release.
 */
export interface PnrrPaymentEvidence {
  readonly countBasis: 'nonzero_payment_references' | 'nonzero_grouped_lines' | 'mixed' | 'unknown';
  readonly flowRows: number;
}

/** Per-(year, flow_type) flow breakdown. `year` is null only when the source row has no flow_year. */
export interface FlowYearBreakdown {
  readonly pnrrPayment?: PnrrPaymentEvidence;
  readonly year: number | null;
  readonly flowType: string;
  readonly count: number;
  /** Rows with a RON amount; with none, `totalAmountRon` is `'0'` and no zero. */
  readonly knownAmountCount: number;
  readonly totalAmountRon: Money;
}

/** Aggregated flow summary by CUI + direction (§4.3). */
export interface FlowSummary {
  readonly direction: FlowDirection;
  readonly count: number;
  /** Rows with a RON amount. The other rows have none. */
  readonly knownAmountCount: number;
  /** Null for flows of more than one kind (`flowType`): their sums are never added (`oneKindTotal`). */
  readonly totalAmountRon: Money | null;
  readonly minYear: number | null;
  readonly maxYear: number | null;
  readonly byFlowType: readonly FlowTypeBreakdown[];
  /** Per-(year, flow_type) breakdown (flow_year + flow_type both exist on money_flows). */
  readonly byYear: readonly FlowYearBreakdown[];
}

/** A counterparty rollup (top payers/payees): one per party and kind of money. */
export interface Counterparty {
  readonly cui: Cui;
  readonly name: string | null;
  readonly flowType: string;
  readonly totalAmountRon: Money;
  readonly flowCount: number;
}

/**
 * A payee's incoming money, read on one pool connection (Company.publicMoney): the summary
 * with its per-(year, flow_type) breakdown, and the top (payer, flow_type) pairs by sum.
 */
export interface IncomingMoney {
  readonly summary: FlowSummary;
  readonly topPayers: readonly Counterparty[];
  /** The day of the newest direct purchase it could hold; null while the release counts none at all. */
  readonly directPurchasesThrough: IsoDate | null;
  /**
   * The publisher's own day of the project list the PNRR commitments in `summary` were taken from.
   * Only when asked for (`commitmentsDay`). Null without commitments, for commitments of another
   * source, and while the day is not known.
   */
  readonly commitmentsAsOf?: IsoDate | null;
}

/** One year of a party's direct purchases, by their finalization day; null for those without one. */
export interface DirectPurchaseYear {
  readonly year: number | null;
  /** The purchases the release counts: accepted, with a confirmed value. */
  readonly count: number;
  /** Their sum. */
  readonly totalAmountRon: Money;
}

/** A party's direct purchases by year, and how far the release they were read from goes. */
export interface DirectPurchases {
  readonly through: IsoDate;
  readonly years: readonly DirectPurchaseYear[];
}

/** One buyer of a supplier, by the sum of its counted purchases. */
export interface DirectPurchaseBuyer {
  readonly cui: Cui;
  readonly totalAmountRon: Money;
  readonly count: number;
}

export interface FlowAggregateGroup {
  readonly key: string;
  readonly count: number;
  readonly totalAmountRon: Money;
}

export interface NetworkNode {
  readonly cui: Cui;
  readonly name: string;
  readonly totalIn: Money;
  readonly totalOut: Money;
}

export interface NetworkEdge {
  readonly payerCui: Cui;
  readonly payeeCui: Cui;
  readonly totalAmount: Money;
  readonly flowCount: number;
}

export interface CounterpartyNetwork {
  readonly rootCui: Cui;
  readonly depth: number;
  readonly nodes: readonly NetworkNode[];
  readonly edges: readonly NetworkEdge[];
}

/** A `search.documents` projection (§4.5). */
export interface Document {
  readonly docId: string;
  readonly docType: string;
  readonly title: string;
  readonly body: string | null;
  readonly cuis: readonly Cui[];
  readonly docDate: IsoDate | null;
  readonly amountRon: Money | null;
  readonly countyName: string | null;
  readonly url: string | null;
  readonly attrs: Record<string, unknown>;
}

/**
 * A hybrid-search hit (Meili / OpenSearch / pg fallback).
 *
 * The core fields (`id/docType/title/snippet/score/source/attrs`) are the stable
 * v1 contract. The remaining fields are OPTIONAL projections of the `entities`
 * Meili document (see the scrapper's ENTITIES_INDEX_CONTRACT.md) — present when
 * the hit comes from the entity index, absent for other engines/indexes. Keeping
 * them optional means existing producers/consumers are unaffected.
 */
export interface SearchHit {
  readonly id: string;
  readonly docType: string;
  readonly title: string;
  readonly snippet: string | null;
  readonly score: number | null;
  readonly source: 'meili' | 'opensearch' | 'postgres';
  readonly attrs: Record<string, unknown>;
  /** Stable source id `"<type>:<key>"` — the Postgres hydration join key. */
  readonly docId?: string;
  /** The id key (substring after the first `:`) — for native deep-links. */
  readonly docKey?: string;
  /** Secondary display line (the entity doc's `subtitle`; also mapped to `snippet`). */
  readonly subtitle?: string;
  /** County (facet/display). */
  readonly countyName?: string;
  /** External/source URL — interim deep-link for types without a native page. */
  readonly url?: string;
  /** Precomputed importance (sort signal). */
  readonly rankBoost?: number;
  /** Associated CUI identifiers (exact-match filter). */
  readonly cuis?: readonly string[];
  /** Present on the registry-based NGO search population. */
  readonly ngoRegistryNumber?: string;
  readonly ngoRegistryStatus?: string;
  readonly ngoIdentityMethod?: string;
  readonly ngoSourceSnapshotId?: string;
  /** Every searchable identifier: CUIs, ONRC numbers, citations, PLx numbers. */
  readonly identifiers?: readonly string[];
  /** Every role this identity plays (organization + pnrr_entity + …). */
  readonly roles?: readonly string[];
  /**
   * Generic identity activity (OR over the identity's sources); false for
   * repealed acts. Null: unknown (an applicable company contribution whose
   * activity is unknown, or one that could not be served), never inactive.
   */
  readonly isActive?: boolean | null;
  readonly isUat?: boolean | null;
  readonly entityTags?: readonly string[];
  /** Year (facet/sort). */
  readonly year?: number;
  /** Company values from the witnessed index generation, or null when withheld or absent. */
  readonly company?: SearchHitCompany | null;
}

/** The company contribution of a search hit (scrapper `palette-company-v1` fields). */
export interface SearchHitCompany {
  /** `in_edition` when the indexed edition has a qualified profile, else `not_in_edition`. */
  readonly registryState: 'in_edition' | 'not_in_edition';
  readonly name: string;
  readonly nameSource: 'onrc_edition' | 'core_organization';
  readonly legalForm: string | null;
  readonly countyCode: string | null;
  readonly countyName: string | null;
  /**
   * True: a public original 1048 on a resolved identifier; false: none, with
   * complete status coverage; null: unknown (not in edition, complete_empty,
   * partial or unresolved).
   */
  readonly active: boolean | null;
  /** Public resolved identifier keys and EUIDs of the edition (personal-shaped values withheld). */
  readonly identifiers: readonly string[];
}

/**
 * A `current` generation matches the published registry scope. A `partial`
 * answer serves a different scope's generation, so matches and company values
 * may be stale. An `unavailable` answer serves no company values.
 */
export type SearchCompanyContribution = 'current' | 'partial' | 'unavailable';

/** The palette generation a search answer's candidates were witnessed from. */
export interface SearchGenerationRef {
  readonly generationId: string;
  readonly registryScopeKey: string;
}

/**
 * Candidate-page continuation. `candidatesReturned` counts the engine's
 * candidates for this page BEFORE hydration dropped any (visible hits can be
 * fewer, even zero). `nextOffset` is null only when the engine returned a
 * short page or the offset bound is reached.
 */
export interface SearchContinuation {
  readonly candidatesReturned: number;
  readonly nextOffset: number | null;
}

/**
 * One facet bucket from a faceted search (e.g. `doc_type` distribution → the
 * type-filter chips). `field` is included now because a second facet is coming
 * (county/year), so consumers can disambiguate buckets across fields.
 */
export interface SearchFacet {
  readonly field: string;
  readonly value: string;
  readonly count: number;
}

// ─────────────────────────────────────────────────────────────────────────────
// Entity-grade search doc types (§4.5) — mirrors the scrapper `entities` index
// ─────────────────────────────────────────────────────────────────────────────

/** The parliament's kinds of entry in that index: their text follows the parliament's text rule. */
export const PARLIAMENT_ENTITY_DOC_TYPES = ['member', 'bill', 'committee'] as const;

/**
 * The `doc_type` set of the `entities` Meili palette index — the allowlist for
 * global-search filters. KEEP IN SYNC with `PALETTE_DOC_TYPES` in the scrapper's
 * `src/search/palette-contract.ts`. Deliberately DISTINCT from the kernel's
 * `DOC_TYPES` (the full `search.documents` set) — validate entity-search filters
 * against THIS constant.
 *
 * These are IDENTITIES, one document each, not roles: a CUI that is both a
 * municipality and a PNRR beneficiary presents as `organization` and carries
 * both in `roles`. Filter on `roles` to ask "everything that is a PNRR entity"
 * (which still reports its full population); filter on `doc_type` to ask "what
 * kind of thing is this".
 *
 * Removed 2026-08-05: `procurement_contract` / `procurement_procedure` (record
 * corpora searched THROUGH, owned by the procurement list engine — an identifier
 * router handles CAN-number lookups) and `pnrr_project` (never had a single row).
 * Added: `committee`.
 */
export const SEARCH_ENTITY_DOC_TYPES = [
  'organization',
  'company',
  'public_enterprise',
  'ngo',
  'organization_unclassified',
  'pnrr_entity',
  ...PARLIAMENT_ENTITY_DOC_TYPES,
  'legal_act',
  'mo_act',
  'ins_dataset',
] as const;
export type SearchEntityDocType = (typeof SEARCH_ENTITY_DOC_TYPES)[number];

/** Catalog matrices are searchable documents, but do not play entity roles. */
export const SEARCH_ENTITY_ROLES = SEARCH_ENTITY_DOC_TYPES.filter((type) => type !== 'ins_dataset');
export type SearchEntityRole = (typeof SEARCH_ENTITY_ROLES)[number];

// ─────────────────────────────────────────────────────────────────────────────
// Cross-source aggregation shapes (§4.4 — canonical open shapes)
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Per-source presence summary for entity-360 (§4.4 / §15.2). Deliberately open:
 * common fields + a per-source `attrs` payload. Retires the old fixed boolean
 * record.
 */
export interface SourcePresence {
  readonly source: string;
  readonly present: boolean;
  readonly label?: string;
  readonly count?: number;
  readonly badges?: readonly string[];
  readonly asOf?: Record<string, string | null>;
  readonly attrs?: Record<string, unknown>;
}

/** A per-source profile slice for entity-360 fan-out (§4.4 / §15.2). */
export interface EntityProfileSlice {
  readonly source: string;
  readonly kind: string;
  readonly summary?: string;
  readonly data?: Record<string, unknown>;
}

/**
 * A name→value discovery/resolve hit (the §7.4 resolve pattern, shared across
 * modules). `kind` is the dimension resolved (e.g. 'entity' | 'county' |
 * 'cpv' | 'component'); `value` is the filter value to feed back (CUI, SIRUTA,
 * code, status); `label` is the human-readable name; `score` is an optional
 * match confidence; `hint` is optional extra context (county, year, type) the
 * UI/agent can disambiguate on. Modules reuse this un-prefixed rather than each
 * inventing a `*ResolveHit`.
 */
export interface ResolveHit {
  readonly kind: string;
  readonly value: string;
  readonly label: string;
  readonly score?: number;
  readonly hint?: string;
}

/** Health status of an auxiliary service. */
export interface ServiceStatus {
  readonly status: 'ok' | 'error' | 'disabled';
  readonly latencyMs?: number;
  readonly error?: string;
}

export interface HealthReport {
  readonly overall: 'healthy' | 'degraded';
  readonly postgres: ServiceStatus;
  readonly meilisearch: ServiceStatus;
  readonly opensearch: ServiceStatus;
  readonly synthetic: ServiceStatus;
}
