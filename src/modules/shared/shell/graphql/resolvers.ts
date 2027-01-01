/**
 * Shared Kernel — base GraphQL resolvers (foundation §6.2, §14.7).
 *
 * Thin resolvers: parse args → call the same core usecase the (future) REST
 * handlers call. `Entity` field resolvers read from the entity-360 payload
 * computed once per `entity(cui)` call. ApiError → GraphQLError with
 * `extensions.code`. The kernel scalars are merged in by the module index.
 */

import { GraphQLError, type GraphQLResolveInfo } from 'graphql';

import { scalarResolvers } from './scalars.js';
import { GRAPHQL_ERROR_CODE, type ApiError } from '../../core/errors.js';
import { publicServiceReason } from '../../core/service-status.js';
import {
  confirmServedFacts,
  makeEntityCore,
  resolveEntityPresence,
  type EntityCore,
  type Entity360Deps,
} from '../../core/usecases/entity-360.js';
import {
  confirmGlobalSearchServed,
  makeGlobalSearch,
  type GlobalSearchDeps,
  type GlobalSearchResult,
} from '../../core/usecases/global-search.js';
import { makeOrganizationLabels } from '../../core/usecases/organization-labels.js';
import { callerAddress } from '../middleware/caller-address.js';

import type {
  ContributorRegistry,
  FlowsRepo,
  IdentityRepo,
  OwningResultGuard,
  ResponsePath,
  ServedFactsCheck,
} from '../../core/ports.js';
import type {
  FlowSummary,
  OrgIdentifier,
  SearchHitCompany,
  ServiceStatus,
  SourcePresence,
  Territory,
} from '../../core/types.js';
import type { KernelCache } from '../middleware/cache.js';
import type { RateLimiter } from '../middleware/rate-limiter.js';
import type { ReadSearchRefreshOverdue } from '../repo/search-refresh-repo.js';
import type { Result } from 'neverthrow';

const toGraphqlError = (error: ApiError): GraphQLError =>
  new GraphQLError(error.message, {
    extensions: { code: GRAPHQL_ERROR_CODE[error.type], type: error.type },
  });

const unwrap = <T>(result: Result<T, ApiError>): T => {
  if (result.isErr()) throw toGraphqlError(result.error);
  return result.value;
};

/**
 * The GraphQL context key under which the transport provides the operation's
 * owning-result guard (one per request; see `OwningResultGuard`).
 */
export const OWNING_RESULT_GUARD: unique symbol = Symbol('owningResultGuard');

/** The operation's owning-result guard, when the transport provides one. */
export const owningResultGuardOf = (context: unknown): OwningResultGuard | null => {
  if (typeof context !== 'object' || context === null) return null;
  const guard = (context as { [OWNING_RESULT_GUARD]?: unknown })[OWNING_RESULT_GUARD];
  return typeof guard === 'object' && guard !== null && 'refuse' in guard && 'confirm' in guard
    ? (guard as OwningResultGuard)
    : null;
};

/** A resolver path as response keys (aliases as written, list indexes as numbers). */
export const responsePathOf = (path: GraphQLResolveInfo['path'] | undefined): ResponsePath => {
  const keys: (string | number)[] = [];
  for (let at = path; at !== undefined; at = at.prev) keys.unshift(at.key);
  return keys;
};

/**
 * Final decisions for facts a field served for the object that owns it (its
 * parent field, `info.path.prev`): registered with the operation's guard,
 * which runs them after every selected field settled. Without a transport
 * guard (a bare executor) they are taken here, before the field returns.
 */
export const guardServedFacts = async (
  context: unknown,
  info: GraphQLResolveInfo | undefined,
  checks: readonly ServedFactsCheck[]
): Promise<void> => {
  if (checks.length === 0) return;
  const guard = owningResultGuardOf(context);
  if (guard === null || info === undefined) {
    unwrap(await confirmServedFacts(checks));
    return;
  }
  const owner = responsePathOf(info.path.prev);
  for (const check of checks) guard.confirm(owner, check);
};

/** Dependencies the kernel resolvers need (a slice of the kernel). */
export interface KernelResolverDeps {
  readonly entity360Deps: Entity360Deps;
  readonly globalSearchDeps: GlobalSearchDeps;
  readonly identityRepo: IdentityRepo;
  readonly flowsRepo: FlowsRepo;
  readonly registry: ContributorRegistry;
  readonly health: () => Promise<unknown>;
  /** Kernel cache — the searchEntities resolver caches CANDIDATE answers only (T3). */
  readonly cache: KernelCache;
  /** Kernel rate limiter — the searchEntities resolver guards the palette (T3). */
  readonly rateLimiter: RateLimiter;
  /** Read only when an answer's `refreshOverdue` is selected. */
  readonly readSearchRefreshOverdue: ReadSearchRefreshOverdue;
}

interface EntityArgs {
  cui: string;
}
/**
 * Every optional argument is nullable in the SDL: a client may send an explicit
 * null (an ordinary nullable GraphQL variable), which means the same as leaving
 * the argument out.
 */
interface SearchArgs {
  q: string;
  docTypes?: string[] | null;
  county?: string | null;
  roles?: readonly string[] | null;
  isActive?: boolean | null;
  isUat?: boolean | null;
  entityTags?: readonly string[] | null;
  excludeEntityTags?: readonly string[] | null;
  limit?: number | null;
  offset?: number | null;
}

/**
 * The slice of the Mercurius GraphQL context the kernel resolvers read. Mercurius
 * exposes `{ app, reply }`; the request's headers name the caller (`callerAddress`).
 */
interface KernelGraphqlContext {
  reply?: { request?: { headers?: Readonly<Record<string, unknown>> } };
}

export const makeKernelResolvers = (deps: KernelResolverDeps): Record<string, unknown> => ({
  ...scalarResolvers,

  Query: {
    health: async () => deps.health(),

    organizationLabels: async (_root: unknown, args: { cuis: readonly string[] }) =>
      unwrap(await makeOrganizationLabels({ identityRepo: deps.identityRepo }, args.cuis)),

    entity: async (_root: unknown, args: EntityArgs): Promise<EntityCore | null> => {
      // Lazy: resolve the non-flow core only. flowsIn/flowsOut are field
      // resolvers that scan flows.money_flows ONLY when selected.
      const result = await makeEntityCore(deps.entity360Deps, args.cui);
      if (result.isErr()) {
        // Invalid CUI input → null entity rather than a hard error.
        if (result.error.type === 'InvalidInput') return null;
        throw toGraphqlError(result.error);
      }
      return result.value;
    },

    searchEntities: async (
      _root: unknown,
      args: SearchArgs,
      context: KernelGraphqlContext | undefined,
      info?: GraphQLResolveInfo
    ): Promise<GlobalSearchResult> => {
      // Rate-limit the palette per caller (it has no other guard). On exhaustion,
      // surface a structured GraphQLError the client can detect (extensions.code).
      const address = callerAddress(context?.reply?.request ?? {});
      const limit =
        address === undefined ? undefined : deps.rateLimiter.consume(`searchEntities:${address}`);
      if (limit?.allowed === false) {
        throw new GraphQLError('Rate limit exceeded for searchEntities.', {
          extensions: { code: 'RATE_LIMITED', retryAfterMs: limit.retryAfterMs },
        });
      }

      // An explicit null is an absent argument: it never reaches the usecase,
      // whose filters read a present value as one to apply.
      const searchInput = {
        q: args.q,
        ...(args.docTypes != null && { docTypes: args.docTypes }),
        ...(args.county != null && { county: args.county }),
        ...(args.roles != null && { roles: args.roles }),
        ...(args.isActive != null && { isActive: args.isActive }),
        ...(args.isUat != null && { isUat: args.isUat }),
        ...(args.entityTags != null && { entityTags: args.entityTags }),
        ...(args.excludeEntityTags != null && { excludeEntityTags: args.excludeEntityTags }),
        ...(args.limit != null && { limit: args.limit }),
        ...(args.offset != null && { offset: args.offset }),
      };
      // Only the engine's CANDIDATE answer is cached (short TTL), keyed by the
      // witnessed index generation + registry scope and a structured JSON
      // signature of the normalized query (never delimiter-joined). The final
      // answer is never cached: the company scope, parent access and company
      // values are read fresh for every request, cache hits included.
      const result = unwrap(
        await makeGlobalSearch(
          { ...deps.globalSearchDeps, candidateCache: deps.cache },
          searchInput
        )
      );
      // The company scope and the served identities' access are decided again
      // once the whole operation settled (empty answers included).
      const check = () => confirmGlobalSearchServed(deps.globalSearchDeps, result);
      const guard = owningResultGuardOf(context);
      if (guard === null || info === undefined) unwrap(await check());
      else guard.confirm(responsePathOf(info.path), check);
      return result;
    },
  },

  // The core vocabulary is lowercase; the SDL enums are uppercase.
  GlobalSearchResult: {
    companyContribution: (result: GlobalSearchResult): string =>
      result.companyContribution.toUpperCase(),
    // Cached as the candidates are; an unreadable answer is asked again.
    refreshOverdue: (): Promise<boolean | null> =>
      deps.cache.wrap(
        'search-refresh-overdue',
        deps.readSearchRefreshOverdue,
        (overdue) => overdue !== null
      ),
  },
  SearchHitCompany: {
    registryState: (company: SearchHitCompany): string => company.registryState.toUpperCase(),
  },

  ServiceStatus: {
    error: (status: ServiceStatus) => publicServiceReason(status) ?? null,
  },

  // Field-level resolvers — each computed lazily per-request, so a query pays
  // only for what it selects. flowsIn/flowsOut hit the 19GB flow graph;
  // territory + presence are their own joins/fan-out. `entity(cui){ pnrr }`
  // touches NONE of these.
  Entity: {
    identifiers: async (parent: { cui: string }): Promise<readonly OrgIdentifier[]> => {
      // Cross-source joins can provide only { cui }. Resolve through the same
      // identity/privacy guards as the root, never trust a supplied org_id.
      const core = unwrap(await makeEntityCore(deps.entity360Deps, parent.cui));
      if (core.organization === null) return [];
      return unwrap(await deps.identityRepo.getIdentifiers(core.organization.orgId));
    },
    flowsIn: async (parent: { cui: string }): Promise<FlowSummary> =>
      unwrap(await deps.flowsRepo.getFlowSummary(parent.cui, 'in')),
    flowsOut: async (parent: { cui: string }): Promise<FlowSummary> =>
      unwrap(await deps.flowsRepo.getFlowSummary(parent.cui, 'out')),
    territory: async (parent: { cui: string }): Promise<Territory | null> =>
      unwrap(await deps.identityRepo.territoryForCui(parent.cui)),
    presence: async (
      parent: { cui: string },
      _args: unknown,
      context: unknown,
      info?: GraphQLResolveInfo
    ): Promise<readonly SourcePresence[]> => {
      // A source's guard refusal throws here; `presence` is non-null, so it
      // withholds the owning Entity rather than reading as a missing badge.
      const fanOut = unwrap(await resolveEntityPresence(deps.registry, parent.cui));
      await guardServedFacts(context, info, fanOut.checks);
      return fanOut.presences;
    },
  },
});
