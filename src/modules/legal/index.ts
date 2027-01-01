/**
 * Legal module — public API (plan §11). **ONE module, two authoring areas**
 * (`acts/` owned by 05, `mo/` owned by 06) — resolves the foundation §10 "a source
 * module never imports another source module" tension: portal + MO co-own
 * `src/modules/legal/`, so there is no INTER-module import; both areas share
 * `core/` via ordinary intra-module imports and are composed by THIS factory.
 *
 * `makeLegalModule(deps)` is the SINGLE factory. From `build-redesign-app.ts`'s
 * view there is exactly one `legal` module to register. It returns the GraphQL
 * slice (acts typedefs; 06 stitches its `extend type LegalAct` + Mo* typedefs in
 * here before contribution), MCP tools, the v1 contributor set (NONE from acts;
 * 06's MO area adds the issuer-keyed `monitorul-oficial` contributor), the repos
 * (so 06 builds MO repos on `repos.base`), and the `LegalActByIdLoader`
 * (registered by the app via `kernel.registerLegalActLoader`).
 *
 * Importing this barrel pulls in `shell/db/schema.ts`, whose `declare module`
 * augments `ProdDatabase` with the acts/sections `legal.*` tables.
 */

import './shell/db/schema.js';

import {
  ACT_TEXTS,
  appResource,
  createCache,
  type CapabilityResolver,
  type ContributorRegistry,
  type GraphqlSlice,
  type IdentityRepo,
  type KernelCache,
  type KernelMcpResource,
  type KernelMcpTool,
  type LegalActByIdLoader,
  type MeiliClient,
  type OpenSearchClient,
  type ProdDatabase,
  type SourceContributor,
  type SyntheticClient,
  withTextMasked,
} from '@/modules/shared/index.js';

import {
  ANALYTICS_SLOTS,
  makeLegalAnalyticsGate,
  type LegalAnalyticsDeps,
} from './core/analytics/usecases.js';
import {
  effectiveSemantic,
  type LegalSearchDeps,
  type ResolveLegalFiltersDeps,
} from './core/usecases.js';
import { makePassageActs } from './core/v2/passage-acts.js';
import { makeMonitorulSurface } from './mo/index.js';
import {
  legalAnalyticsTypeDefs,
  makeLegalAnalyticsMcpTool,
  makeLegalAnalyticsResolvers,
} from './shell/analytics-surfaces.js';
import { probeLegalHnsw } from './shell/capability.js';
import { makeLegalResolvers } from './shell/graphql/resolvers.js';
import { legalTypeDefs } from './shell/graphql/typedefs.js';
import { makeLegalActLoader } from './shell/loader/legal-act-loader.js';
import { makeLegalMcpTools } from './shell/mcp/tools.js';
import {
  legalReferencesWidgetHtml,
  legalReferencesWidgetUri,
} from './shell/mcp/widgets/legal-references.gen.js';
import { makeLegalActsRepo } from './shell/repo/acts-repo.js';
import { makeLegalAnalyticsRepo } from './shell/repo/analytics-repo.js';
import { makeLegalGraphRepo } from './shell/repo/graph-repo.js';
import {
  makeLegalSearchEngine,
  type LegalEngineConfig,
} from './shell/repo/opensearch-legal-repo.js';
import { makeLegalOutlineRepo } from './shell/repo/outline-repo.js';
import { makeLegalRenderRepo } from './shell/repo/render-repo.js';
import { makeLegalRetrievalRepo } from './shell/repo/retrieval-repo.js';
import { makeLegalActsRepoV2 } from './shell/repo/v2/acts-repo-v2.js';
import { makeV2ArticleReader } from './shell/repo/v2/article-v2.js';
import { makeV2BridgeGate } from './shell/repo/v2/held-status.js';
import { makeV2OutlineReader } from './shell/repo/v2/outline-v2.js';
import { makeLegalRenderRepoV2, makeLegalRenderSourceV2 } from './shell/repo/v2/render-v2.js';
import { makeLegalV2SearchEngine } from './shell/repo/v2/search-engine-v2.js';
import { makeLegalV2HitVerifier } from './shell/repo/v2/search-verify-v2.js';
import { makeLegalVocabRepo } from './shell/repo/vocab-repo.js';
import { makeLegalAnalyticsRoutes } from './shell/rest/analytics-routes.js';
import { makeLegalRoutes } from './shell/rest/routes.js';

import type {
  LegalActsRepo,
  LegalGraphRepo,
  LegalOutlineRepo,
  LegalRenderRepo,
  LegalRetrievalRepo,
} from './core/ports.js';
import type { LegalRepoBase } from './core/repo-base.js';
import type { LegalBridgeGate } from './shell/repo/v2/gate.js';
import type { Kysely } from 'kysely';

/** Minimal logger surface (Fastify's logger satisfies it). */
export interface LegalModuleLogger {
  warn?: (obj: Record<string, unknown>, msg: string) => void;
  info?: (obj: Record<string, unknown>, msg: string) => void;
}

export interface LegalModuleDeps {
  readonly db: Kysely<ProdDatabase>;
  readonly meiliClient: MeiliClient;
  readonly openSearchClient: OpenSearchClient;
  readonly synthetic: SyntheticClient;
  readonly capabilities: CapabilityResolver;
  readonly cache: KernelCache;
  /** The kernel contributor registry (06's MO contributor registers here). */
  readonly registry: ContributorRegistry;
  /** Kernel identity hub — the `mo/` area uses it for issuer-slug→org matching (06). */
  readonly identity: IdentityRepo;
  /** The discovered/overridden embedding model id (nomic; `search_query:` prefix). */
  readonly embeddingModel: string;
  readonly clientBaseUrl?: string;
  /**
   * The OpenSearch search engine. Absent = this deployment has no legal index
   * and `legalSearch` answers from Postgres, saying so through its `engine`
   * field. Never enabled implicitly: the caller has to name the aliases.
   */
  readonly searchEngine?: LegalEngineConfig;
  readonly logger?: LegalModuleLogger;
  /**
   * Which schema serves acts, versions and text (LEGAL_SOURCE). 'legacy'
   * (default) is the `legal` schema; 'v2' reads identity, forms and text from
   * `legal_v2` and bridges status, links, timeline, summary and the changes
   * feed from `legal` by act_id. On 'v2', `searchEngine.actsIndex` /
   * `sectionsIndex` name the legal-v2 TEST acts / units indexes.
   */
  readonly source?: LegalSource;
}

export type LegalSource = 'legacy' | 'v2';

/** The acts-area repo set 06 reuses (`base` is the skeleton join target). */
export interface LegalRepos {
  readonly base: LegalRepoBase;
  readonly acts: LegalActsRepo;
  readonly graph: LegalGraphRepo;
  readonly outline: LegalOutlineRepo;
  readonly render: LegalRenderRepo;
  readonly retrieval: LegalRetrievalRepo;
}

export interface LegalModule {
  readonly graphqlSlice: GraphqlSlice;
  readonly graphqlResolvers: Record<string, unknown>;
  readonly mcpTools: readonly KernelMcpTool[];
  readonly mcpResources: readonly KernelMcpResource[];
  /**
   * The module's contributor set. v1: empty from the acts area (no per-CUI legal
   * slice — §4). 06's MO area pushes one `source:'monitorul-oficial'` contributor
   * here (composed inside this factory once `mo/` lands).
   */
  readonly contributors: readonly SourceContributor[];
  readonly repos: LegalRepos;
  /** Registered by the app via `kernel.registerLegalActLoader(...)`. */
  readonly legalActLoader: LegalActByIdLoader;
  /** Effective semantic readiness (kernel slot AND live HNSW), exposed for tests/health. */
  readonly semanticReady: boolean;
  /** The cacheable TLDF render routes; mounted at `/api/v1/legal` by the app. */
  readonly routesPlugin: ReturnType<typeof makeLegalRoutes>;
}

/**
 * Construct the legal module. Async because it probes the live HNSW indexes once
 * at boot to compute the effective semantic gate (kernel slot AND index present).
 */
export const makeLegalModule = async (deps: LegalModuleDeps): Promise<LegalModule> => {
  const clientBaseUrl = deps.clientBaseUrl ?? 'https://transparenta.eu';

  // 1. acts-area repos (LegalActsRepo extends LegalRepoBase) + graph/outline/retrieval.
  //    On the v2 source the acts/outline/render repos read legal_v2; the graph
  //    (links, anchors, timeline) and retrieval stay on `legal` — the bridge.
  const v2 = deps.source === 'v2';
  // The bridge reads the old corpus through the legal_v2 privacy gate.
  const gate = v2 ? makeV2BridgeGate(deps.db) : undefined;
  const legacyActs = makeLegalActsRepo(deps.db, gate);
  const acts = v2
    ? makeLegalActsRepoV2({
        db: deps.db,
        legacy: legacyActs,
        ...(gate !== undefined && { gate }),
      })
    : legacyActs;
  const graph = makeLegalGraphRepo(deps.db, gate);
  // One outline reader on v2: search names a provision by the path the outline gives it.
  const v2Outline = v2 ? makeV2OutlineReader(deps.db) : undefined;
  const outline = v2Outline?.repo ?? makeLegalOutlineRepo(deps.db);
  const render = v2 ? makeLegalRenderRepoV2(deps.db) : makeLegalRenderRepo(deps.db);
  const renderSource = v2 ? makeLegalRenderSourceV2(deps.db) : undefined;
  const retrieval = makeLegalRetrievalRepo(deps.db);
  const vocab = makeLegalVocabRepo(deps.db, gate);
  const repos: LegalRepos = { base: acts, acts, graph, outline, render, retrieval };

  // 2. effective semantic gate: kernel slot AND live HNSW indexes (never mutates
  //    the kernel slot — a local AND that degrades to lexical when the index is gone).
  const hnswReady = await probeLegalHnsw(deps.db);
  const semanticReady = effectiveSemantic({ capabilities: deps.capabilities, hnswReady });

  // 3. the cross-module act loader (parliament/judicial consume it).
  const legalActLoader = makeLegalActLoader({
    acts,
    ...(deps.logger !== undefined && { logger: deps.logger }),
  });

  // 4. usecase dep bundles (shared by GraphQL + MCP — tri-surface equivalence).
  // On v2 the configured indexes are the legal-v2 TEST indexes: they are read
  // only by the v2 engine (both must be named), never by the legacy one.
  const engine =
    deps.searchEngine === undefined || v2 ? undefined : makeLegalSearchEngine(deps.searchEngine);
  const se = deps.searchEngine;
  const v2Engine =
    v2 && se?.actsIndex !== undefined && se.sectionsIndex !== undefined
      ? makeLegalV2SearchEngine({ ...se, actsIndex: se.actsIndex, unitsIndex: se.sectionsIndex })
      : undefined;
  if (v2 && se !== undefined && v2Engine === undefined) {
    deps.logger?.warn?.(
      { actsIndex: se.actsIndex ?? null, unitsIndex: se.sectionsIndex ?? null },
      '[legal] LEGAL_SOURCE=v2 needs both the acts and the units index; v2 word search is off'
    );
  }
  const v2PassageActs = v2 ? makePassageActs(acts, render) : undefined;
  const searchDeps: LegalSearchDeps = {
    retrieval,
    acts,
    ...(engine !== undefined && { engine }),
    ...(v2Engine !== undefined &&
      v2PassageActs !== undefined && {
        v2Search: {
          engine: v2Engine,
          verifier: makeLegalV2HitVerifier(deps.db, v2Outline?.provisionPaths),
          passageActs: v2PassageActs,
        },
      }),
    ...(v2 && { v2Mode: true }),
    synthetic: deps.synthetic,
    capabilities: deps.capabilities,
    embeddingModel: deps.embeddingModel,
    semanticReady,
    clientBaseUrl,
  };
  const resolveDeps: ResolveLegalFiltersDeps = { base: acts, acts, vocab };

  // 5. GraphQL slice + MCP tools (acts area).
  const actsResolvers = makeLegalResolvers({
    acts,
    graph,
    outline,
    render,
    searchDeps,
    resolveDeps,
  });
  const actsMcpTools = makeLegalMcpTools({
    ...(gate !== undefined && { article: makeV2ArticleReader(deps.db, gate) }),
    ...(v2Outline !== undefined && { articleLocations: v2Outline.articleLocations }),
    acts,
    graph,
    outline,
    searchDeps,
    resolveDeps,
    clientBaseUrl,
    ...(v2 && { v2: true }),
  });

  // 6. mo/ area (06) — STITCHED INTO the single legal slice (foundation §9). MO adds
  //    Mo* types + `extend type LegalAct`/`Entity`/`Query` to the typeDefs, its
  //    resolvers (deep-merged so the LegalAct/Query maps gain fields, never clobber),
  //    its MCP tools, and the ONE issuer-keyed contributor. From build-app's view
  //    there is still exactly ONE `legal` module to register.
  const mo = makeMonitorulSurface({
    db: deps.db,
    ...(gate !== undefined && { gate }),
    base: acts,
    identity: deps.identity,
    registry: deps.registry,
    cache: deps.cache,
    clientBaseUrl,
  });

  // 7. Legislation analytics (design §11): the published insights layer of
  //    legal_v2_analytics, on all three surfaces over one usecase. Independent of
  //    LEGAL_SOURCE: the layer is read the same way on both sources; the acts it
  //    names must have a public legal_v2 identity, tested in SQL in the view's own
  //    transaction; the old corpus's title is optional decoration.
  //    A database without the layer answers 503.
  const analytics = makeLegalAnalyticsDeps(deps.db, gate);

  const graphqlResolvers = deepMergeResolvers(
    deepMergeResolvers(actsResolvers, mo.resolvers),
    makeLegalAnalyticsResolvers(analytics)
  );
  const mcpTools = [
    ...actsMcpTools,
    ...mo.mcpTools,
    makeLegalAnalyticsMcpTool(analytics, clientBaseUrl),
  ].map((tool) => withTextMasked(tool, ACT_TEXTS));
  const renderRoutes = makeLegalRoutes({
    render,
    ...(renderSource !== undefined && { source: renderSource }),
  });
  const analyticsRoutes = makeLegalAnalyticsRoutes(analytics);

  return {
    graphqlSlice: {
      source: 'legal',
      typeDefs: `${legalTypeDefs}\n\n${mo.typeDefs}\n\n${legalAnalyticsTypeDefs}`,
    },
    graphqlResolvers,
    mcpTools,
    mcpResources: [
      appResource(clientBaseUrl, {
        name: 'legal-references-widget',
        title: 'Trimiteri între acte — Transparenta.eu',
        description:
          'Groups references on the current page by act and preserves unresolved sources and direction.',
        uri: legalReferencesWidgetUri,
        text: legalReferencesWidgetHtml,
      }),
    ],
    contributors: [mo.contributor], // 06's MO area: source:'monitorul-oficial'.
    repos,
    legalActLoader,
    semanticReady,
    routesPlugin: async (app) => {
      await app.register(renderRoutes);
      await app.register(analyticsRoutes, { prefix: '/analytics' });
    },
  };
};

/** Answers stay true for their layer; the TTL bounds memory, the head TTL how soon a new layer is seen. */
const ANALYTICS_HEAD_TTL_MS = 60_000;
const ANALYTICS_ANSWER_TTL_MS = 6 * 60 * 60_000;
const ANALYTICS_ANSWER_ENTRIES = 2_000;

/** The analytics usecase's deps as the module wires them (exported for the real-DDL proof). */
export const makeLegalAnalyticsDeps = (
  db: Kysely<ProdDatabase>,
  gate?: LegalBridgeGate
): LegalAnalyticsDeps => ({
  repo: makeLegalAnalyticsRepo({ db, ...(gate !== undefined && { gate }) }),
  gate: makeLegalAnalyticsGate(ANALYTICS_SLOTS),
  inflight: new Map(),
  heads: createCache({ ttlMs: ANALYTICS_HEAD_TTL_MS, maxEntries: 4 }),
  answers: createCache({ ttlMs: ANALYTICS_ANSWER_TTL_MS, maxEntries: ANALYTICS_ANSWER_ENTRIES }),
});

/**
 * Deep-merge two resolver maps: nested resolver objects (e.g. `Query`, `LegalAct`,
 * `Entity`) merge field-by-field; new `Mo*` type maps are added. MO adds DISTINCT
 * fields (`Query.moX`, `LegalAct.gazetteX`, `Entity.monitorul`), so nothing in the
 * acts area is clobbered. A LEAF collision (the override would overwrite an existing
 * acts-area resolver fn or enum entry) THROWS at build time rather than silently
 * winning (Codex #6) — the only intended overwrites are nested-object merges.
 */
const deepMergeResolvers = (
  base: Record<string, unknown>,
  override: Record<string, unknown>,
  path = ''
): Record<string, unknown> => {
  const out: Record<string, unknown> = { ...base };
  for (const [key, value] of Object.entries(override)) {
    const existing = out[key];
    const here = path === '' ? key : `${path}.${key}`;
    const bothObjects =
      typeof existing === 'object' &&
      existing !== null &&
      !Array.isArray(existing) &&
      typeof value === 'object' &&
      value !== null &&
      !Array.isArray(value);
    if (bothObjects) {
      out[key] = deepMergeResolvers(
        existing as Record<string, unknown>,
        value as Record<string, unknown>,
        here
      );
    } else if (existing !== undefined) {
      throw new Error(
        `legal resolver merge conflict: '${here}' is defined by both the acts and mo areas`
      );
    } else {
      out[key] = value;
    }
  }
  return out;
};

export type {
  LegalActsRepo,
  LegalGraphRepo,
  LegalOutlineRepo,
  LegalRenderRepo,
  LegalRetrievalRepo,
} from './core/ports.js';
export { makeLegalRoutes, type MakeLegalRoutesDeps } from './shell/rest/routes.js';
export type { LegalRepoBase, LegalActRef } from './core/repo-base.js';
export * from './core/types.js';
export { legalActsSpec, LEGAL_FILTER_SPECS } from './shell/filters/legal-acts.spec.js';
export { makeLegalActLoader } from './shell/loader/legal-act-loader.js';
export { probeLegalHnsw } from './shell/capability.js';
