/**
 * Legal module — GraphQL SDL slice (plan §6). All types `Legal*`-prefixed (§14.8).
 * **This module owns the `LegalAct` base type** (§9): it is declared ONCE here;
 * 06 only `extend type LegalAct { gazette* }` with `Mo*`-typed fields (stitched
 * INSIDE the module before the slice is contributed), never redeclares it.
 *
 * `SortDir` is module-local (not a kernel base type). `LegalActFilter` is GENERATED
 * from the §7.1 spec via the kernel `toGraphQLInput(spec)` so the surfaces never
 * drift. `Entity` is NOT extended in v1 (acts have no per-CUI slice — §2.2/§6.2).
 */

import { toGraphQLInput } from '@/modules/shared/index.js';

import { legalActsSpec } from '../filters/legal-acts.spec.js';

const filterInputs = toGraphQLInput(legalActsSpec);

const objectsAndQuery = /* GraphQL */ `
  enum LegalActStatus {
    IN_VIGOARE
    MODIFICAT
    ABROGAT
    ABROGAT_PARTIAL
    SUSPENDAT
    IESIT_DIN_VIGOARE
    NECUNOSCUT
  }
  enum LegalRelation {
    MODIFICA
    ABROGA
    COMPLETEAZA
    SUSPENDA
    APROBA
    RECTIFICA
    FACE_REFERIRE
    RESPINGE
  }
  enum LegalSortKey {
    IN_DEGREE
    ACT_YEAR
    ENTRY_INTO_FORCE
    DISPLAY_CITATION
  }
  enum LegalLinkDirection {
    IN
    OUT
  }
  enum LegalRetrievalChannel {
    auto
    sections
    docs
  }

  "Sort direction (Legal*-prefixed to avoid a cross-module collision; kernel base SDL has no SortDir)."
  enum LegalSortDir {
    ASC
    DESC
  }

  "Grouping dimension for legalActCounts. Bucket keys are the RAW DB vocabulary ('fiscal-si-bugetar' / 'in-vigoare' / '2015'), never the enum spelling — and NOT every key is a valid filter value (see LegalCountBucket). Partition contract: STATUS and ACT_TYPE partition the corpus; ISSUER and YEAR are disjoint but omit acts without a value; DOMAIN OVERLAPS (multi-tag) — see legalActCounts."
  enum LegalCountDimension {
    DOMAIN
    ACT_TYPE
    STATUS
    ISSUER
    YEAR
  }

  "One grouped count bucket. key is the RAW DB value and round-trips into LegalActsFilter: domain/status are closed vocabularies, and act_type (OPEN in the live DB, 256 distinct values measured 2026-08: 'anexa', 'protocol', 'ghid', …) is an open string filter, as for legalResolve dim:'act_type'. label is a display form when one exists (issuer slugs de-hyphenated) and null otherwise — the enum/year keys are their own display value."
  type LegalCountBucket {
    key: String!
    label: String
    count: Int!
  }

  "The grouped-counts envelope. The topN cap is real, so a cut list is SERVED as such, never silently short (no-silent-caps)."
  type LegalActCountsResult {
    buckets: [LegalCountBucket!]!
    "True when topN cut the vocabulary — the tail exists but was not served."
    bucketsTruncated: Boolean!
    "Exact sum of the unserved buckets' counts (0 when complete) — keeps a partition dimension summable to its total. For DOMAIN it sums unserved (act, domain) pairs, not acts."
    otherCount: Int!
  }

  "A whole repeal that a held text states."
  type LegalRepeal {
    "The first day without the act; it can be ahead."
    from: Date!
    "The act that makes the repeal; null when it is not public. An act without a citation of its own ('Doc nr. …') is better named by canonical.den."
    by: LegalAct
  }

  "The shared legal-act base type (§9). 06 EXTENDS this with Mo*-typed gazette fields; it never redeclares it."
  type LegalAct {
    actId: BigInt!
    actNaturalKey: String!
    actType: String!
    actNumber: String
    actYear: Int
    issuerSlug: String
    canonicalDocumentId: String
    displayCitation: String!
    "legal_v2 only: the everyday name of a law that has one ('Codul rutier'), from a short reviewed list; null for every other act."
    everydayName: String
    "The act's status as of today. On the legal_v2 source the held texts come first (see statusEvidence.signal); otherwise it is BRIDGED from the previous corpus (see bridgedFields). Null when neither evaluated the act (counted and filtered as necunoscut). NECUNOSCUT when only a link from another act calls the act repealed, without the Portal's own mark."
    status: LegalActStatus
    "Which signals decided the status; null when neither source holds any. From the held texts: signal 'held_text' (a whole repeal) or 'reviewed_text' (a reviewed status), with effective_date and abrogated_by (act ids) for a repealed act, rejected_by for an ordinance that a law rejected, or repealed_from and repealed_by for a repeal whose day is ahead."
    statusEvidence: JSON
    "The whole repeal, when a held text states it: with status ABROGAT its day has come, with any other status it is ahead. Null when only the Portal's mark or a link says that the act is repealed: neither gives a day."
    repeal: LegalRepeal
    "The law by which Parliament rejected this ordinance, read in its text: the act is out of force (IESIT_DIN_VIGOARE). A rejection is no repeal, so repeal is null. No day is given, because another act had already ended some of these ordinances. Null for every other act, and when that law is not public."
    rejectedBy: LegalAct
    "The day the act came into force. On the legal_v2 source it is bridged, and null when the previous corpus gives the day of one of the act's republications: a republication brings nothing into force."
    entryIntoForce: Date
    "Incoming citation count; bridged and nullable like status."
    inDegree: Int
    "Which source served the act: 'legal' (the previous corpus) or 'legal_v2' (the rebuilt schema)."
    dataSource: String!
    "legal_v2 only: the fields read from the previous corpus by act_id (status, statusEvidence, inDegree, entryIntoForce, amendedAfterPublication, links, incomingAnchors, timeline, summary, domains, categories, title). Empty when the previous corpus does not hold the act, and on the legacy source."
    bridgedFields: [String!]!
    "legal_v2 only: why the previous corpus's facts are withheld for this act. 'several_acts': under this number it had mixed two or more different acts, so its summary, status, day, links and history could be another act's; they are null, whatever source states them, and links between it and other acts are left out on both sides. The documents stay, without a name: they belong to all of these acts. Null for every other act. Treat a value you do not know as withheld."
    withheldReason: String
    "legal_v2 only: known forms of ANY kind (original, republication, consolidation) that cannot be shown (not accepted, no text, or held), dated on or after the DATE of the latest readable form. It counts a lower-ranked form of that same day too, so it can be non-zero while defaultBasis is 'current'; with no readable form it counts every dated form. Forms without a Portal date are not counted. Null on the legacy source."
    newerNotAvailable: Int
    "legal_v2 only: the default form's posture under the owner's policy latest_any_kind (2026-11-12): 'current' (canonical is the latest form of any kind, and available), 'latest_not_available' (the latest form is known but has no text: canonical is null; see latestAvailableDocumentId), or 'no_known_form'. Null on the legacy source."
    defaultBasis: String
    "legal_v2 only: false when two or more forms share the latest date and a reviewer has not ranked them all; the choice then follows the Portal's list order and the reader shows 'order not reviewed'."
    defaultOrderReviewed: Boolean
    "legal_v2 only: the latest form that has text, when the latest form has none — to offer as 'not the current form'."
    latestAvailableDocumentId: String
    "legal_v2 only: the form the latest_any_kind rule picks as latest (f<form_id>), whether or not it has text — the same tie rule as canonical, so on same-day versions it is the one the server chose. Equals canonical's id when defaultBasis is 'current'; null for 'no_known_form'. Null on the legacy source, which has no such rule."
    latestDocumentId: String
    # lazy fields (DataLoader / repo, not on the base row):
    canonical: LegalDocument
    summary: LegalActSummary
    aliases: [String!]!
    citationKeys: [LegalCitationKey!]!
    "legal_v2 only: the warnings the act page shows, each with its official Portal link (owner, 2026-11-29: public with warnings). Only what the other fields cannot express: newer_version_not_served (only when newerNotAvailable is 0), text_may_differ, annex_not_served. Empty when none, and on the legacy source."
    notices: [LegalActNotice!]!
    "legal_v2 only: the act's Felul placement in the current published insights layer, else the class given to an act loaded after it. Null on the legacy source, for an act neither places and for one with a withheldReason."
    felul: LegalActFelul
    "Whether the act page may be indexed (owner, 2026-12-04). Fails closed: OPEN only for a firm (not weak) placement in rule-making, budget-property-organisation, procedure or reports-notices, in the current insights layer or among the classes given to acts loaded after it; CLOSED for every other group (individual and court included), a weak or missing placement, the legacy source, and an act whose masthead (the subtitle or a plain line under the title) holds a form of address, a citizenship decision or the correction of an award on any of its served forms (owner, 2026-12-25). OPEN means only that these rules passed: it does not check the act's text for masked CNPs. Null only when a read failed, of the placement or of the title lines (an errors entry says why): read null as CLOSED."
    indexing: LegalActIndexing
    "Why indexing is OPEN or CLOSED, decided with it (owner, 2026-12-04): OPEN for an OPEN act; PERSON_MARKER when a served form's masthead holds a form of address, a citizenship decision or the correction of an award (the acts the client noindexes); else the category's reason: INDIVIDUAL, COURT, WEAK (any group placed on a weak basis), UNPLACED, OTHER_GROUP (a group not allowlisted), NOT_PLACED (neither in the current insights layer nor classed since), LEGACY_SOURCE; or SEVERAL_ACTS (see withheldReason), before any other. The masthead is read only for a category-open act, so a category-closed act keeps its category reason. Null only when a read failed (an errors entry says why): fail closed. Treat a value you do not know as closed."
    indexingReason: LegalActIndexingReason
    "Exact number of the act's document expressions (act_documents rows)."
    versionCount: Int!
    "Incoming modifica/completeaza references on the act, of any date — the §5.2-C honesty badge. References, not distinct amending acts or legal changes, and not dated against any one expression. It also counts the judicial court references the timeline omits (I-28)."
    amendedAfterPublication: Int
    "Which version the served text/summary actually is (§5.2-C). Batched per request."
    versionProvenance: LegalVersionProvenance!
    "The same fact rendered in Romanian, ready to show next to any text answer."
    textProvenance: String!
    "The act's document expressions, canonical first, capped at 1000 (the largest act holds 243); fewer than versionCount means the list is truncated."
    documents: [LegalDocument!]!
    "The citation/amendment graph, keyset-paged on the act_references PK (sourceDocumentId, refIndex) — the cursor is bound to direction + relation set, page cap 199. endCursor is the last edge's REAL cursor on every page (resume with after); IN edges arrive in deterministic PK order, grouped by citing document. totalCount is deliberately null: a bounded read must not claim a hub's fan-out (act-detail.md 9.1)."
    links(
      direction: LegalLinkDirection!
      relation: [LegalRelation!]
      first: Int = 50
      after: String
    ): LegalReferenceConnection
    "Incoming ANCHORS — links the portal itself asserts in citing documents' text (document_link_edges). A DIFFERENT graph from links: anchors are source assertions at mark grain, links are LLM-inferred normative relations; they disagree by construction and both disagreements are informative. Real totalCount; keyset-paged."
    incomingAnchors(first: Int = 50, after: String): LegalIncomingAnchorConnection
    "The act's stored status events merged with its incoming modifica/completeaza/abroga references: one entry per changing act, kind of change and day, whether the act's references, the Portal's event or both say it. References whose act we do not hold, Gazette events and events without an act keep entries of their own, except the Portal's bare mark of a repeal whose act is known; every reference stays in links. A repeal reference is labelled 'abrogare, posibil parțială, prin …' unless a held text names its act as the whole repeal, or the Portal marks the act as repealed and this is the only act linked as repealing it (not counting court decisions and references to a fragment); the law that rejected an ordinance is labelled 'respingere prin …' (relation RESPINGE in links), and a decree is never said to repeal an ordinance. A total repeal event read from a link is served by the same rule. A whole repeal that only a held text states (field repeal) has a line too; an act the previous corpus lacks has that line alone, with timelineComplete false, or null without one. A judicial court decision's modifica/completeaza reference to an act that is not itself a court decision is omitted: the decision cites a change, it does not make one (I-28). Administrative-court, court-on-court and repeal references stay; every reference stays in links(direction: IN)."
    timeline: [LegalTimelineEntry!]
    "False when the timeline reached its bound (10,000 amendment references or status events) and is incomplete; every act is complete today (largest 3,200)."
    timelineComplete: Boolean
    "links, incomingAnchors, timeline and timelineComplete are BRIDGED on the legal_v2 source: null (unknown) when the previous corpus does not hold the act, never an empty, complete history. legal_v2 only: the act's document id for an old Portal page id (or an f<form_id> of this act), through the page's preferred route, loaded or not; null when the page names no form of this act."
    resolveDocument(documentId: String!): String
  }

  "One incoming anchor occurrence. charStart/charEnd locate it in the CITING document's rendered text; linkText is the anchor's own words on the source page."
  type LegalIncomingAnchor {
    "Keyset paging key only — minted per compile, never a stable identity. The natural key is (sourceDocumentId, ordinal)."
    edgeId: BigInt!
    sourceDocumentId: String!
    "The citing act (batched loader; null for a document without an act row)."
    sourceAct: LegalAct
    sourceNodePath: String
    ordinal: Int!
    linkText: String
    "e.g. 'art. 5' when the anchor points at a provision, not the whole act."
    targetFragment: String
    "The resolved node path in OUR corpus when the fragment is held (held_fragment_resolved)."
    targetNodePath: String
    targetResolution: String
    charStart: Int!
    charEnd: Int!
  }
  type LegalIncomingAnchorEdge {
    node: LegalIncomingAnchor!
    cursor: String!
  }
  type LegalIncomingAnchorConnection {
    edges: [LegalIncomingAnchorEdge!]!
    pageInfo: PageInfo!
    "The REAL count of public incoming anchors — never the page size."
    totalCount: Int!
  }

  "A document expression of an act. documentId is TEXT (never BigInt). moPart/moNumber/moDate are best-effort hints (the authoritative act↔MO join is mo_act_publications.act_id — owned by 06)."
  type LegalDocument {
    documentId: String!
    actId: BigInt!
    versionKind: String!
    versionDate: Date
    isCanonical: Boolean!
    den: String
    title: String
    issuerRaw: String
    publicationRaw: String
    entryIntoForce: Date
    firstPublicationDate: Date
    statusMarkers: [String!]!
    extractionStatus: String
    compatibilityTier: String
    moPart: Int
    moNumber: String
    moDate: Date
    "legal_v2 only: text is published for this form (and public)."
    readable: Boolean
    "legal_v2 only: 'unofficial_consolidation' on every consolidation — show the Portal's consolidation caveat (LEG-X3AV) wherever its text is shown."
    caveat: String
    "legal_v2 only: the Portal's own consolidation label as written, and its date (where filled)."
    portalLabelRaw: String
    portalLabelDate: Date
    "legal_v2 only: a capture claims this form and is held, conflicting or unresolved."
    held: Boolean
    "legal_v2 only: the form's key within its act (e.g. 'cons:2024-01-01')."
    formKey: String
    "legal_v2 only: the form's Portal page (its newest bound capture), for the portal link."
    sourceUrl: String
    "Render availability (null = never compiled). The artifact BODY travels only over the cacheable REST route GET /api/v1/legal/documents/{documentId}/render."
    render: LegalRenderInfo
    "legal_v2 only: the line under the title of this form's served text that says what the act is about (often 'privind ...'), CNPs masked, on one line, without the footnote signs at its end. Null unless the act's indexing is OPEN (decision 2026-12-04, personal-data's ruling), and on an OPEN act null when a line under the title holds 11 or more digits in a row, a person marker, a word that stands before a name, a given name next to another name word, or a name after words such as 'persoanei fizice'. Also null when the form serves no text, its first component is text-only, or no single line there says it (none, only a note on the version, only the citation of an act, several, or the plain line of a correction)."
    subject: String
  }

  "TLDF render availability. On legal_v2, only a public whole unit or a dated consolidation with a public, slot-bound header and body can be served. Availability includes not_loaded, composition_not_served, label_missing, and source_not_bound."
  type LegalRenderInfo {
    documentId: String!
    renderStatus: String!
    privacyClass: String!
    "Opaque identity of the served generation (document, load run or receipt, compiler version), derived from no text; empty when nothing is served. Equal tokens mean the same generation."
    generationToken: String!
    textSha256: String!
      @deprecated(
        reason: "Use generationToken. Since the API masks CNPs this carries the same opaque token, never a hash of the text."
      )
    compilerVersion: String!
    compiledAt: String!
    "Physical chunk count; null when a generation exists but render rows are missing (inconsistent — the REST route answers 409)."
    chunkCount: Int
  }

  "legal_v2: an act's Felul placement (legal_v2_analytics: the current published layer, else the class given to an act loaded after it)."
  type LegalActFelul {
    group: String!
    kind: String!
    "The placement rests on one of the layer's own weak bases: read it as uncertain (never OPEN)."
    weak: Boolean!
  }

  "Whether an act page may be indexed (decision 2026-12-04). See LegalAct.indexing."
  enum LegalActIndexing {
    OPEN
    CLOSED
  }

  "Why an act is OPEN or CLOSED for indexing (decision 2026-12-04). See LegalAct.indexingReason."
  enum LegalActIndexingReason {
    OPEN
    PERSON_MARKER
    INDIVIDUAL
    COURT
    WEAK
    UNPLACED
    OTHER_GROUP
    NOT_PLACED
    LEGACY_SOURCE
    SEVERAL_ACTS
  }

  "Version provenance for a served text (§5.2-C). The corpus is published-form text only: version_kind is original|corp|stub-header|republicare and consolidare rows do not exist yet, so latestConsolidation* reads null/false until the consolidation-timeline lane loads them."
  type LegalVersionProvenance {
    "The canonical document's version_kind ('' when the act has no canonical document)."
    versionKind: String!
    versionDate: Date
    "The legislatie.just.ro deep link — where the consolidated form can be checked. Never our own act page, which serves this same published text."
    sourceUrl: String
    "Incoming modifica/completeaza references on the act, of any date: not distinct amending acts or legal changes, and not dated against this text (Legea 95/2006, republished 2015-08-28: 106 of its 292 come from earlier-dated sources). It also counts the judicial court references the timeline omits (I-28). Null on the legal_v2 source when the previous corpus does not hold the act (unknown, not zero)."
    amendedAfterPublication: Int
    latestConsolidationDate: Date
    "False while a consolidation is only a timeline anchor we have not fetched."
    latestConsolidationLoaded: Boolean!
    "legal_v2 only: the served form's document id (f<form_id>)."
    documentId: String
    "legal_v2 only: 'unofficial_consolidation' on a consolidation (LEG-X3AV)."
    caveat: String
    "legal_v2 only: the Portal's consolidation label as written, and its date."
    portalLabelRaw: String
    portalLabelDate: Date
  }

  type LegalActSummary {
    documentId: String!
    description: String
    summary: String
    plainLanguageSummary: String
    documentCategory: String
    domains: [String!]!
    affectedAudiences: [String!]!
    keywords: [String!]!
    keyDates: JSON
    penaltiesMentioned: Boolean
    fiscalImpact: String
    confidence: Float
  }

  type LegalCitationKey {
    actType: String!
    actNumber: String!
    actYear: Int!
    issuerSlug: String!
  }

  "legal_v2: one warning of an act page (legal_v2.act_notice, the published set)."
  type LegalActNotice {
    "newer_version_not_served | text_may_differ | annex_not_served"
    kind: String!
    "The official Portal page to verify on (legislatie.just.ro). Never our own page."
    portalUrl: String!
    pageId: String!
    "The form concerned (f<form_id>), when it is one of the act's forms."
    documentId: String
    "newer_version_not_served only: the newest date the Portal lists, its label and how many versions are newer."
    newestListedDate: Date
    newestListedLabel: String
    newerVersions: Int
  }

  type LegalReferenceEdge {
    sourceDocumentId: String!
    refIndex: Int!
    relation: LegalRelation!
    targetRaw: String!
    targetClass: String!
    "Resolved domestic act (DataLoader by act_id; tolerates dangling → null)."
    targetAct: LegalAct
    targetExternalAct: LegalExternalAct
    targetFragment: String
    resolution: String!
    confidence: Float
    "For incoming edges: the citing act (DataLoader by act_id)."
    sourceAct: LegalAct
  }
  type LegalReferenceConnection {
    edges: [LegalReferenceEdge!]!
    pageInfo: PageInfo!
    "Always null by design (act-detail.md 9.1): a bounded read cannot know a hub's true fan-out and must not claim to. Page with pageInfo.endCursor instead."
    totalCount: Int
  }

  "A merged act timeline entry (status events + amendment edges, LG-2; a judicial court decision's modifica/completeaza reference to a non-court act is not an amendment edge, its repeal references stay, I-28)."
  type LegalTimelineEntry {
    "'amendment' when a reference says it (a Portal event may say it too), else 'status_event'."
    kind: String!
    effectiveDate: Date
    "In Romanian, e.g. 'modificare prin Legea nr. 96/2006' or 'abrogare totală'."
    label: String!
    "What the label says, for a line in another language: modificare | completare | respingere | abrogare-totala | abrogare-posibil-partiala, or the stored kind of the event."
    change: String!
    "The act that the label names; null for an event."
    actCitation: String
    "How many different parts of this act the references name; 0 when they name none."
    parts: Int!
    "'portal' | 'monitorul-oficial'; null when only references or a held text say it."
    eventSource: String
    relatedActId: BigInt
    evidence: JSON
  }

  "A raw status event. eventSource is 'portal' | 'monitorul-oficial' (06 contributes rows; this type reads both)."
  type LegalStatusEvent {
    eventId: BigInt!
    actId: BigInt!
    eventKind: String!
    effectiveDate: Date
    sourceActId: BigInt
    evidence: JSON!
    eventSource: String!
  }

  "One global-feed entry: a status event + the affected act's identity, read in the same statement (no lazy fan-out)."
  type LegalRecentChange {
    eventId: BigInt!
    "abrogare-totala | modificare | promulgare | … (act_status_events.event_kind)."
    eventKind: String!
    effectiveDate: Date
    "Which pipeline recorded the event: 'portal' | 'monitorul-oficial'. Surfaced honestly, never merged."
    eventSource: String!
    "The acting act's id (e.g. the amending law) when the event records one."
    sourceActId: BigInt
    "The acting act resolved (batched loader — no per-row round-trips); null when the event records none or the id dangles."
    sourceAct: LegalAct
    "The event's stored evidence/notes (jsonb; shape varies by source)."
    evidence: JSON!
    "The affected act's identity."
    actId: BigInt!
    actNaturalKey: String!
    displayCitation: String!
    status: LegalActStatus!
  }
  type LegalRecentChangeEdge {
    node: LegalRecentChange!
    cursor: String!
  }
  type LegalRecentChangeConnection {
    edges: [LegalRecentChangeEdge!]!
    pageInfo: PageInfo!
    "Real filtered count, resolved lazily (only when selected); null when the count fails — never the page size."
    totalCount: Int
  }

  "A document TOC entry (document_nodes v2, role IS NULL headings only). Stable key is (documentId, path) — node ids are recompile-scoped and never served. charStart/charEnd locate the entry in the rendered clean text (UTF-16 units) for chunk-targeted fetches."
  type LegalOutlineEntry {
    documentId: String!
    path: String!
    nodeKind: String!
    label: String
    numberKey: String
    numberSystem: String
    "parsed | unparsed | ambiguous — an unparsed number is reported, never faked."
    numberStatus: String
    "Fixed grammar-rank indent depth (carte=1 … articol=7; anexa restarts at 1)."
    depth: Int!
    orderIndex: Int!
    charStart: Int
    charEnd: Int
  }

  type LegalOutlineConnection {
    entries: [LegalOutlineEntry!]!
    "Opaque keyset cursor; null when the outline is exhausted."
    next: String
  }

  type LegalExternalAct {
    externalActId: BigInt!
    identityKey: String!
    displayCitation: String!
    kind: String!
  }

  "A passage a search found; charStart/charEnd locate it in the document's rendered clean text (REST render route). legal_v2: checked against the text served now. snippet is null where a result list does not carry the passage. nodePath and nodeLabel are null for text that stands in no provision."
  type LegalSectionHit {
    act: LegalAct!
    documentId: String!
    sectionKey: String!
    articleNumber: String
    nodeLabel: String
    nodePath: String
    charStart: Int
    charEnd: Int
    snippet: String
    portalDeepLink: String
    score: Float!
    "legal_v2 only: the form whose text the hit was verified against — its document id, kind, caveat, Portal label and date, source URL (LEG-X3AV)."
    servedForm: LegalVersionProvenance
  }

  "A doc-channel topical hit."
  type LegalDocHit {
    act: LegalAct!
    summary: LegalActSummary
    score: Float!
  }

  "The hybrid search result. caveats carries the §5.2-C honesty + semantic-gate notes."
  type LegalSearchResult {
    acts: [LegalDocHit!]!
    sections: [LegalSectionHit!]!
    caveats: [String!]!
    "WHICH path answered: 'opensearch' | 'postgres'. The two have different guarantees — the engine knows real totals, the Postgres path returns a bounded slice (except an identifier answer, which counts the citation's holders; see actsTotal) — so the client is told rather than left to assume."
    engine: String!
    "Real match count for the acts channel; NULL when the answering path cannot count (never the page size)."
    actsTotal: Int
    "Real match count for the sections channel; NULL when that channel did not run or cannot count."
    sectionsTotal: Int
    "False when a total is a lower bound, or when the path cannot count at all."
    totalsExhaustive: Boolean!
    "True when a leg the request wanted could not run (missing index, embedder down). caveats says which, in Romanian."
    degraded: Boolean!
    "Index build stamp (_meta.built_at) behind the answer; null on the Postgres path."
    asOf: String
    "Engine hits the database REFUSED to hydrate — non-canonical, absent, or failing a privacy gate — and so MISSING from this page. Non-zero means the list is shorter than the engine's ranking; a silently shortened page is indistinguishable from a genuinely small result set. On the Postgres path 0, except an identifier answer whose act card could not be read."
    unhydratedHits: Int!
  }

  type LegalActConnection {
    edges: [LegalActEdge!]!
    pageInfo: PageInfo!
    totalCount: Int
  }
  type LegalActEdge {
    node: LegalAct!
    cursor: String!
  }

  "A name→value discovery hit (kernel ResolveHit shape, module-local SDL projection)."
  type LegalResolveHit {
    kind: String!
    value: String!
    label: String!
    score: Float
    hint: String
  }

  extend type Query {
    "An act by numeric act_id, or by a citation exactly one act holds: one bare citation (type, number/year: 'legea 227/2015') or, on legal_v2, the everyday name of a law ('codul fiscal', 'codul rutier'), which is the law that carries it today. 'HG' and 'Hotărârea Guvernului' name a decision of the Government alone. A citation several acts hold (ordinul 1/2020: seven issuers), or input with further words (issuer, a second citation, a title fragment), is an error that lists the candidates; pass actId (legalResolve(dim: act) lists them too)."
    legalAct(actId: BigInt, citation: String): LegalAct
    "Acts directory. Cursor-only (223k acts); default sort in_degree desc."
    legalActs(
      filter: LegalActsFilter
      sort: LegalSortKey = IN_DEGREE
      dir: LegalSortDir = DESC
      first: Int = 20
      after: String
    ): LegalActConnection!
    "Grouped act counts for the landing grid / facets — ONE query instead of one per cell. filter has the exact legalActs semantics (same spec-compiled WHERE); counts are facet-SCOPED to it, so a bucket equals legalActs(filter + that key).totalCount only when the grouped dimension is UNCONSTRAINED in the filter — filtering the grouped dimension scopes the grid, it does not re-derive it. PARTITION CONTRACT — read before summing buckets: STATUS and ACT_TYPE partition the corpus (single always-present values; served buckets + otherCount sum to totalCount). ISSUER and YEAR are disjoint but OMIT acts with no issuer/year, so they can sum below it. DOMAIN OVERLAPS: domains is a multi-value tag (~2.26 per summarized act, measured 2026-08), an act counts once per domain it carries, and DOMAIN buckets sum ABOVE the act total — never read the 16-cell grid as a partition. DOMAIN reads ONLY the canonical document's summary — the same rows the legalActs domain filter sees; domains asserted only by non-canonical versions are deliberately not counted. NULL group keys are omitted. topN caps the served buckets (default 20 — DOMAIN and STATUS arrive complete; max 100, YEAR 300 so the full year histogram stays requestable); a cut list is flagged via bucketsTruncated + otherCount, never silently short. Ordered count desc, key asc."
    legalActCounts(
      groupBy: LegalCountDimension!
      filter: LegalActsFilter
      topN: Int
    ): LegalActCountsResult!
    "The global date-ordered status-event feed ('Modificări'). Ordered by EFFECTIVE date, so the feed can LEAD with future-dated, not-yet-in-force events (8 rows dated 2027 sit on top of the unfiltered feed, measured 2026-08) — pass until = today for only-already-effective changes. since/until are INCLUSIVE YYYY-MM-DD bounds on effective_date. 21,266 of 84,484 events (25.2%, measured 2026-08) have NO effective_date: they trail the feed (at first:20 they start around page 3,161) and ANY since/until window excludes them — undatedOnly: true serves exactly that cohort (combining it with a window is rejected: the intersection is empty by construction). kinds narrows event_kind — omit it for all kinds; an explicit empty or blank-only list is rejected, never read as 'everything'. eventSource scopes to one pipeline: 'portal' | 'monitorul-oficial'. Keyset on (effective_date desc, event_id desc); the cursor is bound to the filter."
    legalRecentChanges(
      since: String
      until: String
      kinds: [String!]
      eventSource: String
      undatedOnly: Boolean
      first: Int = 20
      after: String
    ): LegalRecentChangeConnection!
    "Retrieval: identifier router first — a q that is exactly one citation (type, number/year, nothing else), with no filter and not on the sections channel, answers with every act holding that citation number, repealed ones too whatever includeHistorical says (known to be in force first, repealed last, the status in caveats), up to limit, ambiguity named in caveats; actsTotal counts those holders exactly (null and totalsExhaustive false when more than 25 hold the number); then the OpenSearch engine when this deployment has an index — BM25 over legal-acts/legal-sections fused with the section kNN leg by app-layer RRF, keys-only, hydrated from Postgres. Without an index the bounded Postgres path answers and says so via the engine field. An engine that FAILS errors; it is never silently replaced by a lexical scan. A filter the engine cannot express is refused, not widened."
    legalSearch(
      q: String!
      filter: LegalActsFilter
      channel: LegalRetrievalChannel = auto
      includeHistorical: Boolean = false
      limit: Int = 20
    ): LegalSearchResult!
    "Document TOC: role-null heading nodes in document order, keyset-paged. THE outline authority — the reader derives no structure from render blocks."
    legalDocumentOutline(
      documentId: String!
      maxDepth: Int = 3
      first: Int = 200
      after: String
    ): LegalOutlineConnection!
    legalExternalAct(externalActId: BigInt!): LegalExternalAct
    "Resolve a free-text query to a filter value (citation→actId, name→issuerSlug, label→domain/category)."
    legalResolve(dim: String!, q: String!, limit: Int = 10): [LegalResolveHit!]!
  }
`;

export const legalTypeDefs = `${objectsAndQuery}\n\n${filterInputs}`;
