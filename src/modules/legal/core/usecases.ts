/**
 * Legal module — usecases (plan §4). Framework-free, over the acts-area ports +
 * the kernel synthetic client / capability resolver. GraphQL + MCP call the SAME
 * usecase (tri-surface equivalence, §14.7). `Result`-returning; never throw.
 *
 * `searchLegal` is the one usecase that touches the kernel: it runs the identifier
 * router (citation parse → direct act), then embeds `q` (synthetic, `search_query:`
 * prefix) ONLY when the legal semantic capability is on, and routes to the section/
 * doc channels. Semantic OFF → `qVec=null` + the `"semantic search unavailable"`
 * caveat; the repo serves the ILIKE/trigram fallback. §5.2-C honesty caveats
 * (status badge + amendedAfterPublication) ride on every result.
 */

import { err, ok, type Result } from 'neverthrow';

import { maskActText } from '@/common/privacy/act-text.js';
import {
  invalidInput,
  serviceUnavailable,
  type ApiError,
  type CapabilityResolver,
  type CursorPage,
  type FilterInput,
  type ResolveHit,
  type SyntheticClient,
} from '@/modules/shared/index.js';

import { namesGovernmentDecision, parseExactCitation } from './citation.js';
import { courtRole, isCourtReport } from './court-reports.js';
import { LEGAL_LIVE_STATUSES, toEngineFilter } from './legal-engine-filter.js';
import { searchWithEngine } from './legal-engine-search.js';
import { LEGAL_ORIGINAL_TEXT_CAVEAT, amendmentCountPhrase, countWithNoun } from './provenance.js';
import {
  LEGAL_STATUS_EVENTS_BOUND,
  LEGAL_TIMELINE_EDGE_BOUND,
  type LegalAct,
  type LegalActCard,
  type LegalActCountsResult,
  type LegalActStatus,
  type LegalCountDimension,
  type LegalDocHit,
  type LegalDocument,
  type LegalEventSource,
  type LegalExternalAct,
  type LegalActTimeline,
  type LegalIncomingEdge,
  type LegalOutlineEntry,
  type LegalRecentChange,
  type LegalReferenceEdge,
  type LegalRelation,
  type LegalRenderError,
  type LegalRenderInfo,
  type LegalRenderPayload,
  type LegalRenderPayloadKind,
  type LegalSectionHit,
  type LegalResolveDim,
  type LegalSearchResult,
  type LegalSortKey,
  type LegalStatusEvent,
  type LegalTimelineEntry,
  type LegalVersionProvenance,
} from './types.js';
import { SEVERAL_ACTS_NOTE } from './v2/bridge.js';
import { V2_CONSOLIDATION_CAVEAT, searchLegalV2Engine, type V2SearchDeps } from './v2/search.js';

import type {
  CursorPageRequest,
  LegalActPage,
  LegalActsRepo,
  LegalGraphRepo,
  LegalOutlineOptions,
  LegalOutlineRepo,
  LegalRecentChangesFilter,
  LegalRecentChangesQuery,
  LegalRenderRepo,
  LegalRetrievalQuery,
  LegalRetrievalRepo,
  LegalSearchEngine,
} from './ports.js';
import type { LegalActRef, LegalRepoBase } from './repo-base.js';

const SORT_DB: Record<
  LegalSortKey,
  'in_degree' | 'act_year' | 'entry_into_force' | 'display_citation'
> = {
  in_degree: 'in_degree',
  act_year: 'act_year',
  entry_into_force: 'entry_into_force',
  display_citation: 'display_citation',
};

// ── acts list / detail ──────────────────────────────────────────────────────

export const listActs = (
  repo: LegalActsRepo,
  args: { filter: FilterInput; sort: LegalSortKey; dir: 'asc' | 'desc'; page: CursorPageRequest }
): Promise<Result<LegalActPage, ApiError>> =>
  repo.listActs({ filter: args.filter, sort: SORT_DB[args.sort], dir: args.dir, page: args.page });

/** Our own citation of an act says "HG" for the Government's decisions alone. */
const isGovernmentDecision = (act: LegalAct): boolean => act.displayCitation.startsWith('HG ');

/**
 * The ONE act a user-facing reference names (GraphQL `legalAct`, the MCP act,
 * links and timeline getters). An `actId` is that act. A citation names an act
 * only when the WHOLE input is an identity one act holds: exactly one citation
 * (type, number/year, nothing else) or exactly one alias. Several holders are an
 * ambiguity the caller settles with an `actId`, never the most-cited holder
 * (I-21: "ordinul 1/2020" is seven orders of seven issuers). Any other input
 * carries constraints no key checks — issuer words ("ordinul ministrului
 * finanțelor nr. 1/2020" answered with the Health ministry's), a second citation
 * ("legea 227/2015 și legea 95/2006"), a name fragment — so its candidates are
 * listed, never chosen, even when only one is returned. "HG" names its issuer: only a
 * Government decision answers it (2,457 of 47,051 numbers of decisions have none, 2026-12-31). The loader and ranked
 * discovery keep `resolveActRef`'s deterministic best match.
 */
export const resolveCitedAct = async (
  repo: LegalRepoBase,
  ref: LegalActRef
): Promise<Result<LegalAct | null, ApiError>> => {
  if (ref.actId !== undefined && ref.actId !== '') return repo.findActById(ref.actId);
  const citation = (ref.citation ?? '').trim();
  if (citation === '') return ok(null);

  const exact = parseExactCitation(citation);
  if (exact !== null) {
    const held = await repo.findActsByCitationNumber(exact, CITED_ACT_READ);
    if (held.isErr()) return err(held.error);
    if (held.value.length > 0) {
      if (!namesGovernmentDecision(citation)) return soleHolder(citation, held.value);
      const government = held.value.filter(isGovernmentDecision);
      if (government.length > 0) return soleHolder(citation, government);
      return err(
        invalidInput(
          `citation «${citation}» names a Government decision, which none of its holders is — pass actId: ${listCandidates(held.value)}`,
          'citation'
        )
      );
    }
  }
  const named = await repo.findActsByAlias(citation, CITED_ACT_READ);
  if (named.isErr()) return err(named.error);
  if (named.value.length > 0) return soleHolder(citation, named.value);

  const candidates = await repo.resolveActCandidates({ citation });
  if (candidates.isErr()) return err(candidates.error);
  if (candidates.value.length === 0) return ok(null);
  return err(
    invalidInput(
      `citation «${citation}» is not exactly one citation (type, number/year) or name — pass actId; ${String(candidates.value.length)} candidate(s) returned (a bounded list): ${listCandidates(candidates.value)}`,
      'citation'
    )
  );
};

/** Holders read for a singular lookup; one more is read to tell a capped set. */
const CITED_ACT_READ = 25;
/** Candidates named in an ambiguity error. */
const AMBIGUITY_LISTED = 10;

const listCandidates = (acts: readonly LegalAct[]): string =>
  acts
    .slice(0, AMBIGUITY_LISTED)
    .map(
      (act) =>
        `${act.actId} ${maskActText(act.displayCitation)} (${act.issuerSlug ?? '—'}, ${act.status})`
    )
    .join('; ') + (acts.length > AMBIGUITY_LISTED ? '; …' : '');

/** The act when one holds the identity; an ambiguity error naming them otherwise. */
const soleHolder = (
  citation: string,
  held: readonly LegalAct[]
): Result<LegalAct | null, ApiError> => {
  if (held.length === 1) return ok(held[0] ?? null);
  const count =
    held.length > CITED_ACT_READ ? `at least ${String(CITED_ACT_READ)}` : String(held.length);
  return err(
    invalidInput(
      `citation «${citation}» matches ${count} acts — pass actId: ${listCandidates(held)}`,
      'citation'
    )
  );
};

export const getAct = async (
  repo: LegalActsRepo,
  ref: LegalActRef
): Promise<Result<LegalActCard | null, ApiError>> => {
  if (ref.actId !== undefined && ref.actId !== '') return repo.getActCard(ref);
  const resolved = await resolveCitedAct(repo, ref);
  if (resolved.isErr()) return err(resolved.error);
  return resolved.value === null ? ok(null) : repo.getActCard({ actId: resolved.value.actId });
};

export const getActVersions = (
  repo: LegalActsRepo,
  actId: string
): Promise<Result<readonly LegalDocument[], ApiError>> => repo.listDocuments(actId);

// ── graph ────────────────────────────────────────────────────────────────────

export const getActLinksOut = (
  repo: LegalGraphRepo,
  actId: string,
  relations: readonly LegalRelation[] | undefined,
  page: CursorPageRequest
): Promise<Result<CursorPage<LegalReferenceEdge>, ApiError>> =>
  repo.outgoingRefs(actId, relations, page);

export const getActLinksIn = (
  repo: LegalGraphRepo,
  actId: string,
  relations: readonly LegalRelation[] | undefined,
  page: CursorPageRequest
): Promise<Result<CursorPage<LegalIncomingEdge>, ApiError>> =>
  repo.incomingRefs(actId, relations, page);

export const getExternalAct = (
  repo: LegalGraphRepo,
  externalActId: string
): Promise<Result<LegalExternalAct | null, ApiError>> => repo.externalAct(externalActId);

// ── timeline (base + graph): merge status events with amendment edges ──────────

const isFragment = (fragment: string | null | undefined): boolean =>
  fragment !== null && fragment !== undefined && fragment !== '';

type StatusEvidence = LegalAct['statusEvidence'];

const evidenceIds = (evidence: StatusEvidence, key: string): string[] => {
  const value = evidence[key];
  return Array.isArray(value) ? value.map(String) : [];
};

/** The status was read from a text that legal_v2 holds, not from links or the Portal's mark. */
const statedByText = (evidence: StatusEvidence): boolean =>
  evidence['signal'] === 'held_text' || evidence['signal'] === 'reviewed_text';

/**
 * The whole repeal that a held text states: the first day without the act, possibly still
 * ahead, and the act that makes it (null when that act is not public). Null for a status
 * from the previous corpus, whose links and mark do not say either.
 */
export const statedRepeal = (act: LegalAct): { from: string; by: string | null } | null => {
  const evidence = act.statusEvidence;
  const from = evidence['effective_date'] ?? evidence['repealed_from'];
  if (!statedByText(evidence) || typeof from !== 'string') return null;
  const [by] = [...evidenceIds(evidence, 'abrogated_by'), ...evidenceIds(evidence, 'repealed_by')];
  return { from, by: by ?? null };
};

/**
 * The law by which Parliament rejected this ordinance, read in its text (I-29). No day goes with
 * it: another act had ended some of these ordinances before, so the law's own first day is not
 * always the first day without the ordinance.
 */
export const rejectingLaw = (act: LegalAct): string | null =>
  evidenceIds(act.statusEvidence, 'rejected_by')[0] ?? null;

/**
 * The acts known to repeal the act as a whole. A repeal reference alone does not
 * say whether an article or the act is repealed, and the Portal's mark says that
 * the act is repealed, not by whom:
 * - the act that a held text names, also for a day still ahead;
 * - on an act with the Portal's mark, the only act linked as repealing it, not
 *   counting court decisions and references that name a fragment. The same rule
 *   as for the stated events (shell/repo/v2/held-status.ts, `onlyRepealer`),
 *   which also counts the links of mixed old records; these edges lack them. No
 *   marked act is linked by one of those and one other (production, 2026-12-23).
 */
const wholeRepealSources = (
  act: LegalAct | null,
  edges: readonly LegalIncomingEdge[]
): ReadonlySet<string> => {
  const evidence = act?.statusEvidence ?? {};
  if (statedByText(evidence)) {
    return new Set([
      ...evidenceIds(evidence, 'abrogated_by'),
      ...evidenceIds(evidence, 'repealed_by'),
    ]);
  }
  if (act?.status !== 'abrogat' || !evidenceIds(evidence, 'signals').includes('marker')) {
    return new Set();
  }
  const sources = new Set(
    edges.flatMap(({ edge, sourceAct }) =>
      // an act the join did not find counts as one more: it could be the one
      edge.relation === 'abroga' &&
      !isFragment(edge.targetFragment) &&
      courtRole(sourceAct) === null
        ? [sourceAct?.actId ?? '']
        : []
    )
  );
  return sources.size === 1 ? sources : new Set();
};

/** The words of an event kind, as the website writes them on its page of changes. */
const EVENT_NOUNS: Readonly<Record<string, string>> = {
  'abrogare-totala': 'abrogare totală',
  'abrogare-partiala': 'abrogare parțială',
  'aprobare-og': 'aprobarea unei OG',
  'aprobare-oug': 'aprobarea unei OUG',
  'iesire-din-vigoare': 'ieșire din vigoare',
  'incetare-suspendare': 'încetarea suspendării',
};

/** What a Portal event says that a reference of this relation says too. */
const EVENT_RELATIONS: Readonly<Record<string, LegalRelation>> = {
  modificare: 'modifica',
  completare: 'completeaza',
  'abrogare-totala': 'abroga',
  'abrogare-partiala': 'abroga',
};

const REFERENCE_NOUNS: Readonly<Record<string, string>> = {
  modificare: 'modificare',
  completare: 'completare',
  respingere: 'respingere',
  'abrogare-totala': 'abrogare',
  'abrogare-posibil-partiala': 'abrogare, posibil parțială,',
};

const referenceChange = (relation: LegalRelation, wholeRepeal: boolean): string => {
  if (relation === 'abroga') return wholeRepeal ? 'abrogare-totala' : 'abrogare-posibil-partiala';
  if (relation === 'respinge') return 'respingere';
  return relation === 'completeaza' ? 'completare' : 'modificare';
};

/** " (11 trimiteri la părți diferite ale actului)": references, for one can name several articles. */
const partsNote = (parts: number): string =>
  parts < 2 ? '' : ` (${countWithNoun(parts, 'trimiteri')} la părți diferite ale actului)`;

const changeKey = (actId: string, relation: LegalRelation, day: string | null): string =>
  `${actId} ${relation} ${day ?? ''}`;

/** The line of a repeal that only the act's card states. */
const statedRepealEntry = (stated: { from: string; by: string | null }): LegalTimelineEntry => ({
  kind: 'status_event',
  effectiveDate: stated.from,
  label: 'abrogare totală',
  change: 'abrogare-totala',
  actCitation: null,
  parts: 0,
  eventSource: null,
  relatedActId: stated.by,
  evidence: null,
});

export const getActTimeline = async (
  base: LegalRepoBase,
  graph: LegalGraphRepo,
  actId: string
): Promise<Result<LegalActTimeline, ApiError>> => {
  // The act's own issuer and type decide whether a court reference is a report
  // (I-28). Read here, not taken from the caller's object: a partial parent
  // would class a court decision as a non-court act. Not found: nothing is
  // filtered.
  const actRes = await base.findActById(actId);
  if (actRes.isErr()) return err(actRes.error);
  const act = actRes.value;
  // No old record: the history is unknown, but for the repeal that the act's card states.
  if (act?.bridged === false) {
    const known = statedRepeal(act);
    return ok({ entries: known === null ? [] : [statedRepealEntry(known)], complete: false });
  }
  const eventsRes = await base.getStatusEvents(actId);
  if (eventsRes.isErr()) return err(eventsRes.error);

  // Walk every page of incoming amendment edges (199 per page: the paged repo
  // probes first+1 inside its 200-row hub guard). One page used to be the whole
  // answer, so the Fiscal Code's 325 references became 199 with no flag (I-20).
  const edges: LegalIncomingEdge[] = [];
  let after: string | undefined;
  let edgesComplete = true;
  for (;;) {
    // Ask only for what the bound still allows, so it is enforced exactly.
    const remaining = LEGAL_TIMELINE_EDGE_BOUND - edges.length;
    const pageRes = await graph.incomingRefs(
      actId,
      ['modifica', 'completeaza', 'abroga', 'respinge'],
      {
        first: Math.min(199, remaining),
        ...(after !== undefined && { after }),
      }
    );
    if (pageRes.isErr()) return err(pageRes.error);
    edges.push(...pageRes.value.items);
    if (pageRes.value.next === null) break;
    if (edges.length >= LEGAL_TIMELINE_EDGE_BOUND) {
      edgesComplete = false;
      break;
    }
    after = pageRes.value.next;
  }

  const wholeRepeals = wholeRepealSources(act, edgesComplete ? edges : []);
  // The day that the text gives for the whole repeal: often not the repealing act's own first day.
  const stated = act === null ? null : statedRepeal(act);
  // One line per changing act, kind and day (LEG-BJN2). A reference whose act we do not hold
  // stays a line of its own: two of them may be two acts.
  interface Change {
    readonly entry: LegalTimelineEntry;
    readonly parts: Set<string>;
    event: LegalStatusEvent | null;
  }
  const changes: Change[] = [];
  const byKey = new Map<string, Change>();
  for (const { edge, sourceAct } of edges) {
    // A judicial court decision's modifica/completeaza reference to a non-court
    // act cites a change, it does not make one (I-28): the stored status events
    // omit it, and so does this view. Its repeal references stay, as the stored
    // judicial repeal events do. Every reference stays in `links`.
    if (act !== null && isCourtReport(edge.relation, sourceAct, act)) continue;
    const effectiveDate = sourceAct?.entryIntoForce ?? null;
    const key =
      sourceAct === null ? null : changeKey(sourceAct.actId, edge.relation, effectiveDate);
    let change = key === null ? undefined : byKey.get(key);
    if (change === undefined) {
      const what = referenceChange(edge.relation, wholeRepeals.has(sourceAct?.actId ?? ''));
      const actCitation = sourceAct?.displayCitation ?? edge.targetRaw;
      const day = what === 'abrogare-totala' ? (stated?.from ?? effectiveDate) : effectiveDate;
      change = {
        entry: {
          kind: 'amendment',
          effectiveDate: day,
          label: `${REFERENCE_NOUNS[what] ?? what} prin ${actCitation}`,
          change: what,
          actCitation,
          parts: 0,
          eventSource: null,
          relatedActId: sourceAct?.actId ?? null,
          evidence: null,
        },
        parts: new Set(),
        event: null,
      };
      changes.push(change);
      if (key !== null) byKey.set(key, change);
      // the Portal's event of the same repeal can carry either day
      if (sourceAct !== null && day !== effectiveDate)
        byKey.set(changeKey(sourceAct.actId, edge.relation, day), change);
    }
    if (isFragment(edge.targetFragment)) change.parts.add(edge.targetFragment ?? '');
  }
  // The Portal's bare mark, "repealed" without an act and a day, says nothing beside the
  // line of a whole repeal that names its act.
  const knownRepeal = changes.find(
    ({ entry }) => entry.change === 'abrogare-totala' && entry.relatedActId !== null
  );
  const joined = (e: LegalStatusEvent): Change | undefined => {
    const relation = EVENT_RELATIONS[e.eventKind];
    if (e.eventSource !== 'portal' || relation === undefined) return undefined;
    if (e.sourceActId !== null) {
      return byKey.get(changeKey(e.sourceActId, relation, e.effectiveDate));
    }
    return e.eventKind === 'abrogare-totala' && e.effectiveDate === null ? knownRepeal : undefined;
  };
  const entries: LegalTimelineEntry[] = [];
  for (const e of eventsRes.value) {
    const change = joined(e);
    if (change !== undefined) {
      change.event ??= e;
      continue;
    }
    // The Portal's bare mark, without a day and an act: a held text can give both.
    const bare =
      e.eventSource === 'portal' &&
      e.eventKind === 'abrogare-totala' &&
      e.effectiveDate === null &&
      e.sourceActId === null;
    entries.push({
      kind: 'status_event',
      effectiveDate: bare ? (stated?.from ?? null) : e.effectiveDate,
      label: EVENT_NOUNS[e.eventKind] ?? e.eventKind.replaceAll('-', ' '),
      change: e.eventKind,
      actCitation: null,
      parts: 0,
      eventSource: e.eventSource,
      relatedActId: bare ? (stated?.by ?? null) : e.sourceActId,
      evidence: e.evidence,
    });
  }
  for (const { entry, parts, event } of changes) {
    entries.push({
      ...entry,
      label: entry.label + partsNote(parts.size),
      parts: parts.size,
      eventSource: event?.eventSource ?? null,
      evidence: event?.evidence ?? null,
    });
  }
  // The old references and events lack the repeals of newer acts; the act's card says them.
  if (stated !== null && !entries.some((e) => e.change === 'abrogare-totala')) {
    entries.push(statedRepealEntry(stated));
  }
  // Stable sort by date (nulls last), then by kind for determinism.
  entries.sort((x, y) => {
    const dx = x.effectiveDate ?? '9999-12-31';
    const dy = y.effectiveDate ?? '9999-12-31';
    return dx < dy ? -1 : dx > dy ? 1 : x.kind.localeCompare(y.kind);
  });
  const complete = edgesComplete && eventsRes.value.length < LEGAL_STATUS_EVENTS_BOUND;
  return ok({ entries, complete });
};

export const getStatusEvents = (
  base: LegalRepoBase,
  actId: string
): Promise<Result<readonly LegalStatusEvent[], ApiError>> => base.getStatusEvents(actId);

// ── grouped counts + the global change feed ─────────────────────────────────

/**
 * The topN cap (the procurement `TOPN_DEFAULT`/`TOPN_MAX` pattern). Without it
 * ISSUER answers 6,005 buckets — 1.8 MB of GraphQL and twice that over MCP —
 * while the tail is unusable (5,036 buckets count <= 3; the top 20 carry 71.6%,
 * measured 2026-08). The default of 20 serves DOMAIN (16) and STATUS (7)
 * complete; YEAR is a histogram whose FULL span (~1832–2027, ≈200 buckets)
 * must stay requestable, so it gets its own ceiling (re-validate if the span
 * grows).
 */
export const LEGAL_COUNTS_TOPN_DEFAULT = 20;
export const LEGAL_COUNTS_TOPN_MAX = 100;
export const LEGAL_COUNTS_TOPN_YEAR_MAX = 300;

const countsTopNMaxFor = (dim: LegalCountDimension): number =>
  dim === 'year' ? LEGAL_COUNTS_TOPN_YEAR_MAX : LEGAL_COUNTS_TOPN_MAX;

const normalizeCountsTopN = (
  topN: number | undefined,
  maxTopN: number
): Result<number, ApiError> => {
  if (topN === undefined) return ok(LEGAL_COUNTS_TOPN_DEFAULT);
  if (!Number.isInteger(topN) || topN < 1 || topN > maxTopN) {
    return err(invalidInput(`topN must be an integer from 1 to ${String(maxTopN)}`, 'topN'));
  }
  return ok(topN);
};

export const countLegalActs = async (
  repo: LegalActsRepo,
  dim: LegalCountDimension,
  filter: FilterInput,
  topN?: number
): Promise<Result<LegalActCountsResult, ApiError>> => {
  const n = normalizeCountsTopN(topN, countsTopNMaxFor(dim));
  if (n.isErr()) return err(n.error);
  const res = await repo.countActsBy(dim, filter);
  if (res.isErr()) return err(res.error);
  const served = res.value.slice(0, n.value);
  const tail = res.value.slice(n.value);
  // The cap is real, so the truncation is SERVED, never silent: the flag plus
  // the tail's exact remainder (keeps a partition dimension summable).
  return ok({
    buckets: served,
    bucketsTruncated: tail.length > 0,
    otherCount: tail.reduce((sum, b) => sum + b.count, 0),
  });
};

const ISO_DATE_RE = /^\d{4}-\d{2}-\d{2}$/u;

const checkFeedDate = (
  value: string | undefined,
  field: 'since' | 'until'
): Result<string | undefined, ApiError> => {
  if (value === undefined) return ok(undefined);
  // Format AND calendar validity. The round-trip guards V8's lenient parse:
  // '2026-02-31' does NOT parse to NaN — it ROLLS OVER to March 3rd (measured
  // on Node 26) — so `Number.isNaN` alone would let a bad day through to fail
  // later as a 500 off the `::date` bind. A valid ISO date-only string parses
  // as UTC midnight, so its toISOString date part equals the input exactly.
  const t = Date.parse(value);
  if (
    !ISO_DATE_RE.test(value) ||
    Number.isNaN(t) ||
    new Date(t).toISOString().slice(0, 10) !== value
  ) {
    return err(invalidInput(`'${field}' must be a valid YYYY-MM-DD date`, field));
  }
  return ok(value);
};

const LEGAL_EVENT_SOURCES: readonly LegalEventSource[] = ['portal', 'monitorul-oficial'];

/**
 * Canonicalize the feed filter so every surface (GraphQL, MCP) and every
 * consumer of it (the SQL conditions AND the cursor fhash) sees ONE form:
 * dates validated, kinds trimmed/deduped/sorted, eventSource membership
 * checked. Idempotent — normalizing a normalized filter is a no-op, which is
 * what lets the repo and the resolver both derive the same fhash without
 * drifting.
 *
 * An explicit empty (or blank-only) `kinds` is REJECTED, never widened: kernel
 * filters read `in: []` as "match nothing", so silently reading `[]` as "match
 * everything" here would give one API two opposite emptinesses — and a UI
 * binding a text input to `kinds` would serve the entire corpus the moment the
 * user typed a space.
 */
/** Mirrors the repo's page clamp so the refusal is visible to the caller. */
export const MAX_RECENT_CHANGES_PAGE = 100;

/** Upper bound on `kinds`; the table holds 12 distinct event kinds. */
const MAX_RECENT_CHANGE_KINDS = 64;

export const normalizeRecentChangesFilter = (
  f: LegalRecentChangesFilter
): Result<LegalRecentChangesFilter, ApiError> => {
  const since = checkFeedDate(f.since, 'since');
  if (since.isErr()) return err(since.error);
  const until = checkFeedDate(f.until, 'until');
  if (until.isErr()) return err(until.error);
  let kinds: readonly string[] | undefined;
  if (f.kinds !== undefined) {
    const cleaned = [...new Set(f.kinds.map((k) => k.trim()).filter((k) => k !== ''))].sort();
    // A cap, because nothing upstream imposes one. The SDL types this as
    // [String!] and the MCP zod schema as z.array(z.string()), so a caller can
    // send an arbitrarily long list; each entry becomes a bind parameter, and
    // past PostgreSQL's 65,535-parameter protocol limit the query fails as a
    // masked internal error rather than a clear refusal. 64 is far above any
    // real use: the table holds 12 distinct event kinds.
    if (cleaned.length > MAX_RECENT_CHANGE_KINDS) {
      return err(
        invalidInput(`'kinds' accepts at most ${String(MAX_RECENT_CHANGE_KINDS)} values`, 'kinds')
      );
    }
    if (cleaned.length === 0) {
      return err(
        invalidInput("'kinds' must name at least one event kind; omit it for all kinds", 'kinds')
      );
    }
    kinds = cleaned;
  }
  if (f.eventSource !== undefined && !LEGAL_EVENT_SOURCES.includes(f.eventSource)) {
    return err(
      invalidInput(`'eventSource' must be one of ${LEGAL_EVENT_SOURCES.join(', ')}`, 'eventSource')
    );
  }
  const undatedOnly = f.undatedOnly === true;
  if (undatedOnly && (since.value !== undefined || until.value !== undefined)) {
    // Undated events fail every date comparison, so the intersection is empty
    // by construction — refuse it instead of serving a confident zero.
    return err(
      invalidInput("'undatedOnly' cannot be combined with 'since'/'until'", 'undatedOnly')
    );
  }
  return ok({
    ...(since.value !== undefined && { since: since.value }),
    ...(until.value !== undefined && { until: until.value }),
    ...(kinds !== undefined && { kinds }),
    ...(f.eventSource !== undefined && { eventSource: f.eventSource }),
    ...(undatedOnly && { undatedOnly: true }),
  });
};

export const getRecentChanges = async (
  repo: LegalActsRepo,
  q: LegalRecentChangesQuery
): Promise<Result<CursorPage<LegalRecentChange>, ApiError>> => {
  // REFUSE an over-large page rather than silently serving a smaller one. The
  // repo clamps to 100, so `first: 500` used to return 100 through GraphQL
  // while the MCP zod schema refused the same value outright — one surface
  // quietly truncating and the other rejecting. This is the same reasoning
  // applied to `topN` and to `kinds`: a bound the caller cannot see is a bound
  // the caller will misread.
  if (q.page.first > MAX_RECENT_CHANGES_PAGE) {
    return err(invalidInput(`'first' accepts at most ${String(MAX_RECENT_CHANGES_PAGE)}`, 'first'));
  }
  const norm = normalizeRecentChangesFilter(q);
  if (norm.isErr()) return err(norm.error);
  return repo.listRecentChanges({ ...norm.value, page: q.page });
};

export const countRecentChanges = async (
  repo: LegalActsRepo,
  filter: LegalRecentChangesFilter
): Promise<Result<number, ApiError>> => {
  const norm = normalizeRecentChangesFilter(filter);
  if (norm.isErr()) return err(norm.error);
  return repo.countRecentChanges(norm.value);
};

// ── outline (the one TOC authority) ─────────────────────────────────────────────

export const getDocumentOutline = (
  repo: LegalOutlineRepo,
  options: LegalOutlineOptions
): Promise<Result<CursorPage<LegalOutlineEntry>, ApiError>> => repo.outline(options);

export const getOutlineEntry = (
  repo: LegalOutlineRepo,
  documentId: string,
  path: string
): Promise<Result<LegalOutlineEntry | null, ApiError>> => repo.entryByPath(documentId, path);

// ── document render (the TLDF artifact, served over REST) ───────────────────────

/**
 * One read path for both REST routes: the base route is `chunkIndex=0` (the
 * complete envelope for a single-chunk document, the physical MANIFEST for a
 * chunked one), `/chunks/:i` is any physical row. Gating order matters:
 * not-found (404) → unavailable (409, no servable text) → inconsistent (409,
 * rows missing under a served generation) → restricted (403). Restricted is
 * checked LAST because the expression-level privacy class lives on the render
 * rows: it is only a trustworthy answer once the rows are known to exist. A
 * restricted expression answers 403, never 404 — its act's existence is
 * already public, and only a `served` + `public` generation ever reaches a
 * payload read.
 *
 * The payload's physical marker is re-checked against its position (row 0 of a
 * chunked doc must be a manifest, a chunked row must be a chunk group, a
 * single-row doc must be a plain envelope): the DDL binds identity fields but
 * cannot express cross-row layout, so a violation here is served as
 * `render_inconsistent` (409) — never a partial or mislabeled reading.
 */
export const getDocumentRenderChunk = async (
  repo: LegalRenderRepo,
  documentId: string,
  chunkIndex: number
): Promise<Result<LegalRenderPayload, LegalRenderError | ApiError>> => {
  const infoRes = await repo.renderInfo(documentId);
  if (infoRes.isErr()) return err(infoRes.error);
  const info = infoRes.value;
  if (info === null) return err({ reason: 'render_not_found', documentId });
  if (info.renderStatus !== 'served') {
    return err({ reason: 'render_unavailable', documentId, renderStatus: info.renderStatus });
  }
  if (info.chunkCount === null) {
    return err({
      reason: 'render_inconsistent',
      documentId,
      detail: 'generation is served but no render rows exist',
    });
  }
  if (info.privacyClass !== 'public') return err({ reason: 'render_restricted', documentId });
  if (chunkIndex >= info.chunkCount) {
    // The chunk RESOURCE does not exist — same class as an unknown document.
    return err({ reason: 'render_not_found', documentId });
  }

  const rowRes = await repo.renderRow(documentId, info.runId, chunkIndex);
  if (rowRes.isErr()) return err(rowRes.error);
  const row = rowRes.value;
  if (row === null) {
    return err({
      reason: 'render_inconsistent',
      documentId,
      detail: `no row for generation ${info.runId} at chunk ${String(chunkIndex)} while chunk_count=${String(info.chunkCount)} - missing or superseded by a recompile`,
    });
  }
  if (row.chunkCount !== info.chunkCount) {
    return err({
      reason: 'render_inconsistent',
      documentId,
      detail: `row chunk_count ${String(row.chunkCount)} != ${String(info.chunkCount)}`,
    });
  }
  // `info.privacyClass` is row 0's class. The requested row carries its own
  // (the lane classifies per chunk), so gate the row that is actually served.
  if (row.privacyClass !== 'public') return err({ reason: 'render_restricted', documentId });

  // Generation pin. renderInfo and renderRow are two non-transactional
  // reads and renderRow selects by (document_id, chunk_index) alone, so a
  // recompile between them can hand back a row from ANOTHER generation --
  // labeled by the meta/ETag built from `info` while carrying an older
  // body, with document-level mark offsets applied to the wrong text. The
  // DDL binds each payload's generation.run_id to its own row, so
  // comparing the payload head to `info` here closes the race the same
  // way reassembleTldf pins chunk heads to the manifest.
  const payloadGeneration = row.payload['generation'];
  const payloadRunId =
    typeof payloadGeneration === 'object' && payloadGeneration !== null
      ? (payloadGeneration as Record<string, unknown>)['run_id']
      : undefined;
  // text_sha256 is strict: every physical payload shape (envelope,
  // manifest, chunk group) carries it, so an absent field is a corrupt
  // row, not a tolerable variant.
  const payloadTextSha = row.payload['text_sha256'];
  if (String(payloadRunId) !== info.runId || payloadTextSha !== info.textSha256) {
    return err({
      reason: 'render_inconsistent',
      documentId,
      detail: `chunk ${String(chunkIndex)} carries generation ${String(payloadRunId)} while the served generation is ${info.runId}`,
    });
  }

  const physical = row.payload['physical'];
  const kind: LegalRenderPayloadKind | null =
    chunkIndex > 0
      ? physical === 'chunk'
        ? 'chunk'
        : null
      : info.chunkCount === 1
        ? physical === undefined
          ? 'envelope'
          : null
        : physical === 'manifest'
          ? 'manifest'
          : null;
  if (kind === null) {
    return err({
      reason: 'render_inconsistent',
      documentId,
      detail: `chunk ${String(chunkIndex)} carries physical=${String(physical)} under chunk_count=${String(info.chunkCount)}`,
    });
  }
  return ok({ kind, chunkIndex, info, tldf: row.payload });
};

/** The base render read: the logical artifact (envelope) or its manifest. */
export const getDocumentRender = (
  repo: LegalRenderRepo,
  documentId: string
): Promise<Result<LegalRenderPayload, LegalRenderError | ApiError>> =>
  getDocumentRenderChunk(repo, documentId, 0);

/** Batched availability for the GraphQL `LegalDocument.render` field. */
export const getRenderInfoForDocuments = (
  repo: LegalRenderRepo,
  documentIds: readonly string[]
): Promise<Result<ReadonlyMap<string, LegalRenderInfo>, ApiError>> =>
  repo.renderInfoForDocuments(documentIds);

// ── retrieval (RAG) ─────────────────────────────────────────────────────────────

export interface LegalSearchDeps {
  readonly retrieval: LegalRetrievalRepo;
  /**
   * The search engine. Absent (or serving no index) means this deployment has
   * not been cut over yet and the Postgres path answers — a DEPLOYMENT state,
   * reported as `engine: 'postgres'`, never a silent per-request substitution
   * for an engine that failed.
   */
  readonly engine?: LegalSearchEngine;
  readonly acts: LegalActsRepo;
  readonly synthetic: SyntheticClient;
  readonly capabilities: CapabilityResolver;
  readonly embeddingModel: string;
  /** Module-local effective semantic gate (kernel slot AND hnsw readiness). */
  readonly semanticReady: boolean;
  readonly clientBaseUrl: string;
  /**
   * legal_v2 source (LEGAL_SOURCE=v2): words-only search on the legal-v2 test
   * indexes. When present it answers every non-identifier query; the legacy
   * engine and the Postgres path are not used. `verifier` checks the engine's text hits against
   * public, servable rows; `passageActs` tells what decides whether a passage is shown.
   */
  readonly v2Search?: Pick<V2SearchDeps, 'engine' | 'verifier' | 'passageActs'>;
  /**
   * True on the legal_v2 source. Word search then answers ONLY from the v2
   * engine: without both v2 indexes it is ServiceUnavailable, never the legacy
   * engine, the Postgres retrieval or the embedder (whose answers bypass
   * legal_v2's admission). The exact-citation router still answers.
   */
  readonly v2Mode?: boolean;
}

const SEMANTIC_CAVEAT = 'semantic search unavailable';
/** Citation-number holders read by the identifier shortcut (I-21). */
const CITATION_CANDIDATE_LIMIT = 25;
const QUERY_PREFIX = 'search_query: ';

/** True only when the kernel slot AND the module probe both allow semantic. */
export const effectiveSemantic = (deps: {
  capabilities: CapabilityResolver;
  hnswReady: boolean;
}): boolean => deps.capabilities.forDomain('legal').semantic && deps.hnswReady;

// A repeated year adds no constraint to a full citation. Every other field,
// including filter.q, must reach normal filter validation (I-21).
const repeatsCitationYear = (filter: FilterInput, year: number): boolean => {
  const value = filter['year'];
  return (
    Object.keys(filter).length === 1 && value?.['eq'] === year && Object.keys(value).length === 1
  );
};

/** Search input bounds. The longest official title has 2,428 bytes, the longest issuer key 992 characters. */
const SEARCH_Q_MAX_BYTES = 4096;
const SEARCH_LIST_MAX = 100;
const SEARCH_VALUE_MAX = 1024;

const searchInputProblem = ({ q, filter }: LegalRetrievalQuery): ApiError | null => {
  for (const text of [q, ...Object.values<unknown>(filter['q'] ?? {})]) {
    if (typeof text === 'string' && new TextEncoder().encode(text).length > SEARCH_Q_MAX_BYTES) {
      return invalidInput(`q accepts at most ${String(SEARCH_Q_MAX_BYTES)} bytes`, 'q');
    }
  }
  for (const field of ['actType', 'issuerSlug']) {
    for (const ops of [filter[field], filter.exclude?.[field]]) {
      for (const value of Object.values(ops ?? {})) {
        const values: readonly unknown[] = Array.isArray(value) ? value : [value];
        if (
          values.length > SEARCH_LIST_MAX ||
          values.some((v) => typeof v === 'string' && v.length > SEARCH_VALUE_MAX)
        ) {
          return invalidInput(
            `${field} accepts at most ${String(SEARCH_LIST_MAX)} values of at most ${String(SEARCH_VALUE_MAX)} characters`,
            field
          );
        }
      }
    }
  }
  return null;
};

export const searchLegal = async (
  deps: LegalSearchDeps,
  query: LegalRetrievalQuery
): Promise<Result<LegalSearchResult, ApiError>> => {
  const problem = searchInputProblem(query);
  if (problem !== null) return err(problem);
  const caveats: string[] = [];
  const exact = parseExactCitation(query.q);
  const filtered = Object.values(query.filter).some((value) => value !== undefined);
  if (
    exact !== null &&
    query.channel !== 'sections' &&
    (!filtered || repeatsCitationYear(query.filter, exact.actYear))
  ) {
    // A citation number is a CANDIDATE SET, not an act: "ordinul 1/2020" is seven
    // orders of seven issuers. Answering with the most-cited one and calling it
    // exhaustive equated popularity with identity (I-21). Every holder is
    // returned; the total is exact only when the set was read completely.
    const found = await deps.acts.findActsByCitationNumber(exact, CITATION_CANDIDATE_LIMIT);
    if (found.isErr()) return err(found.error);
    const complete = found.value.length <= CITATION_CANDIDATE_LIMIT;
    // Only an unfiltered citation automatically includes repealed acts. For a
    // year filter, check the whole set and the cards again before claiming a
    // total. A joint order may hold a citation other than its primary one.
    const eligible = (act: LegalAct): boolean =>
      act.ended !== true &&
      act.actType === exact.actType &&
      act.actNumber === exact.actNumber &&
      act.actYear === exact.actYear &&
      (query.includeHistorical || LEGAL_LIVE_STATUSES.includes(act.status));
    // Do not fetch extra cards beyond the requested page to prove a total.
    if (
      filtered &&
      (!complete || found.value.length > query.limit || !found.value.every(eligible))
    ) {
      return rankedSearch(deps, query, caveats);
    }
    // "HG 9/2022" asks for the Government's decision; other bodies' stand after it, even in force
    const government = namesGovernmentDecision(query.q);
    const rank = (act: LegalAct): number =>
      (government && !isGovernmentDecision(act) ? 3 : 0) +
      (act.status === 'necunoscut' ? 1 : LEGAL_LIVE_STATUSES.includes(act.status) ? 0 : 2);
    const holders = found.value
      .slice(0, CITATION_CANDIDATE_LIMIT)
      .sort((a, b) => rank(a) - rank(b));
    if (holders.length > 0) {
      const shown = holders.slice(0, Math.max(1, query.limit));
      const cardResults = await Promise.all(
        shown.map((act) => deps.acts.getActCard({ actId: act.actId }))
      );
      const cards: LegalActCard[] = [];
      for (const cardRes of cardResults) {
        if (cardRes.isErr()) return err(cardRes.error);
        if (cardRes.value !== null) cards.push(cardRes.value);
      }
      if (
        filtered &&
        (cards.length !== shown.length ||
          !cards.every((card, i) => card.actId === shown[i]?.actId && eligible(card)))
      ) {
        return rankedSearch(deps, query, caveats);
      }
      if (holders.length > 1) {
        caveats.push(
          complete
            ? `Numărul ${exact.actNumber}/${String(exact.actYear)} desemnează ${String(holders.length)} acte diferite; precizați emitentul.`
            : `Numărul ${exact.actNumber}/${String(exact.actYear)} desemnează cel puțin ${String(holders.length)} acte diferite (lista este limitată); precizați emitentul.`
        );
      }
      const repealerIds = [
        ...new Set(cards.flatMap((card) => rejectingLaw(card) ?? pastRepeal(card)?.by ?? [])),
      ];
      const repealers = new Map<string, string>();
      for (const repealer of await Promise.all(
        repealerIds.map((actId) => deps.acts.getActCard({ actId }))
      )) {
        if (repealer.isErr()) return err(repealer.error);
        const name = repealer.value === null ? null : publicName(repealer.value);
        if (repealer.value !== null && name !== null) repealers.set(repealer.value.actId, name);
      }
      // An act the previous corpus lacks has no amendment count, and a status only from the held texts.
      for (const card of cards) {
        if (card.withheldReason !== undefined) {
          caveats.push(`${card.displayCitation}: ${SEVERAL_ACTS_NOTE}`);
        } else if (card.bridged !== false || card.statusStated !== false) {
          caveats.push(honestyCaveat(card, repealers));
        }
      }
      caveats.push(
        deps.v2Search !== undefined ? V2_CONSOLIDATION_CAVEAT : LEGAL_ORIGINAL_TEXT_CAVEAT
      );
      const provRes = await deps.acts.versionProvenanceForActs(cards.map((card) => card.actId));
      if (provRes.isErr()) return err(provRes.error);
      return ok({
        acts: cards.map((card) => ({
          act: stripCard(card),
          summary: card.summary,
          score: 1,
          provenance: provRes.value.get(card.actId) ?? null,
        })),
        sections: [],
        caveats,
        // An identifier lookup in Postgres: every act holding the number, no retrieval.
        engine: 'postgres',
        actsTotal: complete ? holders.length : null,
        sectionsTotal: null,
        totalsExhaustive: complete,
        degraded: false,
        asOf: null,
        unhydratedHits: shown.length - cards.length,
      });
    }
    if (!filtered)
      caveats.push(
        'Căutarea după citare nu a identificat niciun act în colecția disponibilă. Rezultatele de mai jos sunt potriviri după text.'
      );
  }

  return rankedSearch(deps, query, caveats);
};

const rankedSearch = async (
  deps: LegalSearchDeps,
  query: LegalRetrievalQuery,
  caveats: string[]
): Promise<Result<LegalSearchResult, ApiError>> => {
  // 2a. legal_v2: words on the legal-v2 indexes, hydrated from legal_v2.
  if (deps.v2Mode === true && deps.v2Search === undefined) {
    return err(
      serviceUnavailable(
        'legal search: the legal-v2 word indexes are not configured; only exact citations answer'
      )
    );
  }
  if (deps.v2Search !== undefined) {
    const result = await searchLegalV2Engine(
      { ...deps.v2Search, acts: deps.acts, clientBaseUrl: deps.clientBaseUrl },
      query
    );
    return caveats.length === 0
      ? result
      : result.map((page) => ({ ...page, caveats: [...caveats, ...page.caveats] }));
  }

  // 2. The engine path, when this deployment has an index. It either answers
  //    or fails — it never silently hands the question to the lexical scan.
  if (deps.engine !== undefined && (deps.engine.canServeActs() || deps.engine.canServeSections())) {
    const translated = toEngineFilter(query.filter, query.includeHistorical);
    if (translated.unsupported.length > 0) {
      // Serving a partly-understood filter would answer a broader question
      // than the one asked, under the narrower label the caller chose.
      return err(
        invalidInput(
          `legal search: the engine cannot express ${translated.unsupported.join(', ')}`,
          'filter'
        )
      );
    }
    const outcome = await searchWithEngine(
      {
        engine: deps.engine,
        acts: deps.acts,
        retrieval: deps.retrieval,
        ...(deps.semanticReady && {
          embedQuery: (text: string) =>
            deps.synthetic.embed(`${QUERY_PREFIX}${text}`, deps.embeddingModel),
        }),
      },
      {
        q: query.q,
        filter: translated.filter,
        channel: query.channel,
        limit: query.limit,
      }
    );
    if (outcome.isErr()) return err(outcome.error);

    const engineCaveats = [...caveats, ...outcome.value.caveats];
    const sections = outcome.value.sections.map((s) => ({
      ...s,
      portalDeepLink: portalLink(deps.clientBaseUrl, s.actId),
    }));
    if (outcome.value.acts.length > 0 || sections.length > 0) {
      engineCaveats.push(LEGAL_ORIGINAL_TEXT_CAVEAT);
    }
    engineCaveats.push(...historicalCaveats(outcome.value.acts, sections));
    return ok({
      acts: outcome.value.acts,
      sections,
      caveats: engineCaveats,
      engine: 'opensearch',
      actsTotal: outcome.value.actsTotal,
      sectionsTotal: outcome.value.sectionsTotal,
      totalsExhaustive: outcome.value.totalsExhaustive,
      degraded: outcome.value.degraded,
      asOf: outcome.value.asOf,
      // Engine hits Postgres refused: the page is SHORTER than the ranking.
      unhydratedHits: outcome.value.unhydratedHits,
    });
  }

  // 2. Embed the query (semantic) or fall back to lexical.
  let qVec: readonly number[] | null = null;
  if (deps.semanticReady) {
    const embedRes = await deps.synthetic.embed(`${QUERY_PREFIX}${query.q}`, deps.embeddingModel);
    if (embedRes.isErr()) {
      // Degrade, never error: the lexical path still serves.
      caveats.push(SEMANTIC_CAVEAT);
    } else {
      qVec = embedRes.value;
    }
  } else {
    caveats.push(SEMANTIC_CAVEAT);
  }

  // 3. Route channels (§4): sections for provision questions; docs for topical.
  const wantSections = query.channel === 'auto' || query.channel === 'sections';
  const wantDocs = query.channel === 'auto' || query.channel === 'docs';

  const [secRes, docRes] = await Promise.all([
    wantSections ? deps.retrieval.searchSections(qVec, query) : Promise.resolve(ok([])),
    wantDocs ? deps.retrieval.searchDocs(qVec, query) : Promise.resolve(ok([])),
  ]);
  if (secRes.isErr()) return err(secRes.error);
  if (docRes.isErr()) return err(docRes.error);

  // §5.2-C version provenance: ONE batched lookup for every act in the result set,
  // so no hit is served as current law without saying which version it is. The
  // status badge below is free from the hit row; this is the one extra statement.
  const actIds = [
    ...new Set([...docRes.value.map((d) => d.act.actId), ...secRes.value.map((s) => s.actId)]),
  ];
  const provRes = await deps.acts.versionProvenanceForActs(actIds);
  if (provRes.isErr()) return err(provRes.error);
  const provenanceOf = (actId: string): LegalVersionProvenance | null =>
    provRes.value.get(actId) ?? null;

  const sections = secRes.value.map((s) => ({
    ...s,
    portalDeepLink: portalLink(deps.clientBaseUrl, s.actId),
    provenance: provenanceOf(s.actId),
  }));
  const acts = docRes.value.map((d) => ({ ...d, provenance: provenanceOf(d.act.actId) }));

  // The corpus is published-form text only, so the whole result set carries one
  // version caveat; the per-act counts ride on each hit's own provenance.
  if (acts.length > 0 || sections.length > 0) caveats.push(LEGAL_ORIGINAL_TEXT_CAVEAT);

  caveats.push(...historicalCaveats(acts, sections));

  return ok({
    acts,
    sections,
    caveats,
    engine: 'postgres',
    // The Postgres path returns a bounded slice and never counts the corpus,
    // so it reports no total rather than passing the page size off as one.
    actsTotal: null,
    sectionsTotal: null,
    totalsExhaustive: false,
    // The lexical fallback IS a degraded answer: it ran because the semantic
    // gate was off or the embedder failed, and `caveats` already says so.
    degraded: qVec === null,
    asOf: null,
    // The lexical path selects and hydrates in one query; nothing is dropped
    // between an engine's ranking and the database.
    unhydratedHits: 0,
  });
};

/**
 * §5.2-C honesty: one status caveat per distinct NON-current act in the result
 * set (`in-vigoare` needs no warning). Status rides on every hit, so this costs
 * no query. Shared by both retrieval paths — the warning a reader gets must not
 * depend on which engine answered.
 */
const historicalCaveats = (
  acts: readonly LegalDocHit[],
  sections: readonly LegalSectionHit[]
): string[] => {
  const out: string[] = [];
  const seen = new Set<string>();
  const warn = (actId: string, citation: string, status: LegalActStatus): void => {
    if (status === 'in-vigoare' || seen.has(actId)) return;
    seen.add(actId);
    out.push(`${citation}: status ${status} — verificați versiunea în vigoare.`);
  };
  for (const d of acts) warn(d.act.actId, d.act.displayCitation, d.act.status);
  for (const s of sections) warn(s.actId, s.displayCitation, s.status);
  return out;
};

const RO_DAY = new Intl.DateTimeFormat('ro-RO', { dateStyle: 'long', timeZone: 'UTC' });

/**
 * How a sentence names an act. An act that the Portal files only by page (`doc`: no type,
 * number or year, e.g. a code with a page of its own) has no citation, and "Doc nr. 313329"
 * tells a reader nothing: its title, else null.
 */
const publicName = (card: LegalActCard): string | null =>
  card.actType === 'doc' ? (card.canonical?.den ?? null) : card.displayCitation;

const pastRepeal = (card: LegalActCard): ReturnType<typeof statedRepeal> =>
  card.status === 'abrogat' ? statedRepeal(card) : null;

const honestyCaveat = (card: LegalActCard, names: ReadonlyMap<string, string>): string => {
  const repeal = pastRepeal(card);
  const rejectedBy = rejectingLaw(card);
  const by = names.get(rejectedBy ?? repeal?.by ?? '') ?? '';
  const since = repeal === null ? '' : ` din ${RO_DAY.format(new Date(repeal.from))}`;
  const status =
    card.statusStated === false
      ? 'status neevaluat'
      : `status ${card.status}${rejectedBy === null ? '' : ', respinsă'}${since}${by === '' ? '' : ` prin ${by}`}`;
  return `${card.displayCitation}: ${status}; ${amendmentCountPhrase(card.bridged === false ? null : card.amendedAfterPublication)}.`;
};

// The client's act page (I-23: `/legal/...` is not a client route, and it has
// no `section` parameter — its deep link is `nod`, a document-node path).
const portalLink = (base: string, actId: string): string => `${base}/legislation/acts/${actId}`;

/** Drop the card's extra fields back to a plain LegalAct (for the doc-hit shape). */
const stripCard = (card: LegalActCard): LegalAct => ({
  actId: card.actId,
  actNaturalKey: card.actNaturalKey,
  actType: card.actType,
  actNumber: card.actNumber,
  actYear: card.actYear,
  issuerSlug: card.issuerSlug,
  canonicalDocumentId: card.canonicalDocumentId,
  displayCitation: card.displayCitation,
  status: card.status,
  statusEvidence: card.statusEvidence,
  entryIntoForce: card.entryIntoForce,
  inDegree: card.inDegree,
  ...(card.bridged !== undefined && { bridged: card.bridged }),
  ...(card.statusStated !== undefined && { statusStated: card.statusStated }),
  ...(card.bridgedFields !== undefined && { bridgedFields: card.bridgedFields }),
  ...(card.ended !== undefined && { ended: card.ended }),
  ...(card.withheldReason !== undefined && { withheldReason: card.withheldReason }),
  ...(card.everydayName !== undefined && { everydayName: card.everydayName }),
});

// ── discovery / resolve ─────────────────────────────────────────────────────────

export interface ResolveLegalFiltersDeps {
  readonly base: LegalRepoBase;
  readonly acts: LegalActsRepo;
  /** Resolves issuer/domain/category/act_type/status distinct values. */
  readonly vocab: LegalVocabRepo;
}

/** A tiny repo for the closed-vocab + issuer distinct-value lookups (impl in shell). */
export interface LegalVocabRepo {
  resolveIssuers(q: string, limit: number): Promise<Result<readonly ResolveHit[], ApiError>>;
  resolveEnum(
    dim: 'domain' | 'category' | 'act_type' | 'status',
    q: string,
    limit: number
  ): Promise<Result<readonly ResolveHit[], ApiError>>;
}

export const resolveLegalFilters = async (
  deps: ResolveLegalFiltersDeps,
  dim: LegalResolveDim,
  q: string,
  limit: number
): Promise<Result<readonly ResolveHit[], ApiError>> => {
  if (dim === 'act') {
    const candidates = await deps.acts.resolveActCandidates({ citation: q });
    if (candidates.isErr()) return err(candidates.error);
    return ok(
      candidates.value.slice(0, limit).map((a): ResolveHit => ({
        kind: 'act',
        value: a.actId,
        label: a.displayCitation,
        hint: a.status,
      }))
    );
  }
  if (dim === 'issuer') return deps.vocab.resolveIssuers(q, limit);
  return deps.vocab.resolveEnum(dim, q, limit);
};
