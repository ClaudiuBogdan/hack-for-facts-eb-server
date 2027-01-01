/**
 * Parliament module — GraphQL SDL slice (plan 04 §6). All types `Parliament*`-
 * prefixed (§14.8); extends root `Query` + `type Entity`. Filter inputs are
 * GENERATED from the §7 specs via the kernel `toGraphQLInput(spec)` so
 * REST/GraphQL/MCP never drift. Kernel scalars (`Date`, `BigInt`, `JSON`,
 * `PageInfo`, `Entity`) are referenced, never redefined.
 *
 * vote_records (4.13M) is reachable ONLY through a vote or a member connection —
 * there is no root ballots field (§3.1.2). Heavy paths are cursor connections;
 * member/bill lists are offset pages with a bounded total.
 *
 * AI METADATA (B1): the `aiMetadata` fields on ParliamentBill / ParliamentControlItem
 * are AI-GENERATED, NON-AUTHORITATIVE (trust_class inference_only_label; enrichment
 * gate publishable=false). Exposed by explicit user decision for client display only.
 * These fields must never become search facets, filters, or index body.
 *
 * ENUM strategy: vote choices, control types, statuses, roles carry DB-native
 * string values. To avoid a brittle UPPER_SNAKE round-trip for the long open
 * lists (roles, statuses, relationship_kind), those are typed `String` in the SDL
 * (documented), while the small CLOSED, surface-defining sets (chamber, outcome,
 * vote choice, control type, resolve dim, person confidence) are GraphQL enums.
 *
 * CLIENT GAP AUDIT (2026-06-17, vs live prod). Six client-flagged gaps:
 *   IMPLEMENTED (data exists in prod, now exposed):
 *     1. ParliamentBallot.constituencyName — JOIN members.constituency_name (261/277
 *        resolved on cdep:29892); client vote-detail "județ" column.
 *     2. ParliamentBill.statusText + .billType — bills.attrs status_text /
 *        procedure.tip_initiativa (real source classification, was attrs-only).
 *     4a. ParliamentMember.profileUrl — attrs.profile_url (public CDEP/Senate page).
 *   DOCUMENTED source-data gaps (NO prod data — a scrapper/data-platform task, not API):
 *     3. Member electionResult / officialPortraitUrl — absent in parliament.*.
 *     4b. Member contact email/phone/photoUrl + OFFICIAL mandate start/end — absent.
 *        (group_membership_intervals.valid_from/to exist but are derived_from_votes,
 *        NOT official mandate dates — already surfaced as ParliamentGroupInterval.)
 *     5. Group colour / shortName — parliamentary_groups.attrs is empty {}; the
 *        client palette stays a UI concern.
 *     6. Vote type deschis/secret — no column/flag; all stored votes are electronic
 *        roll-call (open by nature); the client "deschis" default is correct.
 */

import { toGraphQLInput } from '@/modules/shared/index.js';

import { speechSearchFilterSpec } from '../../core/speech-search-query.js';
import {
  billsFilterSpec,
  controlItemsFilterSpec,
  memberSpeechesFilterSpec,
  memberVotesFilterSpec,
  membersFilterSpec,
  parliamentSpeechesFilterSpec,
  stenogramSessionsFilterSpec,
  VOTE_KINDS,
  votesFilterSpec,
} from '../filters/specs.js';

const votesFilter = toGraphQLInput(votesFilterSpec);
const memberVotesFilter = toGraphQLInput(memberVotesFilterSpec);
const memberSpeechesFilter = toGraphQLInput(memberSpeechesFilterSpec);
const speechSearchFilter = toGraphQLInput(speechSearchFilterSpec);
const speechesFilter = toGraphQLInput(parliamentSpeechesFilterSpec);
const stenogramSessionsFilter = toGraphQLInput(stenogramSessionsFilterSpec);
const membersFilter = toGraphQLInput(membersFilterSpec);
const billsFilter = toGraphQLInput(billsFilterSpec);
const controlFilter = toGraphQLInput(controlItemsFilterSpec);

/**
 * RENDERED from VOTE_KINDS, exactly like the filter inputs above, so the enum a
 * client can read on ParliamentVote.kind and the vocabulary the kind FILTER
 * accepts are the same list — adding a bucket cannot update one and miss the
 * other.
 */
const voteKindEnum = `enum ParliamentVoteKind {\n${VOTE_KINDS.map((k) => `  ${k}`).join('\n')}\n}`;

const objectsAndQuery = /* GraphQL */ `
  enum ParliamentChamber {
    camera_deputatilor
    senat
    comun
  }
  enum ParliamentVoteOutcome {
    adoptat
    respins
  }
  "A statement about the COUNTS ONLY. It says nothing about whether the bill passed — the motion being voted may itself be a rejection."
  enum ParliamentTallyRelation {
    for_exceeds_against
    for_does_not_exceed_against
  }
  enum ParliamentVoteChoice {
    pentru
    impotriva
    abtinere
    nu_a_votat
  }
  enum ParliamentVotePositionStatus {
    confirmed
    conflicting_choice
    unknown_marker
    identity_conflict
  }
  enum ParliamentControlType {
    question
    interpellation
    question_or_interpellation
    interpellation_pm
    political_declaration
  }
  enum ParliamentPersonConfidence {
    high
    medium
    low
  }
  enum ParliamentFilterDim {
    group
    person
    constituency
    recipient
    control_type
    outcome
    chamber
  }
  enum ParliamentBillSort {
    updated_desc
    updated_asc
    title_asc
    title_desc
  }
  "Vote sort. voteDate (default) is chronological. voteKey is a STABLE id order, NOT chronological — senat vote keys are UUIDs that sort lexically; use voteDate for time order."
  enum ParliamentVoteSort {
    voteDate
    voteKey
  }
  "Sort direction (Parliament*-prefixed to avoid a cross-module collision; the kernel base SDL has no SortDir — LegalSortDir/JudicialSortDir are the same shape, module-local)."
  enum ParliamentSortDir {
    ASC
    DESC
  }

  type ParliamentGroup {
    groupId: ID!
    "Chamber of this group row. An empty string means a party-level / cross-chamber aggregate (the whole-parliament parliamentGroups list sums a party across both chambers); a non-empty value is a per-chamber group."
    chamber: String!
    name: String!
    memberCount: Int
  }
  type ParliamentGroupInterval {
    groupId: ID!
    group: ParliamentGroup
    validFrom: Date!
    validTo: Date
    source: String!
    voteCount: Int
  }

  type ParliamentCareerTotals {
    mandates: Int!
    votes: Int!
    initiatives: Int!
    speeches: Int!
  }

  type ParliamentPerson {
    personId: ID!
    canonicalName: String!
    normalizedName: String!
    birthDate: Date
    confidence: ParliamentPersonConfidence!
    "Canonical CDep mandate page for this person cluster (source-traceability §6). Null on rows the backfill has not reached."
    sourceUrl: String
    mandates: [ParliamentMember!]!
    groupIntervals: [ParliamentGroupInterval!]!
    careerTotals: ParliamentCareerTotals!
  }

  type ParliamentMember {
    mandateKey: ID!
    chamber: String
    legislature: String
    fullName: String
    normalizedName: String
    groupName: String
    group: ParliamentGroup
    constituencyName: String
    birthDate: Date
    "Public CDEP/Senate profile-page URL (attrs.profile_url). NOT a contact email/phone/photo — those have no source."
    profileUrl: String
    "Official CDep/Senate CV PDF (present for a minority of members)."
    cvPdfUrl: String
    "SC-1 seat lifecycle: true = currently-seated. For chamber composition / current rosters ONLY — does NOT affect this member's vote/initiative/control attribution (a superseded or deceased member keeps every attributed row)."
    isCurrent: Boolean!
    "Date the seat ended early (resignation/death/…); null if still seated or ran full term."
    mandateEndDate: Date
    "Why the seat ended early (e.g. demisie, deces); null if still seated."
    mandateEndReason: String
    person: ParliamentPerson
    groupIntervals: [ParliamentGroupInterval!]!
    "Activity totals. NULLABLE ON PURPOSE: these are ancillary to the member's identity, so a read failure returns null (= counts temporarily unavailable) rather than fabricating zeros or 404-ing a member who exists. null NEVER means no-activity — a member with no activity returns an object of zeros."
    activityCounts: ParliamentActivityCounts
    "This member's ballots (cursor; default voteDate desc). The optional filter (voteDate/chamber/outcome/choice) narrows the set; connection.total is then the EXACT filtered count."
    votes(
      first: Int
      after: String
      filter: ParliamentMemberVotesFilter
    ): ParliamentMemberVoteConnection!
    "Per-day voting activity for one calendar year (drives the activity heatmap). Reflects the SAME filter as the votes connection; a voteDate inside filter is rejected — the year argument bounds the range."
    voteActivity(year: Int!, filter: ParliamentMemberVotesFilter): ParliamentMemberVoteActivity!
    controlItems(page: Int, pageSize: Int): ParliamentControlItemPage!
    "This member's speeches, LEGACY offset page (kept for existing callers). For a filterable/searchable, keyset-paginated view use speechesConnection."
    speeches(page: Int, pageSize: Int): ParliamentSpeechPage!
    "This member's speeches (cursor; keyset spokenAt desc, speechKey desc). The optional filter (spokenAt/chamber) and free-text q (title + summary + verbatim transcript) narrow the set; connection.total is then the EXACT filtered count. A turn is one intervention; per-mandate volume can be very large, so this is SQL keyset — always page via the cursor."
    speechesConnection(
      first: Int
      after: String
      filter: ParliamentMemberSpeechesFilter
      "Free-text substring (case-insensitive, diacritic-sensitive) over title + summary + the verbatim transcript. Part of the cursor identity: a cursor minted under one q cannot replay under another."
      q: String
    ): ParliamentMemberSpeechConnection!
    "Per-day speech activity for one calendar year (drives the interventii heatmap). Reflects the SAME filter + q as speechesConnection; a spokenAt inside filter is rejected — the year argument bounds the range."
    speechActivity(
      year: Int!
      filter: ParliamentMemberSpeechesFilter
      q: String
    ): ParliamentMemberSpeechActivity!
    initiatives(page: Int, pageSize: Int): ParliamentInitiativePage!
    declarations: [ParliamentDeclarationMeta!]!
    "Committee seats for this member (B2). cdep seats link by mandate; senate seats via the current-roster join (a current senator's committee memberships). Senate committee coverage is the CURRENT roster ONLY — a historical (non-current) senator returns an empty list by data availability, not by error. Ordered current-first. No group / raw name (PDL-003)."
    committeeMemberships: [ParliamentCommitteeMembership!]!
  }

  type ParliamentActivityCounts {
    votes: Int!
    controlItems: Int!
    speeches: Int!
    initiatives: Int!
    declarations: Int!
  }

  type ParliamentTally {
    pentru: Int
    impotriva: Int
    abtinere: Int
    nuAVotat: Int
    present: Int
  }

  type ParliamentVoteGroupBreakdown {
    groupName: String
    pentru: Int!
    impotriva: Int!
    abtinere: Int!
    nuAVotat: Int!
    "Logical positions with contradictory observed choices. They count as participation but never as a choice."
    conflicting: Int!
    "Unknown source markers or identity-conflict positions. They count as participation but never as a choice."
    unknown: Int!
  }

  type ParliamentBallot {
    positionKey: ID!
    rowIndex: Int!
    memberName: String
    groupName: String
    choice: ParliamentVoteChoice
    positionStatus: ParliamentVotePositionStatus!
    observationCount: Int!
    observedChoices: [ParliamentVoteChoice!]!
    mandateKey: ID
    member: ParliamentMember
    matchMethod: String
    "Constituency (județ) of the resolved member, JOINed from members. null when the ballot is unresolved or the member has no recorded constituency. Flat field — avoids a per-ballot member fetch for the vote-detail județ column."
    constituencyName: String
  }

  type ParliamentVote {
    voteKey: ID!
    chamber: String!
    voteDate: Date
    "The division's date AND clock time exactly as CDep printed it ('DD.MM.YYYY HH:MM', the raw TIME_VOT field stored verbatim). The ONLY source of a time of day — voteDate is a DATE and carries none — so it is what tells two divisions on the same bill on the same day apart. CDep-only: 14,158 of 20,860 votes (67.9%); the Senate feed publishes no time, so a client MUST fall back to voteDate alone and never assume 00:00. Show it as printed; do NOT re-parse it into a timestamp and re-format it in the viewer's timezone, which would invent an offset the source never stated. NOTE for anyone validating this field: voteDate is DERIVED from this string's date prefix, so 'the two agree' (all 14,158 rows) tests the promotion function, not the value."
    voteDateTimeText: String
    title: String
    tally: ParliamentTally!
    "DEPRECATED and MISNAMED — this is NOT the bill's fate. The loader computes it as (pentru greater than impotriva) and nothing else. On a REJECTION motion it therefore inverts: 2,995 of the 3,009 divisions that bill_vote_links calls 'final_rejection' carry outcome='adoptat' (measured 2026-07-28). It is not the result of the vote and can differ from the one the chamber prints: it ignores the constitutional-majority rule, so it is not even a valid 'did the motion carry' test for an organic law. Read tallyRelation for what the number actually says, and voteLinks.role for the procedural meaning."
    outcome: ParliamentVoteOutcome
      @deprecated(
        reason: "Reads as a bill outcome but only compares two counts, and inverts on rejection motions (2,995/3,009). Use tallyRelation for the tally fact and voteLinks.role for the motion; neither, nor the two together, is the bill's fate."
      )
    "What the tally literally says, named for what it measures: whether more members voted 'pentru' than 'impotriva'. Carries NO claim about the bill — a chamber voting to REJECT a bill produces for_exceeds_against. Null when the source published no counts."
    tallyRelation: ParliamentTallyRelation
    "The chamber's OWN LABEL for what this division was about — what cdep.ro prints as 'Subiect vot'. It is whatever the chamber wrote there: a motion ('raport de respingere (a legii)'), a document version ('Text initial'), an amendment and sometimes its author, an article or annexe, a procedural item ('Retragerea de pe ordinea de zi a votului final'), or a debate-time allocation. Read it before title: for a bill-linked division, title is the BILL's title, identical across every division on that bill, so two of them cannot be told apart by title alone. It carries NO claim about whether anything carried: voteLinks.role names the motion and tallyRelation compares the counts, which alone do not decide a law that needs more than half of all members. Extracted from the chamber's own vote header by the display derive; null where no label could be read. COALESCED over two source keys since 2026-08-06: the chamber's short action label where there is one (11,630 votes), else the full printed title (a further 7,753) — the latter is what the free-text vote SEARCH has always matched on, so before this a division could be found by a label the page never displayed. Where both exist the full title contains the short one verbatim (0 exceptions in 11,630), so the shorter, less redundant text is preferred and no division loses a label. Coverage: 11,630 → 19,383 of 20,871."
    voteSubject: String
    "Which bucket of the vote-kind partition this division falls in — the SAME classification the 'kind' FILTER accepts, computed in SQL from one shared rule set, so kind:X returns exactly the rows whose kind reads X. Never null: the partition is exhaustive and 'unclassified' is a served bucket, not a hole. Read it when voteSubject is null, which is the normal case off the legislative bucket (93.4% of legislative divisions carry a subject; 3-8% elsewhere) — there the TITLE is already the motion and the kind is what places it. See the 'kind' filter field for the per-bucket rules, their measured sizes, and the known misfilings."
    kind: ParliamentVoteKind!
    divisionNumber: Int
    "DEPRECATED as the vote-to-bill answer; read resolutionStatus + bill instead. The legacy single-valued column, kept so existing consumers do not break. It disagrees with the resolution contract in BOTH directions: 860 votes the resolver RESOLVED carry a null billKey here, and it carries no statement at all about whether the resolver actually asserted a bill."
    billKey: ID
    "The bill this division was about, and ONLY when the resolver actually asserted one - resolutionStatus 'resolved' or 'adjudicated', taken from resolvedDisplayBillKey. Null for 'unresolved' (the resolver abstained: no evidence), null for 'conflict' (evidence points at 2-3 DIFFERENT dossiers - see voteLinks for the competing observations), and null while a row is unstamped. Do NOT fall back to billKey when this is null: that is precisely the false assertion this field exists to stop."
    bill: ParliamentBill
    "Why the vote-to-bill answer is what it is. 'resolved' (12,512 votes) - asserted, read bill. 'unresolved' (8,341) - the resolver ABSTAINED for want of evidence; this is NOT 'the division had no bill', it is 'we will not claim one', and a reader cannot tell those apart without this field. 'conflict' (18) - the evidence points at two or three different dossiers; voteLinks still shows them as observations but none of them is THE bill. 'adjudicated' - a human decided. Null - the resolver has not stamped this row yet (the derive is all-or-nothing, so a blocked batch leaves whole cohorts unstamped). Measured 2026-08-08."
    resolutionStatus: String
    "How the resolution was reached, for readers who need to weigh it: 'agree' (both event and attrs evidence, 9,448), 'attrs_only' (2,168) and 'event_only' (860) are single-source and uncorroborated, 'agree_disambiguated' (38), 'resolved_by_event_tally' (3), 'no_evidence' (8,341, paired with unresolved), 'conflict_event_ambiguous_no_attrs' (18). Null while unstamped."
    resolutionMethod: String
    "Bill-link OBSERVATIONS for this division, WITH the role of each edge - the only place a vote states what it was procedurally FOR. These are EVIDENCE, not the answer: for the authoritative vote-to-bill statement read resolutionStatus and bill. A vote whose resolutionStatus is 'conflict' still lists 2-3 links here spanning DIFFERENT dossiers (18 votes measured 2026-08-08), and presenting any one of them as the bill would assert something the resolver explicitly refused to. Prefer it to billKey: that column holds at most one bill and carries no role, while 1,502 divisions link to two. Empty for the 8,408 divisions with no bill link at all. IMPORTANT: role names the MOTION ON THE FLOOR, not the result. A final_adoption motion can be voted DOWN (441 links) and a final_rejection motion can FAIL (8). Role and tallyRelation together are still not the bill's fate: some laws need more than half of all members."
    voteLinks: [ParliamentBillVoteLink!]!
    lawReference: String
    "Official cdep.ro / senat.ro page for this division (source-traceability §6). Null on rows the backfill has not reached."
    sourceUrl: String
    tallyMismatch: Boolean!
    groupBreakdown: [ParliamentVoteGroupBreakdown!]!
    "Ballots for this vote (cursor). 'first' is capped at 500 — the measured maximum is 447 public ballots (2026-07-30), and the set remains parent-bound by vote."
    ballots(first: Int, after: String): ParliamentBallotConnection!
  }

  "A member's ballot joined to its vote (the member voting profile row)."
  type ParliamentMemberVote {
    positionKey: ID!
    voteKey: ID!
    chamber: String!
    voteDate: Date
    title: String
    "Our own comparison of the counts: 'adoptat' when more members voted pentru than impotriva. Not the result of the vote or of the bill. Read vote.tally and vote.voteLinks.role."
    outcome: ParliamentVoteOutcome
    choice: ParliamentVoteChoice
    positionStatus: ParliamentVotePositionStatus!
    observationCount: Int!
    observedChoices: [ParliamentVoteChoice!]!
    rowIndex: Int!
    billKey: ID
    vote: ParliamentVote
  }

  "One calendar day of a member's logical positions. Four effective-choice counts plus conflicting and unknown sum to total."
  type ParliamentMemberVoteActivityDay {
    date: Date!
    total: Int!
    pentru: Int!
    impotriva: Int!
    abtinere: Int!
    nuAVotat: Int!
    conflicting: Int!
    unknown: Int!
  }
  "A member's per-day voting activity for one year. availableYears is every year the member has any (filtered) ballot, NOT bounded by the requested year."
  type ParliamentMemberVoteActivity {
    year: Int!
    days: [ParliamentMemberVoteActivityDay!]!
    availableYears: [Int!]!
  }

  type ParliamentMemberSpeechEdge {
    node: ParliamentSpeech!
    cursor: String!
  }
  "A member's speeches (parented by mandate_key; keyset spokenAt desc). total is the EXACT count over the filtered/searched slice."
  type ParliamentMemberSpeechConnection {
    edges: [ParliamentMemberSpeechEdge!]!
    pageInfo: PageInfo!
    total: Int!
  }
  "One calendar day of a member's speeches (the interventii-heatmap cell); proprie + comun = total."
  type ParliamentMemberSpeechActivityDay {
    date: Date!
    total: Int!
    "Turns in this member's own chamber (total - comun)."
    proprie: Int!
    "Turns in a joint sitting (chamber = comun)."
    comun: Int!
  }
  "A member's per-day speech activity for one year. availableYears is every year the member has any (filtered) turn, NOT bounded by the requested year."
  type ParliamentMemberSpeechActivity {
    year: Int!
    days: [ParliamentMemberSpeechActivityDay!]!
    availableYears: [Int!]!
  }

  "The APPLIED depth of a global-speeches q search: TITLE_SUMMARY = title + summary only; FULL_TEXT = additionally the verbatim transcript (speech_texts.full_text). The connection/activity REPORTS what actually ran (the transcript table may be absent or the window too wide); null when no q was given."
  enum ParliamentSpeechSearchDepth {
    TITLE_SUMMARY
    FULL_TEXT
  }

  type ParliamentSpeechEdge {
    node: ParliamentSpeech!
    cursor: String!
  }
  "Global speeches (stenograme; keyset spokenAt desc, speechKey desc). total is the count over the filtered/searched slice, CAPPED at 10,000 — totalEstimated:true means the real total exceeds the cap. searchDepth reports the APPLIED q depth (null when no q)."
  type ParliamentSpeechConnection {
    edges: [ParliamentSpeechEdge!]!
    pageInfo: PageInfo!
    total: Int!
    totalEstimated: Boolean!
    searchDepth: ParliamentSpeechSearchDepth
  }
  "Global per-day speech activity for one year (day shape shared with the member heatmap: proprie + comun = total). availableYears is every year with any (filtered) turn, NOT bounded by the requested year. Without q and mandateKey the counts can be up to about an hour old, or a day when counting fails. searchDepth reports the APPLIED q depth (null when no q)."
  type ParliamentSpeechActivity {
    year: Int!
    days: [ParliamentMemberSpeechActivityDay!]!
    availableYears: [Int!]!
    searchDepth: ParliamentSpeechSearchDepth
  }

  "One calendar day of chamber voting activity (the votes-hub heatmap cell). TWO independent partitions of total: adoptat + respins + faraRezultat, and camera + senat + comun."
  type ParliamentVoteActivityDay {
    date: Date!
    "Divisions held that day within the filtered set — the SAME rows parliamentVotes lists. A DIVISION count, not a ballot count, so a busy day reads in the hundreds rather than the tens of thousands its ballots would."
    total: Int!
    "Divisions where more members voted pentru than impotriva: our own comparison of the counts, not the result of the vote or of a bill."
    adoptat: Int!
    "Divisions with counts where no more members voted pentru than impotriva: our own comparison, not the result of the vote or of a bill."
    respins: Int!
    "Divisions without a count of pentru, so without that comparison (202 rows corpus-wide). NOT 'amânat'."
    faraRezultat: Int!
    camera: Int!
    senat: Int!
    comun: Int!
  }

  "A window the crawl actually covers. Inclusive at both ends."
  type ParliamentVoteCoverageRange {
    from: Date!
    to: Date!
  }

  enum ParliamentVoteGapStatus {
    "Request failed."
    FAILED
    "Request never ran."
    SKIPPED
    "The day's own month calendar listed it and the page returned nothing."
    PARSER_EMPTY
    "Polled, but before the day closed."
    PROVISIONAL
    "The source itself does not publish this day."
    SOURCE_LIMITED
  }

  "A typed gap. A bare date list cannot distinguish 'fetched and empty' from 'never fetched' from 'the source publishes nothing here' — and conflating them is the bug this whole field exists to prevent."
  type ParliamentVoteCoverageGap {
    date: Date!
    status: ParliamentVoteGapStatus!
    reason: String
  }

  """
  What the capture actually covers, so a day we never fetched — or fetched before
  the sitting finished — is never drawn as a quiet day. Derived from the crawl
  ledger on every load, never hard-coded.

  Keyed by (chamber, sourceSystem) rather than chamber alone, because scope is the
  honest name for what the numbers measure: the Senate rows are Senate ELECTRONIC
  PLENARY divisions, and for 46 days of 2020 the Senate voted by telephone roll
  call — minuted, but never published here.
  """
  type ParliamentVoteCoverage {
    chamber: String!
    sourceSystem: String!
    "Human-readable scope, shown to the reader — the chart must not imply it counts every vote."
    scope: String!
    "Where a reader can check this for themselves."
    sourceUrl: String!
    "Earliest day the SOURCE publishes, independent of what we hold (cdep 2006-02-06). This is what makes an uncaptured year askable-but-empty rather than invisible."
    sourceAvailableFrom: Date
    "Earliest day WE polled."
    observedFrom: Date!
    "Latest day we polled."
    observedThrough: Date!
    "Latest day whose record is SETTLED (polled after the sitting closed), as a PREFIX: every observed day at or below it was re-polled. Days after it are provisional — the cdep lane polls each day at 04:30 that same morning, before any sitting can occur, so a zero there is not a confirmed quiet day. NULL means nothing is settled; render it as nothing confirmed, never as everything confirmed."
    finalizedThrough: Date
    "When this coverage row was computed."
    asOf: DateTime!
    "Non-contiguous, because a single [from,to] cannot express a crawl with holes."
    ranges: [ParliamentVoteCoverageRange!]!
    gaps: [ParliamentVoteCoverageGap!]!
  }

  """
  Per-day chamber voting activity for one calendar year (drives the votes-hub
  heatmap). Reflects the SAME filter as parliamentVotes — a voteDate inside filter
  is rejected, the year argument bounds the range. availableYears is every year
  with at least one matching division, NOT bounded by the requested year. coverage
  is NOT bounded by the year either: outside a coverage window there is no data to
  have, and a client that zero-fills there is making a false claim about the record.
  """
  type ParliamentVoteActivity {
    year: Int!
    days: [ParliamentVoteActivityDay!]!
    availableYears: [Int!]!
    coverage: [ParliamentVoteCoverage!]!
  }

  "One calendar day of legislative activity (the bills-hub heatmap cell)."
  type ParliamentBillActivityDay {
    date: Date!
    "Bills whose most recent timeline event (attrs.last_event_date — the same key the default updated_desc sort reads) falls on this day, within the filtered set — the SAME rows parliamentBills lists (canonical views only). A BILL count, not an event count: one square per bill, keyed to the recency date the list cards print as 'Actualizat', so the chart and the list beside it agree. A bill with no dated event at all appears on NO day (it has no last_event_date), so the days can sum below the list total for the same filter."
    total: Int!
  }

  """
  Per-day legislative activity for one calendar year (drives the bills-hub
  heatmap). Reflects the SAME filter as parliamentBills; filter.year stays the
  bill's REGISTRATION year (an orthogonal facet), while the year argument bounds
  the calendar range. Counts are a CURRENT-RECENCY SNAPSHOT, not an immutable
  per-day tally: a bill contributes to exactly one day — its latest event — so a
  bill gaining a new event moves off its old day, and an older day retains only
  the bills untouched since. availableYears is every servable year (1990–2100)
  holding at least one canonical bill's last event — NOT bounded by the requested
  year and NOT filter-bounded (it drives the year picker). No coverage arm: bill
  timelines are captured whole from the dossier page, so there is no crawl-window
  ledger to consult.
  """
  type ParliamentBillActivity {
    year: Int!
    days: [ParliamentBillActivityDay!]!
    availableYears: [Int!]!
  }

  type ParliamentBillEvent {
    "Bill view that contributed this event to the merged dossier."
    sourceBillKey: ID!
    position: Int!
    "Event date; null for ~56% of cdep procedural/committee rows whose source row carries no date (absent at source, NOT a parse gap — M6). Position ordering is always intact, so use position for chronology when eventDate is null."
    eventDate: Date
    eventDateText: String
    description: String
    chamberCode: String
    "DISPLAY-LEGACY, NON-AUTHORITATIVE. Committee name(s) scraped out of the description (M5). Measured 2026-07-28: 4,147 distinct strings for 499 real committees, only 1.9% matching a registry name, and 70.6% longer than 90 chars ('Comisia Buget - finanţe va depune raportul suplimentar până la data de 27.04.2001'). NEVER link or facet on this — use 'links' with linkKind='committee', which resolves from the source anchor at 99.88%."
    committee: [String!]
    voteIdv: String
    docs: JSON

    # ── procedure model (parliament.bill_procedure_steps, 1:1 with this event) ──
    "'step' | 'attachment' | 'unclassified'. The source prints a <tr> per attached document/committee anchor as well as per procedural step — cdep.ro shows 7 procedural rows for bill 23135 while this list faithfully holds 12. An 'attachment' folds UNDER parentPosition; it is never a procedural event. Null until the derive has run: render the row anyway, never drop it."
    rowKind: String
    "For an attachment, the position of the step it belongs to."
    parentPosition: Int
    "Typed procedural kind (referral_report, opinion_received, adopted, rejected, promulgation, …). NULL means the kind has NOT been established — it is not a claim that the step is 'other'. ~91% of cdep and ~88% of senat steps type on a rule."
    stepKind: String
    "Who ACTED: chamber | committee | government | other | unknown. A referral ('trimis pentru raport la: Comisia X') is the CHAMBER acting — the committee is the target and appears in 'links', not here."
    actorKind: String
    "Stage-level edges presented under this step, resolved from source anchors only. Includes edges whose anchor sits on one of this step's attachments, so a committee referenced only by an attachment still reaches the step."
    links: [ParliamentBillStepLink!]!
  }

  "A stage-level edge resolved from a SOURCE ANCHOR the chamber itself printed — never from a name. targetKey is non-null ONLY when resolutionStatus='linked'; otherwise the status says why, and sourceHref stays the human-openable terminator."
  type ParliamentBillStepLink {
    "committee | vote | stenogram | agenda | document | act. 'stenogram' targets a stenogram session key; 'agenda' is a plenary/joint work-programme day (senat.ro reuses its ComisieID parameter for these — 38,741 anchors that are NOT committees)."
    linkKind: String!
    "Resolved key in its own domain (committeeKey / voteKey / sessionKey). Null unless resolutionStatus='linked'."
    targetKey: ID
    sourceHref: String!
    sourceText: String
    "linked | unresolved_registry | out_of_corpus | unresolved. 'unresolved_registry' means the target is REAL but absent from our registry (the Senate committee registry holds 33 of the 183 GUIDs the source references) — a different fact from 'we looked and could not find it'."
    resolutionStatus: String!
    matchMethod: String!
  }
  type ParliamentBillDocument {
    "Bill view that contributed this document to the merged dossier."
    sourceBillKey: ID!
    url: String!
    label: String
    kind: String
    position: Int
  }

  "bill↔legal.acts edge. legalAct is resolved by the KERNEL LegalActByIdLoader (§6.7); a dangling target_act_id resolves to null (never an error)."
  type ParliamentBillActLink {
    relationshipKind: String!
    targetActId: ID
    targetActType: String
    targetActNumber: String
    targetActYear: Int
    "Monitorul Oficial publication key when resolutionStatus='linked_mo': the law is published in MO but absent from the consolidated act registry, so targetActId/legalAct are null. Distinct from hasLaw (registry-resolved 'linked')."
    targetMoActKey: String
    resolutionStatus: String!
    confidenceLabel: String!
    primaryMethod: String!
    legalAct: ParliamentLegalActRef
  }
  "The minimal legal-act ref the kernel loader returns (parliament never reads legal.* itself)."
  type ParliamentLegalActRef {
    actId: ID!
    title: String
    actType: String
  }

  type ParliamentBillVoteLink {
    voteKey: ID!
    vote: ParliamentVote
    billKey: ID
    "The bill this edge points at. Null when the key resolves to no bill row. Reachable from the VOTE side (ParliamentVote.voteLinks), where billKey alone identifies nothing to a reader."
    bill: ParliamentBill
    "What was ON THE FLOOR, not what happened to it: 'final_adoption' is a motion to adopt the bill, which can be and has been voted DOWN. The division's tallyRelation says whether more members voted pentru than impotriva, not whether the motion carried: some laws need more than half of all members."
    role: String!
    resolutionStatus: String!
    confidenceLabel: String!
  }

  type ParliamentBill {
    billKey: ID!
    plxNumber: String
    plxYear: Int
    senateNumber: String
    senateYear: Int
    title: String
    finalLawNumber: String
    finalLawYear: Int
    "RAW source status string (CDEP/Senate status_text, e.g. 'Lege 423/2023 …', 'respins'). May contain glued tokens/typos on the cdep side — use the 'status' FILTER (promulgated/rejected/withdrawn/lapsed/in_progress, v2 2026-07-22) for the normalized lifecycle signal (M11)."
    statusText: String
    "RAW source initiative type (procedure.tip_initiativa, e.g. 'Proiect de Lege …' / 'Propunere legislativa …'), in the source's own words; null when the source has no procedure block. The billType FILTER does not read it: that filter matches initiativeKind."
    billType: String
    "Date of the most recent timeline event (attrs.last_event_date). This is the key the default 'updated_desc' sort uses — exposed so the client can show/verify recency."
    lastEventDate: Date
    "B1 canonicality (§3): true = this bill is in the default-visible set. A bicameral bill is stored under both chambers' keys; the suppressed Senate navetă twin is NON-canonical and EXCLUDED from the default bill list. A deep link to a non-canonical key still resolves via parliamentBill — read canonicalBillKey to notice/redirect to the canonical view."
    isCanonical: Boolean!
    "On a non-canonical (suppressed) twin, the canonical CDep bill_key to redirect to; null on a canonical bill."
    canonicalBillKey: String
    "WHICH chamber casts the final, unappealable vote on this bill (art. 75 of the Constitution) — the single fact that says where the bill's fate is decided. 16,421 of 41,990 bills; null where the source printed none (incl. the 21 rows printing the '-' placeholder). OPEN STRING, NOT an enum: 16,410 rows carry 'Camera Deputaţilor' (13,196), 'Senatul' (2,874) or 'Camera Deputaţilor + Senatul' (340), the other 11 carry the long art.75 sentence instead. On 7 of those 11 the SOURCE ITSELF is corrupt: cdep.ro emits an MP's name run together with the article reference as literal text ('…prevazuta la Emil Bocart.55 alin.2'), with no element boundary to split on — verified in the stored captures for all 11, so this is NOT a parser defect and cannot be repaired by parsing. The remaining 4 are clean, merely long. Match the known vocabulary before rendering; show unrecognised values as plain text or not at all."
    decisionChamber: String
    "The majority this bill needs: 'ordinar' (9,248), 'organic' (5,514), 'constitutional' (3) — source attrs.procedure.caracter, 14,765 bills. Open vocabulary; render an unrecognised value as nothing rather than raw."
    lawCharacter: String
    "The fast track (procedură de urgență). True on 4,697 bills, false on 16,051, null on the 21,242 where the source printed no procedure block. Tri-state ON PURPOSE: the source prints 'da'/'nu' and ONLY those map to true/false, so a value we have not seen reads null instead of silently becoming 'not urgent'. Never collapse null to false."
    procedureUrgency: Boolean
    "Which constitutional text governs the procedure — 'cf. Constitutiei revizuita în 2003' (16,442) or 'cf. Constitutiei din 1991' (4,306). Context for reading the other procedure fields, not a fact about the bill's content."
    procedureRegime: String
    "The bill's OWN statement of what it regulates (attrs.object_of_regulation), as printed by the source. Rare — 1,007 of 41,990 bills (2.4%), averaging 466 characters — but where present it is the most informative sentence about the bill, and the only prose beyond the title. A surface that shows it MUST render cleanly for the 97.6% that have none."
    objectOfRegulation: String
    "What the most recent timeline event actually WAS, alongside the lastEventDate the default sort already uses (20,745 bills, averaging 77 characters). Without it a client can say when a bill last moved but not what happened."
    lastEventDescription: String
    "Date of the bill's FIRST timeline event — when it started moving (20,747 of 41,990 bills). Pairs with lastEventDate: together they bound how long the bill has been in play. Held since acquisition but never served until 2026-08-05."
    firstEventDate: Date
    "Provenance of lastEventDate/lastEventDescription: which lane reported the most recent event. Today the only value is 'votes' (6,081 bills) — meaning the recency signal came from a division rather than from the bill's own printed timeline. Null on the rest. Open vocabulary."
    lastEventSource: String
    "Official cdep.ro project page for this bill (19,029 bills). Part of the four-link set that keeps every bill navigable back to a human-openable source; each may be null independently, because a bill is typically present on one chamber's site and not the other's."
    cdepProjectUrl: String
    "Official senat.ro detail page for this bill (21,242 bills)."
    senateDetailUrl: String
    "Official senat.ro 'fişă' (record sheet) for this bill (19,356 bills)."
    senateFileUrl: String
    "Official senat.ro page listing the opinions/avize on this bill (21,240 bills)."
    senateOpinionsUrl: String
    "The Senate's own code for this bill (21,240 bills) — the join key the Senate agenda lane matches on. Exposed for cross-referencing against senat.ro, not for display."
    senateCod: String
    "The Government's own 'E' registration number for a government-initiated bill (8,852 bills). STRING, not Int — the source stores it as text and a cast would silently null any non-numeric value."
    governmentENumber: String
    "The year of the Government's 'E' registration (8,852 bills). STRING for the same reason as governmentENumber."
    governmentEYear: String
    "DERIVED BY US, NOT PRINTED BY THE CHAMBER: who initiated the bill — 'government' or 'parliamentary', null where the source's list of initiators does not say. Computed by rule from that list; the initiators field on this type returns only the members in it, never the Government. Read initiatorTypeMethod for WHICH rule produced it; present this as our classification, never as a source statement."
    initiatorType: String
    "Confidence in initiatorType. Constant 'high' on every classified bill today, because the only rules in use are deterministic — so it is NOT a graded score and a UI should not render it as one while that holds."
    initiatorTypeConfidence: String
    "WHICH rule produced initiatorType — 'initiators:guvern' or 'initiators:members'. The honesty field: it names the evidence, so a reader can tell why we say what we say. Open vocabulary."
    initiatorTypeMethod: String
    "The bill's stage, from the data side's versioned lifecycle projection (parliament.bill_lifecycle_current): in_progress | promulgated (became law) | rejected | withdrawn | lapsed, or unknown when the projection has no row for the bill yet. The SAME value the status filter matches and parliamentBillStatusCounts groups by, so a row, its filter and its count always agree. statusText stays the source's own words."
    status: String!
    "DERIVED BY THE DATA SIDE, NOT PRINTED BY THE CHAMBER: the initiative kind from the versioned projection parliament.bill_initiative_kind — government | parliamentary | unknown (no classifiable source signal). Unlike initiatorType it covers new bills. The SAME value the billType filter matches, so a row and its filter always agree; unknown matches neither value of the filter. Present it as our classification, with initiativeKindMethod as the evidence."
    initiativeKind: String
    "WHICH rule produced initiativeKind (e.g. initiators:guvern, initiators:members, no_classifiable_source_signal). Open vocabulary: the data side adds and renames rules, so do not branch on a name you do not know."
    initiativeKindMethod: String
    "The date of the promulgation decree, not of publication in Monitorul Oficial, from the decree event in the bill's own timeline or in the other chamber's copy. null when no date is known (read promulgatedAtBasis) and on a bill that is not a law. The two chambers print different dates for some laws, mostly by a week or less."
    promulgatedAt: Date
    "Where promulgatedAt comes from: 'decree_event' | 'twin_decree_event' (the other chamber's copy); or why it is null: 'undated_decree' | 'no_decree'. null on a bill that is not a law, and where the dates are not loaded. Open vocabulary."
    promulgatedAtBasis: String
    "When WE last recorded a change to this bill's source rows — max(updated_at) over the raw project/status/event/registration tables, already selected by the repo but never exposed until 2026-08-05. NOT the date the chamber changed the bill, and NOT a per-bill freshness signal: 34,224 of 41,990 rows share the single 2026-06-28 backfill stamp (a 2010 Senate bill included), and only the small daily tail (107/530/462 rows on 07-24/08-01/08-03) reflects an observed change. Label it as OUR capture time or do not show it."
    sourceUpdatedAt: String
    "Dossier completeness (2026-07-22; root-independent since 2026-08-05): every bill_key whose children are merged into events/documents/initiators/relatedVotes/actLinks/voteLinks — the requested view plus its resolved-pair navetă twin. [billKey] alone when the bill has no accepted twin (incl. ambiguous dup-review groups, which are never blended). Resolves on EVERY parent path (dossier root, list rows, voteLinks.bill), matching the child fields, which are always the dossier union."
    dossierBillKeys: [String!]
    events: [ParliamentBillEvent!]!
    documents: [ParliamentBillDocument!]!
    initiators: [ParliamentMember!]!
    "DEPRECATED — use voteLinks. Since 2026-08-05 relatedVotes reads the accepted dossier view set (requested view + resolved-pair twin) on every parent path, so it no longer drops a twin's own divisions. It still shows only votes whose votes.bill_key points at one of those views — a division linked only through bill_vote_links, or sitting under an unresolved/ambiguous twin group, is still absent — and it still carries no role/resolutionStatus."
    relatedVotes: [ParliamentVote!]!
      @deprecated(
        reason: "Use voteLinks (role-bearing). relatedVotes misses divisions linked only via bill_vote_links and has no role/resolutionStatus, so it cannot distinguish a final-adoption division from a procedural one."
      )
    actLinks: [ParliamentBillActLink!]!
    voteLinks: [ParliamentBillVoteLink!]!
    "AI-GENERATED, NON-AUTHORITATIVE (trust_class inference_only_label; enrichment gate publishable=false). Exposed by explicit user decision for client display only. These fields must never become search facets, filters, or index body."
    aiMetadata: ParliamentAiBillMetadata
  }

  type ParliamentControlItem {
    itemKey: ID!
    controlType: ParliamentControlType
    controlTypeProvenance: String
    title: String
    recipient: String
    itemDate: Date
    responseStatus: String
    "Source-requested answer mode; never evidence that a response exists."
    requestedResponseMode: String
    "Typed observed-response evidence. Null only when the additive projection is absent for this item."
    responseEvidenceState: String
    responseCount: Int!
    responseDocumentCount: Int!
    firstValidResponseDate: Date
    latestValidResponseDate: Date
    recipientCount: Int!
    chamber: String
    authorName: String
    "Official interpelări/întrebări detail page (source-traceability §6). Null on rows the backfill has not reached."
    sourceUrl: String
    member: ParliamentMember
    "AI-GENERATED, NON-AUTHORITATIVE (trust_class inference_only_label; enrichment gate publishable=false). Exposed by explicit user decision for client display only. These fields must never become search facets, filters, or index body. Restricted rows are never served (public only)."
    aiMetadata: ParliamentAiControlItemMetadata
  }
  type ParliamentSpeech {
    speechKey: ID!
    spokenAt: Date
    title: String
    summary: String
    chamber: String
    "Raw source speaker name (as printed in the stenogram). Present even when the speaker could not be matched to a mandate (PM, guests, unmatched names)."
    speakerName: String
    "Speaker mandate key; null for speakers without a parliamentary mandate match (PM, guests, unmatched speakers) — those turns are real data and ARE served."
    mandateKey: ID
    "The resolved member (lazy — one lookup, only when selected). null when mandateKey is null."
    member: ParliamentMember
    "The PERSON behind the mandate — stable across a career spanning several legislatures, unlike the per-legislature mandateKey. Pass it to parliamentPerson. null when mandateKey is null. The typed resolution state and its provenance (speakerResolution / speakerMethod / speakerConfidence) live on the canonical READING BLOCK, not here — reach them via context.segment, so there is exactly one place a resolution is recorded."
    personId: ID
    "Link back to the source stenogram. See sourceUrlKind for how precisely it locates this turn."
    sourceUrl: String
    "'exact' → deep-links this turn (safe to present as an authoritative link). 'lossy_root' → resolves only to the sitting/section root (Senate stenograms carry no per-turn anchor); do NOT present as an exact deep-link to this speech."
    sourceUrlKind: String
    "Verbatim transcript text (parliament.speech_texts). Resolved lazily — only fetched when selected — and null when the transcript is not yet loaded for this turn. Transcript coverage is PARTIAL (a parallel backfill): a null fullText means 'not loaded', not 'no speech'."
    fullText: String
    "True for a CANONICAL contribution (a re-derived reading block, speechKey prefix 'canon:'). PREFER these: a canonical row carries the whole turn and a provable position in the sitting, while a legacy row is an over-split snippet of the same words. false on every legacy row AND on any row read from a database where the canonical stenogram migration is not applied."
    isCanonical: Boolean!
    "The canonical stenogram session (sitting) this turn belongs to — pass it to parliamentStenogramSession for the full ordered transcript. null on a legacy row; use parliamentSpeechContext(speechKey) to resolve a legacy key to its sitting through speech_redirects."
    sessionKey: ID
    "0-based position of this turn in the OFFICIAL printed order of the sitting. null on a legacy row (position is only defined for a canonical reading block). null NEVER means position 0."
    position: Int
    "Canonical context: the reading block, its sitting, and the neighbouring contributions. Resolved lazily; accepts legacy keys through speech_redirects; null when this turn has no canonical mapping yet."
    context: ParliamentSpeechContext
  }

  "How much of the official transcript a capture yields. SOURCE_ONLY = a blank/navigation-only capture: the sitting and its official URL are held and NO reading is served (the DB pins SOURCE_ONLY ⇒ 0 blocks, so it can never claim 'no content' while carrying content)."
  enum ParliamentStenogramAvailability {
    COMPLETE
    PARTIAL
    SOURCE_ONLY
  }
  "Kind of a canonical reading block: someone speaking, the agenda heading the following blocks sit under, an official vote result, or transcript narration/context."
  enum ParliamentStenogramSegmentKind {
    SPEECH
    AGENDA_HEADING
    VOTE_RESULT
    CONTEXT
  }

  "One canonical stenogram session — a captured sitting and the parent of its ordered reading. Counters are a stored shape of the parse (the loader gate re-derives and blocks on drift), so a client can size a sitting without fetching its blocks."
  type ParliamentStenogramSession {
    sessionKey: ID!
    chamber: String!
    "Sitting date. NULL when the source carries no trustworthy date — read sessionDateSource; the date is never inferred."
    sessionDate: Date
    "Provenance of sessionDate: 'stenogram_title' (CDep — parsed from the printed sitting title, because the raw sitting_date column is unusable), 'session_date' (Senate — a real source date), or 'none' (no trustworthy date; sessionDate is null)."
    sessionDateSource: String!
    title: String
    "Official system the capture came from: cdep_stenogram | senat_stenogram."
    sourceSystem: String!
    availability: ParliamentStenogramAvailability!
    "Official transcript URL — always present (a session with no navigable path back to the source is a defect, not a row)."
    sourceUrl: String!
    "SOURCE PRECISION of sourceUrl: 'exact' → deep-links this sitting (safe to present as authoritative); 'lossy_root' → resolves only to the sitting/section root (Senate captures carry no per-turn anchor); 'raw_response' → points at the stored capture, not a live page."
    sourceUrlKind: String!
    "Link to the agenda-owned sitting spine. null is NORMAL — the agenda lane only knows the sittings its own source published; it is not a defect."
    sittingKey: ID
    presidingText: String
    startTimeText: String
    endTimeText: String
    segmentCount: Int!
    speechCount: Int!
    speakerCount: Int!
    "Opaque version token for the stored sitting. It changes whenever the loader rewrites the sitting's stored row (sometimes with no visible change) and is not a hash of the text."
    canonicalDigest: String!
    "Opaque version token for the stored sitting. It changes whenever the loader rewrites the sitting's stored row (sometimes with no visible change) and is not a hash of the text. Null without a capture."
    captureDigest: String
    sourceUpdatedAt: String
    "Shared by every capture of ONE real-world sitting: a joint sitting both houses publish ('joint:<date>'), or a Senate sitting whose transcript got a second key ('senat:<date>:<opening hour>'). Speech counts and lists read a 'senat:' group from its leading capture when that one is public, and a joint sitting from every capture; that changes nothing while no 'senat:' group is marked. Ranked speech search has its own rule. null for a sitting with a single capture."
    duplicateGroupKey: String
    "Within a duplicate group, true for the ONE capture to lead with (decided by the data side on speaker evidence), false for the others; null for a single-capture sitting. parliamentStenogramSessions prefers these captures unless includeAlternateCaptures is set. A speaker found only in another capture can still match there. Every capture stays openable by key."
    isPreferredCapture: Boolean
    "The session keys of the other public captures of the same sitting (empty for a single capture)."
    alternateCaptureKeys: [ID!]!
  }

  "A sitting as a NAVIGATION TARGET: enough to label it and to open its official source, without pretending to be a fetched sitting."
  type ParliamentStenogramSessionRef {
    sessionKey: ID!
    chamber: String!
    sessionDate: Date
    title: String
    availability: ParliamentStenogramAvailability!
    sourceUrl: String!
    "SOURCE PRECISION — do not present a 'lossy_root' URL as an exact deep link."
    sourceUrlKind: String!
  }

  "Previous/next sitting around this one, CHAMBER-SCOPED so the control never jumps between assemblies (a joint 'comun' sitting is a different assembly). Ordering is the same deterministic keyset the sittings list pages by, so stepping and paging always agree. null at the ends of a chamber's history; a non-public neighbour is simply absent."
  type ParliamentSittingNavigation {
    previous: ParliamentStenogramSessionRef
    next: ParliamentStenogramSessionRef
  }

  """
  WHY a turn does or does not carry a speaker identity. Four states, never one
  overloaded null (scrapper migration 20260727T140000):
   - RESOLVED             the speaker is known, and spoke AS a member.
   - NON_MEMBER_CAPACITY  this turn is NOT a member intervention — a minister,
                          secretary of state, official or guest. Deliberately not
                          "not a member": ministers frequently hold a mandate at the
                          same time, and the source is saying they are not speaking
                          under it here. Show a role/guest badge, never a link.
   - AMBIGUOUS            two or more roster candidates survived; we refuse to guess.
   - UNRESOLVED           we could not resolve it and do not claim to know why
                          beyond speakerMethod.
  """
  enum ParliamentSpeakerResolution {
    RESOLVED
    NON_MEMBER_CAPACITY
    AMBIGUOUS
    UNRESOLVED
  }

  "Strength of a speaker-identity claim. Only ever set on RESOLVED / NON_MEMBER_CAPACITY — the two states that make a claim."
  enum ParliamentSpeakerConfidence {
    "Read from the source's OWN printed member id — cdep.ro prints the full mandate key next to the speaker."
    EXACT
    HIGH
    "A labelled name match (Senate only — senat.ro prints no member id anywhere), unique within the legislature's roster."
    MEDIUM
    LOW
  }

  "One canonical reading block, in the OFFICIAL printed order. (sessionKey, position) IS the identity — segmentKey encodes the pair and the database enforces it unique, so the two can never disagree."
  type ParliamentStenogramSegment {
    segmentKey: ID!
    sessionKey: ID!
    "0-based position in the official printed order of the transcript."
    position: Int!
    kind: ParliamentStenogramSegmentKind!
    "The reading block: this turn's paragraphs coalesced in exact source order. NOT a snippet — ParliamentSpeech.summary is the snippet, this is the text."
    text: String!
    textChars: Int!
    "Speaker name AS PRINTED by the official transcript (honorific stripped). NEVER an identity, and null for narration."
    speakerName: String
    "The source's OWN speaker locator (CDep idm) — a raw locator, not an identity."
    speakerRef: String
    "Roster-validated speaker identity. null is the honest, EXPECTED value for guests, ministers, and any speaker the source did not print an id for — a name is never turned into a member."
    mandateKey: ID
    "The resolved member (lazy). null when mandateKey is null."
    member: ParliamentMember
    "The PERSON behind the mandate — stable across a career that spans several legislatures (mandateKey is per-legislature). Pass it to parliamentPerson. null unless speakerResolution is RESOLVED."
    personId: ID
    "WHY this turn does or does not carry an identity. Non-null on every SPEECH block — an unlinked name is never silent about its reason."
    speakerResolution: ParliamentSpeakerResolution
    "Which rule produced speakerResolution, e.g. 'source_member_anchor' (the source printed the mandate) or 'roster_name_unique' (a labelled name match). Recorded even when nothing resolved, so an unresolved turn says which rule gave up."
    speakerMethod: String
    "How strong the claim is. null on AMBIGUOUS/UNRESOLVED, which claim nothing."
    speakerConfidence: ParliamentSpeakerConfidence
    "The canonical serving speech row for this block (SPEECH blocks only)."
    speechKey: ID
    "Source-printed agenda reference in scope (CDep section anchor / Senate agenda GUID)."
    agendaRef: String
    sourceUrl: String!
    "SOURCE PRECISION — same taxonomy as the session's sourceUrlKind."
    sourceUrlKind: String!
  }

  "A sitting plus its ordered reading and its sitting navigation. On THIS root segments is a bounded slice (offset/limit) — totalSegments is always the full public block count, so a client knows whether to page. The REST endpoint GET /api/v1/parliament/stenograms/:sessionKey/transcript returns the COMPLETE reading in one response instead."
  type ParliamentStenogramTranscript {
    session: ParliamentStenogramSession!
    segments: [ParliamentStenogramSegment!]!
    totalSegments: Int!
    navigation: ParliamentSittingNavigation!
  }

  "How a LEGACY speech key was mapped onto the canonical reading. 'exact_segment' carries all three canonical pointers; 'session_only' resolves the sitting alone — the honest coarse answer used when a single block could not be PROVEN, never a guessed turn."
  type ParliamentSpeechRedirect {
    legacySpeechKey: ID!
    sessionKey: ID!
    canonicalSpeechKey: ID
    canonicalSegmentKey: ID
    canonicalPosition: Int
    mappingKind: String!
    "How the mapping was established (e.g. 'cdep_sitting_ids', 'senate_raw_speech_key') — auditable without re-deriving it."
    matchMethod: String!
  }

  "The canonical context of one contribution: its reading block, its sitting (with sittingKey + counters for sitting navigation), and the neighbouring CONTRIBUTIONS — the previous/next SPEECH blocks, not the adjacent printed block, which is usually narration."
  type ParliamentSpeechContext {
    "The key that was REQUESTED (canonical or legacy) — echoed so a client can tell a redirect happened."
    speechKey: ID!
    session: ParliamentStenogramSession!
    "The reading block. null when the requested legacy key resolved only to the sitting (redirect.mappingKind = 'session_only')."
    segment: ParliamentStenogramSegment
    previousContribution: ParliamentStenogramSegment
    nextContribution: ParliamentStenogramSegment
    "Set ONLY when the requested key was legacy and was resolved through parliament.speech_redirects. null for a canonical key."
    redirect: ParliamentSpeechRedirect
  }

  "A range in a text, in UTF-16 code units (JavaScript string offsets); end is not included."
  type ParliamentTextSpan {
    start: Int!
    end: Int!
  }
  "The passage that matches the search best: plain text, never markup. Every number of exactly 13 digits is printed as 13 '#'."
  type ParliamentSpeechExcerpt {
    text: String!
    "The matched words, as ranges in text."
    matches: [ParliamentTextSpan!]!
  }
  "The speech for which a sitting was found."
  type ParliamentSpeechMatch {
    speechKey: ID!
    "0-based position in the sitting's printed order, as on ParliamentStenogramSegment."
    position: Int!
    speakerName: String
    mandateKey: ID
    excerpt: ParliamentSpeechExcerpt
  }
  type ParliamentSpeechSearchHit {
    segment: ParliamentStenogramSegment!
    session: ParliamentStenogramSession!
    "null when the matching passage could not be placed in the text."
    excerpt: ParliamentSpeechExcerpt
  }
  type ParliamentSpeechSearchEdge {
    cursor: String!
    node: ParliamentSpeechSearchHit!
  }
  "Ranked speeches, best match first. No total: any word counts, so most sittings match a common word."
  type ParliamentSpeechSearchConnection {
    edges: [ParliamentSpeechSearchEdge!]!
    pageInfo: PageInfo!
    "The state of the data the search index equals."
    asOf: DateTime!
    "True when asOf is older than the age this server allows; null when it sets none. Results are served either way."
    stale: Boolean
  }
  type ParliamentStenogramSessionEdge {
    "Under a q, the sitting's best matching speech; null otherwise."
    bestSpeech: ParliamentSpeechMatch
    node: ParliamentStenogramSession!
    cursor: String!
  }
  "Without q, sessions sort by sessionDate desc, sessionKey desc (dateless last). total is capped at 10,000 and totalEstimated flags an exceeded cap. With q, total counts the visible list of up to 100 sittings and totalEstimated means the index returned 100 before rechecking."
  type ParliamentStenogramSessionConnection {
    "Under a q, the state of the data the search index equals; null otherwise."
    asOf: DateTime
    "Under a q, true when asOf is older than the age this server allows; null otherwise, or when it sets none."
    stale: Boolean
    edges: [ParliamentStenogramSessionEdge!]!
    pageInfo: PageInfo!
    total: Int!
    totalEstimated: Boolean!
  }
  type ParliamentInitiative {
    initiativeKey: ID!
    billKey: ID
    title: String
    status: String
    promulgatedLawNumber: String
    promulgatedLawYear: Int
    bill: ParliamentBill
    "Registration date (parsed from registration_date_text). null for ~4.3% date-less legacy rows. The member-initiatives list is ordered by this DESC (newest first)."
    registrationDate: Date
  }
  "Declaration metadata ONLY — no file_hash, no content (§2.6). declarationDate is null (the CDEP index carries no per-declaration date); declarationYear is recovered from the file_url path and label is synthesized as '<type> <year>' when the source has none (M10)."
  type ParliamentDeclarationMeta {
    declarationType: String!
    declarationDate: Date
    declarationYear: Int
    label: String
    fileUrl: String!
  }

  "Marquee: act → bills → final votes → ballots. caveats flag era/coverage limits — never a silent empty."
  type ParliamentActLineage {
    actId: ID!
    bills: [ParliamentBill!]!
    votes: [ParliamentLineageVote!]!
    caveats: [String!]!
  }
  type ParliamentLineageVote {
    voteKey: ID!
    billKey: ID
    chamber: String!
    voteDate: Date
    role: String!
    "Our own comparison of the counts: 'adoptat' when more members voted pentru than impotriva. Not the result of the vote or of the bill. Read tally and role."
    outcome: ParliamentVoteOutcome
    resolutionStatus: String!
    confidenceLabel: String!
    tally: ParliamentTally!
    ballotsTotal: Int
    ballotsResolved: Int
  }

  type ParliamentDivisionExample {
    voteKey: ID!
    day: Date!
    same: Boolean!
    positions: [ParliamentVoteGroupBreakdown!]!
  }
  "Each excluded division receives the first applicable reason in field order."
  type ParliamentDivisionExclusions {
    tallyMismatch: Int!
    missingGroup: Int!
    unresolved: Int!
    tie: Int!
    noDirection: Int!
    "Unattributed public positions could erase at least one lead."
    uncertainAttribution: Int!
  }
  type ParliamentExcludedDivision {
    voteKey: ID!
    day: Date!
    reason: String!
  }

  type ParliamentGroupComparison {
    chamber: ParliamentChamber!
    groups: [String!]!
    from: Date!
    to: Date!
    publicDivisions: Int!
    comparable: Int!
    same: Int!
    opposite: Int!
    "Percentage over comparable divisions. Null when none qualify."
    samePercent: String
    excluded: ParliamentDivisionExclusions!
    firstExcluded: ParliamentExcludedDivision
    "Earliest two recorded divisions per comparable outcome."
    examples: [ParliamentDivisionExample!]!
    examplesOnly: Boolean!
  }

  type ParliamentGroupCohesion {
    groupName: String!
    forPct: Float!
    againstPct: Float!
    abstainPct: Float!
    absentPct: Float!
    conflictingPct: Float!
    unknownPct: Float!
    "Rice cohesion |for-against|/(for+against), 0..1. NULL when the group cast no DECIDED (for/against) votes in the set — Rice is undefined there, NOT 0 (a 0 would read as 'maximally divided'; M13). Gauge significance with voteCount."
    cohesionIndex: Float
    voteCount: Int!
  }

  type ParliamentResolveHit {
    dim: ParliamentFilterDim!
    value: String!
    label: String!
    kind: String!
    score: Float
  }

  "Person-identity review queue — lean projection (NO evidence/method internals, §2.6). API-key gated surface."
  type ParliamentPersonCandidate {
    mandateKey: ID!
    personId: ID
    status: String!
  }
  type ParliamentPersonCandidatePage {
    candidates: [ParliamentPersonCandidate!]!
    total: Int!
    totalEstimated: Boolean!
  }

  "Institutional Entity-360 slice — gated until recipient→CUI canonicalization; resolves null today (§4, §6.3)."
  type ParliamentControlSummary {
    controlItemCount: Int!
    lastItemDate: Date
    topRecipient: String
  }

  "The newest vote date, and when the main Parliament data was last loaded (B4)."
  type ParliamentDataFreshness {
    latestVoteDate: Date
    "The last complete refresh of the Parliament data in this database: groups, members, votes, bills, speeches, sittings, committees, control items and the bill timelines of the Chamber of Deputies were all loaded at this time or later. The bill timelines of the Senate are not part of the refresh at present and can be older. The official sites may have been read earlier. A refresh that found nothing new counts, one in which a part of these failed or was left unfinished does not. null when the time is not known."
    lastLoadedAt: DateTime
  }

  # ── AI enrichment metadata (B1) ────────────────────────────────────────────────
  # AI-GENERATED, NON-AUTHORITATIVE (trust_class inference_only_label; enrichment
  # gate publishable=false). Exposed by explicit user decision for client display
  # only. These fields must never become search facets, filters, or index body.
  "AI-generated bill metadata. NON-AUTHORITATIVE (inference_only_label; publishable=false). Client display only — never a search facet/filter/index body."
  type ParliamentAiBillMetadata {
    summary: String
    topic: String
    domains: [String!]!
    keywords: [String!]!
    "'standard' | 'low_value' (the client hides low_value)."
    valueClass: String!
    configKey: String!
    promptVersion: String!
    schemaVersion: Int!
    model: String!
    validationStatus: String!
    confidence: String
    sourceUpdatedAt: DateTime
    loadedAt: DateTime
    privacyClass: String!
    "Always 'inference_only_label' — the fields are non-authoritative."
    trustClass: String!
    "A user-facing Romanian disclaimer to render alongside the AI summary."
    disclaimer: String!
  }
  "AI-generated control-item metadata. NON-AUTHORITATIVE (inference_only_label; publishable=false). Client display only; restricted rows are never served (public only)."
  type ParliamentAiControlItemMetadata {
    summary: String
    policyDomains: [String!]!
    issueTypes: [String!]!
    urgency: String
    keywords: [String!]!
    configKey: String!
    promptVersion: String!
    schemaVersion: Int!
    model: String!
    validationStatus: String!
    confidence: String
    sourceUpdatedAt: DateTime
    loadedAt: DateTime
    privacyClass: String!
    trustClass: String!
    disclaimer: String!
  }

  # ── committees (B2) ────────────────────────────────────────────────────────────
  "A parliamentary committee (CDep + Senate). sourceUrl is the traceability terminator (cdep.ro/senat.ro page)."
  type ParliamentCommittee {
    committeeKey: ID!
    "camera_deputatilor | senat (translated from the raw cdep/senate code)."
    chamber: String!
    name: String!
    legislature: String
    committeeType: String
    sourceUrl: String!
  }
  "A committee seat. NO group / raw name is served (PDL-003). committee is the soft-link in the member direction; member is the resolved (nullable) member in the roster direction."
  type ParliamentCommitteeMembership {
    membershipKey: ID!
    committee: ParliamentCommittee
    member: ParliamentMember
    role: String
    joinedDate: Date
    leftDate: Date
    isBureau: Boolean
    sourceUrl: String!
  }
  "Committee detail: the committee + its roster + linked bills (bounded, exact total) + a meetings count."
  type ParliamentCommitteeDetail {
    committeeKey: ID!
    chamber: String!
    name: String!
    legislature: String
    committeeType: String
    sourceUrl: String!
    "Roster memberships (cdep by mandate, senate via the current-roster join; senate_profile noise excluded). Unlinked seats appear with a null member."
    members: [ParliamentCommitteeMembership!]!
    "Bills this committee touched: the referral step-links (link_kind='committee') UNION the document links, each keyed through coalesce(canonical_bill_key, bill_key) so a referral anchored on a suppressed twin still resolves to the canonical bill. Sorted newest-activity-first and bounded at 500 — linkedBillsTotal is the exact count over the SAME set, so a truncated list is never silent (measured 2026-08-06: 386 committees serve bills, median 196, max 3,352, 86 above the bound)."
    linkedBills: [ParliamentBill!]!
    linkedBillsTotal: Int!
    meetingsCount: Int!
    "Documents this committee published (cursor; newest-dated first, undated last). 'first' is capped at 100, default 20. Declared ONLY here and never on ParliamentCommittee, so one root selects one committee's documents rather than a 191-row list fanning out into 191 keyset reads; the per-OPERATION bound is the kernel's 50-alias limit, since aliases can repeat this root."
    documents(first: Int, after: String): ParliamentCommitteeDocumentConnection!
  }
  "A document a committee published. sourceUrl is the traceability terminator; documentUrl is the file itself where the source printed one."
  type ParliamentCommitteeDocument {
    committeeDocumentKey: ID!
    title: String
    "The document's kind, on CAMERA rows only — NULL on every Senate row, by policy. The Senate classifier read senat.ro's navigation-menu label (identical on 817 of 2,056 rows) and, checked against the source pages, filed a newsletter and a JPEG as minutes. Absent beats wrong: a badge is read as the institution's own filing."
    docType: String
    "The date the source printed. NULL on 1,980 of 2,056 Senate rows — those documents are ordered last, not dropped."
    docDate: Date
    "The file. NULL where the source page links no document; fall back to sourceUrl."
    documentUrl: String
    sourceUrl: String!
    "The canonical bill this document concerns, resolved through canonical_bill_key so a referral filed against a suppressed twin still points at the served dossier. Exactly one bill per document, chosen deterministically where the source filed several link rows. NULL when the document resolves to no public bill link — which is 96% of Senate rows."
    billKey: String
  }
  type ParliamentCommitteeDocumentEdge {
    node: ParliamentCommitteeDocument!
    cursor: String!
  }
  "Documents for ONE committee (parented by committee_key). 'total' is the EXACT count of that committee's VISIBLE documents, measured by the same statement that produced the page — so it can never describe a different snapshot than the rows beside it. NOTE: it counts the committee's REACHABLE documents; 49,574 of the 94,200 stored rows (all Camera) carry no committee_key at all and belong to no committee here."
  type ParliamentCommitteeDocumentConnection {
    edges: [ParliamentCommitteeDocumentEdge!]!
    pageInfo: PageInfo!
    total: Int!
  }
  type ParliamentCommitteeEdge {
    node: ParliamentCommittee!
    cursor: String!
  }
  type ParliamentCommitteeConnection {
    edges: [ParliamentCommitteeEdge!]!
    pageInfo: PageInfo!
  }

  # ── pages / connections ──────────────────────────────────────────────────────
  "One current seat — lean on purpose (see parliamentSeats)."
  type ParliamentSeat {
    mandateKey: ID!
    chamber: String
    legislature: String
    fullName: String
    "The per-chamber group slug (e.g. psd-camera_deputatilor), the value the members group filter also accepts."
    groupId: String
    groupName: String
    constituencyName: String
  }
  type ParliamentConstituency {
    name: String!
    chamber: String
    "Current seats (is_current)."
    seats: Int!
    "Every mandate of the legislature in this constituency, ended ones included."
    mandates: Int!
  }
  enum ParliamentCommitteeSort {
    NAME
    LEGISLATURE_DESC
  }
  type ParliamentMemberPage {
    members: [ParliamentMember!]!
    total: Int!
    totalEstimated: Boolean!
  }
  "Laws promulgated in a period. Laws, not bills: one law can be carried by several bills."
  type ParliamentPromulgatedLaws {
    "Distinct laws (number and year) with a known date in the period. The figures of several periods must not be added up: a law whose bills carry two dates counts in both."
    laws: Int!
    "Distinct laws with NO known date, of the years the period touches, that can belong to it and so could be missing from laws. Placed by their number between the nearest dated laws of the same year; laws are numbered in the order of promulgation, with rare exceptions. A law with a year but no number counts for every period of that year; a law without a year is not counted here, nor one of late December that is numbered in the next year. Show it beside the figure."
    withoutDate: Int!
  }
  "Exact bill counts per stage; see ParliamentBill.status."
  type ParliamentBillStatusCounts {
    total: Int!
    inProgress: Int!
    "Became law (the projection's enacted)."
    promulgated: Int!
    rejected: Int!
    withdrawn: Int!
    lapsed: Int!
    "Bills the lifecycle projection has no row for yet."
    unknown: Int!
  }
  type ParliamentBillPage {
    bills: [ParliamentBill!]!
    total: Int!
    totalEstimated: Boolean!
  }
  type ParliamentControlItemPage {
    items: [ParliamentControlItem!]!
    total: Int!
    totalEstimated: Boolean!
  }
  type ParliamentSpeechPage {
    speeches: [ParliamentSpeech!]!
    total: Int!
    totalEstimated: Boolean!
  }
  type ParliamentInitiativePage {
    initiatives: [ParliamentInitiative!]!
    total: Int!
    totalEstimated: Boolean!
  }

  type ParliamentVoteEdge {
    node: ParliamentVote!
    cursor: String!
  }
  "Votes (cursor; keyset voteDate desc, voteKey desc). total is the count over the filtered slice — the SAME filter as the page, kind partition and groupVote plurality included — CAPPED at 10,000; totalEstimated:true means the real total exceeds the cap."
  type ParliamentVoteConnection {
    edges: [ParliamentVoteEdge!]!
    pageInfo: PageInfo!
    total: Int!
    totalEstimated: Boolean!
  }
  type ParliamentBallotEdge {
    node: ParliamentBallot!
    cursor: String!
  }
  "Ballots for ONE vote (parented by vote_key; low hundreds). The 4.13M table is never scanned flat. 'total' is the EXACT ballot count for the vote (so a client need not paginate to size the set — M16)."
  type ParliamentBallotConnection {
    edges: [ParliamentBallotEdge!]!
    pageInfo: PageInfo!
    total: Int!
  }
  type ParliamentMemberVoteEdge {
    node: ParliamentMemberVote!
    cursor: String!
  }
  "A member's voting record (parented by mandate_key; bounded set). total is an EXACT count over the member slice."
  type ParliamentMemberVoteConnection {
    edges: [ParliamentMemberVoteEdge!]!
    pageInfo: PageInfo!
    total: Int!
  }
  type ParliamentControlItemEdge {
    node: ParliamentControlItem!
    cursor: String!
  }
  type ParliamentControlItemConnection {
    edges: [ParliamentControlItemEdge!]!
    pageInfo: PageInfo!
  }

  # H2: the list/cohesion/resolve root fields are NULLABLE (no trailing !). A guard
  # error (bad cursor, unbounded window, over-cap cohesion, missing API key) is then
  # isolated to its own field (resolves null + an entry in errors[]) instead of
  # propagating a non-null violation to the root Query and wiping every sibling field.
  # This matches the already-nullable parliamentActLineage and the in-band MCP {ok:false}
  # behaviour. The INNER types stay non-null ([T!] / connection edges).
  """
  A sitting an order of business maps onto.

  date carries its own provenance in dateSource, and a null date is NOT an
  ordering hint: an undated sitting belongs in its own bucket, never interleaved
  into a chronology. (Every row carries a date today; the field stays nullable
  because the source, not this schema, decides that.)
  """
  type ParliamentAgendaSitting {
    sittingKey: ID!
    chamber: String!
    date: String
    "'stenogram_session' = the sitting's OWN printed transcript title, and the authority. 'ordinezi_title' = parsed from the order-of-business title. 'weekly_agenda' = the PLANNED week, which loses to a transcript date. 'none' = no trustworthy date."
    dateSource: String!
    title: String
    "The transcript for this sitting, when one was captured. Pass to parliamentStenogramSession."
    stenogramSessionKey: ID
    "'exact' | 'candidate' — how firmly the agenda maps onto this sitting. A candidate mapping must not be presented as certain."
    resolutionStatus: String
  }

  "A document printed against one point of an order of business."
  type ParliamentAgendaItemDocument {
    url: String!
    label: String
    date: String
    "'project_file' | 'caseta_scan' | 'unknown' — which side of the source manifest published it."
    manifestSide: String!
  }

  """
  One numbered point of an order of business.

  Only CURRENT points are ever served: the lane retains superseded revisions
  (107,404 tombstones against 97,348 live rows) and a withdrawn point must not
  read as live.
  """
  type ParliamentAgendaItem {
    agendaItemKey: ID!
    "Position in the printed order, 0-based."
    rowIndex: Int!
    "The source's own numbering, e.g. '1.'."
    numberText: String
    "'administrative' | 'debate' | 'unknown'."
    itemKind: String!
    "The bill this point concerns. Null when the point is administrative or the reference did not resolve — read resolutionStatus."
    billKey: ID
    billLabel: String
    billFamily: String
    titleText: String
    descriptionText: String
    lawCategory: String
    "What the Senate did with this bill, as printed on the agenda."
    senateDisposition: String
    senateDispositionDate: String
    """
    VERBATIM source strings naming the reporting committee and its
    recommendation, e.g. 'Comisia juridică (Respingere) - distribuit - 26.04.2016'.
    Deliberately UNRESOLVED: committees are keyed per (legislature, chamber) and
    47 of these short names are prefix-ambiguous across 109,250 mentions, so
    resolving them needs era scoping and a stratified audit. Present them as
    source text — never as a linked committee. Rows captured before 2026-07-28
    carry a distribution date truncated to its day (a parser defect since fixed).
    """
    committeeRapporteurs: [String!]!
    procedureUrgency: Boolean!
    decisionalChamber: Boolean!
    "The source flagged that debate depends on a report not yet filed."
    debateReservation: Boolean!
    "'linked' | 'unresolved' | 'not_applicable' for the bill reference."
    resolutionStatus: String!
    documents: [ParliamentAgendaItemDocument!]!
  }

  """
  One published order of business (ordinea de zi) of the Chamber of Deputies.

  An agenda is a PLAN. Nothing on it is evidence that a point was reached,
  debated or voted — debate comes from the transcript, votes from the division
  lists. The Senate's plenary agenda is NOT extracted, so absence here says
  nothing about a bill's treatment in the Senate.
  """
  type ParliamentAgenda {
    agendaKey: ID!
    chamber: String!
    title: String
    "When the Standing Bureau approved this order of business. Null on 391 of 1,296 agendas — the source did not print one; render as undated, not as oldest."
    approvedDate: String
    approvedDateText: String
    "The official PDF of the order of business, when the source published one."
    pdfUrl: String
    "The order-of-business page on cdep.ro."
    sourceUrl: String!
    "The sittings this order of business covers (an agenda can span several days)."
    sittings: [ParliamentAgendaSitting!]!
    "Count of CURRENT points."
    itemCount: Int!
    "Distinct bills across the CURRENT points that we hold a dossier for, and can therefore link."
    billCount: Int!
    "Distinct bills the CURRENT points NAME, including any too new to have been ingested. Equal to billCount except on 112 agendas, but the gap concentrates in the freshest one — which is the one a list features."
    namedBillCount: Int!
  }

  "An order of business with its ordered points."
  type ParliamentAgendaDetail {
    agenda: ParliamentAgenda!
    items: [ParliamentAgendaItem!]!
  }

  """
  A bill's appearance on an order of business.

  This proves SCHEDULING and nothing else. relationshipKind is
  'scheduled_on_agenda' on every row that exists; 'debated_in_session' and
  'voted_in_session' are reserved for edges anchored to a transcript or a
  division and are deliberately unpopulated. Do not render this as "debated on".
  """
  type ParliamentBillScheduling {
    agendaKey: ID!
    agendaItemKey: ID!
    agendaTitle: String
    sittingKey: ID!
    sittingDate: String
    "Provenance of sittingDate — see ParliamentAgendaSitting.dateSource."
    sittingDateSource: String!
    chamber: String!
    "'scheduled_on_agenda' on every row today."
    relationshipKind: String!
    "'exact' | 'candidate'."
    resolutionStatus: String!
    itemNumberText: String
    "The transcript of that sitting, when captured."
    stenogramSessionKey: ID
  }

  input ParliamentAgendaFilter {
    chamber: String
    """
    Filters on approvedDate. An agenda with no approved date is excluded by any
    of these bounds — that is 391 of 1,297 agendas, spread 8%-54% across every
    year from 2001 to 2026, so a year here can hide half of what it names.
    Prefer the sitting bounds unless the approval act is the question.
    """
    dateFrom: String
    dateTo: String
    year: Int
    """
    Bounds on the sitting days the agenda plans for — the axis a reader means by
    "agendas from 2019". Every agenda has at least one sitting date, and one
    spanning a week matches if ANY of its days falls in range.
    """
    sittingFrom: String
    sittingTo: String
    sittingYear: Int
    "Diacritics-insensitive substring over the agenda title. Only the first 200 characters are compared."
    q: String
  }

  type ParliamentAgendaPage {
    nodes: [ParliamentAgenda!]!
    "Capped at 10,000."
    total: Int!
  }

  extend type Query {
    "Members of a legislature (default = latest). Offset page bounded by legislature."
    parliamentMembers(
      filter: ParliamentMembersFilter
      page: Int
      pageSize: Int
    ): ParliamentMemberPage
    parliamentMember(mandateKey: ID!): ParliamentMember
    "Cross-mandate person career (all mandates, group history, career totals)."
    parliamentPerson(personId: ID!): ParliamentPerson
    "Group composition counts. current:true (SC-1) = currently-seated only (e.g. camera 330 / senat 134); omit/false = all-mandate counts (335 / 137)."
    parliamentGroups(legislature: String, chamber: String, current: Boolean): [ParliamentGroup!]
    "Roster for a group. groupId accepts EITHER a per-chamber group_id slug (from the chamber-scoped parliamentGroups list) OR a party-level group_name (from the whole-parliament list, whose groupId is the chamber-agnostic party name) — both resolve, case-insensitively. Each member carries its own chamber, so the client buckets a party-level roster by chamber. current:true (SC-1) = currently-seated roster only. No row cap — the full cross-chamber roster is returned."
    parliamentGroupMembers(groupId: ID!, legislature: String, current: Boolean): [ParliamentMember!]
    "Every CURRENT seat of a legislature (default = latest; chamber = camera_deputatilor | senat, omit for both), in ONE read, ordered chamber, group, name. UNPAGED ON PURPOSE: an explicit exception (owner decision 2026-12-09) to the first-page / 100-row rule of the member lists, so a seat map (hemicycle) needs one request. Deliberately LEAN — the public mandate facts only (no birth date, no mandate-end fields, no person); read parliamentMember for the rest. Public rows only. A defensive ceiling of 1,000 rows guards against a data fault; it is not a page."
    parliamentSeats(legislature: String, chamber: String): [ParliamentSeat!]
    "The constituencies of a legislature (default = latest; optional chamber), each with its current seats and all its mandates (ended ones included), name ascending. Public rows only. Names are the source's own constituency names (counties, Bucharest, Diaspora) — a representation role, never a residence."
    parliamentConstituencies(legislature: String, chamber: String): [ParliamentConstituency!]
    parliamentBills(
      filter: ParliamentBillsFilter
      sort: ParliamentBillSort
      page: Int
      pageSize: Int
    ): ParliamentBillPage
    "Exact bill counts per stage (ParliamentBill.status) under the SAME filter as parliamentBills, canonical bills only — one grouped statement, no 10,000 cap. A status inside filter is IGNORED on purpose: the counts size every stage under the other filters (stage tiles). total is the sum of the six."
    parliamentBillStatusCounts(filter: ParliamentBillsFilter): ParliamentBillStatusCounts
    "How many laws were promulgated from one day to another, both included. The bills behind the figure are parliamentBills(filter: {promulgatedAt: {gte, lte}}), a list that can hold a law twice. Fails with SERVICE_UNAVAILABLE where the dates are not loaded, never with a zero."
    parliamentPromulgatedLaws(from: Date!, to: Date!): ParliamentPromulgatedLaws
    parliamentBill(billKey: ID!): ParliamentBill
    "Published orders of business, newest approved first; an agenda with no approved date sorts into its own bucket at the end rather than pretending to be the oldest. CDep only — the Senate plenary agenda is not extracted."
    parliamentAgendas(
      filter: ParliamentAgendaFilter
      offset: Int = 0
      limit: Int = 20
    ): ParliamentAgendaPage
    "One order of business with its CURRENT points in printed order. Returns null when the key is unknown or the agenda is not public. itemsFirst (1-500) returns only the first N points (read in SQL, so a 200-point agenda costs N); itemKind keeps one kind (administrative | debate | unknown). agenda.itemCount and the other agenda counts stay the FULL counts, so a client can show 'N of M'. Out-of-range values are refused, never clamped."
    parliamentAgenda(agendaKey: ID!, itemsFirst: Int, itemKind: String): ParliamentAgendaDetail
    "Every order of business a bill was PLACED ON, oldest sitting first. Scheduling evidence only — never proof of debate or of a vote."
    parliamentBillScheduling(billKey: ID!): [ParliamentBillScheduling!]!
    "Votes (cursor; sort voteDate, dir DESC by default). vote_records are NEVER listed flat here. connection.total counts the whole filtered slice (capped at 10,000, totalEstimated flags the cap) so a list can size its filter without paging it. filter.kind splits the corpus into legislative (the bill_key COLUMN) vs amendment/procedural/chamber_decision/attendance (TITLE heuristics) vs unclassified (14.4%, a served bucket rather than a silent hole) — read the field description before presenting a bucket as fact. filter.groupVote drills into a group's ballot split: WITH a choice it is the votes whose PLURALITY stance for that group was that choice, WITHOUT one it is every vote the group balloted in at all (the wider set — a tied vote has no plurality but is still participation). Its count does NOT equal a parliamentVoteCohesion percentage of the same window, because cohesion measures ballot slots and this measures votes."
    parliamentVotes(
      filter: ParliamentVotesFilter
      sort: ParliamentVoteSort
      "Sort direction (default DESC — newest first on voteDate). Part of the cursor identity exactly like sort: a cursor minted under DESC is REFUSED under ASC with INVALID_INPUT ('restart pagination'), never silently replayed against the reversed keyset."
      dir: ParliamentSortDir = DESC
      first: Int
      after: String
    ): ParliamentVoteConnection
    parliamentVote(voteKey: ID!): ParliamentVote
    "Standalone control-items list (cursor; REQUIRES a date window or recipient/author bound)."
    parliamentControlItems(
      filter: ParliamentControlItemsFilter
      first: Int
      after: String
    ): ParliamentControlItemConnection
    "Global speeches — stenograme (cursor; keyset spokenAt desc). BOUNDEDNESS: requires a mandateKey bound (1 to 20 values) OR a fully-bounded spokenAt window (from AND to, at most 366 days) — there is no date index on speeches, so an unbounded list returns an INVALID_INPUT error in errors[] (this field null), never a silent default. q searches title + summary and — when EXACTLY ONE mandateKey is bound OR the window is at most 92 days, AND transcripts are loaded — the verbatim transcript; connection.searchDepth reports the depth that ACTUALLY ran. total is capped at 10,000 (totalEstimated). Quarantined/non-public rows are never served; NULL-mandate turns (PM, guests, unmatched speakers) ARE included. Transcript (fullText) coverage is partial."
    parliamentSpeeches(
      filter: ParliamentSpeechesFilter
      "Free-text substring (case-insensitive, diacritic-sensitive) over title + summary + (depth permitting) the verbatim transcript. Part of the cursor identity: a cursor minted under one q cannot replay under another."
      q: String
      first: Int
      after: String
    ): ParliamentSpeechConnection
    "Global per-day speech activity for one calendar year (drives the stenograme heatmap). Same filter + q semantics as parliamentSpeeches, EXCEPT: a spokenAt inside filter is rejected (the year argument bounds the range), and q runs at FULL_TEXT depth only under EXACTLY ONE mandateKey (the year window is wider than the 92-day full-text cap). availableYears is not bounded by the year argument."
    parliamentSpeechActivity(
      year: Int!
      filter: ParliamentSpeechesFilter
      q: String
    ): ParliamentSpeechActivity
    "Per-day CHAMBER voting activity for one calendar year (drives the votes-hub heatmap). Same filter semantics as parliamentVotes EXCEPT a voteDate inside filter is rejected — the year argument bounds the range, and it also satisfies the q boundedness rule the list enforces. One row per DIVISION, not per ballot. coverage is NOT year-bounded."
    parliamentVoteActivity(year: Int!, filter: ParliamentVotesFilter): ParliamentVoteActivity
    "Per-day legislative activity (bills-hub heatmap). TWO year semantics meet here, deliberately: the year ARGUMENT is the calendar year of the heatmap (bounds last_event_date); filter.year stays the bill's REGISTRATION year (plx/senate number) exactly as on parliamentBills — 'bills registered in 2020, active in 2021' is a legitimate composition, not a conflict."
    parliamentBillActivity(year: Int!, filter: ParliamentBillsFilter): ParliamentBillActivity
    "One speech by key (deep link). Returns null for an unknown key AND for a quarantined/non-public row (never leaks via deep link). fullText resolves lazily; null fullText means the transcript is not loaded yet (partial coverage), not that the speech is empty."
    parliamentSpeech(speechKey: ID!): ParliamentSpeech
    "Ranked search over every public speech of the whole history: the 200 best matches, best first. q (1 to 300 characters) is matched by word stem, any word counts, with or without diacritics. filter: chamber / sessionDate range / year / up to 20 mandateKey values. The other house's copy of a joint sitting is left out, unless a mandateKey is found only there. A failed or missing index returns SEARCH_UNAVAILABLE in errors[] (this field null), never a narrower match. Only public speeches of public sittings are served."
    parliamentSpeechSearch(
      q: String!
      filter: ParliamentSpeechSearchFilter
      first: Int
      after: String
    ): ParliamentSpeechSearchConnection
    "Canonical stenogram sittings (cursor, newest first without q). No date bound is required because each capture has one row and sessionDate is indexed. Filter by chamber, sessionDate range, year, availability, sourceSystem or mandateKey. Set includeAlternateCaptures to search every capture. One operation may hold four reads with a q. With q (up to 300 characters), any word counts, best match first. With a mandateKey filter (up to 20 values) only those speakers' speeches are searched. The list ends at 100 sittings. total counts only this list and may be smaller than the number of matches. A missing or failed index returns SEARCH_UNAVAILABLE in errors[] (this field null), never a narrower match. Only privacy_class='public' sittings are ever served."
    parliamentStenogramSessions(
      filter: ParliamentStenogramSessionsFilter
      "Search public speeches by word stem, with or without diacritics (up to 300 characters). Any word counts, best match first. The list ends at 100 sittings. total counts only this list. Omit q or leave it blank for newest first."
      q: String
      first: Int
      after: String
    ): ParliamentStenogramSessionConnection
    "One sitting plus its ordered PUBLIC reading and its previous/next sitting. Typed errors in errors[] (this field null): NOT_FOUND (no such sitting, or non-public) and TRANSCRIPT_UNAVAILABLE (the sitting is real but yields no reading — a SOURCE_ONLY capture, no public blocks, or the canonical projection is not deployed here). A TRANSCRIPT_UNAVAILABLE error carries extensions.session (sessionKey/title/chamber/sessionDate/sourceUrl/sourceUrlKind) whenever the sitting is held, so a client can still offer the official-transcript action without a second request. segments is a bounded slice ordered by position; page it with offset/limit and read totalSegments for the full count. GET /api/v1/parliament/stenograms/:sessionKey/transcript returns the COMPLETE reading in one response."
    parliamentStenogramSession(
      sessionKey: ID!
      "0-based block offset in the printed order (default 0)."
      offset: Int
      "Blocks per read (default 500, max 2000)."
      limit: Int
    ): ParliamentStenogramTranscript
    "Canonical context for a contribution: the reading block, its sitting, and the previous/next CONTRIBUTION. Accepts a canonical 'canon:' key OR a LEGACY 'cdep:'/'senat:' key, which is resolved through parliament.speech_redirects — so an old deep link reaches the canonical reading. Returns null (never an error) when the key is unknown or the canonical lane has not mapped it yet."
    parliamentSpeechContext(speechKey: ID!): ParliamentSpeechContext
    "Marquee: act → bills → final votes → ballots. roles default to final_adoption,final_rejection; pass specific roles (e.g. [amendment, procedural]) or roles:[all] to widen to every linked vote. bill.voteLinks is UNFILTERED, so by default the two views differ — lineage.caveats reports how many non-default linked votes were omitted so they reconcile."
    parliamentActLineage(
      actId: ID!
      roles: [String!]
      includeBallots: Boolean
    ): ParliamentActLineage
    "Two exact labels at the vote, inclusive window, at most 500 public divisions. For or against must lead all four recorded choices outright in each group. Only public, unambiguously attributed positions count. Coverage can be incomplete."
    parliamentGroupComparison(
      groups: [String!]!
      chamber: ParliamentChamber!
      from: Date!
      to: Date!
    ): ParliamentGroupComparison

    "Party cohesion over a bounded vote set (billKey OR chamber+from+to; hard-cap 500 votes — a wider window returns an INVALID_INPUT error in errors[], the field itself null)."
    parliamentVoteCohesion(
      billKey: ID
      chamber: ParliamentChamber
      from: Date
      to: Date
      group: String
    ): [ParliamentGroupCohesion!]
    "Resolve a free-text query to a filter value (group/person/constituency/recipient/control_type/outcome/chamber)."
    parliamentResolveFilter(
      dim: ParliamentFilterDim!
      q: String!
      legislature: String
    ): [ParliamentResolveHit!]
    "Person-identity review queue (API-key gated; lean projection — no evidence/method)."
    parliamentPersonCandidates(
      status: String
      page: Int
      pageSize: Int
    ): ParliamentPersonCandidatePage
    "The newest vote date, and when the main Parliament data was last loaded (B4)."
    parliamentDataFreshness: ParliamentDataFreshness
    "Committees (cursor; optional chamber = camera_deputatilor|senat, legislature). q = name words, diacritic-insensitive, every word required. sort NAME (default): name ascending under a deterministic collation, committee key as the tiebreak; LEGISLATURE_DESC: newest legislature first, then the same name order. first up to 1000 (the whole list fits one page). The cursor is bound to chamber, legislature, q and sort. Apply linguistic (Romanian) ordering client-side."
    parliamentCommittees(
      chamber: String
      legislature: String
      q: String
      sort: ParliamentCommitteeSort
      first: Int
      after: String
    ): ParliamentCommitteeConnection
    "One committee's detail: roster + linked bills + meetings count (B2)."
    parliamentCommittee(committeeKey: ID!): ParliamentCommitteeDetail
  }

  extend type Entity {
    "Control items addressed to this entity (gated until recipient→CUI; resolves null today)."
    parliamentControls: ParliamentControlSummary
  }
`;

export const parliamentTypeDefs = `${objectsAndQuery}\n\n${voteKindEnum}\n\n${votesFilter}\n\n${memberVotesFilter}\n\n${memberSpeechesFilter}\n\n${speechesFilter}\n\n${speechSearchFilter}\n\n${stenogramSessionsFilter}\n\n${membersFilter}\n\n${billsFilter}\n\n${controlFilter}`;
