/**
 * Parliament module — repo port (plan 04 §3). `shell/repo` implements this over
 * the typed `ProdDatabase` Kysely instance; every method returns
 * `Result<T, ApiError>` (neverthrow). The ONLY place that reads `parliament.*`.
 *
 * HEAVY-QUERY RULE (§3 contract, BINDING): no method scans `vote_records`
 * unparented — every `vote_records` read is bounded by `vote_key` (PK prefix) or
 * `mandate_key` (vote_records_mandate_idx). The driving index is named per method.
 */

import type { GroupComparisonReader } from './group-comparison.js';
import type {
  ParliamentActivityCounts,
  ParliamentAiBillMetadata,
  ParliamentAiControlItemMetadata,
  ParliamentBallot,
  ParliamentBill,
  ParliamentBillStatusCounts,
  ParliamentConstituency,
  ParliamentSeat,
  ParliamentBillActivity,
  ParliamentBillActLink,
  ParliamentAgendaConnection,
  ParliamentAgendaDetail,
  ParliamentAgendaFilter,
  ParliamentBillDocument,
  ParliamentBillScheduling,
  ParliamentBillEvent,
  ParliamentBillVoteLink,
  ParliamentCommittee,
  ParliamentCommitteeDocument,
  ParliamentCommitteeMembership,
  ParliamentControlItem,
  ParliamentDataFreshness,
  ParliamentDeclarationMeta,
  ParliamentGroup,
  ParliamentGroupCohesion,
  ParliamentGroupInterval,
  ParliamentInitiative,
  ParliamentMember,
  ParliamentMemberSpeechActivity,
  ParliamentMemberVote,
  ParliamentMemberVoteActivity,
  ParliamentPerson,
  ParliamentPersonCandidate,
  ParliamentPromulgatedLaws,
  ParliamentResolveDim,
  ParliamentSpeech,
  ParliamentSpeechActivity,
  ParliamentSpeechDayCount,
  ParliamentVoteActivity,
  ParliamentSittingNavigation,
  ParliamentSpeechPopulation,
  ParliamentSpeechRedirect,
  ParliamentSpeechSearchDepth,
  ParliamentSearchUnavailableError,
  ParliamentStenogramError,
  ParliamentStenogramSegment,
  ParliamentStenogramSession,
  ParliamentVote,
  ParliamentVoteGroupBreakdown,
} from './types.js';
import type {
  ApiError,
  CursorPage,
  CursorPageRequest,
  FilterInput,
  MeiliClient,
  OffsetParams,
} from '@/modules/shared/index.js';
import type { Result } from 'neverthrow';

export interface ParliamentUsecaseDeps {
  readonly repo: ParliamentRepo;
  /** Kernel Meili client for name resolution (null → pg fallback only). */
  readonly meili: MeiliClient | null;
  /** Speech counts kept by this process; without them the calendar reads the database. */
  readonly speechDayCounts?: ParliamentSpeechDayCountsPort;
}

/** Without `speechSearch` a ranked search is refused; it is never replaced by another match. */
export interface ParliamentStenogramUsecaseDeps extends ParliamentUsecaseDeps {
  readonly speechSearch?: ParliamentSpeechSearchPort;
}

/** An offset page result (rows + bounded total). */
export interface OffsetResult<T> {
  readonly rows: readonly T[];
  readonly total: number;
  readonly estimated: boolean;
}

/** A vote with its lineage role (the bill_vote_links ⋈ votes lineage row). */
export interface LineageVoteRow {
  readonly vote: ParliamentVote;
  readonly billKey: string | null;
  readonly role: string;
  readonly resolutionStatus: string;
  readonly confidenceLabel: string;
}

/**
 * A committee-documents page: the rows, the exact total, and EVERY edge's cursor.
 *
 * The cursors are carried rather than rebuilt by the shell because they encode
 * the sort key, and the sort key has exactly one definition — the ordinal the
 * database computed. A shell that re-derived them from `docDate` would be a
 * second definition, and any drift between the two turns a replayed edge cursor
 * into InvalidInput. `total` rides along for the same reason the cursors do: it
 * is measured by the statement that produced the page, so it cannot describe a
 * different snapshot.
 */
export interface CommitteeDocumentPage extends CursorPage<ParliamentCommitteeDocument> {
  readonly total: number;
  readonly cursors: readonly string[];
}

/** Per-vote ballot resolution counts (for lineage summary). */
export interface BallotResolution {
  readonly total: number;
  readonly resolved: number;
}

/**
 * A read for a whole list in one statement: what each key has. A key the read has nothing for is
 * absent. The one-key form beside it, where there is one, is the same read.
 */
type ReadByKey<Value> = (
  keys: readonly string[]
) => Promise<Result<ReadonlyMap<string, Value>, ApiError>>;

export interface ParliamentRepo extends ParliamentStenogramRepo, GroupComparisonReader {
  // ── members / groups / persons ──────────────────────────────────────────────
  latestLegislature(): Promise<Result<string | null, ApiError>>;
  listMembers(
    filter: FilterInput,
    sort: string,
    page: OffsetParams
  ): Promise<Result<OffsetResult<ParliamentMember>, ApiError>>; // bounded by legislature
  findMember(mandateKey: string): Promise<Result<ParliamentMember | null, ApiError>>; // members_pkey
  readonly findMembers: ReadByKey<ParliamentMember>;
  // `current` (SC-1) restricts composition counts / roster to currently-seated
  // members; omit/false = ALL mandate rows. Composition/roster ONLY (never attribution).
  listGroupCounts(
    legislature: string,
    chamber?: string,
    current?: boolean
  ): Promise<Result<readonly ParliamentGroup[], ApiError>>;
  /**
   * Every CURRENT public seat of a legislature (optionally one chamber), lean, in
   * ONE statement — unpaged by design (owner exception, see ParliamentSeat), with
   * a defensive ceiling of PARLIAMENT_SEATS_CEILING rows.
   */
  listSeats(
    legislature: string,
    chamber: string | undefined
  ): Promise<Result<readonly ParliamentSeat[], ApiError>>;
  /** The constituencies of a legislature with current seats and all mandates (public rows). */
  listConstituencies(
    legislature: string,
    chamber: string | undefined
  ): Promise<Result<readonly ParliamentConstituency[], ApiError>>;
  listGroupMembers(
    groupId: string,
    legislature?: string,
    current?: boolean
  ): Promise<Result<readonly ParliamentMember[], ApiError>>;
  /**
   * Resolve groups by their `group_id` slugs against the `parliamentary_groups`
   * registry (73 rows; covers historical/migrated groups like POT/PIR that no longer
   * have a current member). Used by the `ParliamentGroupInterval.group` resolver (the
   * interval row carries only the slug). Slug-keyed → unambiguous; absent if unknown.
   */
  readonly findGroups: ReadByKey<ParliamentGroup>;
  findPerson(personId: string): Promise<Result<ParliamentPerson | null, ApiError>>; // persons_pkey
  readonly findPersons: ReadByKey<ParliamentPerson>;
  listPersonMandates(personId: string): Promise<Result<readonly ParliamentMember[], ApiError>>; // members_person_idx
  readonly listGroupIntervals: ReadByKey<readonly ParliamentGroupInterval[]>; // pk prefix
  /** Cross-mandate group history for a whole person (union over its mandates). */
  listGroupIntervalsForPerson(
    personId: string
  ): Promise<Result<readonly ParliamentGroupInterval[], ApiError>>;
  /** persons_normalized_name_idx; qNorm is pre-folded in TS (C-locale, §13-R1). */
  searchPersonsByName(
    qNorm: string,
    limit: number
  ): Promise<Result<readonly ParliamentPerson[], ApiError>>;
  /** group_name slugs present in a legislature (resolve dim=group). */
  resolveGroups(
    qFolded: string,
    legislature: string | null,
    limit: number
  ): Promise<Result<readonly { value: string; label: string }[], ApiError>>;
  /** constituency_name values (resolve dim=constituency). */
  resolveConstituencies(
    qFolded: string,
    limit: number
  ): Promise<Result<readonly string[], ApiError>>;
  /** recipient strings (resolve dim=recipient). */
  resolveRecipients(qFolded: string, limit: number): Promise<Result<readonly string[], ApiError>>;

  // ── bills / timeline ────────────────────────────────────────────────────────
  listBills(
    filter: FilterInput,
    sort: string,
    page: OffsetParams
  ): Promise<Result<OffsetResult<ParliamentBill>, ApiError>>;
  /** Exact stage counts under the list's filters minus `status` (one grouped statement). */
  billStatusCounts(filter: FilterInput): Promise<Result<ParliamentBillStatusCounts, ApiError>>;
  /** Distinct laws promulgated between two days, both included. */
  promulgatedLaws(from: string, to: string): Promise<Result<ParliamentPromulgatedLaws, ApiError>>;
  findBill(billKey: string): Promise<Result<ParliamentBill | null, ApiError>>; // bills_pkey
  readonly findBills: ReadByKey<ParliamentBill>;
  /**
   * Dossier view set: [billKey] plus its resolved-pair dup-group sibling (the
   * suppressed navetă twin) when and only when the group is exactly 2 views
   * with exactly 1 canonical. Ambiguous review groups return [billKey] alone.
   * Only public views are named; an unknown or not public billKey returns [].
   */
  getBillDossierViewKeys(billKey: string): Promise<Result<readonly string[], ApiError>>;
  /**
   * ── Dossier child families ────────────────────────────────────────────────
   * Every reader below takes the ACCEPTED VIEW SET (batching fix, 2026-08-05),
   * not one key: a resolved pair otherwise cost 2 statements per family, and on
   * the measured ~23ms API↔DB path round trips — not query execution (2.4ms for
   * a whole dossier) — are what the page costs.
   *
   * CONTRACT every implementation owes its callers, because BILL_CHILD_FAMILIES'
   * merge laws depend on it and `bill_key = any($1)` does not preserve order:
   *   1. rows come back ordered by the POSITION of their bill_key in `billKeys`
   *      (requested view first), then by the family's own within-view order;
   *   2. any per-view cap stays PER VIEW (BILL_CHILD_PER_VIEW_LIMIT), never a
   *      budget shared across views;
   *   3. every other predicate is carried verbatim from the single-key form.
   */
  getBillEvents(
    billKeys: readonly string[]
  ): Promise<Result<readonly ParliamentBillEvent[], ApiError>>;
  getBillDocuments(
    billKeys: readonly string[]
  ): Promise<Result<readonly ParliamentBillDocument[], ApiError>>;
  // ── plenary agenda (ordinea de zi) ──────────────────────────────────────────
  listAgendas(
    filter: ParliamentAgendaFilter | null | undefined,
    offset: number,
    limit: number
  ): Promise<Result<ParliamentAgendaConnection, ApiError>>;
  /**
   * One agenda with its CURRENT public points in printed order. `itemsFirst` limits
   * the points in SQL; `itemKind` keeps one kind. The agenda's own counts stay the
   * full counts either way.
   */
  getAgenda(
    agendaKey: string,
    items?: { readonly first?: number; readonly kind?: string }
  ): Promise<Result<ParliamentAgendaDetail | null, ApiError>>;
  /** A bill's appearances on an order of business. SCHEDULING only. */
  getBillScheduling(
    billKey: string
  ): Promise<Result<readonly ParliamentBillScheduling[], ApiError>>;
  // Initiators are surfaced AS ParliamentMember in the SDL; return the FULL member
  // (not a reduced projection) so every ParliamentMember field — legislature,
  // normalizedName, constituencyName, birthDate, and the nested group/person/interval
  // resolvers — is populated regardless of entry path (H10).
  getBillInitiators(
    billKeys: readonly string[]
  ): Promise<Result<readonly ParliamentMember[], ApiError>>;
  getBillActLinks(
    billKeys: readonly string[]
  ): Promise<Result<readonly ParliamentBillActLink[], ApiError>>;
  getBillVoteLinks(
    billKeys: readonly string[]
  ): Promise<Result<readonly ParliamentBillVoteLink[], ApiError>>;
  /**
   * The same edge table read from the VOTE side — what a single division was
   * procedurally for. Its own query rather than a filter over
   * `getBillVoteLinks`: reaching it from the bill would mean already knowing
   * which bill, which is exactly what a vote-detail page does not.
   */
  readonly getVoteLinks: ReadByKey<readonly ParliamentBillVoteLink[]>;

  // ── votes / records ───────────────────────────────────────────────────────────
  // The repo derives the cursor `fhash` from the spec + filter internally (it owns
  // the spec); the usecase passes only the validated filter — no core→shell import.
  /**
   * votes_chamber_date_idx. `total` is the count over the FILTERED slice (the
   * keyset predicate is excluded, so it does not shrink as the client pages),
   * CAPPED at 10,000 with `totalEstimated:true` flagging the cap — the same
   * contract as listSpeeches. The count is issued concurrently with the page and
   * carries the same filter, `kind` partition and `groupVote` included.
   */
  listVotes(
    filter: FilterInput,
    sort: string,
    dir: 'asc' | 'desc',
    page: CursorPageRequest
  ): Promise<
    Result<CursorPage<ParliamentVote> & { total: number; totalEstimated: boolean }, ApiError>
  >;
  findVote(voteKey: string): Promise<Result<ParliamentVote | null, ApiError>>; // votes_pkey
  readonly findVotes: ReadByKey<ParliamentVote>;
  /** Dossier child family — see the view-set contract above `getBillEvents`. */
  listVotesForBill(
    billKeys: readonly string[]
  ): Promise<Result<readonly ParliamentVote[], ApiError>>; // votes_bill_idx
  /**
   * vote_records_pkey (vote_key prefix) — a single vote's ballots (low hundreds).
   * The cursor `fhash` is derived INTERNALLY from the parent `voteKey` (Codex
   * BLOCKER #2): a ballots cursor is bound to its vote and is rejected if replayed
   * against a different vote — the caller never supplies the fhash.
   */
  listVoteRecords(
    voteKey: string,
    page: CursorPageRequest
  ): Promise<Result<CursorPage<ParliamentBallot>, ApiError>>;
  voteGroupBreakdown(
    voteKey: string
  ): Promise<Result<readonly ParliamentVoteGroupBreakdown[], ApiError>>; // pk prefix, group_by
  /** Adds up the ballots of every vote named: ask for a bounded part of a long list at a time. */
  readonly voteGroupBreakdowns: ReadByKey<readonly ParliamentVoteGroupBreakdown[]>;
  ballotResolution(voteKey: string): Promise<Result<BallotResolution, ApiError>>; // count(*) + count(mandate_key)

  // ── member activity (always parented by mandate_key) ──────────────────────────
  /**
   * vote_records_mandate_idx ⋈ votes; materialize the member's bounded set +
   * in-memory sort by `(vote_date desc, vote_key desc, row_index)` (§3.1.1 — the
   * mandate index carries ONLY mandate_key, so this is NOT an index seek). The
   * optional `filter` (memberVotesFilterSpec: voteDate/chamber/outcome/choice)
   * compiles to WHERE conditions ANDed onto the mandate bound, so `total` is the
   * EXACT count over the FILTERED member slice. The cursor `fhash` is derived
   * INTERNALLY from `mandateKey` AND the filter (parent-bound; #2) — a cursor is
   * rejected if replayed against a different member or a different filter.
   */
  listMemberVotes(
    mandateKey: string,
    page: CursorPageRequest,
    filter?: FilterInput
  ): Promise<Result<CursorPage<ParliamentMemberVote> & { total: number }, ApiError>>;
  /**
   * Per-day voting activity for one calendar year, under the SAME memberVotesFilterSpec
   * conditions as listMemberVotes (drives the activity heatmap). `availableYears` is
   * the DISTINCT set of years the member has any (filtered) ballot in — NOT bounded by
   * the year argument. `voteDate` is rejected by the usecase (the year bounds the range).
   */
  memberVoteActivity(
    mandateKey: string,
    year: number,
    filter: FilterInput
  ): Promise<Result<ParliamentMemberVoteActivity, ApiError>>;
  /**
   * CHAMBER-scope per-day voting activity — one row per DIVISION, under the same
   * `buildVoteConditions` the votes list uses, so chart and list share exactly one
   * predicate builder and cannot drift.
   *
   * NOT the same question as `memberVoteActivity`, which counts one member's
   * BALLOTS: at chamber scope a ballot count would report the tens of thousands of
   * individual votes cast rather than the number of times the chamber divided.
   *
   * `coverage` comes from `parliament.vote_capture_coverage` and is NOT bounded by
   * the year — it is what lets the client distinguish "captured, nothing happened"
   * from "we never fetched this".
   */
  voteActivity(
    year: number,
    filter: FilterInput
  ): Promise<Result<ParliamentVoteActivity, ApiError>>;
  /**
   * Per-day legislative activity — bills counted by `last_event_date` under the
   * same `buildBillConditions` + canonical-only predicate the bills list uses,
   * so chart and list share exactly one predicate builder and cannot drift.
   * `availableYears` is the DISTINCT set of years holding any canonical bill's
   * last event — NOT bounded by the year argument and NOT filter-bounded (it
   * drives the year picker; see `voteActivity` for the reasoning) — clamped to
   * the servable 1990–2100 range so the picker never advertises a year the
   * usecase guard would then reject.
   */
  billActivity(
    year: number,
    filter: FilterInput
  ): Promise<Result<ParliamentBillActivity, ApiError>>;
  /**
   * The five per-mandate activity totals (votes / control / speeches / initiatives /
   * declarations) in ONE bounded round trip. Every sub-count mirrors the predicates
   * of the list it counts, so a total here always agrees with the corresponding
   * connection/page `total`. Ancillary to a member's identity: a failure here must
   * degrade the counts, never the member (see `getMember`).
   */
  memberActivityCounts(mandateKey: string): Promise<Result<ParliamentActivityCounts, ApiError>>;
  /** Adds up every member's ballots: ask for a bounded part of a long list at a time. */
  readonly membersActivityCounts: ReadByKey<ParliamentActivityCounts>;
  listMemberControlItems(
    mandateKey: string,
    page: OffsetParams
  ): Promise<Result<OffsetResult<ParliamentControlItem>, ApiError>>;
  listMemberSpeeches(
    mandateKey: string,
    page: OffsetParams
  ): Promise<Result<OffsetResult<ParliamentSpeech>, ApiError>>;
  /**
   * A member's speeches via SQL keyset pagination on `(spoken_at desc, speech_key
   * desc)` (per-mandate can reach ~35k rows — no in-memory materialize). The
   * memberSpeechesFilterSpec conditions (spokenAt/chamber) AND the repo-intercepted
   * text token `q` (title/summary + speech_texts.full_text when present) narrow the
   * set, so `total` is the EXACT filtered count. The cursor `fhash` is derived
   * INTERNALLY from `mandateKey`, the filter AND `q` (Codex #2) — rejected if
   * replayed against a different member, filter, or search term.
   */
  listMemberSpeechesCursor(
    mandateKey: string,
    page: CursorPageRequest,
    filter: FilterInput,
    q: string | undefined
  ): Promise<
    Result<
      CursorPage<ParliamentSpeech> & {
        total: number;
        /** The APPLIED served population — the shell MUST fold it into per-edge cursors. */
        population: ParliamentSpeechPopulation;
      },
      ApiError
    >
  >;
  /**
   * Per-day speech activity for one calendar year, under the SAME memberSpeechesFilterSpec
   * conditions + `q` as listMemberSpeechesCursor (drives the interventii heatmap). Each
   * day carries `comun` (joint-sitting turns) and `proprie` (= total - comun).
   * Quarantined and non-public speech rows are excluded from every member surface.
   * `availableYears` is every year with any (filtered) turn — NOT bounded by the year
   * argument. `spokenAt` is rejected by the usecase (the year bounds the range).
   */
  memberSpeechActivity(
    mandateKey: string,
    year: number,
    filter: FilterInput,
    q: string | undefined
  ): Promise<Result<ParliamentMemberSpeechActivity, ApiError>>;
  /**
   * The verbatim transcript for one speech (parliament.speech_texts.full_text),
   * resolved LAZILY (only when the client selects fullText). Returns null when the
   * speech_texts table or the row is absent, quarantined, or non-public — never
   * throws into the speech query.
   */
  getSpeechFullText(speechKey: string): Promise<Result<string | null, ApiError>>;
  listMemberInitiatives(
    mandateKey: string,
    page: OffsetParams
  ): Promise<Result<OffsetResult<ParliamentInitiative>, ApiError>>;
  readonly listMemberDeclarations: ReadByKey<readonly ParliamentDeclarationMeta[]>;

  // ── global speeches (stenograme; bounded — the ONLY index on parliament.speeches
  //    is (mandate_key, spoken_at desc); there is NO date index) ─────────────────
  /**
   * Global (unparented) speeches via SQL keyset pagination on
   * `(coalesce(spoken_at::text,'') desc, speech_key desc)`. INDEX REALITY: a
   * mandateKey-bound filter rides the (mandate_key, spoken_at desc) index; a
   * date-window-only filter is a sequential scan bounded ONLY by the usecase's
   * 366-day window guard — the caller MUST have validated the bound
   * (hasSpeechesBound) before calling. Quarantined rows and non-public privacy
   * classes are ALWAYS excluded; NULL-mandate rows (PM, guests, unmatched speakers)
   * are included. `wantFullText` is the usecase's depth DECISION; the repo
   * intersects it with the live speech_texts probe and reports the APPLIED depth in
   * `searchDepth` (null when no q). `total` is capped at 10,000 (`totalEstimated`
   * flags the cap). The cursor fhash is derived INTERNALLY from the filter, `q` AND
   * the applied depth (Codex #2) — a cursor is rejected if replayed against a
   * different filter, search term, or a probe-flipped depth.
   */
  listSpeeches(
    page: CursorPageRequest,
    filter: FilterInput,
    q: string | undefined,
    wantFullText: boolean
  ): Promise<
    Result<
      CursorPage<ParliamentSpeech> & {
        total: number;
        totalEstimated: boolean;
        searchDepth: ParliamentSpeechSearchDepth | null;
        /** The APPLIED served population — the shell MUST fold it into per-edge cursors. */
        population: ParliamentSpeechPopulation;
      },
      ApiError
    >
  >;
  /**
   * Global per-day speech activity for one calendar year, under the SAME
   * parliamentSpeechesFilterSpec conditions + `q` as listSpeeches. Each day carries
   * `comun` (joint-sitting turns) and `proprie` (= total - comun). `availableYears`
   * is every year with any (filtered) turn — NOT bounded by the year argument, so
   * without a mandateKey bound it is a sequential pass over the table (no date
   * index; stated plainly, not hidden behind a non-existent index name). `spokenAt`
   * is rejected by the usecase (the year argument bounds the per-day range).
   */
  speechActivity(
    year: number,
    filter: FilterInput,
    q: string | undefined,
    wantFullText: boolean
  ): Promise<Result<ParliamentSpeechActivity, ApiError>>;
  /**
   * Every day of every year, per chamber, for the same speeches: one full pass over the table. An
   * error where the canonical speeches cannot be read: those counts must not be kept.
   */
  speechDayCounts(): Promise<Result<readonly ParliamentSpeechDayCount[], ApiError>>;
  /**
   * One speech by PK (speeches_pkey). Applies the SAME global-surface privacy
   * predicates as the list (quarantined = false, privacy_class public) — a
   * quarantined/non-public row resolves null, never leaks via deep link.
   */
  findSpeech(speechKey: string): Promise<Result<ParliamentSpeech | null, ApiError>>;

  // ── control items list (standalone; bounded — §3.2) ───────────────────────────
  // fhash derived internally from the spec + filter (repo owns the spec).
  listControlItems(
    filter: FilterInput,
    page: CursorPageRequest
  ): Promise<Result<CursorPage<ParliamentControlItem>, ApiError>>;

  // ── lineage (the marquee path) ────────────────────────────────────────────────
  /** bill_act_links_target_idx → bill_vote_links_bill_idx → votes_pkey. All small, indexed. */
  votesForActId(
    actId: string,
    roles: readonly string[]
  ): Promise<Result<readonly LineageVoteRow[], ApiError>>;
  billsForActId(actId: string): Promise<Result<readonly ParliamentBill[], ApiError>>;

  // ── cohesion (bounded vote set → group_by; HARD-CAP 500 votes) ────────────────
  // The cap is enforced in the usecase (§7.7): voteKeysForWindow reports overflow
  // (Codex BLOCKER #1) and the usecase returns InvalidInput BEFORE any vote_records
  // fan-in. voteKeysForBill is naturally bounded (a bill has ≤ a handful of votes).
  /** Resolve the vote_key set for a bill (votes_bill_idx). */
  voteKeysForBill(billKey: string): Promise<Result<readonly string[], ApiError>>;
  /**
   * Resolve the vote_key set for a (chamber, from, to) window (votes_chamber_date_idx),
   * fetching at most `cap+1` keys. `overflow:true` means the bounded range exceeds
   * the cap — the usecase rejects with InvalidInput and never fans into vote_records.
   */
  voteKeysForWindow(
    chamber: string,
    from: string,
    to: string,
    cap: number
  ): Promise<Result<{ voteKeys: readonly string[]; overflow: boolean }, ApiError>>;
  /**
   * GROUP BY group_name, choice across a bounded vote_key set → cohesion. The
   * caller MUST have already capped the set at ≤ COHESION_VOTE_CAP; this method
   * defensively rejects an over-cap set (InvalidInput) rather than scanning.
   */
  cohesionForVoteKeys(
    voteKeys: readonly string[],
    group?: string
  ): Promise<Result<readonly ParliamentGroupCohesion[], ApiError>>;

  // ── data-quality / correlation surface (api-key gated; lean projection) ───────
  listPersonCandidates(
    status: string | undefined,
    page: OffsetParams
  ): Promise<Result<OffsetResult<ParliamentPersonCandidate>, ApiError>>; // person_candidates_status_idx

  // ── contributor support (deferred until recipient→CUI canonicalization) ───────
  controlPresenceForRecipient(
    cui: string
  ): Promise<Result<ParliamentControlSummaryCount | null, ApiError>>;

  // ── freshness watermark ───────────────────────────────────────────────────────
  loaderWatermark(): Promise<Result<string | null, ApiError>>;
  /** B4: the newest vote date, and when the main tables were last loaded. */
  dataFreshness(): Promise<Result<ParliamentDataFreshness, ApiError>>;

  // ── AI enrichment metadata (B1 — inference-only, NON-AUTHORITATIVE) ────────────
  /** The newest valid AI metadata of a bill; null when that one is not public. */
  findBillAiMetadata(billKey: string): Promise<Result<ParliamentAiBillMetadata | null, ApiError>>;
  /** The newest valid AI metadata of a control item; null when that one is not public. */
  findControlItemAiMetadata(
    itemKey: string
  ): Promise<Result<ParliamentAiControlItemMetadata | null, ApiError>>;

  // ── committees (B2) ────────────────────────────────────────────────────────────
  /**
   * Keyset (name, committee_key) — or (legislature desc, name, key) under
   * LEGISLATURE_DESC. `q` = diacritic-folded name words, all required.
   */
  listCommittees(
    chamber: string | undefined,
    legislature: string | undefined,
    page: CursorPageRequest,
    opts?: { readonly q?: string | undefined; readonly sort?: 'NAME' | 'LEGISLATURE_DESC' }
  ): Promise<Result<CursorPage<ParliamentCommittee>, ApiError>>;
  findCommittee(committeeKey: string): Promise<Result<ParliamentCommittee | null, ApiError>>; // committees_pkey
  /** Committee roster: cdep via mandate_key, senate via the current-roster attr join; senate_profile excluded. */
  listCommitteeRoster(
    committeeKey: string
  ): Promise<Result<readonly ParliamentCommitteeMembership[], ApiError>>;
  /** Bills this committee touched: referral step-links ∪ document links, keyed through canonical_bill_key. Bounded + exact total over the same predicate. */
  listCommitteeLinkedBills(
    committeeKey: string,
    cap: number
  ): Promise<Result<{ bills: readonly ParliamentBill[]; total: number }, ApiError>>;
  /** A committee's documents, keyset-paged on (coalesced doc-date ordinal, key) DESC. */
  listCommitteeDocuments(
    committeeKey: string,
    page: CursorPageRequest
  ): Promise<Result<CommitteeDocumentPage, ApiError>>;
  committeeMeetingsCount(committeeKey: string): Promise<Result<number, ApiError>>;
  /** Members' committee seats (cdep by mandate_key; senate_committee via the attr join when the member is a current senator). */
  readonly listMemberCommitteeMemberships: ReadByKey<readonly ParliamentCommitteeMembership[]>;
}

/**
 * The canonical-stenogram slice of the repo (scrapper migration 20260726T140000).
 * Split out so the reading surface is reviewable on its own; `ParliamentRepo`
 * includes it, so there is still ONE port and ONE implementation object.
 *
 * PROJECTION AVAILABILITY IS FIRST-CLASS. The migration is additive and NOT applied
 * to the live serving DB yet, and a missing relation/column fails at PARSE time (no
 * runtime guard inside the SQL can save it — the `parliament.speech_texts` lesson).
 * So every method here is gated on a memoized probe and returns
 * `TranscriptUnavailable{reason:'projection_unavailable'}` rather than a Database
 * error, and `canonicalSpeechColumnsAvailable()` lets the LEGACY speech projection
 * decide whether it may select the three additive `parliament.speeches` columns.
 *
 * PRIVACY (contract §5): every method filters `privacy_class = 'public'` with STRICT
 * equality on EVERY table it touches — session, segment, speech, and redirect —
 * and never coalesces a null to public.
 */
export interface ParliamentStenogramRepo {
  /**
   * True when the three additive `parliament.speeches` columns
   * (`is_canonical`, `stenogram_session_key`, `stenogram_segment_key`) are
   * selectable. Memoized with a short negative TTL so the migration landing
   * mid-process enables them WITHOUT a restart.
   */
  canonicalSpeechColumnsAvailable(): Promise<boolean>;
  /**
   * Does this database carry the speaker-identity columns (scrapper migration
   * 20260727T140000)? Its OWN probe, not folded into the canonical one: the two
   * come from different migrations and a DB can legitimately have one without the
   * other, so sharing a probe would either lose a present column or name an absent
   * one (a parse error that takes down every speech read).
   */
  speakerIdentityColumnsAvailable(): Promise<boolean>;
  /** True when the canonical session/segment relations are queryable (same probe discipline). */
  stenogramProjectionAvailable(): Promise<boolean>;
  /**
   * Canonical sessions, keyset `(coalesce(session_date::text,'') desc, session_key
   * desc)` — a uniform 2-tuple, NULL date coalesced in BOTH the ORDER BY and the
   * tuple predicate so a dateless capture sorts last and pagination never skips or
   * duplicates at the null boundary. Driving index
   * `parliament_stenogram_sessions_date_idx (session_date desc)`.
   */
  listStenogramSessions(
    page: CursorPageRequest,
    filter: FilterInput
  ): Promise<
    Result<
      CursorPage<ParliamentStenogramSession> & { total: number; totalEstimated: boolean },
      ParliamentStenogramError
    >
  >;
  readSpeechSearchRows(
    keys: readonly string[],
    filter: SpeechSearchFilter,
    target?: SpeechSearchTarget
  ): Promise<Result<readonly SpeechSearchRow[], ParliamentStenogramError>>;
  /** One session by PK. Resolves null for an unknown OR non-public row (no deep-link leak). */
  findStenogramSession(
    sessionKey: string
  ): Promise<Result<ParliamentStenogramSession | null, ParliamentStenogramError>>;
  /**
   * The ordered PUBLIC reading of one session, plus the total public block count.
   * `offset`/`limit` slice by `position` (the unique `(session_key, position)`
   * index), so a very large transcript can be read in bounded pages without
   * changing the order.
   */
  listStenogramSegments(
    sessionKey: string,
    slice: { readonly offset: number; readonly limit: number }
  ): Promise<
    Result<
      { segments: readonly ParliamentStenogramSegment[]; total: number },
      ParliamentStenogramError
    >
  >;
  /**
   * The chamber-scoped chronological neighbours of one sitting, under the SAME
   * deterministic keyset as `listStenogramSessions`. The anchor tuple is passed in
   * (the caller already holds the session), so this is two bounded index reads and
   * never a self-join over the table. Non-public neighbours are skipped, not
   * surfaced as a hole.
   */
  adjacentSessions(anchor: {
    readonly sessionKey: string;
    readonly sessionDate: string | null;
    readonly chamber: string;
    /** The anchor's sitting group: its other captures are never its neighbours. */
    readonly duplicateGroupKey?: string | null;
  }): Promise<Result<ParliamentSittingNavigation, ParliamentStenogramError>>;
  /**
   * The canonical block a speech_key belongs to (partial unique index on speech_key).
   * The canonical `parliament.speeches` row is ALSO gated (public + not quarantined),
   * so a restricted canonical speech cannot be reached through its public block.
   */
  findSegmentBySpeechKey(
    speechKey: string
  ): Promise<Result<ParliamentStenogramSegment | null, ParliamentStenogramError>>;
  findSegmentByKey(
    segmentKey: string
  ): Promise<Result<ParliamentStenogramSegment | null, ParliamentStenogramError>>;
  /**
   * True when `speechKey` names a PUBLIC, non-quarantined `parliament.speeches` row.
   * Used to gate a redirect's `canonical_speech_key` before the block it points at is
   * served: the block and the speech row carry INDEPENDENT `privacy_class` values, so
   * a public block whose canonical speech row is restricted must not be served.
   */
  canonicalSpeechIsPublic(speechKey: string): Promise<Result<boolean, ParliamentStenogramError>>;
  /** A LEGACY speech row's redirect (public rows only); null when none exists. */
  findSpeechRedirect(
    legacySpeechKey: string
  ): Promise<Result<ParliamentSpeechRedirect | null, ParliamentStenogramError>>;
  /**
   * The previous/next CONTRIBUTION (`segment_kind='SPEECH'`) around a position in a
   * session — not the neighbouring printed block, which is usually narration.
   */
  adjacentContributions(
    sessionKey: string,
    position: number
  ): Promise<
    Result<
      {
        previous: ParliamentStenogramSegment | null;
        next: ParliamentStenogramSegment | null;
      },
      ParliamentStenogramError
    >
  >;
}

export type SpeechSearchTarget = 'speeches' | 'sittings';

export interface SpeechSearchFilter extends FilterInput {
  availability?: { in: string[] };
  sourceSystem?: { in: string[] };
  includeAlternateCaptures?: { eq: true };
  chamber?: { in: string[] };
  year?: { in: number[] };
  mandateKey?: { in: string[] };
  sessionDate?: { gte?: string; lte?: string };
}

export interface SpeechSearchRow {
  readonly segment: ParliamentStenogramSegment;
  readonly session: ParliamentStenogramSession;
  readonly textHash: string;
}

export interface RankedSpeech {
  readonly speechKey: string;
  readonly sessionKey: string;
  readonly textHash: string;
}

export interface ParliamentSpeechSearchPort {
  rank(
    q: string,
    filter: SpeechSearchFilter,
    target?: SpeechSearchTarget
  ): Promise<
    Result<
      {
        readonly hits: readonly RankedSpeech[];
        readonly asOf: string;
        readonly stale: boolean | null;
      },
      ParliamentSearchUnavailableError
    >
  >;
  fragments(q: string, keys: readonly string[]): Promise<ReadonlyMap<string, string>>;
}

/** Internal count shape backing the (deferred) recipient→CUI contributor. */
export interface ParliamentControlSummaryCount {
  readonly count: number;
  readonly lastDate: string | null;
  readonly topRecipient: string | null;
}

/** The dimensions `resolveFilters` accepts (mirrors ParliamentResolveDim). */
export type ResolveDim = ParliamentResolveDim;

/** The kept speech counts; null when there are none to use, and then the database is read. */
export interface ParliamentSpeechDayCountsPort {
  get(): readonly ParliamentSpeechDayCount[] | null;
}
