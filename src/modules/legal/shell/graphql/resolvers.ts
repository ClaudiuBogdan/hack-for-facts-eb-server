/**
 * Legal module — GraphQL resolvers (plan §6). Thin: parse args → call the SAME
 * usecase MCP calls. `ApiError` → `GraphQLError` with `extensions.code`. Cursor
 * pages → Relay connections (per-edge cursor re-encoded, bound to the active
 * fhash). Lazy `LegalAct` fields (canonical/summary/links/timeline) resolve
 * via the repos; `targetAct`/`sourceAct` on edges resolve via a batched act loader.
 *
 * ENUM MAPPING (Codex finding #6): DB values are lowercase/hyphenated
 * (`abrogat-partial`), GraphQL enum values are UPPER_SNAKE (`ABROGAT_PARTIAL`).
 * The enum resolver maps below translate both directions so default serialization
 * does not drop a value.
 */

import { GraphQLError, Kind, type GraphQLResolveInfo } from 'graphql';
import { ok, type Result } from 'neverthrow';

import {
  GRAPHQL_ERROR_CODE,
  buildNextCursor,
  fhashFor,
  filterHash,
  invalidInput,
  makeBatchLoader,
  type ApiError,
  type FilterInput,
} from '@/modules/shared/index.js';

import { legalGenerationToken } from '../../core/generation-token.js';
import { versionProvenanceNote } from '../../core/provenance.js';
import {
  MAX_RECENT_CHANGES_PAGE,
  countLegalActs,
  countRecentChanges,
  getAct,
  getActLinksIn,
  getActLinksOut,
  getActTimeline,
  getActVersions,
  getDocumentOutline,
  getExternalAct,
  getRecentChanges,
  listActs,
  normalizeRecentChangesFilter,
  resolveLegalFilters,
  searchLegal,
  rejectingLaw,
  statedRepeal,
  type LegalSearchDeps,
  type ResolveLegalFiltersDeps,
} from '../../core/usecases.js';
import { bridgedOrNull, evidenceOrNull, statusOrNull } from '../../core/v2/bridge.js';
import { noticesShown } from '../../core/v2/notices.js';
import {
  categoryOpen,
  decideIndexing,
  servedSubject,
  type LegalActFelul,
  type LegalActIndexingDecision,
  type Masthead,
} from '../../core/v2/seo.js';
import { legalActsSpec } from '../filters/legal-acts.spec.js';
import {
  LINKS_SORT,
  RECENT_CHANGES_SORT,
  linksFhash,
  recentChangesFhash,
} from '../repo/filter-helpers.js';

import type {
  LegalActPage,
  LegalActsRepo,
  LegalGraphRepo,
  LegalOutlineRepo,
  LegalRenderRepo,
  V2ActSelection,
} from '../../core/ports.js';
import type {
  LegalAct,
  LegalActCard,
  LegalActSummary,
  LegalActTimeline,
  LegalActStatus,
  LegalCountDimension,
  LegalDocument,
  LegalEventSource,
  LegalRelation,
  LegalRenderInfo,
  LegalResolveDim,
  LegalSortKey,
  LegalVersionProvenance,
} from '../../core/types.js';

export interface LegalResolverDeps {
  readonly acts: LegalActsRepo;
  readonly graph: LegalGraphRepo;
  readonly outline: LegalOutlineRepo;
  readonly render: LegalRenderRepo;
  readonly searchDeps: LegalSearchDeps;
  readonly resolveDeps: ResolveLegalFiltersDeps;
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
 * `LegalAct.versionCount` — the exact count, never the (capped) document list's
 * length: the Fiscal Code's 243 expressions read as 200 (I-19). The act card
 * already carries the count, zero included.
 */
export const resolveVersionCount = async (
  parent: LegalAct,
  acts: Pick<LegalActsRepo, 'countDocuments'>
): Promise<number> => {
  const onCard = (parent as Partial<LegalActCard>).versionCount;
  if (typeof onCard === 'number') return onCard;
  return unwrap(await acts.countDocuments(parent.actId));
};

// ── enum value maps (DB ↔ GraphQL) ───────────────────────────────────────────

const STATUS_TO_GQL: Record<LegalActStatus, string> = {
  'in-vigoare': 'IN_VIGOARE',
  modificat: 'MODIFICAT',
  abrogat: 'ABROGAT',
  'abrogat-partial': 'ABROGAT_PARTIAL',
  suspendat: 'SUSPENDAT',
  'iesit-din-vigoare': 'IESIT_DIN_VIGOARE',
  necunoscut: 'NECUNOSCUT',
};
const STATUS_FROM_GQL: Record<string, LegalActStatus> = Object.fromEntries(
  Object.entries(STATUS_TO_GQL).map(([k, v]) => [v, k as LegalActStatus])
);

const RELATION_TO_GQL: Record<LegalRelation, string> = {
  modifica: 'MODIFICA',
  abroga: 'ABROGA',
  completeaza: 'COMPLETEAZA',
  suspenda: 'SUSPENDA',
  aproba: 'APROBA',
  rectifica: 'RECTIFICA',
  'face-referire': 'FACE_REFERIRE',
  respinge: 'RESPINGE',
};
const RELATION_FROM_GQL: Record<string, LegalRelation> = Object.fromEntries(
  Object.entries(RELATION_TO_GQL).map(([k, v]) => [v, k as LegalRelation])
);

const SORT_FROM_GQL: Record<string, LegalSortKey> = {
  IN_DEGREE: 'in_degree',
  ACT_YEAR: 'act_year',
  ENTRY_INTO_FORCE: 'entry_into_force',
  DISPLAY_CITATION: 'display_citation',
};

// Arg-only mapping (the LegalSortKey pattern) — deliberately NOT registered in
// the enum-resolver maps: those translate OUTPUT values, and a double mapping
// would rewrite the arg before this lookup.
const DIM_FROM_GQL: Record<string, LegalCountDimension> = {
  DOMAIN: 'domain',
  ACT_TYPE: 'act_type',
  STATUS: 'status',
  ISSUER: 'issuer',
  YEAR: 'year',
};

const sortKeysOf = (act: LegalAct, sort: LegalSortKey): readonly (string | number | null)[] => {
  switch (sort) {
    case 'in_degree':
      return [act.inDegree, act.actId];
    case 'act_year':
      return [act.actYear ?? '', act.actId];
    case 'entry_into_force':
      return [act.entryIntoForce ?? '', act.actId];
    case 'display_citation':
      return [act.displayCitation, act.actId];
  }
};

/** legal_v2: the default-form fields of one act, all from one selection. */
interface V2DefaultFields {
  readonly canonical: LegalDocument | null;
  readonly canonicalDocumentId: string | null;
  readonly newerNotAvailable: number | null;
  readonly defaultBasis: string | null;
  readonly defaultOrderReviewed: boolean | null;
  readonly latestDocumentId: string | null;
  readonly latestAvailableDocumentId: string | null;
}

/**
 * The fields a query names directly under a connection. Null when a fragment or a directive may
 * add or hide one: the connection is then read page first, total on demand.
 */
const fieldsNamed = (info: GraphQLResolveInfo | undefined): ReadonlySet<string> | null => {
  const names = new Set<string>();
  for (const node of info?.fieldNodes ?? []) {
    for (const selection of node.selectionSet?.selections ?? []) {
      if (selection.kind !== Kind.FIELD || (selection.directives?.length ?? 0) > 0) return null;
      names.add(selection.name.value);
    }
  }
  return names;
};

/**
 * The total of a connection: read beside the page when the query names it, else on demand (its
 * count never runs for a list that did not ask). A failed count THROWS: the nullable field is null
 * and the errors entry says why. It is a full scan, so a timeout is the likeliest failure exactly
 * when the total matters most.
 */
const totalOf = (
  asked: ReadonlySet<string> | null,
  count: () => Promise<number>
): (() => Promise<number>) => {
  if (asked?.has('totalCount') !== true) return count;
  const started = count();
  // When the page fails, nobody reads the total: its own failure must not go unhandled.
  started.catch(() => undefined);
  return () => started;
};

export const makeLegalResolvers = (deps: LegalResolverDeps): Record<string, unknown> => {
  const { acts, graph, outline, render, searchDeps, resolveDeps } = deps;
  // One timeline read per parent object (one request): `timeline` and
  // `timelineComplete` share it instead of walking the edge pages twice.
  const timelines = new WeakMap<object, Promise<Result<LegalActTimeline, ApiError>>>();
  /** `legalAct` returns a whole card: its fields are then on the parent, nulls included. */
  const cardIn = (parent: LegalAct): LegalActCard | undefined =>
    'canonical' in parent ? (parent as LegalActCard) : undefined;
  // One act card per parent object: aliases, citationKeys and (legal_v2)
  // summary/newerNotAvailable read the same card.
  const cards = new WeakMap<object, Promise<Result<LegalActCard | null, ApiError>>>();
  const cardOf = (parent: LegalAct): Promise<Result<LegalActCard | null, ApiError>> => {
    const loaded = cardIn(parent);
    if (loaded !== undefined) return Promise.resolve(ok(loaded));
    let pending = cards.get(parent);
    if (pending === undefined) {
      pending = acts.getActCard({ actId: parent.actId });
      cards.set(parent, pending);
    }
    return pending;
  };
  /** legal_v2 acts carry `bridged`; legacy acts never do. */
  const isV2 = (parent: LegalAct): boolean => parent.bridged !== undefined;
  const timelineOf = (parent: LegalAct): Promise<Result<LegalActTimeline, ApiError>> => {
    let pending = timelines.get(parent);
    if (pending === undefined) {
      pending = getActTimeline(acts, graph, parent.actId);
      timelines.set(parent, pending);
    }
    return pending;
  };

  // Batched act loader for edge `targetAct`/`sourceAct` (tolerates dangling → null).
  // The batch fn returns a Map<id, V>; the loader fills missing keys with `null`.
  const actLoader = makeBatchLoader<LegalAct | null>(async (ids) => {
    const res = await acts.findActsByIds(ids);
    if (res.isErr()) throw toGraphqlError(res.error);
    return new Map(res.value.map((a) => [a.actId, a]));
  }, null);

  // legal_v2: the default form and its canonical document per act, from ONE form read per batch.
  const selectionLoader = makeBatchLoader<V2ActSelection | null>(async (actIds) => {
    if (acts.defaultSelectionsForActs === undefined) return new Map();
    const res = await acts.defaultSelectionsForActs(actIds);
    if (res.isErr()) throw toGraphqlError(res.error);
    return res.value;
  }, null);

  const summaryByActLoader = makeBatchLoader<LegalActSummary | null>(async (actIds) => {
    if (acts.summariesForActs === undefined) return new Map();
    const res = await acts.summariesForActs(actIds);
    if (res.isErr()) throw toGraphqlError(res.error);
    return res.value;
  }, null);

  /**
   * legal_v2: every default-form field of one act from one selection — the act card's own values
   * (explicit nulls included) when the parent is a card, else the batched selection. The posture,
   * the latest ids and the canonical document therefore never come from two different reads.
   */
  // One default-form read per parent object (Sol's review of ba76d604): every field of a node,
  // newerNotAvailable and notices included, reads the same selection.
  const v2Defaults = new WeakMap<object, Promise<V2DefaultFields>>();
  const v2DefaultOf = (parent: LegalAct): Promise<V2DefaultFields> => {
    let pending = v2Defaults.get(parent);
    if (pending === undefined) {
      pending = v2DefaultRead(parent);
      v2Defaults.set(parent, pending);
    }
    return pending;
  };
  const v2DefaultRead = async (parent: LegalAct): Promise<V2DefaultFields> => {
    const card = cardIn(parent);
    if (card !== undefined) {
      return {
        canonical: card.canonical,
        canonicalDocumentId: card.canonical?.documentId ?? null,
        newerNotAvailable: card.newerNotAvailable ?? null,
        defaultBasis: card.defaultBasis ?? null,
        defaultOrderReviewed: card.defaultOrderReviewed ?? null,
        latestDocumentId: card.latestDocumentId ?? null,
        latestAvailableDocumentId: card.latestAvailableDocumentId ?? null,
      };
    }
    const sel = await selectionLoader.load(parent.actId);
    const def = sel?.defaultForm;
    const formDoc = (id: string | null | undefined): string | null =>
      id == null ? null : `f${id}`;
    return {
      canonical: sel?.canonical ?? null,
      canonicalDocumentId: sel?.canonical?.documentId ?? null,
      newerNotAvailable: def?.newerNotAvailable ?? null,
      defaultBasis: def?.posture ?? null,
      defaultOrderReviewed: def?.orderReviewed ?? null,
      latestDocumentId: formDoc(def?.chosenFormId),
      latestAvailableDocumentId: formDoc(def?.latestAvailableFormId),
    };
  };

  const canonicalLoader = makeBatchLoader<LegalDocument | null>(async (actIds) => {
    const res = await acts.canonicalDocumentsForActs(actIds);
    if (res.isErr()) throw toGraphqlError(res.error);
    return res.value;
  }, null);

  // §5.2-C provenance. Batched because every search hit exposes `act`, so an
  // unbatched resolver would be one statement per hit.
  const provenanceLoader = makeBatchLoader<LegalVersionProvenance | null>(async (actIds) => {
    const res = await acts.versionProvenanceForActs(actIds);
    if (res.isErr()) throw toGraphqlError(res.error);
    return res.value;
  }, null);

  // Render availability, batched: an act page lists its whole version cluster,
  // so an unbatched resolver would be one generation lookup per document.
  // includeTextHash=false: the text hash is internal (see core/generation-token.ts).
  const renderStatusLoader = makeBatchLoader<LegalRenderInfo | null>(async (ids) => {
    const res = await render.renderInfoForDocuments(ids, false);
    if (res.isErr()) throw toGraphqlError(res.error);
    return res.value;
  }, null);

  // legal_v2: Felul placements, batched by act id (one statement per tick; absent = not placed).
  const felulLoader = makeBatchLoader<LegalActFelul | null>(async (actIds) => {
    if (acts.felulForActs === undefined) return new Map();
    const res = await acts.felulForActs(actIds);
    if (res.isErr()) throw toGraphqlError(res.error);
    return res.value;
  }, null);
  // One placement read per LegalAct object: felul and indexing of a node never disagree.
  const felulReads = new WeakMap<object, Promise<LegalActFelul | null>>();
  const felulOf = (parent: LegalAct): Promise<LegalActFelul | null> => {
    let pending = felulReads.get(parent);
    if (pending === undefined) {
      pending = isV2(parent) ? felulLoader.load(parent.actId) : Promise.resolve(null);
      felulReads.set(parent, pending);
    }
    return pending;
  };

  // legal_v2: every served form's masthead, batched by act id (absent = no served form).
  const mastheadLoader = makeBatchLoader<ReadonlyMap<string, Masthead> | null>(async (actIds) => {
    if (render.mastheadsForActs === undefined) return new Map();
    const res = await render.mastheadsForActs(actIds);
    if (res.isErr()) throw toGraphqlError(res.error);
    return res.value;
  }, null);
  /**
   * One masthead read per act per request (LEG-1FP4). indexing and indexingReason resolve on the act,
   * canonical.subject on its document a few ticks later, and the batch loader keeps nothing between
   * ticks: without this, an access query read every served form's masthead twice. Keyed by the
   * request's GraphQL context; a caller without one (a direct resolver call) reads as before. A
   * failed read is kept too, so every field of that request fails the same way (read as CLOSED).
   */
  const mastheadReads = new WeakMap<
    object,
    Map<string, Promise<ReadonlyMap<string, Masthead> | null>>
  >();
  const mastheadsOf = (
    actId: string,
    request: unknown
  ): Promise<ReadonlyMap<string, Masthead> | null> => {
    if (typeof request !== 'object' || request === null) return mastheadLoader.load(actId);
    let reads = mastheadReads.get(request);
    if (reads === undefined) {
      reads = new Map();
      mastheadReads.set(request, reads);
    }
    let read = reads.get(actId);
    if (read === undefined) {
      read = mastheadLoader.load(actId);
      reads.set(actId, read);
    }
    return read;
  };
  /**
   * The act's indexing decision (OPEN or CLOSED and why) and its forms' mastheads, from one placement
   * and one masthead read (decision 2026-12-04). The mastheads are read only when the category rule
   * passes; a failed read throws (null with an errors entry, read as CLOSED).
   */
  const seoOf = async (
    actId: string,
    felul: LegalActFelul | null,
    request: unknown
  ): Promise<{
    decision: LegalActIndexingDecision;
    mastheads: ReadonlyMap<string, Masthead>;
  }> => {
    if (!categoryOpen(felul)) return { decision: decideIndexing(felul), mastheads: new Map() };
    const mastheads = (await mastheadsOf(actId, request)) ?? new Map<string, Masthead>();
    return { decision: decideIndexing(felul, [...mastheads.values()]), mastheads };
  };
  // One decision per LegalAct object: indexing and indexingReason of a node never disagree.
  const decisionReads = new WeakMap<object, Promise<LegalActIndexingDecision>>();
  const decisionOf = (parent: LegalAct, request: unknown): Promise<LegalActIndexingDecision> => {
    let pending = decisionReads.get(parent);
    if (pending === undefined) {
      const closed = (reason: LegalActIndexingDecision['reason']) =>
        Promise.resolve<LegalActIndexingDecision>({ indexing: 'CLOSED', reason });
      pending = !isV2(parent)
        ? closed('LEGACY_SOURCE')
        : parent.withheldReason !== undefined
          ? closed('SEVERAL_ACTS')
          : felulOf(parent).then(
              async (felul) => (await seoOf(parent.actId, felul, request)).decision
            );
      decisionReads.set(parent, pending);
    }
    return pending;
  };

  /** An act with no provenance row (dangling id) still answers honestly. */
  const provenanceOrUnknown = (prov: LegalVersionProvenance | null): LegalVersionProvenance =>
    prov ?? {
      versionKind: '',
      versionDate: null,
      sourceUrl: null,
      amendedAfterPublication: 0,
      latestConsolidationDate: null,
      latestConsolidationLoaded: false,
    };

  return {
    // Enum resolvers map GQL value name → internal value (graphql-tools convention),
    // so an internal `'abrogat-partial'` serializes to `ABROGAT_PARTIAL` automatically.
    LegalActStatus: STATUS_FROM_GQL,
    LegalRelation: RELATION_FROM_GQL,

    Query: {
      legalAct: async (_r: unknown, args: { actId?: string; citation?: string }) => {
        const ref =
          args.actId !== undefined ? { actId: args.actId } : { citation: args.citation ?? '' };
        return unwrap(await getAct(acts, ref));
      },
      legalActs: async (
        _r: unknown,
        args: { filter?: FilterInput; sort?: string; dir?: string; first?: number; after?: string },
        _context?: unknown,
        info?: GraphQLResolveInfo
      ) => {
        const filter = args.filter ?? {};
        const sort = SORT_FROM_GQL[args.sort ?? 'IN_DEGREE'] ?? 'in_degree';
        const dir = args.dir === 'ASC' ? 'asc' : 'desc';
        const totalCount = totalOf(args.after == null ? fieldsNamed(info) : null, async () =>
          unwrap(await acts.countActs(filter))
        );
        const page = unwrap(
          await listActs(acts, {
            filter,
            sort,
            dir,
            page: { first: args.first ?? 20, ...(args.after != null && { after: args.after }) },
          })
        );
        return toActConnection(page, filter, sort, dir, totalCount);
      },
      legalActCounts: async (
        _r: unknown,
        args: { groupBy: string; filter?: FilterInput; topN?: number }
      ) => {
        const dim = DIM_FROM_GQL[args.groupBy];
        if (dim === undefined) {
          // The SDL enum already gates this; the guard keeps a direct caller honest.
          throw toGraphqlError(invalidInput(`invalid groupBy '${args.groupBy}'`, 'groupBy'));
        }
        // `?? undefined`: an explicit null variable means "default", not zero.
        return unwrap(await countLegalActs(acts, dim, args.filter ?? {}, args.topN ?? undefined));
      },
      legalRecentChanges: async (
        _r: unknown,
        args: {
          since?: string;
          until?: string;
          kinds?: string[];
          eventSource?: string;
          undatedOnly?: boolean;
          first?: number;
          after?: string;
        },
        _context?: unknown,
        info?: GraphQLResolveInfo
      ) => {
        // Normalize ONCE here (the usecase re-normalizes idempotently): the
        // per-edge cursors below must hash the same canonical filter the repo
        // minted `next` under, or a resumed edge cursor would be rejected.
        const norm = normalizeRecentChangesFilter({
          ...(args.since != null && { since: args.since }),
          ...(args.until != null && { until: args.until }),
          ...(args.kinds != null && { kinds: args.kinds }),
          // Cast only: membership is validated by the normalizer, not here.
          ...(args.eventSource != null && { eventSource: args.eventSource as LegalEventSource }),
          ...(args.undatedOnly != null && { undatedOnly: args.undatedOnly }),
        });
        if (norm.isErr()) throw toGraphqlError(norm.error);
        const filter = norm.value;
        // The page read refuses a bad `after` or `first`; such a request goes there first.
        const asked =
          args.after == null && (args.first ?? 0) <= MAX_RECENT_CHANGES_PAGE
            ? fieldsNamed(info)
            : null;
        const totalCount = totalOf(asked, async () =>
          unwrap(await countRecentChanges(acts, filter))
        );
        // Only the total is asked: no page to read.
        if (asked?.size === 1 && asked.has('totalCount')) return { totalCount };
        const page = unwrap(
          await getRecentChanges(acts, {
            ...filter,
            page: {
              first: args.first ?? 20,
              // `!= null`: an explicit `after: null` variable is a normal
              // GraphQL first-page request, not a malformed cursor.
              ...(args.after != null && { after: args.after }),
            },
          })
        );
        const fhash = recentChangesFhash(filter);
        const edges = page.items.map((node) => ({
          node,
          // Re-encodes the repo's keyset (effective_date desc, event_id desc;
          // '' = null-date sentinel) — sort/dir/fhash must match
          // listRecentChanges or a resumed cursor would be rejected.
          cursor: buildNextCursor({
            sort: RECENT_CHANGES_SORT,
            dir: 'desc',
            fhash,
            lastKeys: [node.effectiveDate ?? '', node.eventId],
          }),
        }));
        return {
          edges,
          pageInfo: {
            hasNextPage: page.next !== null,
            endCursor: edges.length > 0 ? (edges[edges.length - 1]?.cursor ?? null) : null,
          },
          totalCount,
        };
      },
      legalSearch: async (
        _r: unknown,
        args: {
          q: string;
          filter?: FilterInput;
          channel?: string;
          includeHistorical?: boolean;
          limit?: number;
        }
      ) =>
        unwrap(
          await searchLegal(searchDeps, {
            q: args.q,
            filter: args.filter ?? {},
            channel: (args.channel ?? 'auto') as 'auto' | 'sections' | 'docs',
            includeHistorical: args.includeHistorical ?? false,
            limit: args.limit ?? 20,
          })
        ),
      legalDocumentOutline: async (
        _r: unknown,
        args: { documentId: string; maxDepth?: number; first?: number; after?: string }
      ) => {
        const page = unwrap(
          await getDocumentOutline(outline, {
            documentId: args.documentId,
            maxDepth: args.maxDepth ?? 3,
            page: {
              first: args.first ?? 200,
              // `!= null`: an explicit `after: null` variable is a normal
              // GraphQL first-page request, not a malformed cursor.
              ...(args.after != null && { after: args.after }),
            },
          })
        );
        // SDL keeps `depth: Int!`. That guarantee is real on THIS path and only
        // this one: the outline query filters to ranked heading types, so every
        // row it returns has a grammar rank. `entryByPath` (MCP only) resolves
        // any addressable node and legitimately yields a null depth, which is
        // why the core type is nullable — weakening the published GraphQL field
        // to match it would break generated clients to describe a case that
        // cannot reach them. Since TLDF v1.1 that null-depth population is much
        // larger than the alineate/note/portion wrappers it was written for:
        // `entryByPath` filters only `role IS NULL`, which all 40,857,924
        // `disposition='presentation'` rows satisfy, so a caller-supplied path
        // can now resolve a table cell (checked 2026-09-01). A null here means the repo filter and the rank
        // table disagree; that is a contract violation, not a nullable value.
        const entries = page.items.map((entry) => {
          if (entry.depth === null) {
            throw new Error(
              `legalDocumentOutline: ${entry.documentId}${entry.path} passed the heading-type ` +
                'filter but has no grammar rank — outline filter and OUTLINE_DEPTH_RANK disagree'
            );
          }
          return { ...entry, depth: entry.depth };
        });
        return { entries, next: page.next };
      },
      legalExternalAct: async (_r: unknown, args: { externalActId: string }) =>
        unwrap(await getExternalAct(graph, args.externalActId)),
      legalResolve: async (_r: unknown, args: { dim: string; q: string; limit?: number }) =>
        unwrap(
          await resolveLegalFilters(
            resolveDeps,
            args.dim as LegalResolveDim,
            args.q,
            args.limit ?? 10
          )
        ),
    },

    LegalRepeal: {
      by: (parent: { by: string | null }) =>
        parent.by === null ? null : actLoader.load(parent.by),
    },

    LegalAct: {
      // Bridged scalars: null when the legal_v2 act is not in the old corpus.
      status: (parent: LegalAct) => statusOrNull(parent, parent.status),
      statusEvidence: (parent: LegalAct) => evidenceOrNull(parent, parent.statusEvidence),
      repeal: (parent: LegalAct) => statedRepeal(parent),
      rejectedBy: (parent: LegalAct) => {
        const law = rejectingLaw(parent);
        return law === null ? null : actLoader.load(law);
      },
      inDegree: (parent: LegalAct) => bridgedOrNull(parent, parent.inDegree),
      dataSource: (parent: LegalAct) => (isV2(parent) ? 'legal_v2' : 'legal'),
      bridgedFields: (parent: LegalAct) => parent.bridgedFields ?? [],
      withheldReason: (parent: LegalAct) => parent.withheldReason ?? null,
      // legal_v2: one selection per act (see v2DefaultOf); the legacy source is unchanged.
      canonicalDocumentId: async (parent: LegalAct) =>
        isV2(parent) ? (await v2DefaultOf(parent)).canonicalDocumentId : parent.canonicalDocumentId,
      canonical: async (parent: LegalAct) => {
        if (isV2(parent)) return (await v2DefaultOf(parent)).canonical;
        const card = cardIn(parent);
        return card !== undefined ? card.canonical : canonicalLoader.load(parent.actId);
      },
      newerNotAvailable: async (parent: LegalAct) =>
        isV2(parent) ? (await v2DefaultOf(parent)).newerNotAvailable : null,
      defaultBasis: async (parent: LegalAct) =>
        isV2(parent) ? (await v2DefaultOf(parent)).defaultBasis : null,
      defaultOrderReviewed: async (parent: LegalAct) =>
        isV2(parent) ? (await v2DefaultOf(parent)).defaultOrderReviewed : null,
      latestDocumentId: async (parent: LegalAct) =>
        isV2(parent) ? (await v2DefaultOf(parent)).latestDocumentId : null,
      latestAvailableDocumentId: async (parent: LegalAct) =>
        isV2(parent) ? (await v2DefaultOf(parent)).latestAvailableDocumentId : null,
      summary: async (parent: LegalAct) => {
        const card = cardIn(parent);
        if (card !== undefined) return card.summary;
        // legal_v2: the summary is bridged by act_id, whether or not a default form exists: one
        // batched by-act read (no card per list row).
        if (isV2(parent)) return summaryByActLoader.load(parent.actId);
        const canon = await canonicalLoader.load(parent.actId);
        if (canon === null) return null;
        return unwrap(await acts.getSummary(canon.documentId));
      },
      aliases: async (parent: LegalAct) => {
        const card = unwrap(await cardOf(parent));
        return card?.aliases ?? [];
      },
      citationKeys: async (parent: LegalAct) => {
        const card = unwrap(await cardOf(parent));
        return card?.citationKeys ?? [];
      },
      // One read per node for both warnings (Sol's review of 9a2d874c, finding 3): the parent card when the
      // parent is one, and the newerNotAvailable count this node shows (v2DefaultOf), so a reader never gets the
      // count and a newer_version_not_served notice for the same thing.
      notices: async (parent: LegalAct) => {
        if (!isV2(parent)) return [];
        const card = unwrap(await cardOf(parent));
        return noticesShown(card?.notices, (await v2DefaultOf(parent)).newerNotAvailable);
      },
      // Decision 2026-12-04: a read failure throws (null + an errors entry, read as CLOSED).
      felul: (parent: LegalAct) => felulOf(parent),
      indexing: async (parent: LegalAct, _args: unknown, request: unknown) =>
        (await decisionOf(parent, request)).indexing,
      indexingReason: async (parent: LegalAct, _args: unknown, request: unknown) =>
        (await decisionOf(parent, request)).reason,
      versionCount: (parent: LegalAct) => resolveVersionCount(parent, acts),
      // The act-card path already carries the count; every other path reads it
      // off the batched provenance loader rather than one count per act.
      amendedAfterPublication: async (parent: LegalAct) => {
        if (parent.bridged === false) return null;
        const onCard = (parent as Partial<LegalActCard>).amendedAfterPublication;
        if (typeof onCard === 'number') return onCard;
        return provenanceOrUnknown(await provenanceLoader.load(parent.actId))
          .amendedAfterPublication;
      },
      versionProvenance: async (parent: LegalAct) =>
        provenanceOrUnknown(await provenanceLoader.load(parent.actId)),
      textProvenance: async (parent: LegalAct) =>
        versionProvenanceNote(provenanceOrUnknown(await provenanceLoader.load(parent.actId))),
      documents: async (parent: LegalAct) => unwrap(await getActVersions(acts, parent.actId)),
      links: async (
        parent: LegalAct,
        args: { direction: string; relation?: string[]; first?: number; after?: string }
      ) => {
        // Bridged: unknown (null), not empty, for an act the old corpus lacks.
        if (parent.bridged === false) return null;
        const relations = (args.relation ?? []).map(
          (r) => RELATION_FROM_GQL[r] ?? (r as LegalRelation)
        );
        const rels = relations.length > 0 ? relations : undefined;
        const direction = args.direction === 'OUT' || args.direction === 'out' ? 'out' : 'in';
        const page = {
          first: args.first ?? 50,
          // `!= null`: an explicit `after: null` variable is a normal
          // GraphQL first-page request, not a malformed cursor.
          ...(args.after != null && { after: args.after }),
        };
        // totalCount stays NULL — deliberate (act-detail.md §9.1): a bounded
        // read must not claim a hub's true fan-out. What changed is the
        // CURSOR: endCursor is the last edge's REAL cursor on every page
        // (including the final one), so a 26k-edge hub is actually walkable —
        // hasNextPage true + endCursor null was self-contradicting Relay.
        // The cursor re-encodes the repo's PK keyset (source_document_id,
        // ref_index; LINKS_SORT asc, fhash bound to direction+act+relations)
        // — it must match graph-repo or a resumed cursor would be rejected.
        const fhash = linksFhash(direction, parent.actId, rels);
        const endCursorOf = (doc: string, ref: number): string =>
          buildNextCursor({
            sort: LINKS_SORT,
            dir: 'asc',
            fhash,
            lastKeys: [doc, String(ref)],
          });
        if (direction === 'out') {
          const outPage = unwrap(await getActLinksOut(graph, parent.actId, rels, page));
          const last = outPage.items[outPage.items.length - 1];
          return {
            edges: outPage.items.map((edge) => ({ ...edge, sourceAct: null })),
            pageInfo: {
              hasNextPage: outPage.next !== null,
              endCursor:
                last === undefined ? null : endCursorOf(last.sourceDocumentId, last.refIndex),
            },
            totalCount: null,
          };
        }
        const inPage = unwrap(await getActLinksIn(graph, parent.actId, rels, page));
        const last = inPage.items[inPage.items.length - 1];
        return {
          // legal_v2: the citing act is the v2 act (identity + bridge), never the
          // legacy row the graph read joined; the graph read already required
          // it to be public in legal_v2.
          edges: inPage.items.map(({ edge, sourceAct, sourceActId }) => {
            const citing = sourceActId ?? sourceAct?.actId ?? null;
            return {
              ...edge,
              sourceAct: isV2(parent)
                ? citing === null
                  ? null
                  : // Read when the question selects it.
                    () => actLoader.load(citing)
                : sourceAct,
            };
          }),
          pageInfo: {
            hasNextPage: inPage.next !== null,
            endCursor:
              last === undefined
                ? null
                : endCursorOf(last.edge.sourceDocumentId, last.edge.refIndex),
          },
          totalCount: null,
        };
      },
      incomingAnchors: async (parent: LegalAct, args: { first?: number; after?: string }) => {
        if (parent.bridged === false) return null;
        const page = unwrap(
          await graph.incomingAnchors(parent.actId, {
            first: args.first ?? 50,
            // `!= null`: an explicit `after: null` variable is a normal
            // GraphQL first-page request, not a malformed cursor.
            ...(args.after != null && { after: args.after }),
          })
        );
        // Per-edge cursors re-encode the repo's keyset (edge_id asc, fhash
        // bound to the act) — sort/dir/scope must match graph-repo's
        // ANCHOR_SORT or a resumed cursor would be rejected.
        const fhash = filterHash(`anchors:${parent.actId}`);
        const edges = page.items.map((node) => ({
          node,
          cursor: buildNextCursor({
            sort: 'edge_id',
            dir: 'asc',
            fhash,
            lastKeys: [node.edgeId],
          }),
        }));
        // CURSOR: same contract as `links` (M40) — endCursor is the last edge's
        // REAL cursor on every page, never the repo's `next` (null on the last
        // page, which contradicted a non-empty edge list).
        const last = edges[edges.length - 1];
        return {
          edges,
          pageInfo: {
            hasNextPage: page.next !== null,
            endCursor: last === undefined ? null : last.cursor,
          },
          totalCount: page.totalCount,
        };
      },
      timeline: async (parent: LegalAct) =>
        parent.bridged === false && statedRepeal(parent) === null
          ? null
          : unwrap(await timelineOf(parent)).entries,
      timelineComplete: async (parent: LegalAct) =>
        parent.bridged === false && statedRepeal(parent) === null
          ? null
          : unwrap(await timelineOf(parent)).complete,
      resolveDocument: async (parent: LegalAct, args: { documentId: string }) => {
        if (acts.resolveDocumentForAct === undefined) return null;
        return unwrap(await acts.resolveDocumentForAct(parent.actId, args.documentId));
      },
    },

    LegalActConnection: {
      // The connection carries totalCount as a thunk (or null); resolving it
      // here rather than via the default field resolver keeps the laziness
      // explicit and engine-independent (graphql-jit vs graphql-js).
      totalCount: async (parent: { totalCount: null | (() => Promise<number | null>) }) =>
        typeof parent.totalCount === 'function' ? parent.totalCount() : parent.totalCount,
    },

    LegalRecentChangeConnection: {
      // Same lazy-thunk contract as LegalActConnection: the count query runs
      // only when the field is selected.
      totalCount: async (parent: { totalCount: null | (() => Promise<number | null>) }) =>
        typeof parent.totalCount === 'function' ? parent.totalCount() : parent.totalCount,
    },

    LegalIncomingAnchor: {
      sourceAct: async (parent: { sourceActId: string | null }) =>
        parent.sourceActId === null ? null : actLoader.load(parent.sourceActId),
    },

    LegalRecentChange: {
      // "act X amended by act Y": Y arrives as a whole act through the SAME
      // batched loader the anchor/edge surfaces use — one statement per page,
      // not one per row; a dangling id answers null.
      sourceAct: async (parent: { sourceActId: string | null }) =>
        parent.sourceActId === null ? null : actLoader.load(parent.sourceActId),
    },

    LegalDocument: {
      // null = never compiled. The artifact body is NOT served here — only the
      // availability card; the body travels over the cacheable REST route.
      // No public field needs the text hash (generationToken is derived from no text), so a
      // pair's whole text is never folded for this card.
      render: async (parent: LegalDocument) => renderStatusLoader.load(parent.documentId),
      // personal-data's ruling (owner, 2026-12-04): servedSubject decides; nothing is read for a
      // CLOSED act. The legacy source has neither read, so it is always null.
      subject: async (parent: LegalDocument, _args: unknown, request: unknown) => {
        if (acts.felulForActs === undefined || render.mastheadsForActs === undefined) return null;
        const { decision, mastheads } = await seoOf(
          parent.actId,
          await felulLoader.load(parent.actId),
          request
        );
        if (decision.indexing !== 'OPEN') return null;
        const masthead = mastheads.get(parent.documentId);
        return masthead === undefined ? null : servedSubject(decision.indexing, masthead);
      },
    },

    LegalRenderInfo: {
      // Never the source text hash: once the API masks CNPs it would confirm a guessed code.
      generationToken: (parent: LegalRenderInfo) => legalGenerationToken(parent),
      textSha256: (parent: LegalRenderInfo) => legalGenerationToken(parent),
    },

    LegalReferenceEdge: {
      targetAct: async (parent: { targetActId: string | null }) =>
        parent.targetActId === null ? null : actLoader.load(parent.targetActId),
      targetExternalAct: async (parent: { targetExternalActId: string | null }) =>
        parent.targetExternalActId === null
          ? null
          : unwrap(await getExternalAct(graph, parent.targetExternalActId)),
      // sourceAct is provided by the incoming-edge resolver above.
    },

    LegalSectionHit: {
      act: async (parent: { actId: string }) => actLoader.load(parent.actId),
    },
  };
};

// ── connection projection ──────────────────────────────────────────────────────

const toActConnection = (
  page: LegalActPage,
  filter: FilterInput,
  sort: LegalSortKey,
  dir: 'asc' | 'desc',
  countTotal?: () => Promise<number | null>
): {
  edges: { node: LegalAct; cursor: string }[];
  pageInfo: { hasNextPage: boolean; endCursor: string | null };
  totalCount: null | (() => Promise<number | null>);
} => {
  const fhash = fhashFor(legalActsSpec, filter);
  const edges = page.items.map((node, i) => ({
    node,
    cursor: buildNextCursor({
      sort,
      dir,
      fhash,
      lastKeys: page.sortKeys?.[i] ?? sortKeysOf(node, sort),
    }),
  }));
  return {
    edges,
    pageInfo: {
      hasNextPage: page.next !== null,
      endCursor: edges.length > 0 ? (edges[edges.length - 1]?.cursor ?? null) : null,
    },
    // A thunk, resolved by the explicit LegalActConnection.totalCount
    // resolver only when the field is selected — the count query never runs
    // for a list that did not ask for it.
    totalCount: countTotal ?? null,
  };
};

export { STATUS_FROM_GQL, RELATION_FROM_GQL };
