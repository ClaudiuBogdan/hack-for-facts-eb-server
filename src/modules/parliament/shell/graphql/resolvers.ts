/**
 * Parliament module — GraphQL resolvers (plan 04 §6). Thin: parse args → call the
 * SAME usecase MCP calls (tri-surface equivalence, §14.7). `ApiError` →
 * `GraphQLError` with `extensions.code`. Cursor pages → Relay connections;
 * member/bill lists are offset pages with a bounded total.
 *
 * The bill↔legal edge `ParliamentBillActLink.legalAct` resolves via the
 * KERNEL-injected `LegalActByIdLoader` (§6.7) — parliament never reads `legal.*`.
 * A dangling `targetActId` resolves to null cleanly (the loader tolerates it).
 *
 * The `data-quality` person-candidates field is API-key gated at the resolver
 * boundary (§2.6): a request without the kernel `x-api-key` is rejected.
 */

import { GraphQLError } from 'graphql';

import {
  GRAPHQL_ERROR_CODE,
  buildNextCursor,
  fhashFor,
  filterHash,
  makeBatchLoader,
  type ApiError,
  type CursorPage,
  type FilterInput,
  type LegalActByIdLoader,
} from '@/modules/shared/index.js';

import { DOSSIER_CHILD_READ_CONCURRENCY, makeConcurrencyGate } from '../../core/concurrency.js';
import {
  COMMITTEE_DOCUMENT_PAGE_DEFAULT,
  COMMITTEE_DOCUMENT_PAGE_LIMIT,
  PARLIAMENT_BALLOT_PAGE_LIMIT,
} from '../../core/constants.js';
import { compareParliamentGroups, type GroupComparisonInput } from '../../core/group-comparison.js';
import { searchParliamentSpeeches } from '../../core/speech-search.js';
import {
  parliamentStenogramErrorCode,
  type ParliamentAgendaFilter,
  type ParliamentBallot,
  type ParliamentBill,
  type ParliamentCommittee,
  type ParliamentMemberVote,
  type ParliamentResolveDim,
  type ParliamentSpeech,
  type ParliamentSpeechPopulation,
  type ParliamentSpeechSearchDepth,
  type ParliamentStenogramError,
  type ParliamentVote,
} from '../../core/types.js';
import {
  dataQualityCandidates,
  getBillDossier,
  getBillDossierActLinks,
  getBillDossierDocuments,
  getBillDossierEvents,
  getBillDossierInitiators,
  getBillDossierRelatedVotes,
  getBillDossierVoteLinks,
  getCommittee,
  getCommitteeDocuments,
  getCommitteeLinkedBills,
  getCommitteeMeetingsCount,
  getCommitteeRoster,
  getDataFreshness,
  getLineageForAct,
  getMember,
  getMemberControlItems,
  getMemberInitiatives,
  getMemberSpeeches,
  getMemberSpeechActivity,
  getMemberSpeechesConnection,
  getMemberVoteActivity,
  getMemberVotes,
  getParliamentBillActivity,
  getParliamentSpeech,
  getParliamentSpeechActivity,
  getParliamentVoteActivity,
  getParliamentSpeechContext,
  getParliamentStenogramSession,
  getPersonCareerTotals,
  normalizeSpeechQ,
  getVoteBallots,
  billStatusCounts,
  getAgenda,
  listConstituencies,
  listSeats,
  listBills,
  makeBillChildReadScope,
  type BillChildReadScope,
  listCommittees,
  listControlItems,
  listGroups,
  listMembers,
  listParliamentSpeeches,
  listParliamentStenogramSessions,
  listVotes,
  promulgatedLaws,
  rankVoteCohesion,
  resolveFilters,
  type ParliamentStenogramUsecaseDeps,
} from '../../core/usecases.js';
import { assertedBillKeyForVote } from '../../core/vote-resolution.js';
import {
  controlItemsFilterSpec,
  memberSpeechesFhash,
  memberVotesFhash,
  parliamentSpeechesFhash,
  COMMITTEES_FIRST_MAX,
  committeeCursor,
  normalizeCommitteeQ,
  type CommitteeListScope,
  type CommitteeSort,
  votesFilterSpec,
} from '../filters/specs.js';

import type { CommitteeDocumentPage, ParliamentRepo } from '../../core/ports.js';
import type { SpeechSearchInput } from '../../core/speech-search-query.js';
import type { Result } from 'neverthrow';

export interface ParliamentResolverDeps extends ParliamentStenogramUsecaseDeps {
  /** Kernel cross-link loader (registered by the legal module). May be undefined if legal is disabled. */
  readonly legalActLoader: LegalActByIdLoader | undefined;
  /** True when an aux search engine is available (relaxes the votes q-only bound). */
  readonly searchEngineUp: boolean;
  /** Guard: is this request API-key authorized? (data-quality surface, §2.6). */
  readonly isApiKeyAuthorized: (context: unknown) => boolean;
}

const toGraphqlError = (error: ApiError): GraphQLError =>
  new GraphQLError(error.message, {
    extensions: { code: GRAPHQL_ERROR_CODE[error.type], type: error.type },
  });

const unwrap = <T>(result: Result<T, ApiError>): T => {
  if (result.isErr()) throw toGraphqlError(result.error);
  return result.value;
};

/**
 * Same as `unwrap`, for the WIDENED stenogram error union. The two module-owned
 * variants get their own `extensions.code` (`TRANSCRIPT_UNAVAILABLE`,
 * `SEARCH_UNAVAILABLE`) from the single shared mapper, so the vocabulary a client
 * branches on is identical on GraphQL, REST and MCP. `reason` / `docType` ride along
 * in the extensions because they are the actionable part (a SOURCE_ONLY capture is
 * permanent; a missing projection is an operational gap).
 */
const toStenogramGraphqlError = (error: ParliamentStenogramError): GraphQLError =>
  new GraphQLError(error.message, {
    extensions: {
      code: parliamentStenogramErrorCode(error),
      type: error.type,
      ...(error.type === 'TranscriptUnavailable' && {
        reason: error.reason,
        sessionKey: error.sessionKey,
        // The sitting itself, whenever we hold it. This is what keeps
        // TRANSCRIPT_UNAVAILABLE actionable and distinct from NOT_FOUND: a
        // SOURCE_ONLY sitting is real, and the client renders its label plus an
        // "open the official transcript" action straight from here.
        session: error.session,
      }),
      ...(error.type === 'SearchUnavailable' && { docType: error.docType }),
    },
  });

const unwrapStenogram = <T>(result: Result<T, ParliamentStenogramError>): T => {
  if (result.isOk()) return result.value;
  throw toStenogramGraphqlError(result.error);
};

const clampFirst = (first: number | undefined, max: number): number =>
  Math.min(Math.max(first ?? 20, 1), max);

/**
 * Drop filter fields whose value is `null`. A GraphQL-nullable input field can arrive as
 * `null` ({legislature:null}, {q:null}); treat that as ABSENT so the default-latest /
 * bound logic applies and the kernel composer never sees a null value (which it would
 * mishandle). Op-level nulls ({field:{eq:null}}) are already handled downstream.
 */
const sansNull = (filter: FilterInput | undefined): FilterInput => {
  // Read as unknown: the type omits null, but `filter: null` can arrive at runtime.
  const f: unknown = filter;
  if (f === null || typeof f !== 'object') return {};
  return Object.fromEntries(
    Object.entries(f as Record<string, unknown>).filter(([, v]) => v !== null)
  ) as FilterInput;
};

/**
 * The `parliamentCommittee` root's return value: the committee row, plus a slot
 * for the one child read two fields share. Mutable by design — the memo is written
 * on first use — and per-request, because the root resolver builds it fresh.
 */
interface CommitteeDetailParent {
  readonly committeeKey: string;
  linkedOnce?: Promise<{ bills: readonly ParliamentBill[]; total: number }>;
}

/** Votes, and members, whose ballots one statement adds up: it has 15 seconds for all of them. */
const VOTES_ADDED_UP_AT_ONCE = 50;
const MEMBERS_ADDED_UP_AT_ONCE = 10;

/** The question's HTTP response is closed: nobody waits for the answer any more. */
const callerHasGone = (ctx: unknown): boolean =>
  (ctx as { readonly reply?: { readonly raw?: { readonly destroyed?: boolean } } } | undefined)
    ?.reply?.raw?.destroyed === true;

/**
 * One read for every row of a list, instead of one per row. The reads of one question run at most
 * `DOSSIER_CHILD_READ_CONCURRENCY` at a time; those still waiting when the caller has gone are not
 * started.
 */
const makeListReads = (repo: ParliamentRepo, ctx: unknown) => {
  const gate = makeConcurrencyGate(DOSSIER_CHILD_READ_CONCURRENCY);
  const read =
    <Value>(
      many: (keys: readonly string[]) => Promise<Result<ReadonlyMap<string, Value>, ApiError>>
    ) =>
    async (keys: readonly string[]): Promise<ReadonlyMap<string, Value>> =>
      unwrap(
        await gate(() =>
          callerHasGone(ctx) ? Promise.reject(new Error('the caller has gone')) : many(keys)
        )
      );
  return {
    members: makeBatchLoader(
      read((keys) => repo.findMembers(keys)),
      null
    ),
    persons: makeBatchLoader(
      read((keys) => repo.findPersons(keys)),
      null
    ),
    groups: makeBatchLoader(
      read((keys) => repo.findGroups(keys)),
      null
    ),
    bills: makeBatchLoader(
      read((keys) => repo.findBills(keys)),
      null
    ),
    votes: makeBatchLoader(
      read((keys) => repo.findVotes(keys)),
      null
    ),
    voteLinks: makeBatchLoader(
      read((keys) => repo.getVoteLinks(keys)),
      []
    ),
    groupIntervals: makeBatchLoader(
      read((keys) => repo.listGroupIntervals(keys)),
      []
    ),
    declarations: makeBatchLoader(
      read((keys) => repo.listMemberDeclarations(keys)),
      []
    ),
    committeeSeats: makeBatchLoader(
      read((keys) => repo.listMemberCommitteeMemberships(keys)),
      []
    ),
    groupBreakdowns: makeBatchLoader(
      read((keys) => repo.voteGroupBreakdowns(keys)),
      [],
      VOTES_ADDED_UP_AT_ONCE
    ),
    activityCounts: makeBatchLoader(
      read((keys) => repo.membersActivityCounts(keys)),
      null,
      MEMBERS_ADDED_UP_AT_ONCE
    ),
  };
};

export const makeParliamentResolvers = (deps: ParliamentResolverDeps): Record<string, unknown> => {
  const { legalActLoader } = deps;

  /**
   * `linkedBills` and `linkedBillsTotal` are ONE read. Selecting both must not run
   * it twice, and — more importantly — must not run it as two statements that could
   * disagree about the total the cap truncated.
   */
  const linkedBillsOf = (
    parent: CommitteeDetailParent
  ): Promise<{ bills: readonly ParliamentBill[]; total: number }> => {
    parent.linkedOnce ??= getCommitteeLinkedBills(deps, parent.committeeKey).then(unwrap);
    return parent.linkedOnce;
  };
  /**
   * Request-scoped lazy bill-child read scopes (M2/B-F19). Mercurius builds one
   * context object per request, so keying on it gives every lazy child read in
   * a response ONE bounded start-gate and ONE memoized view-key resolution per
   * billKey. Keyed on the parent bill object when the context is unusable
   * (unit harnesses call fields without one) — still coalesced per bill.
   * WeakMap: scopes die with their request/parent, never accumulate.
   */
  const billChildScopes = new WeakMap<object, BillChildReadScope>();
  const scopeFor = (ctx: unknown, parent: object): BillChildReadScope => {
    const key = typeof ctx === 'object' && ctx !== null ? ctx : parent;
    let scope = billChildScopes.get(key);
    if (scope === undefined) {
      scope = makeBillChildReadScope(deps);
      billChildScopes.set(key, scope);
    }
    return scope;
  };
  /** One set for each question (its context, as above): a failed read leaves other questions alone. */
  const listReads = new WeakMap<object, ReturnType<typeof makeListReads>>();
  const withoutContext = {};
  const lists = (ctx: unknown): ReturnType<typeof makeListReads> => {
    const key = typeof ctx === 'object' && ctx !== null ? ctx : withoutContext;
    let reads = listReads.get(key);
    if (reads === undefined) {
      reads = makeListReads(deps.repo, ctx);
      listReads.set(key, reads);
    }
    return reads;
  };

  const voteConnection = (
    page: CursorPage<ParliamentVote> & { total: number; totalEstimated: boolean },
    sort: string,
    dir: 'asc' | 'desc',
    fhash: string
  ) => ({
    edges: page.items.map((node) => ({
      node,
      // Per-edge cursor keys MUST match the repo's keyset shape for the sort:
      // voteKey-sort → [voteKey]; voteDate-sort → [voteDate, voteKey].
      cursor: buildNextCursor({
        sort,
        dir,
        fhash,
        lastKeys: sort === 'voteKey' ? [node.voteKey] : [node.voteDate ?? '', node.voteKey],
      }),
    })),
    pageInfo: {
      hasNextPage: page.next !== null,
      endCursor: page.next,
    },
    // The count over the SAME filter as the page (capped; see the repo) — what
    // lets the list say "412 votes match" instead of only "the most recent 10".
    total: page.total,
    totalEstimated: page.totalEstimated,
  });

  const ballotConnection = (page: CursorPage<ParliamentBallot>, voteKey: string) => {
    const fhash = filterHash(`ballots:${voteKey}`);
    return {
      // voteKey is carried so the ParliamentBallotConnection.total field resolver can
      // count lazily (M16) — only when the client actually selects `total`.
      voteKey,
      edges: page.items.map((node) => ({
        node,
        cursor: buildNextCursor({
          sort: 'rowIndex',
          dir: 'asc',
          fhash,
          lastKeys: [node.rowIndex, node.positionKey],
        }),
      })),
      pageInfo: { hasNextPage: page.next !== null, endCursor: page.next },
    };
  };

  const committeeConnection = (
    page: CursorPage<ParliamentCommittee>,
    scope: CommitteeListScope
  ) => ({
    // Every edge cursor is minted by the SAME rule the repo mints `next` with
    // (`committeeCursor`): an edge cursor is a resumption point a caller may
    // replay instead of `pageInfo.endCursor`, and a shape `listCommittees` does
    // not decode would turn every such replay into InvalidInput.
    edges: page.items.map((node) => ({ node, cursor: committeeCursor(scope, node) })),
    pageInfo: { hasNextPage: page.next !== null, endCursor: page.next },
  });

  const committeeDocumentConnection = (page: CommitteeDocumentPage) => ({
    // Every cursor is the repo's, minted from the ordinal the DATABASE computed.
    // These used to be re-derived here from `node.docDate`, which made the sort
    // key two things — the trap this field was designed to avoid — and any drift
    // between them turns a replayed edge cursor into InvalidInput.
    edges: page.items.map((node, i) => ({ node, cursor: page.cursors[i] ?? '' })),
    pageInfo: { hasNextPage: page.next !== null, endCursor: page.next },
    // Measured by the statement that produced the page, so it can never describe
    // a different snapshot than the rows it accompanies.
    total: page.total,
  });

  const memberVoteConnection = (
    page: CursorPage<ParliamentMemberVote> & { total: number },
    mandateKey: string,
    filter: FilterInput
  ) => {
    // Per-edge cursors MUST use the SAME fhash the repo encoded `next` with
    // (memberVotesFhash(mandateKey, filter)) so paging on an edge cursor matches.
    const fhash = memberVotesFhash(mandateKey, filter);
    return {
      edges: page.items.map((node) => ({
        node,
        cursor: buildNextCursor({
          sort: 'memberVote',
          dir: 'desc',
          fhash,
          lastKeys: [node.voteDate ?? '', node.voteKey, node.rowIndex, node.positionKey],
        }),
      })),
      pageInfo: { hasNextPage: page.next !== null, endCursor: page.next },
      total: page.total,
    };
  };

  const memberSpeechConnection = (
    page: CursorPage<ParliamentSpeech> & {
      total: number;
      population: ParliamentSpeechPopulation;
    },
    mandateKey: string,
    filter: FilterInput,
    q: string | undefined
  ) => {
    // Per-edge cursors MUST use the SAME fhash the repo encoded `next` with
    // (memberSpeechesFhash(mandateKey, filter, q, APPLIED population)) and the SAME
    // keyset shape ([spokenAt, speechKey]) so paging on an edge cursor matches. The
    // population comes back FROM the repo — never re-derived here, which could disagree.
    const fhash = memberSpeechesFhash(mandateKey, filter, q, page.population);
    return {
      edges: page.items.map((node) => ({
        node,
        cursor: buildNextCursor({
          sort: 'spokenAt',
          dir: 'desc',
          fhash,
          lastKeys: [node.spokenAt ?? '', node.speechKey],
        }),
      })),
      pageInfo: { hasNextPage: page.next !== null, endCursor: page.next },
      total: page.total,
    };
  };

  const speechConnection = (
    page: CursorPage<ParliamentSpeech> & {
      total: number;
      totalEstimated: boolean;
      searchDepth: ParliamentSpeechSearchDepth | null;
      population: ParliamentSpeechPopulation;
    },
    filter: FilterInput,
    q: string | undefined
  ) => {
    // Per-edge cursors MUST use the SAME fhash the repo encoded `next` with —
    // parliamentSpeechesFhash(filter, q, APPLIED depth; 'none' when no q, APPLIED
    // population) — and the SAME keyset shape ([spokenAt ?? '', speechKey]) so paging on
    // an edge cursor matches the repo tuple predicate exactly. Both probe-derived values
    // come back FROM the repo rather than being re-derived here.
    const fhash = parliamentSpeechesFhash(filter, q, page.searchDepth ?? 'none', page.population);
    return {
      edges: page.items.map((node) => ({
        node,
        cursor: buildNextCursor({
          sort: 'spokenAt',
          dir: 'desc',
          fhash,
          lastKeys: [node.spokenAt ?? '', node.speechKey],
        }),
      })),
      pageInfo: { hasNextPage: page.next !== null, endCursor: page.next },
      total: page.total,
      totalEstimated: page.totalEstimated,
      searchDepth: page.searchDepth,
    };
  };

  return {
    Query: {
      parliamentMembers: async (
        _r: unknown,
        args: { filter?: FilterInput; page?: number; pageSize?: number }
      ) => {
        const res = unwrap(
          await listMembers(deps, {
            filter: sansNull(args.filter),
            sort: 'name',
            page: {
              ...(args.page !== undefined && { page: args.page }),
              ...(args.pageSize !== undefined && { pageSize: args.pageSize }),
            },
          })
        );
        return { members: res.rows, total: res.total, totalEstimated: res.estimated };
      },

      // IDENTITY ONLY — one query. person / groupIntervals / activityCounts are
      // resolved by the field resolvers below, and only when they are selected, so
      // an ancillary read can never turn a real member into a false "not found".
      parliamentMember: async (_r: unknown, args: { mandateKey: string }) =>
        unwrap(await getMember(deps, args.mandateKey)),

      // The person only: mandates, group periods and career totals are read by their own
      // fields, when a request names them.
      parliamentPerson: async (_r: unknown, args: { personId: string }) =>
        unwrap(await deps.repo.findPerson(args.personId)),

      parliamentGroups: async (
        _r: unknown,
        args: { legislature?: string; chamber?: string; current?: boolean }
      ) => unwrap(await listGroups(deps, args.legislature, args.chamber, args.current)),

      parliamentSeats: async (_r: unknown, args: { legislature?: string; chamber?: string }) =>
        unwrap(await listSeats(deps, args.legislature ?? undefined, args.chamber ?? undefined)),

      parliamentConstituencies: async (
        _r: unknown,
        args: { legislature?: string; chamber?: string }
      ) =>
        unwrap(
          await listConstituencies(deps, args.legislature ?? undefined, args.chamber ?? undefined)
        ),

      parliamentGroupMembers: async (
        _r: unknown,
        args: { groupId: string; legislature?: string; current?: boolean }
      ) => unwrap(await deps.repo.listGroupMembers(args.groupId, args.legislature, args.current)),

      parliamentBills: async (
        _r: unknown,
        args: { filter?: FilterInput; sort?: string; page?: number; pageSize?: number }
      ) => {
        const res = unwrap(
          await listBills(deps, {
            filter: sansNull(args.filter),
            sort: args.sort ?? 'updated_desc',
            page: {
              ...(args.page !== undefined && { page: args.page }),
              ...(args.pageSize !== undefined && { pageSize: args.pageSize }),
            },
          })
        );
        return { bills: res.rows, total: res.total, totalEstimated: res.estimated };
      },

      parliamentBillStatusCounts: async (_r: unknown, args: { filter?: FilterInput }) =>
        unwrap(await billStatusCounts(deps, sansNull(args.filter))),

      parliamentPromulgatedLaws: async (_r: unknown, args: { from: string; to: string }) =>
        unwrap(await promulgatedLaws(deps, args.from, args.to)),

      parliamentBill: async (_r: unknown, args: { billKey: string }) => {
        const dossier = unwrap(await getBillDossier(deps, args.billKey));
        if (dossier === null) return null;
        // Flatten the dossier into a ParliamentBill; the eager dossier pieces
        // (events / documents / initiators / relatedVotes / actLinks / voteLinks)
        // are read by the ParliamentBill field resolvers below.
        return {
          ...dossier.bill,
          dossierBillKeys: dossier.viewBillKeys,
          events: dossier.events,
          documents: dossier.documents,
          initiators: dossier.initiators,
          relatedVotes: dossier.relatedVotes,
          actLinks: dossier.actLinks,
          voteLinks: dossier.voteLinks,
        };
      },

      // ── plenary agenda ─────────────────────────────────────────────────────
      parliamentAgendas: async (
        _r: unknown,
        args: {
          filter?: Record<string, unknown>;
          offset?: number;
          limit?: number;
        }
      ) => {
        const limit = Math.min(Math.max(args.limit ?? 20, 1), 100);
        const offset = Math.max(args.offset ?? 0, 0);
        const connection = unwrap(
          await deps.repo.listAgendas(
            (args.filter ?? null) as ParliamentAgendaFilter | null,
            offset,
            limit
          )
        );
        return { nodes: connection.nodes, total: connection.total };
      },

      parliamentAgenda: async (
        _r: unknown,
        args: { agendaKey: string; itemsFirst?: number | null; itemKind?: string | null }
      ) => {
        const detail = unwrap(
          await getAgenda(
            deps,
            args.agendaKey,
            args.itemsFirst ?? undefined,
            args.itemKind ?? undefined
          )
        );
        if (detail === null) return null;
        // The SDL splits the agenda from its points so a client can select the
        // header without paying for 200 items.
        const { items, ...agenda } = detail;
        return { agenda, items };
      },

      parliamentBillScheduling: async (_r: unknown, args: { billKey: string }) =>
        unwrap(await deps.repo.getBillScheduling(args.billKey)),

      parliamentVotes: async (
        _r: unknown,
        args: {
          filter?: Record<string, unknown>;
          sort?: string;
          dir?: string;
          first?: number;
          after?: string;
        }
      ) => {
        const sort = args.sort === 'voteKey' ? 'voteKey' : 'voteDate';
        // DESC stays the default, so every existing caller keeps its order. `dir` is
        // threaded into decodeCursor/buildNextCursor exactly like `sort` (repo +
        // voteConnection below), which is what makes a DESC cursor replayed under ASC
        // a clean INVALID_INPUT instead of a silently reversed page.
        const dir = args.dir === 'ASC' ? 'asc' : 'desc';
        const filter = sansNull(args.filter as FilterInput | undefined);
        const page = {
          first: clampFirst(args.first, 100),
          ...(args.after != null && { after: args.after }),
        };
        const res = unwrap(
          await listVotes(deps, { filter, sort, dir, page, searchEngineUp: deps.searchEngineUp })
        );
        // Per-edge cursors MUST use the SAME fhash the repo encoded `next` with
        // (fhashFor(spec, filter)) so a client paging on an edge cursor matches.
        return voteConnection(res, sort, dir, fhashFor(votesFilterSpec, filter));
      },

      parliamentVote: async (_r: unknown, args: { voteKey: string }) => {
        // Fetch only identity here; selected child fields resolve concurrently.
        return unwrap(await deps.repo.findVote(args.voteKey));
      },

      parliamentControlItems: async (
        _r: unknown,
        args: { filter?: Record<string, unknown>; first?: number; after?: string }
      ) => {
        const filter = sansNull(args.filter as FilterInput | undefined);
        const page = {
          first: clampFirst(args.first, 100),
          ...(args.after != null && { after: args.after }),
        };
        const res = unwrap(await listControlItems(deps, filter, page));
        const fhash = fhashFor(controlItemsFilterSpec, filter);
        return {
          edges: res.items.map((node) => ({
            node,
            cursor: buildNextCursor({
              sort: 'itemDate',
              dir: 'desc',
              fhash,
              lastKeys: [node.itemDate ?? '', node.itemKey],
            }),
          })),
          pageInfo: { hasNextPage: res.next !== null, endCursor: res.next },
        };
      },

      parliamentSpeeches: async (
        _r: unknown,
        args: { filter?: Record<string, unknown>; q?: string; first?: number; after?: string }
      ) => {
        const filter = sansNull(args.filter as FilterInput | undefined);
        // Normalize q ONCE and thread the SAME value to the usecase (→ repo fhash)
        // and the connection builder, so the per-edge cursor fhash matches the repo's.
        const q = normalizeSpeechQ(args.q);
        const page = {
          first: clampFirst(args.first, 100),
          ...(args.after != null && { after: args.after }),
        };
        const res = unwrap(await listParliamentSpeeches(deps, { filter, page, q }));
        return speechConnection(res, filter, q);
      },

      parliamentSpeechActivity: async (
        _r: unknown,
        args: { year: number; filter?: Record<string, unknown>; q?: string }
      ) =>
        unwrap(
          await getParliamentSpeechActivity(
            deps,
            args.year,
            sansNull(args.filter as FilterInput | undefined),
            normalizeSpeechQ(args.q)
          )
        ),

      parliamentVoteActivity: async (
        _r: unknown,
        args: { year: number; filter?: Record<string, unknown> }
      ) =>
        unwrap(
          await getParliamentVoteActivity(
            deps,
            args.year,
            sansNull(args.filter as FilterInput | undefined)
          )
        ),

      parliamentBillActivity: async (
        _r: unknown,
        args: { year: number; filter?: Record<string, unknown> }
      ) =>
        unwrap(
          await getParliamentBillActivity(
            deps,
            args.year,
            sansNull(args.filter as FilterInput | undefined)
          )
        ),

      parliamentSpeech: async (_r: unknown, args: { speechKey: string }) =>
        unwrap(await getParliamentSpeech(deps, args.speechKey)),

      parliamentSpeechSearch: async (
        _r: unknown,
        args: { q: string; filter?: SpeechSearchInput; first?: number; after?: string }
      ) =>
        unwrapStenogram(
          await searchParliamentSpeeches(deps, {
            q: args.q,
            filter: args.filter ?? {},
            page: {
              first: clampFirst(args.first, 100),
              ...(args.after != null && { after: args.after }),
            },
          })
        ),

      parliamentStenogramSessions: async (
        _r: unknown,
        args: { filter?: Record<string, unknown>; q?: string; first?: number; after?: string }
      ) => {
        const filter = sansNull(args.filter as FilterInput | undefined);
        const page = {
          first: clampFirst(args.first, 100),
          ...(args.after != null && { after: args.after }),
        };
        const res = await listParliamentStenogramSessions(deps, { filter, page, q: args.q });
        const value = unwrapStenogram(res);
        return {
          asOf: value.asOf,
          stale: value.stale,
          edges: value.edges,
          pageInfo: { hasNextPage: value.next !== null, endCursor: value.next },
          total: value.total,
          totalEstimated: value.totalEstimated,
        };
      },

      parliamentStenogramSession: async (
        _r: unknown,
        args: { sessionKey: string; offset?: number; limit?: number }
      ) =>
        unwrapStenogram(
          await getParliamentStenogramSession(deps, args.sessionKey, {
            ...(args.offset !== undefined && { offset: args.offset }),
            ...(args.limit !== undefined && { limit: args.limit }),
          })
        ),

      parliamentSpeechContext: async (_r: unknown, args: { speechKey: string }) =>
        unwrapStenogram(await getParliamentSpeechContext(deps, args.speechKey)),

      parliamentActLineage: async (
        _r: unknown,
        args: { actId: string; roles?: string[]; includeBallots?: boolean }
      ) =>
        unwrap(
          await getLineageForAct(deps, {
            actId: args.actId,
            ...(args.roles !== undefined && { roles: args.roles }),
            ...(args.includeBallots !== undefined && { includeBallots: args.includeBallots }),
          })
        ),

      parliamentGroupComparison: async (_r: unknown, args: GroupComparisonInput) =>
        unwrap(await compareParliamentGroups(deps.repo, args)),

      parliamentVoteCohesion: async (
        _r: unknown,
        args: {
          billKey?: string | null;
          chamber?: string | null;
          from?: string | null;
          to?: string | null;
          group?: string | null;
        }
      ) =>
        unwrap(
          await rankVoteCohesion(deps, {
            ...(typeof args.billKey === 'string' && { billKey: args.billKey }),
            ...(typeof args.chamber === 'string' && { chamber: args.chamber }),
            ...(typeof args.from === 'string' && { from: args.from }),
            ...(typeof args.to === 'string' && { to: args.to }),
            ...(typeof args.group === 'string' && { group: args.group }),
          })
        ),

      parliamentResolveFilter: async (
        _r: unknown,
        args: { dim: string; q: string; legislature?: string }
      ) =>
        unwrap(
          await resolveFilters(deps, args.dim as ParliamentResolveDim, args.q, args.legislature, 10)
        ),

      parliamentPersonCandidates: async (
        _r: unknown,
        args: { status?: string; page?: number; pageSize?: number },
        context: unknown
      ) => {
        // API-key gated (§2.6) — internal correlation state, never public.
        if (!deps.isApiKeyAuthorized(context)) {
          throw new GraphQLError('data-quality requires an API key', {
            extensions: { code: 'FORBIDDEN', type: 'Forbidden' },
          });
        }
        const res = unwrap(
          await dataQualityCandidates(deps, args.status, {
            ...(args.page !== undefined && { page: args.page }),
            ...(args.pageSize !== undefined && { pageSize: args.pageSize }),
          })
        );
        return { candidates: res.rows, total: res.total, totalEstimated: res.estimated };
      },

      // B4: nullable root (H2) — a query error isolates to this field, not the siblings.
      parliamentDataFreshness: async () => unwrap(await getDataFreshness(deps)),

      parliamentCommittees: async (
        _r: unknown,
        args: {
          chamber?: string;
          legislature?: string;
          q?: string | null;
          sort?: CommitteeSort | null;
          first?: number;
          after?: string;
        }
      ) => {
        const page = {
          first: clampFirst(args.first, COMMITTEES_FIRST_MAX),
          ...(args.after != null && { after: args.after }),
        };
        const scope: CommitteeListScope = {
          chamber: args.chamber,
          legislature: args.legislature,
          q: normalizeCommitteeQ(args.q),
          sort: args.sort ?? 'NAME',
        };
        const res = unwrap(
          await listCommittees(deps, args.chamber, args.legislature, page, {
            q: scope.q,
            sort: scope.sort,
          })
        );
        return committeeConnection(res, scope);
      },

      parliamentCommittee: async (_r: unknown, args: { committeeKey: string }) => {
        const committee = unwrap(await getCommittee(deps, args.committeeKey));
        if (committee === null) return null;
        // The committee row alone. Roster, bills and counts are FIELD RESOLVERS
        // (see ParliamentCommitteeDetail below) — the page pages its documents
        // now, and re-entering this root per "load more" used to re-pay all three.
        return { ...committee };
      },
    },

    // ── field resolvers ──────────────────────────────────────────────────────
    ParliamentMember: {
      // H1a: build the group from the member's OWN fields (chamber-slug groupId +
      // groupName + chamber) — no DB hit, no N+1. The old code called
      // listGroups(undefined chamber) → the whole-parliament branch whose groupId is the
      // party NAME ("PNL"), then matched it against the member's chamber-SLUG groupId
      // ("pnl-senat") → never matched → null for 100% of members.
      group: (parent: {
        groupId: string | null;
        groupName: string | null;
        chamber: string | null;
      }) =>
        parent.groupId === null
          ? null
          : {
              groupId: parent.groupId,
              chamber: parent.chamber ?? '',
              name: parent.groupName ?? parent.groupId,
              memberCount: null,
            },
      person: (parent: { personId: string | null }, _args: unknown, ctx: unknown) =>
        parent.personId === null ? null : lists(ctx).persons.load(parent.personId),
      groupIntervals: (
        parent: { mandateKey: string; groupIntervals?: unknown },
        _args: unknown,
        ctx: unknown
      ) =>
        parent.groupIntervals !== undefined
          ? parent.groupIntervals
          : lists(ctx).groupIntervals.load(parent.mandateKey),
      /**
       * ANCILLARY + NULLABLE. On a read failure this returns
       * `null` — "counts unavailable" — instead of throwing (which non-null
       * propagation would turn into `parliamentMember: null`, a false 404) and
       * instead of the old fabricated all-zero object (indistinguishable from a
       * member who genuinely never voted or spoke).
       */
      activityCounts: (
        parent: { mandateKey: string; activityCounts?: unknown },
        _args: unknown,
        ctx: unknown
      ) =>
        parent.activityCounts !== undefined
          ? parent.activityCounts
          : lists(ctx)
              .activityCounts.load(parent.mandateKey)
              .catch(() => null),
      votes: async (
        parent: { mandateKey: string },
        args: { first?: number; after?: string; filter?: FilterInput }
      ) => {
        const filter = sansNull(args.filter);
        const page = {
          first: clampFirst(args.first, 100),
          ...(args.after != null && { after: args.after }),
        };
        const res = unwrap(await getMemberVotes(deps, parent.mandateKey, page, filter));
        return memberVoteConnection(res, parent.mandateKey, filter);
      },
      voteActivity: async (
        parent: { mandateKey: string },
        args: { year: number; filter?: FilterInput }
      ) =>
        unwrap(
          await getMemberVoteActivity(deps, parent.mandateKey, args.year, sansNull(args.filter))
        ),
      controlItems: async (
        parent: { mandateKey: string },
        args: { page?: number; pageSize?: number }
      ) => {
        const res = unwrap(
          await getMemberControlItems(deps, parent.mandateKey, {
            ...(args.page !== undefined && { page: args.page }),
            ...(args.pageSize !== undefined && { pageSize: args.pageSize }),
          })
        );
        return { items: res.rows, total: res.total, totalEstimated: res.estimated };
      },
      speeches: async (
        parent: { mandateKey: string },
        args: { page?: number; pageSize?: number }
      ) => {
        const res = unwrap(
          await getMemberSpeeches(deps, parent.mandateKey, {
            ...(args.page !== undefined && { page: args.page }),
            ...(args.pageSize !== undefined && { pageSize: args.pageSize }),
          })
        );
        return { speeches: res.rows, total: res.total, totalEstimated: res.estimated };
      },
      speechesConnection: async (
        parent: { mandateKey: string },
        args: { first?: number; after?: string; filter?: FilterInput; q?: string }
      ) => {
        const filter = sansNull(args.filter);
        // Normalize q ONCE and thread the SAME value to the usecase (→ repo fhash) and
        // the connection builder, so the per-edge cursor fhash matches the repo's.
        const q = normalizeSpeechQ(args.q);
        const page = {
          first: clampFirst(args.first, 100),
          ...(args.after != null && { after: args.after }),
        };
        const res = unwrap(
          await getMemberSpeechesConnection(deps, parent.mandateKey, page, filter, q)
        );
        return memberSpeechConnection(res, parent.mandateKey, filter, q);
      },
      speechActivity: async (
        parent: { mandateKey: string },
        args: { year: number; filter?: FilterInput; q?: string }
      ) =>
        unwrap(
          await getMemberSpeechActivity(
            deps,
            parent.mandateKey,
            args.year,
            sansNull(args.filter),
            normalizeSpeechQ(args.q)
          )
        ),
      initiatives: async (
        parent: { mandateKey: string },
        args: { page?: number; pageSize?: number }
      ) => {
        const res = unwrap(
          await getMemberInitiatives(deps, parent.mandateKey, {
            ...(args.page !== undefined && { page: args.page }),
            ...(args.pageSize !== undefined && { pageSize: args.pageSize }),
          })
        );
        return { initiatives: res.rows, total: res.total, totalEstimated: res.estimated };
      },
      declarations: (parent: { mandateKey: string }, _args: unknown, ctx: unknown) =>
        lists(ctx).declarations.load(parent.mandateKey),
      // B2: lazy — only hit when the client selects committeeMemberships.
      committeeMemberships: (parent: { mandateKey: string }, _args: unknown, ctx: unknown) =>
        lists(ctx).committeeSeats.load(parent.mandateKey),
    },

    ParliamentSpeech: {
      // fullText is LAZY: a single-row lookup into parliament.speech_texts, run ONLY
      // when the client selects it (never materialized in the list/count queries).
      // Degrades to null when the transcript table/row is absent (parallel slice).
      fullText: async (parent: { speechKey: string; fullText?: string | null }) =>
        parent.fullText !== undefined
          ? parent.fullText
          : unwrap(await deps.repo.getSpeechFullText(parent.speechKey)),
      // member is LAZY (the ParliamentControlItem.member pattern): looked up only
      // when selected; a NULL-mandate turn resolves null.
      member: (parent: { mandateKey: string | null }, _args: unknown, ctx: unknown) =>
        parent.mandateKey === null ? null : lists(ctx).members.load(parent.mandateKey),
      // context is LAZY and NARROWLY tolerant. A speech read must not fail merely
      // because the canonical projection is not deployed on this database, so THAT one
      // condition resolves null (the dedicated parliamentSpeechContext root reports it
      // explicitly for a caller who asked for context specifically).
      //
      // Everything else PROPAGATES. A Database/Upstream/Timeout failure is not "this
      // turn has no canonical context" — swallowing it here would turn an outage into
      // a silent, plausible-looking null on every speech in the response.
      context: async (parent: { speechKey: string }) => {
        const res = await getParliamentSpeechContext(deps, parent.speechKey);
        if (res.isOk()) return res.value;
        const error = res.error;
        if (error.type === 'TranscriptUnavailable' && error.reason === 'projection_unavailable') {
          return null;
        }
        throw toStenogramGraphqlError(error);
      },
    },

    ParliamentStenogramSegment: {
      // Lazy member resolution, same shape as ParliamentSpeech.member: an unmatched
      // speaker (guest, minister) has a null mandateKey and resolves null.
      member: (parent: { mandateKey: string | null }, _args: unknown, ctx: unknown) =>
        parent.mandateKey === null ? null : lists(ctx).members.load(parent.mandateKey),
    },

    ParliamentGroupInterval: {
      // H1b: the SDL exposes ParliamentGroupInterval.group but NO resolver existed →
      // graphql-js default resolver → parent.group (undefined) → null for 100% of
      // intervals. Resolve the interval's groupId slug via the parliamentary_groups
      // registry (covers historical/migrated groups like POT/PIR — M7).
      group: (parent: { groupId: string }, _args: unknown, ctx: unknown) =>
        lists(ctx).groups.load(parent.groupId),
    },

    ParliamentPerson: {
      mandates: async (parent: { personId: string }) =>
        unwrap(await deps.repo.listPersonMandates(parent.personId)),
      groupIntervals: async (parent: { personId: string }) =>
        unwrap(await deps.repo.listGroupIntervalsForPerson(parent.personId)),
      careerTotals: async (parent: { personId: string }) =>
        unwrap(await getPersonCareerTotals(deps, parent.personId)),
    },

    ParliamentBill: {
      // M2/B-F19 (2026-08-05): lazy fallbacks read the SAME dossier view set as
      // the `parliamentBill` root (requested view + accepted navetă twin), so a
      // child field means the same thing on every parent path — a bill reached
      // from the bills list, `voteLinks.bill`, or an initiative no longer serves
      // a direct-key subset (previously an EMPTY vote list on 3,276 canonical
      // bills whose votes sit on the suppressed twin). All lazy reads in one
      // request share a `BillChildReadScope` keyed on the mercurius per-request
      // context: one bounded gate (GraphQL fans these out across every list row
      // at once) and one memoized view-key read per billKey (so dossierBillKeys
      // and the children it describes come from a single snapshot). When no
      // usable context exists (unit harnesses), the scope falls back to the
      // parent object — still coalesced and bounded per bill.
      events: async (parent: { billKey: string; events?: unknown }, _a: unknown, ctx: unknown) =>
        parent.events !== undefined
          ? parent.events
          : unwrap(await getBillDossierEvents(deps, scopeFor(ctx, parent), parent.billKey)),
      documents: async (
        parent: { billKey: string; documents?: unknown },
        _a: unknown,
        ctx: unknown
      ) =>
        parent.documents !== undefined
          ? parent.documents
          : unwrap(await getBillDossierDocuments(deps, scopeFor(ctx, parent), parent.billKey)),
      initiators: async (
        parent: { billKey: string; initiators?: unknown },
        _a: unknown,
        ctx: unknown
      ) =>
        parent.initiators !== undefined
          ? parent.initiators
          : unwrap(await getBillDossierInitiators(deps, scopeFor(ctx, parent), parent.billKey)),
      relatedVotes: async (
        parent: { billKey: string; relatedVotes?: unknown },
        _a: unknown,
        ctx: unknown
      ) =>
        parent.relatedVotes !== undefined
          ? parent.relatedVotes
          : unwrap(await getBillDossierRelatedVotes(deps, scopeFor(ctx, parent), parent.billKey)),
      actLinks: async (
        parent: { billKey: string; actLinks?: unknown },
        _a: unknown,
        ctx: unknown
      ) =>
        parent.actLinks !== undefined
          ? parent.actLinks
          : unwrap(await getBillDossierActLinks(deps, scopeFor(ctx, parent), parent.billKey)),
      voteLinks: async (
        parent: { billKey: string; voteLinks?: unknown },
        _a: unknown,
        ctx: unknown
      ) =>
        parent.voteLinks !== undefined
          ? parent.voteLinks
          : unwrap(await getBillDossierVoteLinks(deps, scopeFor(ctx, parent), parent.billKey)),
      // Root-independent since the M2 fix: resolves lazily off any parent, so a
      // client can always see WHICH views the children above were merged from —
      // through the same scope memo, so it reports the snapshot actually used.
      dossierBillKeys: async (
        parent: { billKey: string; dossierBillKeys?: unknown },
        _a: unknown,
        ctx: unknown
      ) =>
        parent.dossierBillKeys !== undefined
          ? parent.dossierBillKeys
          : unwrap(await scopeFor(ctx, parent).viewKeys(parent.billKey)),
      // B1: lazy — NON-AUTHORITATIVE AI metadata, only fetched when explicitly selected.
      aiMetadata: async (parent: { billKey: string }) =>
        unwrap(await deps.repo.findBillAiMetadata(parent.billKey)),
    },

    ParliamentBillActLink: {
      // Kernel cross-link (§6.7): a dangling targetActId resolves to null cleanly.
      legalAct: async (parent: { targetActId: string | null }) => {
        if (parent.targetActId === null || legalActLoader === undefined) return null;
        const ref = await legalActLoader.load(parent.targetActId);
        return ref === null ? null : { actId: ref.actId, title: ref.title, actType: ref.actType };
      },
    },

    ParliamentBillVoteLink: {
      vote: (parent: { voteKey: string }, _args: unknown, ctx: unknown) =>
        lists(ctx).votes.load(parent.voteKey),
      // Reached from the VOTE side, where `billKey` is an opaque string: a
      // vote-detail page needs the bill's TITLE and number to say anything at
      // all about what was on the floor.
      bill: (parent: { billKey?: string | null }, _args: unknown, ctx: unknown) =>
        parent.billKey == null ? null : lists(ctx).bills.load(parent.billKey),
    },

    ParliamentVote: {
      // Every bill this division touches, WITH the edge's role. `billKey` holds
      // at most one and carries no role; 1,502 divisions link to two.
      voteLinks: (parent: { voteKey: string }, _args: unknown, ctx: unknown) =>
        lists(ctx).voteLinks.load(parent.voteKey),
      // Derived from the COUNTS THEMSELVES, not from `outcome` — the point of the
      // field is to stop laundering a two-number comparison through a word that
      // reads as the bill's fate. Null counts stay null: a vote whose tally the
      // source never published makes no statement at all (202 such rows), and
      // defaulting it to "adopted" is exactly the fabrication being removed.
      tallyRelation: (parent: {
        tally?: { pentru?: number | null; impotriva?: number | null } | null;
      }) => {
        const pentru = parent.tally?.pentru;
        if (pentru == null) return null;
        return pentru > (parent.tally?.impotriva ?? 0)
          ? 'for_exceeds_against'
          : 'for_does_not_exceed_against';
      },
      // `voteSubject` needs no resolver: `attrs.vote_action` is now extracted by
      // name in VOTE_SELECT and lands on the domain object as `voteSubject`, so
      // the default resolver serves it. It used to be dug out of the attrs bag
      // here — the last reason the bag was carried across the wire at all.
      //
      // Served as `voteSubject`, not `voteAction`: the underlying column holds
      // whatever the chamber printed under "Subiect vot", which is often a
      // motion but just as legitimately a document version, an amendment, an
      // article, or a debate-time allocation. The storage name is historical.
      groupBreakdown: (
        parent: { voteKey: string; groupBreakdownData?: unknown },
        _args: unknown,
        ctx: unknown
      ) =>
        parent.groupBreakdownData !== undefined
          ? parent.groupBreakdownData
          : lists(ctx).groupBreakdowns.load(parent.voteKey),
      ballots: async (parent: { voteKey: string }, args: { first?: number; after?: string }) => {
        const page = {
          first: clampFirst(args.first, PARLIAMENT_BALLOT_PAGE_LIMIT),
          ...(args.after != null && { after: args.after }),
        };
        const res = unwrap(await getVoteBallots(deps, parent.voteKey, page));
        return ballotConnection(res, parent.voteKey);
      },
      /**
       * The vote-to-bill assertion, and the ONE place the resolution contract is
       * enforced on the read path.
       *
       * Previously this returned the bill of `parent.billKey` — the legacy column —
       * which asserted a bill for rows the resolver had deliberately refused to
       * resolve, and asserted nothing for 860 rows it HAD resolved. Now the bill
       * comes from `resolvedDisplayBillKey` and only for a status that actually
       * asserts:
       *
       *   resolved / adjudicated -> the bill
       *   unresolved             -> null (the resolver abstained)
       *   conflict               -> null (2-3 competing dossiers; see voteLinks)
       *   null status            -> null (not stamped yet)
       *
       * There is deliberately NO fallback to `billKey` when the resolved key is
       * absent: falling back is exactly the false assertion this removes.
       */
      bill: (
        parent: {
          resolutionStatus: string | null;
          resolvedDisplayBillKey: string | null;
        },
        _args: unknown,
        ctx: unknown
      ) => {
        const billKey = assertedBillKeyForVote(parent);
        return billKey === null ? null : lists(ctx).bills.load(billKey);
      },
    },

    ParliamentMemberVote: {
      vote: (parent: { voteKey: string }, _args: unknown, ctx: unknown) =>
        lists(ctx).votes.load(parent.voteKey),
    },

    ParliamentControlItem: {
      member: (parent: { mandateKey: string | null }, _args: unknown, ctx: unknown) =>
        parent.mandateKey === null ? null : lists(ctx).members.load(parent.mandateKey),
      // B1: lazy — NON-AUTHORITATIVE AI metadata (public rows only), fetched on select.
      aiMetadata: async (parent: { itemKey: string }) =>
        unwrap(await deps.repo.findControlItemAiMetadata(parent.itemKey)),
    },

    ParliamentInitiative: {
      bill: (parent: { billKey: string | null }, _args: unknown, ctx: unknown) =>
        parent.billKey === null ? null : lists(ctx).bills.load(parent.billKey),
    },

    ParliamentBallot: {
      member: (parent: { mandateKey: string | null }, _args: unknown, ctx: unknown) =>
        parent.mandateKey === null ? null : lists(ctx).members.load(parent.mandateKey),
    },

    ParliamentBallotConnection: {
      // M16: exact ballot count for the vote, resolved lazily (one count query) only
      // when the client selects `total` — so a normal `ballots(first:n)` page pays nothing.
      total: async (parent: { voteKey: string }) =>
        unwrap(await deps.repo.ballotResolution(parent.voteKey)).total,
    },

    ParliamentCommitteeDetail: {
      members: async (parent: CommitteeDetailParent) =>
        unwrap(await getCommitteeRoster(deps, parent.committeeKey)),
      // Both of these come from ONE repo read, memoized on the parent: the page and
      // its total must be measured by the same statement, and selecting both must
      // not run it twice. The memo lives on the parent object, so its lifetime is
      // exactly this committee in this request.
      linkedBills: async (parent: CommitteeDetailParent) => (await linkedBillsOf(parent)).bills,
      linkedBillsTotal: async (parent: CommitteeDetailParent) =>
        (await linkedBillsOf(parent)).total,
      meetingsCount: async (parent: CommitteeDetailParent) =>
        unwrap(await getCommitteeMeetingsCount(deps, parent.committeeKey)),
      documents: async (
        parent: CommitteeDetailParent,
        args: { first?: number; after?: string }
      ) => {
        const page = {
          first: clampFirst(
            args.first ?? COMMITTEE_DOCUMENT_PAGE_DEFAULT,
            COMMITTEE_DOCUMENT_PAGE_LIMIT
          ),
          ...(args.after != null && { after: args.after }),
        };
        const res = unwrap(await getCommitteeDocuments(deps, parent.committeeKey, page));
        return committeeDocumentConnection(res);
      },
    },

    Entity: {
      // Gated until recipient→CUI canonicalization (§4, §6.3): resolves null today,
      // never an error (graceful degrade — no parliament slice ≠ an error).
      parliamentControls: async (parent: { cui: string }) => {
        const r = await deps.repo.controlPresenceForRecipient(parent.cui);
        if (r.isErr()) return null;
        const p = r.value;
        if (p === null) return null;
        return {
          controlItemCount: p.count,
          lastItemDate: p.lastDate,
          topRecipient: p.topRecipient,
        };
      },
    },
  };
};
