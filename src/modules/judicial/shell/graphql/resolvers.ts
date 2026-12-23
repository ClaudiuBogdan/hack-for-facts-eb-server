/**
 * Judicial module — GraphQL resolvers (plan 08 §3.3). Thin: parse args → call the
 * SAME usecase MCP calls. `ApiError` → `GraphQLError`. Cursor pages → Relay
 * connections: the case list and the reverse-citation list pass the REPO-built
 * `{ node, cursor }` items through as edges unchanged (the repo holds the exact
 * sort tuple; nothing here rebuilds a cursor from display fields). The
 * `JudicialLegalRef.targetAct` field resolves through the kernel
 * `legalActLoader()` (the legal module 05 registers it; tolerates dangling → null).
 *
 * PRIVACY: no resolver reads a name column. The usecase intentionally withholds
 * `JudicialPartyView.name`; the resolver just passes the view through.
 *
 * A3: explicit null at an optional argument means absent; the flat company
 * narrowing arguments go through the ONE company normalizer; discovery and
 * aggregate dimensions are passed through as received and validated by the
 * usecase (typed INVALID_INPUT before any repo access).
 */

import { GraphQLError } from 'graphql';

import { withLoggedReason } from '@/infra/graphql/security.js';
import {
  GRAPHQL_ERROR_CODE,
  buildNextCursor,
  normalizeCui,
  type ApiError,
  type CursorPage,
  type FilterInput,
  type LegalActByIdLoader,
} from '@/modules/shared/index.js';

import {
  getCaseDetail,
  getCaseLegalRefs,
  getCaseLineage,
  getCompanyLitigation,
  getCourtCaseload,
  getCourtTree,
  getDecision,
  getDecisionBySource,
  listCases,
  listCasesCitingAct,
  listCompanyLitigationCases,
  listCourts,
  listDecisionIssuingBodies,
  listDecisionSubjectLinks,
  listDecisions,
  resolveDecisionFilters,
  resolveJudicialFilters,
  type JudicialRepos,
} from '../../core/usecases.js';
import {
  companyCasesFhash,
  normalizeCompanyLitigationFilter,
  type CompanyLitigationArgs,
} from '../repo/company-link-repo.js';

import type { CompanyLitigationFilter } from '../../core/ports.js';
import type { JudicialCaseLink, JudicialCursorItem } from '../../core/types.js';
import type { Result } from 'neverthrow';

export interface JudicialResolverDeps {
  readonly repos: JudicialRepos;
  /** Lazily fetched — the legal module registers the loader at boot; may be undefined. */
  readonly legalActLoader: () => LegalActByIdLoader | undefined;
}

const toGraphqlError = (error: ApiError): GraphQLError =>
  withLoggedReason(
    new GraphQLError(error.message, {
      extensions: { code: GRAPHQL_ERROR_CODE[error.type], type: error.type },
    }),
    error.type === 'ServiceUnavailable' ? error.reason : undefined
  );

const unwrap = <T>(result: Result<T, ApiError>): T => {
  if (result.isErr()) throw toGraphqlError(result.error);
  return result.value;
};

/** The optional JD-1 narrowing filter (null means absent), via the ONE normalizer. */
const litigationFilter = (args: CompanyLitigationArgs): CompanyLitigationFilter | undefined =>
  unwrap(normalizeCompanyLitigationFilter(args));

/** An optional GraphQL argument: explicit null is the same as omitted. */
const present = <T>(value: T | null | undefined): value is T =>
  value !== undefined && value !== null;

export const makeJudicialResolvers = (deps: JudicialResolverDeps): Record<string, unknown> => {
  const { repos } = deps;

  return {
    Query: {
      judicialCourts: async (_r: unknown, args: { filter?: FilterInput }) =>
        unwrap(await listCourts(repos, args.filter ?? {})),

      judicialCourt: async (_r: unknown, args: { institutionCode: string }) => {
        const tree = unwrap(await getCourtTree(repos, args.institutionCode));
        // Surface the court directly; `children` is a field resolver on JudicialCourt.
        return tree === null ? null : { ...tree.court, childrenPreloaded: tree.children };
      },

      judicialCase: async (
        _r: unknown,
        args: {
          caseId?: string | null;
          institutionCode?: string | null;
          caseNumber?: string | null;
        }
      ) =>
        unwrap(
          await getCaseDetail(repos, {
            ...(present(args.caseId) && { caseId: args.caseId }),
            ...(present(args.institutionCode) && { institutionCode: args.institutionCode }),
            ...(present(args.caseNumber) && { caseNumber: args.caseNumber }),
          })
        ),

      judicialCases: async (
        _r: unknown,
        args: { filter?: FilterInput; sort?: string; dir?: string; first?: number; after?: string }
      ) => {
        const sort = args.sort === 'openedAt' ? 'openedAt' : 'modifiedAt';
        const dir = args.dir === 'ASC' ? 'asc' : 'desc';
        const page = unwrap(
          await listCases(repos, {
            filter: args.filter ?? {},
            sort,
            dir,
            page: { first: args.first ?? 20, ...(args.after != null && { after: args.after }) },
          })
        );
        return toRepoEdgeConnection(page);
      },

      judicialCaseload: async (_r: unknown, args: { groupBy: unknown; filter?: FilterInput }) =>
        unwrap(await getCourtCaseload(repos, args.groupBy, args.filter ?? {})),

      judicialCompanyLitigation: async (
        _r: unknown,
        args: CompanyLitigationArgs & { cui: string }
      ) => unwrap(await getCompanyLitigation(repos, args.cui, litigationFilter(args))),

      judicialCompanyLitigationCases: async (
        _r: unknown,
        args: CompanyLitigationArgs & { cui: string; first?: number; after?: string }
      ) => {
        const filter = litigationFilter(args);
        const page = unwrap(
          await listCompanyLitigationCases(
            repos,
            args.cui,
            { first: args.first ?? 20, ...(args.after != null && { after: args.after }) },
            filter
          )
        );
        return toCaseLinkConnection(page, args.cui, filter);
      },

      judicialCasesCitingAct: async (
        _r: unknown,
        args: { targetActId: string; first?: number; after?: string }
      ) => {
        const page = unwrap(
          await listCasesCitingAct(repos, args.targetActId, {
            first: args.first ?? 20,
            ...(args.after != null && { after: args.after }),
          })
        );
        return toRepoEdgeConnection(page);
      },

      judicialResolve: async (_r: unknown, args: { dim: unknown; q: unknown; limit?: unknown }) =>
        unwrap(await resolveJudicialFilters(repos, args.dim, args.q, args.limit)),

      // ── API-04: thin adapters over the SAME usecases REST and MCP call ──────
      judicialCaseLegalReferences: async (_r: unknown, args: { caseId: unknown }) =>
        unwrap(await getCaseLegalRefs(repos, args.caseId as string)),

      judicialCaseLineage: async (_r: unknown, args: { caseId: unknown }) =>
        unwrap(await getCaseLineage(repos, args.caseId)),

      judicialIssuingBodies: async () => unwrap(await listDecisionIssuingBodies(repos)),

      judicialDecision: async (_r: unknown, args: { decisionId: unknown }) =>
        unwrap(await getDecision(repos, args.decisionId)),

      judicialDecisionBySource: async (
        _r: unknown,
        args: { sourceSystem: unknown; sourceRef: unknown }
      ) => unwrap(await getDecisionBySource(repos, args.sourceSystem, args.sourceRef)),

      // The ORIGINAL first/after go to the usecase (explicit null is absent); the
      // repo-built { node, cursor } items pass through as edges unchanged.
      judicialDecisions: async (
        _r: unknown,
        args: { filter: unknown; first?: unknown; after?: unknown }
      ) =>
        toRepoEdgeConnection(
          unwrap(
            await listDecisions(repos, {
              filter: args.filter,
              first: args.first,
              after: args.after,
            })
          )
        ),

      judicialDecisionSubjectLinks: async (
        _r: unknown,
        args: { filter: unknown; first?: unknown; after?: unknown }
      ) =>
        toRepoEdgeConnection(
          unwrap(
            await listDecisionSubjectLinks(repos, {
              filter: args.filter,
              first: args.first,
              after: args.after,
            })
          )
        ),

      judicialDecisionResolve: async (
        _r: unknown,
        args: { dim: unknown; q: unknown; limit?: unknown }
      ) => unwrap(await resolveDecisionFilters(repos, args.dim, args.q, args.limit)),
    },

    JudicialCourt: {
      // children: eagerly attached by judicialCourt; otherwise fetch on demand.
      children: async (parent: { institutionCode: string; childrenPreloaded?: unknown }) => {
        if (parent.childrenPreloaded !== undefined) return parent.childrenPreloaded;
        return unwrap(await repos.courts.listChildren(parent.institutionCode));
      },
    },

    JudicialLegalRef: {
      // Resolve targetAct via the kernel cross-module loader (tolerates dangling → null).
      targetAct: async (parent: { targetActId: string | null }) => {
        if (parent.targetActId === null) return null;
        const loader = deps.legalActLoader();
        if (loader === undefined) return null;
        // The SDL returns a full LegalAct: hydrate the act itself, not the
        // minimal reference (whose missing displayCitation nulled the field).
        if (loader.loadAct !== undefined) return loader.loadAct(parent.targetActId);
        return loader.load(parent.targetActId);
      },
    },
  };
};

// ── connection projections ──────────────────────────────────────────────────────

/**
 * A connection over repo-built edges (case list, reverse citations). `endCursor`
 * is the last edge's cursor on EVERY nonempty page (final pages included) and
 * null on an empty page; `hasNextPage` mirrors the repo's `next`, which, when
 * present, is that same last-edge cursor.
 */
const toRepoEdgeConnection = <T>(page: CursorPage<JudicialCursorItem<T>>) => ({
  edges: page.items,
  pageInfo: {
    hasNextPage: page.next !== null,
    endCursor: page.items[page.items.length - 1]?.cursor ?? null,
  },
  totalCount: null,
});

const toCaseLinkConnection = (
  page: CursorPage<JudicialCaseLink>,
  cui: string,
  filter: CompanyLitigationFilter | undefined
) => {
  // Match the repo's normalized-CUI + filter-bound fhash exactly so the per-edge
  // cursors round-trip through the repo's decodeCursor.
  const normalized = normalizeCui(cui) ?? cui;
  const fhash = companyCasesFhash(normalized, filter);
  const edges = page.items.map((node) => ({
    node,
    cursor: buildNextCursor({ sort: 'caseId', dir: 'desc', fhash, lastKeys: [node.caseId] }),
  }));
  return {
    edges,
    pageInfo: {
      hasNextPage: page.next !== null,
      endCursor: edges.length > 0 ? (edges[edges.length - 1]?.cursor ?? null) : null,
    },
    totalCount: null,
  };
};
