/**
 * Legal module — domain view-model types (plan §2.1). **05 OWNS this file**;
 * the `mo/` area (06) imports `LegalAct`/`LegalStatusEvent` from here and never
 * redefines them.
 *
 * Scalar discipline (foundation §14.1):
 *  - `act_id`/`node_id`/`external_act_id`/`event_id` are bigint → `string`.
 *  - **`act_documents.document_id` is `text`, NOT bigint** → every `documentId`
 *    and `*_embeddings.document_id` key is a plain `string` (never BigInt SDL).
 *  - money: none in legal (no numeric columns). dates: `'YYYY-MM-DD'` strings.
 *
 * Legal has **no PII** (acts are public law) — these view models are structurally
 * PII-free (§2.3). Two *quality* exclusions live in the repo layer, not the types:
 * `source_extraction_status='suspicious'` summaries (RAG-excluded) and
 * non-canonical documents (never served as the act text).
 */

import type { IsoDate } from '@/modules/shared/index.js';

/** Closed status vocabulary folded from `act_status_events` (NOTES §1). */
export type LegalActStatus =
  | 'in-vigoare'
  | 'modificat'
  | 'abrogat'
  | 'abrogat-partial'
  | 'suspendat'
  | 'iesit-din-vigoare'
  | 'necunoscut';

export const LEGAL_ACT_STATUSES: readonly LegalActStatus[] = [
  'in-vigoare',
  'modificat',
  'abrogat',
  'abrogat-partial',
  'suspendat',
  'iesit-din-vigoare',
  'necunoscut',
];

/** Citation→reference relation vocabulary (`act_references.relation`). */
export type LegalRelation =
  | 'modifica'
  | 'abroga'
  | 'completeaza'
  | 'suspenda'
  | 'aproba'
  | 'rectifica'
  | 'face-referire'
  | 'respinge';

export const LEGAL_RELATIONS: readonly LegalRelation[] = [
  'modifica',
  'abroga',
  'completeaza',
  'suspenda',
  'aproba',
  'rectifica',
  'face-referire',
  'respinge',
];

/**
 * Relations counted as amendment references for the §5.2-C badge. The count
 * (`amendedAfterPublication`, a historical field name) is of the act, of any date (I-22).
 */
export const AMENDMENT_RELATIONS: readonly LegalRelation[] = ['modifica', 'completeaza'];

/** List sort keys (R1). Every sort tuple ends in `act_id` as the tiebreaker. */
export type LegalSortKey = 'in_degree' | 'act_year' | 'entry_into_force' | 'display_citation';
export const LEGAL_SORT_KEYS: readonly LegalSortKey[] = [
  'in_degree',
  'act_year',
  'entry_into_force',
  'display_citation',
];

/** Graph link direction (incoming = who cites/amends X; outgoing = what X cites). */
export type LegalLinkDirection = 'in' | 'out';

/** Retrieval routing channel (§4 multi-vector). `auto` runs the identifier router first. */
export type LegalRetrievalChannel = 'auto' | 'sections' | 'docs';

/** Discovery/resolve dimensions (R8 + the MCP discovery tool, §7.3). */
export type LegalResolveDim = 'act' | 'issuer' | 'domain' | 'category' | 'act_type' | 'status';
export const LEGAL_RESOLVE_DIMS: readonly LegalResolveDim[] = [
  'act',
  'issuer',
  'domain',
  'category',
  'act_type',
  'status',
];

/** Grouping dimensions for the grouped act counts (landing grid / facets). */
export type LegalCountDimension = 'domain' | 'act_type' | 'status' | 'issuer' | 'year';
export const LEGAL_COUNT_DIMENSIONS: readonly LegalCountDimension[] = [
  'domain',
  'act_type',
  'status',
  'issuer',
  'year',
];

/**
 * One grouped count bucket. `key` is the RAW DB vocabulary value
 * ('fiscal-si-bugetar', 'in-vigoare', '2015'). Every key is accepted back by
 * `LegalActsFilter`: `domain`/`status` are closed vocabularies whose
 * `enumValues` hold every live key, and `act_type` — an OPEN vocabulary in the
 * live DB (256 distinct values, measured 2026-08; `anexa`, `protocol`, `ghid`,
 * …) — is an open string filter (I-21). `label` is a
 * display form when one exists (issuer slugs de-hyphenated, the vocab-repo
 * precedent) and null otherwise — the enum/year keys ARE their own display
 * value.
 */
export interface LegalCountBucket {
  readonly key: string;
  readonly label: string | null;
  readonly count: number;
}

/**
 * The grouped-counts envelope. The topN cap is REAL, so the truncation is
 * served rather than silent (the no-silent-caps rule): `bucketsTruncated`
 * says the vocabulary was cut, and `otherCount` carries the exact sum of the
 * unserved buckets' counts — which keeps a partition dimension summable to
 * its total (for DOMAIN it sums unserved (act, domain) pairs, not acts).
 */
export interface LegalActCountsResult {
  readonly buckets: readonly LegalCountBucket[];
  readonly bucketsTruncated: boolean;
  readonly otherCount: number;
}

// ─────────────────────────────────────────────────────────────────────────────
// Acts (the spine — 05-owned base type)
// ─────────────────────────────────────────────────────────────────────────────

/** Why an act's facts are withheld; an open vocabulary for the clients. */
export type LegalActWithheldReason = 'several_acts';

/** `legal.acts` — the logical act. This is the `LegalAct` GraphQL base type (§9). */
export interface LegalAct {
  readonly actId: string; // bigint → string
  readonly actNaturalKey: string;
  readonly actType: string; // lege|oug|og|hotarare|ordin|decizie|decret|...
  readonly actNumber: string | null;
  readonly actYear: number | null;
  readonly issuerSlug: string | null;
  readonly canonicalDocumentId: string | null; // text id
  readonly displayCitation: string; // "Legea nr. 227/2015"
  readonly status: LegalActStatus;
  readonly statusEvidence: Record<string, unknown>; // jsonb: which signals fired
  readonly entryIntoForce: IsoDate | null;
  readonly inDegree: number; // incoming citation count
  /**
   * legal_v2 source only (absent on the legacy source). False when the act is
   * not in the old `legal` corpus: inDegree then holds a neutral placeholder
   * internally and GraphQL serves it as null (for the status see statusStated).
   */
  readonly bridged?: boolean;
  /**
   * legal_v2 source only. False when nothing evaluated the act's status (no held
   * text says it, and the old corpus lacks the act or read it before it was in
   * force): the status is then a placeholder, served as null and counted and
   * filtered as `necunoscut`. True with `necunoscut`: evaluated,
   * and the evidence does not settle it.
   */
  readonly statusStated?: boolean;
  /** legal_v2 source only: which fields were read from the old `legal` corpus. */
  readonly bridgedFields?: readonly string[];
  /**
   * legal_v2 source only. Why the old corpus's facts are withheld although it holds
   * the act (`bridged` is false): its record holds several acts under one number, so
   * a summary, a day or a status could be another act's (several-acts.ts).
   */
  readonly withheldReason?: LegalActWithheldReason;
  /** legal_v2 source only: the act was ended (absorbed or reviewed). */
  readonly ended?: boolean;
  /** legal_v2 source only: the everyday name of a law that has one (`core/v2/law-names.ts`). */
  readonly everydayName?: string;
}

/** `legal.act_documents` — a document expression of an act (versions). */
export interface LegalDocument {
  readonly documentId: string; // TEXT id (never BigInt)
  readonly actId: string;
  readonly versionKind: string; // 'original'|'republicare'|'corp'|'stub-header'|'consolidare'
  readonly versionDate: IsoDate | null;
  readonly isCanonical: boolean;
  readonly den: string | null;
  readonly title: string | null;
  readonly issuerRaw: string | null;
  readonly publicationRaw: string | null;
  readonly entryIntoForce: IsoDate | null;
  readonly firstPublicationDate: IsoDate | null;
  readonly statusMarkers: readonly string[];
  readonly extractionStatus: string | null;
  readonly compatibilityTier: string | null;
  // act↔MO typed-column HINT (best-effort; the authoritative correlation is
  // `legal.mo_act_publications.act_id` — §13 #1). Populated on only 3 of 225k
  // documents today; a consumer must NOT treat these as the join key.
  readonly moPart: number | null;
  readonly moNumber: string | null;
  readonly moDate: IsoDate | null;
  // ── legal_v2 forms only (absent on the legacy source) ──
  /** Text is published for the form (and public). */
  readonly readable?: boolean;
  /** 'unofficial_consolidation' on every consolidation (LEG-X3AV). */
  readonly caveat?: string | null;
  /** The Portal's own consolidation label and its date, where filled. */
  readonly portalLabelRaw?: string | null;
  readonly portalLabelDate?: IsoDate | null;
  /** A capture that claims the form is held, conflicting or unresolved. */
  readonly held?: boolean;
  readonly formKey?: string;
  /** The form's source page (latest bound capture), for the portal link. */
  readonly sourceUrl?: string | null;
}

/** `legal.document_summaries` — the AI metadata projection (RAG-grounding source). */
export interface LegalActSummary {
  readonly documentId: string;
  readonly description: string | null;
  readonly summary: string | null;
  readonly plainLanguageSummary: string | null;
  readonly documentCategory: string | null; // lege|ordin|hotarare-de-guvern|...
  readonly domains: readonly string[]; // controlled 16-value vocab
  readonly affectedAudiences: readonly string[];
  readonly keywords: readonly string[];
  readonly keyDates: unknown; // jsonb (may be null)
  readonly penaltiesMentioned: boolean | null;
  readonly fiscalImpact: string | null;
  readonly confidence: number | null; // soft filter only
  readonly sourceExtractionStatus: string | null; // 'accepted' | 'suspicious'
}

/** `legal.act_citation_keys` — child identity (one act → many keys for joint orders). */
export interface LegalCitationKey {
  readonly actType: string;
  readonly actNumber: string;
  readonly actYear: number;
  readonly issuerSlug: string;
}

/** The kinds of act notice (legal_v2.act_notice.kind). */
export type LegalActNoticeKind =
  'newer_version_not_served' | 'text_may_differ' | 'annex_not_served';

/**
 * legal_v2 only: a warning the act page shows, with a link to the official Portal (owner decision
 * 2026-11-29, "Public with warnings"; the published set of legal_v2.act_notice). Only the kinds the
 * card's other fields cannot express: newer_version_not_served (the Portal lists a newer version than
 * any form we have; returned only when newerNotAvailable is 0), text_may_differ (the text shown lacks
 * something the Portal page shows) and annex_not_served (an annex or linked page is not shown).
 */
export interface LegalActNotice {
  readonly kind: LegalActNoticeKind;
  /** The official Portal page to verify on (legislatie.just.ro), as serving holds it. */
  readonly portalUrl: string;
  readonly pageId: string;
  /** The form concerned (`f<id>`), when it is one of the act's forms the card shows. */
  readonly documentId: string | null;
  /** newer_version_not_served only: the newest date the Portal lists, its label and how many are newer. */
  readonly newestListedDate: IsoDate | null;
  readonly newestListedLabel: string | null;
  readonly newerVersions: number | null;
}

/** The detail card: act + canonical doc + summary + aliases + keys + honesty badge. */
export interface LegalActCard extends LegalAct {
  /** legal_v2 only: the act's notices from the published set (empty when none, or before the set exists). */
  readonly notices?: readonly LegalActNotice[];
  readonly canonical: LegalDocument | null;
  readonly summary: LegalActSummary | null;
  readonly aliases: readonly string[];
  readonly citationKeys: readonly LegalCitationKey[];
  readonly versionCount: number; // act_documents rows for this act
  /** Null on the legal_v2 source when the old corpus does not hold the act (unknown, not zero). */
  readonly amendedAfterPublication: number | null; // incoming modifica/completeaza edges → §5.2-C
  /** legal_v2 only: forms of any kind without text dated on or after the latest readable date. */
  readonly newerNotAvailable?: number | null;
  /** legal_v2 only: the default's posture ('current' | 'latest_not_available' | 'no_known_form'). */
  readonly defaultBasis?: string | null;
  /** legal_v2 only: false when the latest date's forms are not all ranked by a reviewer. */
  readonly defaultOrderReviewed?: boolean | null;
  /** legal_v2 only: the latest available form (`f<id>`), offered as "not the current form". */
  readonly latestAvailableDocumentId?: string | null;
  /** legal_v2 only: the form latest_any_kind picks as latest (`f<id>`), with text or not. */
  readonly latestDocumentId?: string | null;
}

// ─────────────────────────────────────────────────────────────────────────────
// Graph
// ─────────────────────────────────────────────────────────────────────────────

export interface LegalReferenceEdge {
  readonly sourceDocumentId: string; // text
  readonly refIndex: number;
  readonly relation: LegalRelation;
  readonly targetRaw: string;
  readonly targetClass: string;
  readonly targetActId: string | null; // resolved domestic act
  readonly targetExternalActId: string | null; // resolved external act
  readonly targetFragment: string | null; // 'art. 2, anexa 2' when sub-act
  readonly resolution: string; // 'unique'|'cluster'|'alias'|'ambiguous'|'unresolved'|'external'
  readonly confidence: number | null;
  readonly resolverVersion: string;
}

/** An incoming edge enriched with the citing act (for the "who amends X" path). */
export interface LegalIncomingEdge {
  readonly edge: LegalReferenceEdge;
  readonly sourceAct: LegalAct | null;
  /** The citing act through act_documents (canonical or not); null when unknown. */
  readonly sourceActId?: string | null;
}

export interface LegalExternalAct {
  readonly externalActId: string;
  readonly identityKey: string; // 'eu_directiva:2004/37/CE'
  readonly displayCitation: string;
  readonly kind: string; // 'eu_directiva'|'eu_regulament'|'treaty'|'pre1989'|'other'
}

// ─────────────────────────────────────────────────────────────────────────────
// Status events (shared substrate — portal AND mo write rows; server reads both)
// ─────────────────────────────────────────────────────────────────────────────

/**
 * The event source discriminator. 06 contributes `'monitorul-oficial'` rows.
 * `'necunoscut'` is OUTPUT-ONLY (grok r5, 2026-08-26): the live vocabulary is
 * exactly the two pipelines (84,484 rows, 0 others measured 2026-08), but a
 * third writer must surface as unknown, never silently relabel as 'portal'.
 * The FILTER vocabulary (`LEGAL_EVENT_SOURCES`) deliberately stays the two.
 */
export type LegalEventSource = 'portal' | 'monitorul-oficial' | 'necunoscut';

export interface LegalStatusEvent {
  readonly eventId: string;
  readonly actId: string;
  readonly eventKind: string; // abrogare-totala|modificare|promulgare|...
  readonly effectiveDate: IsoDate | null;
  readonly sourceActId: string | null;
  readonly evidence: Record<string, unknown>;
  readonly eventSource: LegalEventSource;
}

/**
 * One GLOBAL feed entry ("Modificări"): a status event + the affected act's
 * display identity, read in the SAME statement (no lazy fan-out). `eventSource`
 * is surfaced honestly — portal and monitorul-oficial rows are never merged.
 */
export interface LegalRecentChange {
  readonly eventId: string;
  readonly eventKind: string;
  readonly effectiveDate: IsoDate | null;
  readonly eventSource: LegalEventSource;
  /** The acting act (e.g. the amending law) when the event records one. */
  readonly sourceActId: string | null;
  readonly evidence: Record<string, unknown>;
  // the affected act's identity:
  readonly actId: string;
  readonly actNaturalKey: string;
  readonly displayCitation: string;
  readonly status: LegalActStatus;
}

// ─────────────────────────────────────────────────────────────────────────────
// Document outline (TOC over legal.document_nodes v2 — the ONE TOC authority)
// ─────────────────────────────────────────────────────────────────────────────

/**
 * One TOC entry. The stable key is `(documentId, path)` — NEVER a node id:
 * `document_nodes.node_id` is `generated always as identity` under a scoped
 * delete-then-insert lane, so ids are minted fresh on every recompile and must
 * not appear in URLs, cursors, or any served payload. `charStart`/`charEnd`
 * locate the entry inside the folded clean text (UTF-16 code units), which is
 * how the reader maps a TOC jump onto the render manifest's chunk spans.
 */
export interface LegalOutlineEntry {
  readonly documentId: string;
  readonly path: string;
  readonly nodeKind: string; // carte|parte|titlu|capitol|subcapitol|sectiune|articol|anexa|apendice
  readonly label: string | null; // 'Articolul 291'
  readonly numberKey: string | null; // '291', '291^1', 'IV'
  readonly numberSystem: string | null;
  /** unparsed/ambiguous numbering surfaces honestly, never as a fake number. */
  readonly numberStatus: string | null;
  /**
   * Presentation depth from the fixed grammar rank — never parsed from path.
   * NULL when the node is not a TOC heading at all: `entryByPath` resolves any
   * structural node (an alineat, a nota, a POR portion wrapper), and those have
   * no place in the outline hierarchy. Reporting `null` is the honest answer;
   * the previous non-null type made the lookup hand back `undefined` under a
   * `number` annotation.
   */
  readonly depth: number | null;
  readonly orderIndex: number;
  readonly charStart: number | null;
  readonly charEnd: number | null;
}

// ─────────────────────────────────────────────────────────────────────────────
// Retrieval (RAG) result shapes
// ─────────────────────────────────────────────────────────────────────────────

/**
 * What version of an act a served text/summary actually is (§5.2-C honesty).
 * Read off the act's CANONICAL `act_documents` row + its incoming amendment
 * edges; rendered to Romanian by `core/provenance.ts`.
 *
 * `latestConsolidation*` is forward-compat: `version_kind='consolidare'` is 0
 * rows today, so it reads null/false and its clause is absent. It starts
 * populating itself the moment the consolidation-timeline lane loads rows — no
 * server change required.
 */
export interface LegalVersionProvenance {
  readonly versionKind: string; // canonical doc's version_kind ('' when no canonical doc)
  readonly versionDate: IsoDate | null;
  /** Null on the legal_v2 source when the old corpus does not hold the act (unknown, not zero). */
  readonly amendedAfterPublication: number | null; // incoming modifica/completeaza edges
  /**
   * The document's `legislatie.just.ro` deep link — where a reader can see the
   * consolidated form. This is the ONLY link the note may carry: our own act page
   * serves the very text the note is warning about, so linking there is circular.
   */
  readonly sourceUrl: string | null;
  /** Newest `version_kind='consolidare'` row for the act, when one exists. */
  readonly latestConsolidationDate: IsoDate | null;
  /** False while that consolidation is only a timeline anchor (not fetched yet). */
  readonly latestConsolidationLoaded: boolean;
  // ── legal_v2 only: the served form (LEG-X3AV) ──
  readonly documentId?: string | null;
  readonly caveat?: string | null;
  readonly portalLabelRaw?: string | null;
  readonly portalLabelDate?: IsoDate | null;
}

/** A provision-level retrieval hit (section_embeddings → parent doc/act/node). */
export interface LegalSectionHit {
  readonly actId: string;
  readonly displayCitation: string;
  readonly status: LegalActStatus;
  readonly documentId: string;
  readonly sectionKey: string; // 'art:291' | 'win:17'
  readonly articleNumber: string | null;
  readonly nodeLabel: string | null; // 'Articolul 291'
  readonly nodePath: string | null;
  readonly charStart: number | null; // forward-compat locator (NOT served text — §3.4)
  readonly charEnd: number | null;
  /** The passage; null where the result list does not show it (v2/search-passages.ts). */
  readonly snippet: string | null;
  readonly portalDeepLink: string | null; // deep link to the portal node
  readonly score: number; // fused/cosine
  /** Which version this text is (§5.2-C); attached by the usecase, batched per result set. */
  readonly provenance: LegalVersionProvenance | null;
  /** legal_v2 only: the form the hit's text was verified against (LEG-X3AV). */
  readonly servedForm?: LegalVersionProvenance | null;
}

/** A doc-channel hit (topical "about X"): the act + its summary + score. */
export interface LegalDocHit {
  readonly act: LegalAct;
  readonly summary: LegalActSummary | null;
  readonly score: number;
  /** Which version this text is (§5.2-C); attached by the usecase, batched per result set. */
  readonly provenance: LegalVersionProvenance | null;
}

/** The hybrid search result (§5 R7 / MCP search_legal_acts). */
export interface LegalSearchResult {
  readonly acts: readonly LegalDocHit[];
  readonly sections: readonly LegalSectionHit[];
  readonly caveats: readonly string[]; // §5.2-C honesty + semantic-gate caveats
  /**
   * WHICH path answered. The two have different guarantees — the engine knows
   * real totals, the Postgres path only ever returns a bounded slice — so the
   * reader is told which one produced the list rather than left to assume.
   */
  readonly engine: 'opensearch' | 'postgres';
  /** Real match count per channel; null when that channel cannot count. */
  readonly actsTotal: number | null;
  /** A verified public act beyond this bounded page. Absence does not imply exhaustion. */
  readonly moreVerifiedActs?: true;
  readonly sectionsTotal: number | null;
  /** False when a total is a lower bound, or when the path cannot count at all. */
  readonly totalsExhaustive: boolean;
  /** True when a leg the request wanted could not run; `caveats` says which. */
  readonly degraded: boolean;
  /** Index build stamp behind the answer; null for the Postgres path. */
  readonly asOf: string | null;
  /**
   * Engine hits the database REFUSED to hydrate — non-canonical, absent, or
   * failing a privacy gate — and which are therefore missing from this page.
   * The page is shorter than the engine's ranking says it should be, and that
   * has to be visible: a silently shortened list is indistinguishable from a
   * genuinely small result set.
   */
  readonly unhydratedHits: number;
}

/**
 * Bounds of the timeline merge (I-20). Live maxima 2026-10-16: 3,200 incoming
 * modifica/completeaza/abroga references and 3,199 status events on one act.
 * Reaching a bound marks the timeline incomplete; it is never cut silently.
 */
export const LEGAL_TIMELINE_EDGE_BOUND = 10_000;
export const LEGAL_STATUS_EVENTS_BOUND = 10_000;

/** An act's merged timeline and whether every eligible row made it in. */
export interface LegalActTimeline {
  readonly entries: readonly LegalTimelineEntry[];
  readonly complete: boolean;
}

/**
 * A merged act timeline entry (status events + amendment edges, LG-2). One entry per
 * changing act, kind of change and day: the act's references and the Portal's events
 * that say the same are one (LEG-BJN2).
 */
export interface LegalTimelineEntry {
  readonly kind: 'status_event' | 'amendment';
  readonly effectiveDate: IsoDate | null;
  readonly label: string; // "modificare prin {citation}", or the event's noun
  /** The label's parts, for a reader's own language: an event kind, or 'abrogare-posibil-partiala' | 'respingere'. */
  readonly change: string;
  readonly actCitation: string | null; // the act the label names
  readonly parts: number; // different parts of this act that its references name
  readonly eventSource: LegalEventSource | null; // 'portal' also when a Portal event joined the references
  readonly relatedActId: string | null; // source_act_id (event) or citing act (edge)
  readonly evidence: Record<string, unknown> | null;
}

/** The honesty payload attached to every retrieval/search result (§5.2-C). */
export interface LegalActHonesty {
  readonly actId: string;
  readonly displayCitation: string;
  readonly status: LegalActStatus;
  readonly amendedAfterPublication: number;
}

/**
 * One incoming ANCHOR — a typographic link the portal itself asserts in a
 * citing document's text (`document_link_edges`, TLDF mark grain). This is a
 * DIFFERENT graph from `LegalReferenceEdge` (LLM-inferred normative
 * relations): the two disagree by construction, and both disagreements are
 * informative — an anchor proves the source page links here; a reference
 * edge claims a normative relation. Keys: `edgeId` pages, `(sourceDocumentId,
 * ordinal)` is the natural identity; `charStart`/`charEnd` locate the anchor
 * in the citing document's rendered text.
 */
export interface LegalIncomingAnchor {
  readonly edgeId: string; // bigint → string (keyset key; NOT a stable identity)
  readonly sourceDocumentId: string; // the citing document expression
  readonly sourceActId: string | null; // the citing act (joined via act_documents)
  readonly sourceNodePath: string | null;
  readonly ordinal: number;
  readonly linkText: string | null; // the anchor's own words on the source page
  readonly targetFragment: string | null; // 'art. 5' when the anchor is sub-act
  readonly targetNodePath: string | null; // resolved node in OUR corpus, when held
  readonly targetResolution: string | null;
  readonly charStart: number;
  readonly charEnd: number;
}

/** A page of incoming anchors plus the REAL total (never the page size). */
export interface LegalIncomingAnchorsPage {
  readonly items: readonly LegalIncomingAnchor[];
  readonly next: string | null;
  readonly totalCount: number;
}

// ─────────────────────────────────────────────────────────────────────────────
// Document render (TLDF artifact serving over document_generations/document_render)
// ─────────────────────────────────────────────────────────────────────────────

/** `legal.document_generations.render_status` — the D1b promotion states. */
export type LegalRenderStatus =
  | 'served'
  | 'content_unavailable'
  | 'superseded_pending'
  // legal_v2: the form has no published text yet.
  | 'not_loaded'
  // legal_v2: the composition has an unsupported slot, order or form kind.
  | 'composition_not_served'
  // legal_v2: a pair without the Portal's label AND its date, or a whole consolidation with
  // neither (LEG-X3AV).
  | 'label_missing'
  // legal_v2: the unit's capture is not bound (public) to this form.
  | 'source_not_bound';

/**
 * Render availability for one document expression: the `document_generations`
 * row plus the physical `chunk_count` read off render row 0. This is what
 * GraphQL serves (`LegalDocument.render`) so the act page can decide what to
 * offer WITHOUT paying for the artifact body — the body itself travels only
 * over the cacheable REST route.
 */
export interface LegalRenderInfo {
  readonly documentId: string;
  readonly renderStatus: LegalRenderStatus;
  readonly privacyClass: string; // 'public' | 'restricted' — property of the expression
  readonly runId: string; // bigint → string; names the raw structure run
  readonly textSha256: string;
  readonly compilerVersion: string;
  readonly compiledAt: string; // timestamptz ISO
  /** Physical chunk count from render row 0; null when no render rows exist. */
  readonly chunkCount: number | null;
}

/** One physical `legal.document_render` row, payload UNPARSED (jsonb object). */
export interface LegalRenderRow {
  readonly chunkIndex: number;
  readonly chunkCount: number;
  readonly blockId: string | null;
  /** The requested row's own class; the usecase refuses anything but 'public'. */
  readonly privacyClass: string;
  /** The stored TLDF physical payload — envelope, manifest, or chunk group. */
  readonly payload: Record<string, unknown>;
}

/**
 * What the REST base route serves: the complete TLDF envelope for a
 * single-chunk document, or the physical MANIFEST for a chunked one — never a
 * partial `blocks[]` that could pass for the whole document.
 */
export type LegalRenderPayloadKind = 'envelope' | 'manifest' | 'chunk';

export interface LegalRenderPayload {
  readonly kind: LegalRenderPayloadKind;
  readonly chunkIndex: number;
  readonly info: LegalRenderInfo;
  readonly tldf: Record<string, unknown>;
  /** legal_v2: where the body came from, e.g. 'legal_v2:tldf-unit/1'. */
  readonly renderSource?: string;
  /**
   * legal_v2: false = `Cache-Control: no-store`, no ETag and no 304. No
   * validator yet covers link targets and custody, which change without the
   * composition changing.
   */
  readonly cacheable?: boolean;
  /** legal_v2: the served form, the head substitutions and fidelity flags, merged into meta. */
  readonly extraMeta?: Readonly<Record<string, unknown>>;
}

/**
 * Module-local render failures (beyond the kernel `ApiError` set — there is no
 * kernel 409/403 variant, so the REST shell maps these directly):
 *  - `render_not_found`      → 404: no generation row / no such chunk.
 *  - `render_restricted`     → 403: the expression exists but is not public
 *                               (the ACT's existence is already public; a 404
 *                               here would lie).
 *  - `render_unavailable`    → 409: we hold the document but no servable text
 *                               (`content_unavailable` | `superseded_pending`).
 *  - `render_inconsistent`   → 409: stored rows violate the physical-layout
 *                               invariants; a partial reading is never served.
 */
export type LegalRenderError =
  | { readonly reason: 'render_not_found'; readonly documentId: string }
  | { readonly reason: 'render_restricted'; readonly documentId: string }
  | {
      readonly reason: 'render_unavailable';
      readonly documentId: string;
      readonly renderStatus: Exclude<LegalRenderStatus, 'served'>;
    }
  | {
      readonly reason: 'render_inconsistent';
      readonly documentId: string;
      readonly detail: string;
    };

// ─────────────────────────────────────────────────────────────────────────────
// Freshness note (no loader watermark for legal yet → interim TTL-only, §10)
// ─────────────────────────────────────────────────────────────────────────────

export const LEGAL_AS_OF_NOTE =
  "acts.status is a fold of status events as-of today; the API surfaces the current status and always attaches the 'amendedAfterPublication' + status badge. Future-dated abrogations are events, never current status.";
