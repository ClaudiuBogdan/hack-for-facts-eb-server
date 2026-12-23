/**
 * Parliament module — public API (plan 04 §11). Assembles the repo, GraphQL slice,
 * MCP tools, and the cross-source contributor from a kernel Kysely instance + the
 * kernel-injected `LegalActByIdLoader` (the bill↔legal cross-link, §6.7).
 *
 * Surface = GraphQL + MCP, plus ONE REST route: the cacheable canonical
 * full-transcript read (`routesPlugin`, mounted under `/api/v1/parliament`). REST is
 * limited to that payload on purpose — it is the one parliament response that is
 * large, effectively immutable, and fetched by things that want HTTP cache semantics
 * (ETag / If-None-Match) rather than a POSTed GraphQL query. Every other read stays
 * GraphQL + MCP. Importing this barrel pulls in `shell/db/schema.ts`, whose
 * `declare module` augments `ProdDatabase` with the `parliament.*` tables.
 *
 * The act loader is OPTIONAL: parliament must boot (graceful-degrade) even when the
 * legal module is disabled — `ParliamentBillActLink.legalAct` then resolves null.
 */

import './shell/db/schema.js';

import {
  PARLIAMENT_TEXTS,
  withTextMasked,
  type ContributorRegistry,
  type GraphqlSlice,
  type KernelMcpTool,
  type LegalActByIdLoader,
  type MeiliClient,
  type ProdDatabase,
  type SourceContributor,
} from '@/modules/shared/index.js';

import { makeParliamentContributor } from './shell/contributor.js';
import { makeParliamentResolvers } from './shell/graphql/resolvers.js';
import { parliamentTypeDefs } from './shell/graphql/typedefs.js';
import { makeParliamentMcpTools } from './shell/mcp/tools.js';
import { makeParliamentRepo } from './shell/repo/parliament-repo.js';
import { makeParliamentRoutes } from './shell/rest/routes.js';
import { makeSpeechSearch, type SpeechSearchConfig } from './shell/search/speech-search.js';
import {
  makeSpeechDayCounts,
  type SpeechDayCountFailure,
  type SpeechDayCounts,
} from './shell/speech-day-counts.js';

import type { ParliamentRepo } from './core/ports.js';
import type { FastifyPluginAsync } from 'fastify';
import type { Kysely } from 'kysely';

export interface ParliamentModuleDeps {
  readonly db: Kysely<ProdDatabase>;
  readonly registry: ContributorRegistry;
  /** Kernel cross-link loader (registered by the legal module). Undefined → legalAct resolves null. */
  readonly legalActLoader: LegalActByIdLoader | undefined;
  /** Kernel Meili client for name resolution (null → pg fallback only). */
  readonly meili: MeiliClient | null;
  /** True when an aux search engine is up (relaxes the votes q-only bound). */
  readonly searchEngineUp?: boolean;
  readonly search?: SpeechSearchConfig;
  /** API-key guard for the data-quality surface (§2.6). Default deny. */
  readonly isApiKeyAuthorized?: (context: unknown) => boolean;
  readonly clientBaseUrl?: string;
  /**
   * Cache TTL for the REST full-transcript route. A canonical transcript changes only
   * when its stored capture is re-parsed, so the default (1h) is conservative and the
   * ETag keeps revalidation cheap after it expires.
   */
  readonly transcriptCacheTtlSeconds?: number;
  /** Keep the speech counts in this process; told once when counts begin to fail. Off without it. */
  readonly onSpeechDayCountFailure?: (failure: SpeechDayCountFailure) => void;
}

export interface ParliamentModule {
  /** The kept speech counts; the app starts and closes them. */
  readonly speechDayCounts?: SpeechDayCounts;
  readonly repo: ParliamentRepo;
  readonly graphqlSlice: GraphqlSlice;
  readonly graphqlResolvers: Record<string, unknown>;
  readonly mcpTools: readonly KernelMcpTool[];
  readonly contributor: SourceContributor;
  /**
   * The canonical full-transcript REST route. Mount under `/api/v1/parliament`
   * (`app.register(parliament.routesPlugin, { prefix: '/api/v1/parliament' })`).
   */
  readonly routesPlugin: FastifyPluginAsync;
}

export const makeParliamentModule = (deps: ParliamentModuleDeps): ParliamentModule => {
  const repo = makeParliamentRepo(deps.db);
  const contributor = makeParliamentContributor(repo);
  const clientBaseUrl = deps.clientBaseUrl ?? 'https://transparenta.eu';
  const stenogramDeps = {
    repo,
    meili: deps.meili,
    ...(deps.search !== undefined && { speechSearch: makeSpeechSearch(deps.search) }),
  };

  const speechDayCounts =
    deps.onSpeechDayCountFailure === undefined
      ? undefined
      : makeSpeechDayCounts({
          count: () => repo.speechDayCounts(),
          onFailure: deps.onSpeechDayCountFailure,
        });

  return {
    repo,
    ...(speechDayCounts !== undefined && { speechDayCounts }),
    graphqlSlice: { source: 'parliament', typeDefs: parliamentTypeDefs },
    graphqlResolvers: makeParliamentResolvers({
      ...stenogramDeps,
      ...(speechDayCounts !== undefined && { speechDayCounts }),
      legalActLoader: deps.legalActLoader,
      searchEngineUp: deps.searchEngineUp ?? false,
      // Default deny: the data-quality surface is closed unless the app wires a guard.
      isApiKeyAuthorized: deps.isApiKeyAuthorized ?? ((): boolean => false),
    }),
    mcpTools: makeParliamentMcpTools({ ...stenogramDeps, clientBaseUrl }).map((tool) =>
      withTextMasked(tool, PARLIAMENT_TEXTS)
    ),
    contributor,
    routesPlugin: makeParliamentRoutes({
      ...stenogramDeps,
      ...(deps.transcriptCacheTtlSeconds !== undefined && {
        transcriptCacheTtlSeconds: deps.transcriptCacheTtlSeconds,
      }),
    }),
  };
};

export type {
  ParliamentRepo,
  ParliamentStenogramRepo,
  ParliamentSpeechSearchPort,
} from './core/ports.js';
export * from './core/types.js';
export type { SpeechDayCountFailure } from './shell/speech-day-counts.js';
export { makeParliamentContributor } from './shell/contributor.js';
export { makeParliamentRepo } from './shell/repo/parliament-repo.js';
export { makeParliamentStenogramRepo } from './shell/repo/stenogram-repo.js';
export { speechSearchFilterSpec } from './core/speech-search-query.js';
export { makeParliamentRoutes, type MakeParliamentRoutesDeps } from './shell/rest/routes.js';
export {
  PARLIAMENT_FILTER_SPECS,
  billsFilterSpec,
  controlItemsFilterSpec,
  memberSpeechesFhash,
  memberSpeechesFilterSpec,
  memberVotesFhash,
  memberVotesFilterSpec,
  membersFilterSpec,
  parliamentSpeechesFhash,
  parliamentSpeechesFilterSpec,
  stenogramSessionsFhash,
  stenogramSessionsFilterSpec,
  votesFilterSpec,
} from './shell/filters/specs.js';
