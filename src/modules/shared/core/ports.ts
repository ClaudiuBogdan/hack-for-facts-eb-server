/**
 * Shared Kernel — Port interfaces (foundation §4).
 *
 * Repositories and external clients the kernel + every source module depend on.
 * Core stays pure: ports return `Result<T, ApiError>` (neverthrow); the shell
 * adapts them to Kysely/Fastify/MCP. A source module depends on these ports and
 * never on another source module.
 */

import type { ApiError } from './errors.js';
import type { SearchPolicy } from './filters/search-policy.js';
import type { CursorPage } from './pagination.js';
import type {
  CounterpartyNetwork,
  CountyRef,
  Counterparty,
  Cui,
  DirectPurchaseBuyer,
  DirectPurchases,
  Document,
  EntityProfileSlice,
  FlowAggregateGroup,
  FlowDirection,
  FlowSummary,
  IncomingMoney,
  IsoDate,
  MoneyFlow,
  OrgIdentifier,
  OrgNameMatch,
  Organization,
  PublicSupplierCodes,
  SearchHit,
  SearchHitCompany,
  Siruta,
  SourcePresence,
  Territory,
} from './types.js';
import type { Result } from 'neverthrow';

// ─────────────────────────────────────────────────────────────────────────────
// Identity hub (§4.1, §15.3)
// ─────────────────────────────────────────────────────────────────────────────

export interface OrgResolution {
  readonly org: Organization;
  readonly confidence: number; // 0..1
}

export interface IdentityRepo {
  findByCui(cui: Cui): Promise<Result<Organization | null, ApiError>>;
  /**
   * Batch identity lookup — ONE statement, keyed by CUI.
   *
   * The only batch primitive on the spine. Callers that need N names (a
   * leaderboard, a breakdown, an MCP answer) must use this: the `organizationByCui`
   * loader previously ran `Promise.all(keys.map(findByCui))`, which is N round
   * trips wearing a DataLoader costume.
   *
   * Absent keys are simply missing from the map — a caller distinguishes "not
   * served" from "not found" by asking, not by reading a null. Withheld
   * identifiers are dropped from the inputs (P0 containment) and therefore never
   * appear as keys.
   */
  findManyByCui(cuis: readonly Cui[]): Promise<Result<ReadonlyMap<Cui, Organization>, ApiError>>;
  findByOrgId(orgId: string): Promise<Result<Organization | null, ApiError>>;
  getIdentifiers(orgId: string): Promise<Result<readonly OrgIdentifier[], ApiError>>;
  /** Meili-primary name search with a bounded pg fallback (§15.7). */
  searchByName(q: string, limit: number): Promise<Result<readonly OrgNameMatch[], ApiError>>;
  resolve(cuiOrName: string): Promise<Result<OrgResolution | null, ApiError>>;
  /** core.public_entities.cui → territory_id → core.territories.id (§15.3). */
  territoryForCui(cui: Cui): Promise<Result<Territory | null, ApiError>>;
}

// ─────────────────────────────────────────────────────────────────────────────
// Territory hub (§4.2)
// ─────────────────────────────────────────────────────────────────────────────

export interface TerritoryRepo {
  byTerritorialSiruta(code: Siruta): Promise<Result<Territory | null, ApiError>>;
  /** UAT/sector presentation within the county; excludes the county node. */
  byCounty(countyCode: string): Promise<Result<readonly Territory[], ApiError>>;
  searchUat(q: string, limit: number): Promise<Result<readonly Territory[], ApiError>>;
  listCounties(): Promise<Result<readonly CountyRef[], ApiError>>;
  listRegions(): Promise<Result<readonly string[], ApiError>>;
}

// ─────────────────────────────────────────────────────────────────────────────
// Money flows — the ONLY repo that reads flows.money_flows (§4.3, §14.6)
// ─────────────────────────────────────────────────────────────────────────────

export interface FlowListOptions {
  readonly direction: FlowDirection;
  readonly flowType?: string;
  /** Flow types left out of the page (site-wide D6 withholds direct acquisitions here). */
  readonly excludeFlowTypes?: readonly string[];
  readonly yearFrom?: number;
  readonly yearTo?: number;
  readonly limit: number;
  /**
   * The opaque cursor string from the previous page (NOT pre-decoded keys). The
   * repo decodes it and validates it against the active filter set's fhash/sort/
   * dir, rejecting filter-mismatched cursors at this boundary (§14.3).
   */
  readonly cursor?: string;
}

/** Read options shared by the flow summaries. */
export interface FlowReadOptions {
  /** Incoming money only. Skip payer ranking and names when the consumer selects totals alone. */
  readonly omitTopPayers?: boolean;
  /** Incoming money only. Read the day of the commitments' list too (`IncomingMoney.commitmentsAsOf`). */
  readonly commitmentsDay?: boolean;
  /** Flow types left out of every count, sum and breakdown (e.g. a withheld supplier's direct acquisitions). */
  readonly excludeFlowTypes?: readonly string[];
}

/**
 * Site-wide D6 (owner, 2026-11-18): which supplier fiscal codes the API may name
 * as a direct-acquisition supplier. One source for every module: the data
 * platform's `procurement_v3.supplier_disclosure` view (the public companies of
 * its `supplier_privacy` classification), rewritten in
 * the nightly publish with `da_release.data_as_of`. Fails closed: when the
 * source is absent (or this login has no right to it) the set is empty; a read that FAILED is an
 * error to repeat, on which no supplier may be named, and no code told apart (PROC-GK3G). When `enforced` is false
 * (PROCUREMENT_SUPPLIER_DISCLOSURE_ENFORCED off) callers keep their pre-release behaviour.
 */
export interface SupplierDisclosurePort {
  readonly enforced: boolean;
  /**
   * The public codes (digits only, no RO prefix). Callers check `enforced` first.
   * `fresh`: a check that authorises facts ALREADY read must see a publication at
   * least as new as that read, so it never joins a load started before the call.
   */
  publicSupplierCodes(options?: {
    readonly fresh?: boolean;
  }): Promise<Result<PublicSupplierCodes, ApiError>>;
  /**
   * The publication the current set comes from (`da_release.data_as_of`, ISO UTC),
   * or null when the source is absent (everyone withheld); a failed read is an error. Clients key
   * caches by it so a withheld name disappears within one publish. Never older than
   * a publication committed before the call (no shared load that already read).
   */
  privacyAsOf(): Promise<Result<string | null, ApiError>>;
}

/**
 * Direct purchases as the reviewed release has them, from `DIRECT_PURCHASES_FROM` on. A supplier's
 * are read only while its code is disclosed and shown; any other code is answered like one without
 * purchases.
 */
export interface DirectPurchasesPort {
  /** A supplier's (`in`) or a buyer's (`out`) purchases; null while the release counts none at all. */
  yearsOf(cui: Cui, direction: FlowDirection): Promise<Result<DirectPurchases | null, ApiError>>;
  /** A supplier's buyers, largest sum first, then in code order. */
  buyersOf(cui: Cui, limit: number): Promise<Result<readonly DirectPurchaseBuyer[], ApiError>>;
  /** The finalization day of the release's newest counted purchase; null while it counts none. */
  through(): Promise<Result<IsoDate | null, ApiError>>;
  /** Every disclosed supplier code whose purchases have a sum other than 0. */
  suppliersWithMoney(): Promise<Result<readonly Cui[], ApiError>>;
  /** The codes among `cuis` that `yearsOf` answers for as suppliers. */
  shownSuppliers(cuis: readonly Cui[]): Promise<Result<ReadonlySet<Cui>, ApiError>>;
}

export interface FlowsRepo {
  /**
   * Aggregated flow summary. `byYear` (per-(year, flow_type)) is empty unless
   * `includeYearBreakdown` is true. A PNRR payment flow counts as the payment records it
   * stands for.
   */
  getFlowSummary(
    cui: Cui,
    direction: FlowDirection,
    includeYearBreakdown?: boolean,
    options?: FlowReadOptions
  ): Promise<Result<FlowSummary, ApiError>>;
  getTopCounterparties(
    cui: Cui,
    direction: FlowDirection,
    limit: number,
    options?: FlowReadOptions
  ): Promise<Result<readonly Counterparty[], ApiError>>;
  /**
   * A payee's incoming money (Company.publicMoney), read one statement after the other
   * on ONE held pool connection: the same figures as `getFlowSummary(cui, 'in', true)`
   * and `getTopCounterparties(cui, 'in', limit)` with the same options. Two orders the
   * pair left open are fixed: payers with equal sums are taken in payer-code text order,
   * then by flow type (so which of them fill the last places is fixed), and the per-type rows come largest
   * total first. The pair ran four statements over the same flows at once, each on its
   * own pool connection, for seconds on a high-degree payee.
   */
  getIncomingMoney(
    cui: Cui,
    limit: number,
    options?: FlowReadOptions
  ): Promise<Result<IncomingMoney, ApiError>>;
  listFlows(cui: Cui, options: FlowListOptions): Promise<Result<CursorPage<MoneyFlow>, ApiError>>;
  /** Not served today. An edge adds every flow type: split it by type before serving it (§14.6). */
  getCounterpartyNetwork(
    rootCui: Cui,
    depth: number,
    nodeLimit: number,
    options?: FlowReadOptions
  ): Promise<Result<CounterpartyNetwork, ApiError>>;
  /** Not served today. Without a `flowType` filter a group adds every flow type, except by `flow_type`. */
  aggregateFlows(
    groupBy: 'year' | 'flow_type' | 'county' | 'cpv',
    filters: { flowType?: string; yearFrom?: number; yearTo?: number }
  ): Promise<Result<readonly FlowAggregateGroup[], ApiError>>;
}

// ─────────────────────────────────────────────────────────────────────────────
// Natural-person forms (the name mask, `core/person-name-mask`)
// ─────────────────────────────────────────────────────────────────────────────

export interface NaturalPersonFormRepo {
  /**
   * The codes among `cuis` for which the published registry edition, or any
   * sealed one, records what can be a natural person's form
   * (`isNaturalPersonCode`), and those the platform lists as a person's
   * (`core.person_codes`): a name served for one of them is served masked. One
   * read per page. An empty set skips the read unless checkOnEmpty is set.
   * Name search checks even an empty set so an outage cannot distinguish
   * an absent name from a match whose name must stay private.
   *
   * Err: the forms or the list could not be read, or no edition is published. A caller
   * then serves no name: an answer without this read is never a masked one.
   */
  naturalPersonCodes(
    cuis: Iterable<string | null | undefined>,
    options?: { readonly checkOnEmpty: boolean }
  ): Promise<Result<ReadonlySet<string>, ApiError>>;
}

// ─────────────────────────────────────────────────────────────────────────────
// Documents (§4.5)
// ─────────────────────────────────────────────────────────────────────────────

export interface DocumentRepo {
  findById(docId: string): Promise<Result<Document | null, ApiError>>;
  listByCui(
    cui: Cui,
    limit: number,
    options?: DocumentReadOptions
  ): Promise<Result<readonly Document[], ApiError>>;
}

/** Read options for the shared document view. */
export interface DocumentReadOptions {
  /** Document types left out IN SQL, before any limit (site-wide D6 withholds DA documents). */
  readonly excludeDocTypes?: readonly string[];
}

// ─────────────────────────────────────────────────────────────────────────────
// External clients (§4.6)
// ─────────────────────────────────────────────────────────────────────────────

/**
 * The result of a single-index `entities` search: mapped hits, the raw facet
 * distribution from Meili (`{ field: { value: count } }`), and the approximate
 * total (capped by `maxTotalHits`). The usecase flattens `facetDistribution`
 * into the typed `SearchFacet[]`.
 */
export interface EntitiesSearchResult {
  readonly hits: readonly SearchHit[];
  readonly facetDistribution: Readonly<Record<string, Record<string, number>>>;
  readonly estimatedTotalHits: number;
}

export interface MeiliClient {
  // `multiSearch` (and `MeiliSearchResult`) removed 2026-08-26: after
  // companies-repo re-pointed name resolution at the palette index, the
  // legacy multi-index path had zero production callers — the same D9
  // rationale that removed `fallbackTextSearch`.
  /**
   * Single-index search against the `entities` index. `filter` is Meili's array
   * filter form (built by `buildEntitiesFilter` — never a hand-built string);
   * `facets` requests a facet distribution. The impl sets `showRankingScore` +
   * `attributesToHighlight` (lands in T2). A missing/corrupt index is surfaced
   * as an error so the usecase can degrade to Postgres.
   */
  searchEntities(
    q: string,
    index: string,
    opts: {
      readonly policy?: SearchPolicy;
      readonly filter?: unknown;
      readonly facets?: readonly string[];
      readonly limit: number;
      readonly offset?: number;
    }
  ): Promise<Result<EntitiesSearchResult, ApiError>>;
  /**
   * Fixed internal search for the index's reserved generation-control document
   * (`palette_generation_control`): the raw document, or null when the index
   * has none. Never mapped to a public hit. Optional: a client
   * without it serves no witness (the company contribution is unavailable).
   */
  readGenerationControl?(index: string): Promise<Result<unknown, ApiError>>;
  healthCheck(): Promise<Result<void, ApiError>>;
}

/** The candidate-answer cache of the global search (the kernel cache satisfies it). */
export interface SearchCandidateCache {
  wrap<T>(key: string, compute: () => Promise<T>, shouldCache?: (value: T) => boolean): Promise<T>;
}

/**
 * The fresh database classification of one search-candidate CUI:
 *  - `private`: a known core organization of the CUI is not public; the whole
 *    candidate is withheld, whatever role it plays;
 *  - `none`: no company contribution: no core organization, a public
 *    non-company one, or a public company outside the ONRC company shape
 *    (2–10 digits) the contribution applies to;
 *  - `company`: a public company parent; `values` are its current company
 *    values, or null when they were not read (no published scope or not
 *    asked). `independentCountyName` is the county of the identity's OWN
 *    public institution role, read fresh with the values (its public territory
 *    hub row); absent or null when there is none, or it is not public.
 */
export type SearchCuiParent =
  | { readonly kind: 'private' }
  | { readonly kind: 'none' }
  | {
      readonly kind: 'company';
      readonly values: SearchHitCompany | null;
      readonly independentCountyName?: string | null;
    };

export interface SearchCompanyHydration {
  /** The request's company scope (the companies `registryScopeKey`), captured once. */
  readonly scopeKey: string;
  readonly published: boolean;
  /** Exactly one entry per requested CUI. */
  readonly parents: ReadonlyMap<string, SearchCuiParent>;
}

/**
 * The company contribution of the global search, provided by the companies
 * module at composition (the kernel never reads company tables). Every call is
 * fresh: never cached, never shared across requests.
 */
/** Access policy captured by a background reader, never by a search request. */
export interface SearchAccessSnapshot {
  readonly scopeKey: string;
  readonly published: boolean;
  readonly privateCuis: ReadonlySet<string>;
  readonly privateInstitutionCuis: ReadonlySet<string>;
}

export interface SearchCompanyContributionPort {
  /** Synchronous, bounded-age access snapshot; null fails closed. No I/O. */
  readAccessSnapshot?(): SearchAccessSnapshot | null;
  /**
   * Capture the company scope once, classify the (at most 50) candidate CUIs
   * (canonical positive CUIs of 1–10 digits: the privacy population) and,
   * when `withValues`, read the current company values of the public company
   * parents of the ONRC company shape under that scope; rechecked before
   * returning. Called for empty pages too.
   */
  hydrate(
    cuis: readonly string[],
    withValues: boolean
  ): Promise<Result<SearchCompanyHydration, ApiError>>;
  /**
   * The final decision for an answer already served under `scopeKey`: the
   * scope still holds and none of `cuis` has a non-public organization now.
   */
  confirm(scopeKey: string, cuis: readonly string[]): Promise<Result<void, ApiError>>;
}

export interface OpenSearchAggBucket {
  readonly key: string;
  readonly docCount: number;
  readonly totalRon: number;
}

export interface OpenSearchClient {
  requestJson(
    method: 'GET' | 'POST',
    path: string,
    body: unknown,
    deadlineMs: number
  ): Promise<Result<{ status: number; body: unknown }, ApiError>>;
  healthCheck(): Promise<Result<{ status: string }, ApiError>>;
  termsAggregation(
    index: string,
    field: string,
    filters: Record<string, unknown>,
    size?: number
  ): Promise<Result<readonly OpenSearchAggBucket[], ApiError>>;
}

export interface ChatMessage {
  readonly role: 'system' | 'user' | 'assistant' | 'tool';
  readonly content: string | null;
  readonly tool_calls?: readonly ToolCall[];
  readonly tool_call_id?: string;
}

export interface ToolDefinition {
  readonly type: 'function';
  readonly function: {
    readonly name: string;
    readonly description: string;
    readonly parameters: Record<string, unknown>;
  };
}

export interface ToolCall {
  readonly id: string;
  readonly type: 'function';
  readonly function: { readonly name: string; readonly arguments: string };
}

export interface ChatResponse {
  readonly content: string | null;
  readonly toolCalls: readonly ToolCall[];
  readonly finishReason: string;
}

export interface SyntheticClient {
  embed(text: string, model: string): Promise<Result<readonly number[], ApiError>>;
  chat(
    messages: readonly ChatMessage[],
    model: string,
    tools?: readonly ToolDefinition[],
    timeoutMs?: number
  ): Promise<Result<ChatResponse, ApiError>>;
  discoverEmbeddingModel(): Promise<Result<string, ApiError>>;
  discoverChatModel(): Promise<Result<string, ApiError>>;
  healthCheck(): Promise<Result<void, ApiError>>;
}

// ─────────────────────────────────────────────────────────────────────────────
// Cross-source contributor registry (§4.4, §14.7)
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Each source module registers one contributor. Kernel usecases (entity-360,
 * global search, ask) iterate the registry — adding a source extends entity-360
 * WITHOUT editing the kernel. GraphQL `Entity.<source>` resolvers MUST call the
 * same `profileSlice` (§14.7).
 */
export interface SourceContributor {
  readonly source: string;
  /**
   * An `accessRefused` error is a guard refusal of this CUI's entity: the
   * composing response withholds the owning entity. Any other error is an
   * advisory outage of this source (its part degrades to absent).
   */
  presenceFor(cui: Cui): Promise<Result<SourcePresence | null, ApiError>>;
  profileSlice?(cui: Cui): Promise<Result<EntityProfileSlice | null, ApiError>>;
  /**
   * Optional final access decision for facts this contributor served for
   * `cui` (a presence or profile slice exactly as it returned it), taken by
   * the composing response AFTER its fan-out settled. Only sources whose
   * facts are guarded by a later-changing access decision define it; their
   * presence/slice must carry what the check needs. Any error withholds the
   * owning entity (a decision that cannot be taken is never a pass).
   */
  confirmServed?(
    cui: Cui,
    served: SourcePresence | EntityProfileSlice
  ): Promise<Result<void, ApiError>>;
}

/** A GraphQL response path (field keys as aliased, list indexes as numbers). */
export type ResponsePath = readonly (string | number)[];

/** A final access decision, run after a response's selected work settled. */
export type ServedFactsCheck = () => Promise<Result<void, ApiError>>;

/**
 * The owning-result decisions of ONE GraphQL operation (request-scoped, never
 * shared across requests). A resolver that served guarded facts registers,
 * for the result that owns them (`owner`, its response path): the fresh check
 * that must still hold, or a guard refusal already known. The transport runs
 * the checks once, after every selected field of the operation settled, and
 * withholds each refused owning result (null + one error at its path).
 */
export interface OwningResultGuard {
  refuse(owner: ResponsePath, error: ApiError): void;
  confirm(owner: ResponsePath, check: ServedFactsCheck): void;
}

/** A mutable registry of contributors (register at wiring time; iterate later). */
export interface ContributorRegistry {
  register(contributor: SourceContributor): void;
  list(): readonly SourceContributor[];
  get(source: string): SourceContributor | undefined;
}

// ─────────────────────────────────────────────────────────────────────────────
// Cross-module legal-act loader (kernel port; legal module implements — §15.4)
// ─────────────────────────────────────────────────────────────────────────────

/** A minimal legal-act shape the loader returns. The legal module owns the full type. */
export interface LegalActRef {
  readonly actId: string;
  readonly title: string | null;
  readonly actType: string | null;
  readonly resolutionStatus: 'resolved' | 'dangling';
}

/**
 * Parliament (04) + judicial (08) resolve `act_id → LegalAct` without importing
 * the legal module. The legal module (05) provides the impl and registers it.
 * MUST tolerate a dangling id: return null + status, never error (§15.4).
 */
export interface LegalActByIdLoader {
  load(actId: string): Promise<LegalActRef | null>;
  loadMany(ids: readonly string[]): Promise<readonly (LegalActRef | null)[]>;
  /**
   * The FULL act object the legal module's GraphQL `LegalAct` type resolves
   * (opaque to the kernel), for a consumer whose SDL returns `LegalAct` rather
   * than the minimal reference. Null when dangling or not visible. Never throws.
   */
  loadAct?(actId: string): Promise<object | null>;
}

// ─────────────────────────────────────────────────────────────────────────────
// Search capabilities (§14.5) — resolved once at boot, per domain
// ─────────────────────────────────────────────────────────────────────────────

export interface SearchCapabilities {
  readonly meili: boolean;
  readonly opensearch: boolean;
}

export interface DomainSearchCapabilities {
  readonly semantic: boolean;
  readonly reason?: string;
}

export interface CapabilityResolver {
  readonly engines: SearchCapabilities;
  forDomain(domain: string): DomainSearchCapabilities;
}
