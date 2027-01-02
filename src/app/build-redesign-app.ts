/**
 * Bootable redesign server (foundation §2, §10) — NO legacy modules.
 *
 * Wires ONLY the shared kernel:
 *  - GraphQL at `/api/v1/graphql` (kernel base Query + module slices, stitched).
 *  - MCP at `/api/v1/mcp` (stateless streamable-HTTP transport).
 *  - `GET /api/v1/health` (liveness; degrades on aux down, never hard-fails).
 *  - `GET /api/v1/ready` (readiness; gates traffic on critical dependencies).
 *
 * Surface = GraphQL + MCP only (REST deferred per the kernel brief). Source
 * modules are registered through `deps.graphqlSlices` / `deps.mcpTools` /
 * `deps.registerContributors` once they exist; the kernel boots standalone today.
 */

import { readFileSync } from 'node:fs';

import compressPlugin from '@fastify/compress';
import corsPlugin from '@fastify/cors';
import { makeExecutableSchema } from '@graphql-tools/schema';
import { Type } from '@sinclair/typebox';
import fastifyLib, { type FastifyInstance, type FastifyReply } from 'fastify';
import mercuriusPlugin from 'mercurius';

import { registerAccessLog, type AccessLogMode } from './access-log.js';
import { registerAuthSessionRoute } from './auth-session-route.js';
import {
  registerChronosDevNotificationDelivery,
  type ChronosDevEmailConfig,
} from './chronos-dev-notification-delivery.js';
import { registerCnpMask } from './cnp-mask.js';
import {
  registerOwningResultFinalizer,
  withOwningResultGuard,
} from './companies-graphql-access.js';
import { registerFunkyReadRoutes } from './funky-read-routes.js';
import { registerInsDatasetRequestRoutes } from './ins-dataset-request-routes.js';
import { makeInsGraphqlLifecycle } from './ins-graphql-session.js';
import { mcpHttpOptions } from './mcp-http.js';
import { connectionCheck, registerMcpMetadata, type McpOAuth } from './mcp-oauth.js';
import { startMcpShadow } from './mcp-shadow.js';
import { makeMonthlyNewsletterReader } from './monthly-newsletter.js';
import { registerNativeMapRoutes } from './native-map-routes.js';
import {
  guardSchemaPaging,
  makePagingRegistry,
  mcpGateFor,
  markPagingDenied,
  pagingIdentityOf,
  pagingRegistryOf,
  type PagingRegistry,
  recordPagingDecision,
  registerPagingIdentity,
  registerPagingRoutes,
  withPagingDenialFormatter,
} from './paging-guard.js';
import { PAGED_SURFACES } from './paging-registry.js';
import { publicHealthReport, publicPoolStatus } from './public-health.js';
import { registerUsageSignals, usageSignalFrameworkErrors } from './usage-signals.js';
import { registerUserStoreRoutes } from './user-store-routes.js';
import { isTrustedHttpsOrigin } from '../common/utils/trusted-https-origin.js';
import { fastifyTrustProxy, type TrustProxySetting } from '../infra/config/trust-proxy.js';
import {
  makeEurostatQueuePool,
  type EurostatQueueConfig,
} from '../infra/database/eurostat-queue-client.js';
import { makePoolCheck } from '../infra/database/readiness.js';
import {
  makeGraphQLErrorFormatter,
  makeGraphQLValidationRules,
} from '../infra/graphql/security.js';
import { makeQueueRedisHealth, type QueueRedisHealthConfig } from '../infra/queue/redis-health.js';
import {
  makeGraphQLContext,
  registerSessionCookieCache,
  type AuthProvider,
  type ClerkCookieScope,
} from '../modules/auth/index.js';
import {
  makeBudgetModule,
  makeBudgetRepo,
  makeBudgetMapRepo,
  makeNativeBudgetFactors,
  makeNativeExchangeRates,
  makeNativeMapPopulation,
  type BudgetMapPopulationSource,
  makeFactorSetSource,
  LEGACY_FACTOR_SET_ID,
  LEGACY_FACTOR_SET_DIGEST,
} from '../modules/budget/index.js';
import { makeClerkCampaignAdminPermissionAuthorizer } from '../modules/campaign-admin/index.js';
import { makeClerkUserDeletionRoutes } from '../modules/clerk-webhooks/index.js';
import { makeCompaniesModule } from '../modules/companies/index.js';
import { makeCourtAuditsModule } from '../modules/court-audits/index.js';
import {
  createDatasetRepo,
  DATASETS_LIST_TYPEDEFS,
  getStaticChartAnalytics,
  makeDatasetsListResolvers,
} from '../modules/datasets/index.js';
import { makeElectionsModule } from '../modules/elections/index.js';
import { EUROSTAT_REST_PREFIX, makeEurostatModule } from '../modules/eurostat/index.js';
import { makeDbHealthChecker } from '../modules/health/index.js';
import { makeInsNativeModule, type InsReadSession } from '../modules/ins-native/index.js';
import { makeJudicialModule, makeUsualCounts } from '../modules/judicial/index.js';
import { makeLegalModule } from '../modules/legal/index.js';
import { makeNgoFinderExportLog, makeNgosModule } from '../modules/ngos/index.js';
import { makeFactorSetReader } from '../modules/normalization/index.js';
import { makeParliamentModule, type SpeechDayCountFailure } from '../modules/parliament/index.js';
import { makePnrrModule } from '../modules/pnrr/index.js';
import { makePrimariiTransparencyModule } from '../modules/primarii-transparency/index.js';
import { makeProcurementModule } from '../modules/procurement/index.js';
import { makePublicEnterprisesModule } from '../modules/public-enterprises/index.js';
import { makePublicEntityRepo, makeReferenceModule } from '../modules/reference/index.js';
import {
  makeKernel,
  makeCuratedAnnualPopulationPort,
  annualPopulationGraphql,
  annualPopulationResolvers,
  type Kernel,
  type KernelConfig,
  type GraphqlSlice,
  type KernelMcpResource,
  type KernelMcpTool,
  type AnnualPopulationPort,
  type RateLimiter,
  type SitemapListSource,
  ACT_TEXTS,
  callerAddress,
  createRateLimiter,
  makeOpenSearchClient,
  makeRedisSitemapShare,
  makeSitemapGuards,
  makeSitemapStore,
  maskTextFields,
  noteAmounts,
  PARLIAMENT_TEXTS,
  refuseMaskedNumbers,
  registerSitemapRoutes,
  SITEMAP_RATE_LIMIT,
  withCnpMaskedOutput,
} from '../modules/shared/index.js';

import type {
  CompaniesAnalyticsComposition,
  LegalSearchComposition,
  ParliamentSearchComposition,
  ProcurementComposition,
} from '../infra/config/redesign-env.js';
import type { UserDatabase } from '../infra/database/user/types.js';
import type { AgentModuleConfig, QuotaRedis } from '../modules/agent/index.js';
import type { Kysely } from 'kysely';
import type { Logger } from 'pino';

/**
 * Deps for the OPTIONAL agent service module (docs/AGENT-MODULE-SPEC.md).
 * Only the legacy mount passes this — it needs the user DB, Redis, and the
 * Clerk auth provider, none of which exist on the standalone redesign server.
 * The module itself is loaded dynamically so the standalone server never pulls
 * the AI SDK graph.
 */
export interface RedesignAgentDeps {
  readonly userDb: Kysely<UserDatabase>;
  readonly redis: QuotaRedis | null;
  readonly authProvider: AuthProvider;
  readonly config: AgentModuleConfig;
}

export interface BuildRedesignAppDeps {
  readonly authCookieScope?: ClerkCookieScope;
  readonly queueRedis?: QueueRedisHealthConfig;
  readonly kernelConfig: KernelConfig;
  readonly logLevel?: string;
  /** GraphQL SDL slices contributed by source modules (extend Query/Entity). */
  readonly graphqlSlices?: readonly GraphqlSlice[];
  /** Module GraphQL resolvers, merged over the kernel resolvers. */
  readonly graphqlResolvers?: Record<string, unknown>;
  /** MCP tools contributed by source modules. */
  readonly mcpTools?: readonly KernelMcpTool[];
  /** Hook to register source contributors into the kernel registry. */
  readonly registerContributors?: (kernel: Kernel) => void;
  readonly enableGraphiQL?: boolean;
  /** Client base URL for module MCP deep links. Also trusted as a CORS origin. */
  readonly clientBaseUrl?: string;
  /**
   * Additional browser origins allowed to call the API cross-origin (in prod).
   * In development any `localhost` origin is allowed regardless. Requests with no
   * `Origin` header (server-to-server, SSR loaders, curl) are always allowed.
   */
  readonly corsAllowedOrigins?: readonly string[];
  /** Hosts from the configured Clerk development instance. */
  readonly clerkDevPreviewHosts?: readonly string[];
  /**
   * Source modules to wire into the kernel. The shared defaults (standalone and
   * embedded alike) include native INS. Pass `[]` to boot the bare kernel.
   */
  readonly modules?: readonly (
    | 'ngos'
    | 'public-enterprises'
    | 'court-audits'
    | 'elections'
    | 'eurostat'
    | 'pnrr'
    | 'reference'
    | 'budget'
    | 'companies'
    | 'legal'
    | 'parliament'
    | 'judicial'
    | 'procurement'
    | 'primarii-transparency'
    /** The Chronos-reading INS module (program slice 3.2), in the shared defaults. */
    | 'ins-native'
  )[];
  /** Disable procurement's fire-and-forget preload for isolated cold benchmarks. */
  readonly procurementWarmCache?: boolean;
  /** Keep the parliament speech counts in this process (a full table pass every hour). */
  readonly parliamentSpeechCounts?: boolean;
  /** Ask the usual judicial counts before a reader does, so that they are found kept. */
  readonly judicialUsualCounts?: boolean;
  /** Enabled only after RNONG privacy, role-isolation and data release gates. */
  readonly ngoRegistryEnabled?: boolean;
  /** The NGO finder (env NGO_FINDER_ENABLED); needs `userData.clerkSecretKey`, else it stays off. */
  readonly ngoFinderEnabled?: boolean;
  /** Enabled only after the public-enterprise views are applied and the data qualified. */
  readonly publicEnterprisesEnabled?: boolean;
  readonly anafSecondaryLinksEnabled?: boolean;
  /** Enabled only after the Elections catalog reads are plan-qualified on the serving DB. */
  readonly electionsEnabled?: boolean;
  /** Enabled only after schema `eurostat` holds a published release (env EUROSTAT_ENABLED). */
  readonly eurostatEnabled?: boolean;
  /** The restricted login that queues Eurostat datasets; absent, the module sends NOTIFY. */
  readonly eurostatQueue?: EurostatQueueConfig;
  /** Offer the judicial case list by legal act (GraphQL, REST, MCP). Off by default. */
  readonly judicialCasesByActEnabled?: boolean;
  /** Procurement composition (ClickHouse, record-list search, DA window), validated by the entrypoint. */
  readonly procurement?: ProcurementComposition;
  /** Legal search engine connection, validated by the entrypoint. */
  readonly legalSearch?: LegalSearchComposition;
  readonly parliamentSearch?: ParliamentSearchComposition;
  /** LEGAL_SOURCE: 'v2' (legal_v2 + the bridge from legal; the setting's default) or 'legacy'. */
  readonly legalSource?: 'legacy' | 'v2';
  /**
   * The companies analytics reader (dedicated ClickHouse user and database),
   * validated by the standalone entrypoint. Absent → the analytics surface
   * answers "not configured".
   */
  readonly companiesAnalytics?: CompaniesAnalyticsComposition;
  /** Fastify `trustProxy` (default true: the process sits behind the gateway). */
  readonly trustProxy?: TrustProxySetting;
  /** When set, mounts the authenticated agent surface at /api/v1/agent. */
  readonly agent?: RedesignAgentDeps;
  /**
   * When set, the GraphQL surface builds an auth context (bearer verification
   * via the auth module) so resolvers can distinguish authenticated callers
   * (first consumer: Company.administrators). The surface STAYS public: an
   * absent or invalid token yields the anonymous context, never a rejection —
   * same rule as the legacy GraphQL. Absent on the standalone redesign server,
   * where every caller is anonymous.
   */
  readonly authProvider?: AuthProvider;
  readonly mcpOAuth?: McpOAuth;
  /**
   * Paging access (owner decision, 1 Dec 2026; env PAGING_AUTH_ENFORCED, on by default): an
   * anonymous caller reads only the first page of a gated list, at most 100 rows. Needs
   * `authProvider`; on without it the surface refuses to start. Off, nothing of it is installed.
   */
  readonly pagingAuthEnforced?: boolean;
  /** Public proof of domain ownership, configured only on the verifying host. */
  readonly openaiAppsChallenge?: string;
  readonly userData?: {
    readonly db: Kysely<UserDatabase>;
    readonly signingSecret: string;
    readonly clerkSecretKey?: string;
    readonly unsubscribeHmacSecret?: string;
    readonly email?: ChronosDevEmailConfig;
  };
  /**
   * The user store of an EMBEDDING composer that owns the user DB and its Clerk
   * webhook receiver — the legacy `api.js` (slice 1 commits 4–5). The surface
   * registers the user-facing features that read the kernel and write the user
   * DB over it: the native map routes (saved maps, uploaded datasets) and the
   * INS dataset requests. It registers no `user.deleted` receiver (the
   * embedder's `/api/v1/webhooks/clerk` would collide) and no `destroy()` on
   * close (the embedder owns the pool). `userData` implies the map store on the
   * standalone server; when both are given, `embeddedUserStore` wins for the
   * map store and `userData` keeps its receiver. INS dataset requests are
   * registered for the embedder only (slice 2 brings them to the standalone
   * server with its user DB).
   */
  readonly embeddedUserStore?: {
    readonly userDb: Kysely<UserDatabase>;
    readonly clerkSecretKey?: string;
    /** `false` when the embedder's own global limiter is the only owner limit. */
    readonly ownerRateLimiter?: RateLimiter | false;
    /** Whether the embedder's Clerk `user.deleted` receiver is wired. */
    readonly userDeletionHandlerConfigured: boolean;
  };
  readonly mapPopulation?: BudgetMapPopulationSource;
}

export interface RedesignApp {
  readonly app: FastifyInstance;
  readonly kernel: Kernel;
}

/** True for http(s) origins whose host is a loopback address. */
const isLocalhostOrigin = (origin: string): boolean => {
  try {
    const { protocol, hostname } = new URL(origin);
    if (protocol !== 'http:' && protocol !== 'https:') return false;
    return (
      hostname === 'localhost' ||
      hostname === '127.0.0.1' ||
      hostname === '::1' ||
      hostname === '[::1]'
    );
  } catch {
    return false;
  }
};

/** Merge resolver maps type by type (exported for composition tests). */
export const deepMergeResolvers = (
  base: Record<string, unknown>,
  override: Record<string, unknown>
): Record<string, unknown> => {
  const out: Record<string, unknown> = { ...base };
  for (const [key, value] of Object.entries(override)) {
    const existing = out[key];
    if (
      typeof existing === 'object' &&
      existing !== null &&
      typeof value === 'object' &&
      value !== null &&
      !Array.isArray(value)
    ) {
      out[key] = deepMergeResolvers(
        existing as Record<string, unknown>,
        value as Record<string, unknown>
      );
    } else {
      out[key] = value;
    }
  }
  return out;
};

// One default composition for the standalone kernel and the `api.js` embedding.
const SHARED_DEFAULT_MODULES = [
  'ngos',
  'public-enterprises',
  'court-audits',
  'elections',
  'eurostat',
  'pnrr',
  'reference',
  'budget',
  'companies',
  'legal',
  'parliament',
  'judicial',
  'procurement',
  'primarii-transparency',
  // The INS kernel module is part of every composition since X/F6: `budget`
  // reads population through its port, so a default without it cannot boot.
  'ins-native',
] as const;

/**
 * How long an unused connection is kept: just above the hour for which the proxies in front keep
 * theirs, so that they close first. If their hour is raised, this goes above it.
 */
const KEEP_ALIVE_MS = 3_700_000;

const READY_PATH = '/api/v1/ready';
/** How long the traffic gate waits for an answer of the purchases' or the user-data pool. */
const POOL_CHECK_LIMIT_MS = 3_000;

export const buildRedesignApp = async (deps: BuildRedesignAppDeps): Promise<RedesignApp> => {
  const app = fastifyLib({
    keepAliveTimeout: KEEP_ALIVE_MS,
    logger: { level: deps.logLevel ?? 'info' },
    disableRequestLogging: true,
    // A URL the router cannot decode is answered outside the hooks: never echo it (CNP mask),
    // and it carries the usage signals like every other answer.
    frameworkErrors: usageSignalFrameworkErrors,
    routerOptions: { maxParamLength: 512 },
    // Decides `request.ip`; behind the gateway that means trusting X-Forwarded-For
    // (X/F15). Off only for a directly exposed process. The per-caller limits count
    // by `callerAddress`.
    trustProxy: fastifyTrustProxy(deps.trustProxy),
  });
  // A connection whose last request ends during the shutdown is not kept: it would hold it up.
  app.addHook('preClose', (done) => {
    app.server.keepAliveTimeout = 1;
    done();
  });
  // Paging access (PAGING_AUTH_ENFORCED): the REST gates and the cache headers go on every route,
  // the usage signals' own included, so this route hook comes first. It adds no request hook.
  if (deps.pagingAuthEnforced === true) installPagingRoutes(app, deps.authProvider);
  if (deps.authProvider !== undefined) registerSessionCookieCache(app, deps.authCookieScope);
  // The usage signals before every other hook, plugin and route (CORS below answers a preflight
  // from a request hook).
  registerUsageSignals(app);

  app.addHook('onResponse', async (request, reply) => {
    // Readiness failures are logged separately.
    if (reply.statusCode === 503 && request.routeOptions.url === READY_PATH) return;
    if (reply.statusCode >= 500 && reply.statusCode <= 599) {
      app.log.error({ event: 'transparenta.http.5xx' }, 'HTTP server error');
    }
  });

  // ── CORS ─────────────────────────────────────────────────────────────────────
  // The browser client calls /api/v1/graphql + /api/v1/mcp cross-origin, so the
  // API must answer OPTIONS preflight and set Access-Control-Allow-Origin.
  // Registered before the routes so its onRequest hook is inherited by them.
  //  - No `Origin` header (server-to-server, SSR loaders, curl) → always allowed.
  //  - Development → any localhost origin allowed (client dev server, any port).
  //  - Production  → only the configured client origins (clientBaseUrl + extras).
  const isProduction = process.env['NODE_ENV'] === 'production';
  const allowedOrigins = new Set<string>(
    [deps.clientBaseUrl, ...(deps.corsAllowedOrigins ?? [])]
      .filter((o): o is string => typeof o === 'string' && o.trim() !== '')
      .map((o) => o.trim())
  );
  await app.register(corsPlugin, {
    origin: (origin, cb) => {
      if (origin === undefined || origin === '') {
        cb(null, true);
        return;
      }
      if (!isProduction && isLocalhostOrigin(origin)) {
        cb(null, true);
        return;
      }
      cb(
        null,
        allowedOrigins.has(origin) || isTrustedHttpsOrigin(origin, deps.clerkDevPreviewHosts)
      );
    },
    methods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'],
    allowedHeaders: [
      'content-type',
      'authorization',
      'x-api-key',
      'accept',
      'mcp-protocol-version',
      'mcp-session-id',
      'last-event-id',
    ],
    exposedHeaders: [
      'content-type',
      'content-disposition',
      'mcp-session-id',
      'Mcp-Session-Id',
      ...(deps.mcpOAuth === undefined ? [] : ['WWW-Authenticate']),
    ],
    credentials: true,
  });

  const challenge = deps.openaiAppsChallenge;
  if (challenge !== undefined) {
    app.get(
      '/.well-known/openai-apps-challenge',
      { schema: { querystring: Type.Object({}) } },
      (_request, reply) =>
        reply.type('text/plain; charset=utf-8').header('cache-control', 'no-store').send(challenge)
    );
  }

  try {
    const accessMode = process.env['TRANSPARENTA_API_ACCESS_LOG'];
    const kernel = await registerRedesignSurface(
      app,
      { ...deps, modules: deps.modules ?? SHARED_DEFAULT_MODULES },
      accessMode === 'synthetic' || accessMode === 'production' ? accessMode : undefined
    );
    if (deps.userData !== undefined) {
      const campaignEntityRepo =
        deps.userData.email?.send === undefined ? undefined : makePublicEntityRepo(kernel.db);
      const delivery =
        deps.userData.email === undefined
          ? undefined
          : await registerChronosDevNotificationDelivery(
              app,
              deps.userData.db,
              deps.userData.email,
              campaignEntityRepo === undefined
                ? undefined
                : {
                    getById: (cui) => campaignEntityRepo.findByCui(cui, false),
                    ...(deps.userData.email.send?.digest !== undefined && {
                      fetchNewsletterData: makeMonthlyNewsletterReader(
                        makeBudgetRepo(kernel.db),
                        campaignEntityRepo
                      ),
                    }),
                  }
            );
      await app.register(
        makeClerkUserDeletionRoutes({
          db: deps.userData.db,
          signingSecret: deps.userData.signingSecret,
          logger: app.log as Logger,
          ...(delivery?.onUserCreated !== undefined && { onUserCreated: delivery.onUserCreated }),
        })
      );
      const campaignWelcome = delivery?.campaignWelcome;
      await registerFunkyReadRoutes(app, deps.userData.db, kernel.db, deps.authProvider);
      await registerUserStoreRoutes(app, {
        db: deps.userData.db,
        authProvider: deps.authProvider,
        ...(deps.clientBaseUrl === undefined ? {} : { publicClientUrl: deps.clientBaseUrl }),
        allowedOrigins: [...allowedOrigins],
        ...(campaignWelcome !== undefined && { campaignWelcome }),
        ...(deps.userData.unsubscribeHmacSecret === undefined
          ? {}
          : { unsubscribeHmacSecret: deps.userData.unsubscribeHmacSecret }),
      });
    }
    return { app, kernel };
  } catch (error) {
    // The caller cannot close an app that construction never returned.
    await app.close().catch(() => {
      app.log.error('Failed to close incomplete native app');
    });
    throw error;
  }
};

/**
 * Register response compression app-wide.
 *
 * WHY HERE. Compression belongs at the app layer, not inside a route: it is an
 * `onSend` transform that must apply to every JSON response (a full sitting
 * transcript, a big GraphQL result), negotiate `Accept-Encoding` per request, and
 * leave `ETag` a representation-level validator that stays valid for every encoding.
 * A route that gzipped its own buffer would break both the negotiation and the 304
 * path.
 *
 * `@fastify/compress` is a declared, locked runtime dependency. A missing install
 * must fail the build/boot instead of quietly serving large transcript responses
 * uncompressed.
 *
 * EXPORTED so a test can register the REAL plugin with the REAL options on a bare
 * Fastify scope — proving both that a large response is actually gzipped app-wide and
 * that no route compresses on its own (see
 * `tests/integration/redesign-compression.test.ts`). Booting the whole redesign app
 * would need a live kernel/postgres, which a unit-level gate must not require.
 */
export const registerCompression = async (app: FastifyInstance): Promise<void> => {
  await app.register(compressPlugin, {
    // Compress JSON/text only, and only when it is worth the CPU. 1 KiB is the
    // conventional floor: below it the framing overhead can exceed the saving.
    global: true,
    threshold: 1024,
    encodings: ['br', 'gzip', 'deflate'],
    // Request bodies: the same three plus identity, never zstd (the plugin's default adds it
    // when Node has it). Node bundles its own zstd 1.5.7, which CVE-2026-124851 may affect; a
    // zstd-encoded body is refused with 415 instead of reaching that decoder (25 Nov 2026).
    // No route may set its own `decompress` options: they would restore the defaults (guarded
    // by tests/integration/redesign-compression.test.ts).
    requestEncodings: ['br', 'gzip', 'deflate', 'identity'],
    // Never rewrite an already-encoded payload.
    inflateIfDeflated: false,
  });
};

/**
 * Registers the redesign kernel surface (GraphQL + MCP + health/ready) onto an
 * EXISTING Fastify scope. Does NOT create the Fastify instance and does NOT
 * register CORS — the caller owns those.
 *
 * Two callers:
 *  - `buildRedesignApp` (above): standalone redesign server — creates the app +
 *    its own CORS, then calls this.
 *  - legacy `buildApp`: mounts this on an encapsulated child scope so the
 *    redesign GraphQL/MCP is served on the SAME port as the legacy API, reusing
 *    the legacy app's global CORS. Mount with `enableGraphiQL: false` to avoid a
 *    duplicate `GET /graphiql` route (legacy Mercurius already declares it).
 *
 * The kernel's `onClose` hook is added to the passed scope, so it closes when
 * the owning app closes.
 */
/** The paging registry and its route hooks; without a verifier the switch fails startup. */
const installPagingRoutes = (
  app: FastifyInstance,
  authProvider: AuthProvider | undefined
): PagingRegistry => {
  if (authProvider === undefined) registerPagingIdentity(app, undefined); // throws
  const registry = makePagingRegistry(PAGED_SURFACES);
  registerPagingRoutes(app, registry);
  return registry;
};

export const registerRedesignSurface = async (
  app: FastifyInstance,
  deps: BuildRedesignAppDeps,
  accessMode?: AccessLogMode
): Promise<Kernel> => {
  const registerGraphqlAccessLog =
    accessMode === undefined ? undefined : registerAccessLog(app, accessMode);
  // The CNP mask (owner decision of 30 Nov 2026) comes before everything: its onSend must run
  // before compression, so the compressed or cached body is the masked one (an instance hook runs
  // before the plugin's per-route one in any case). A legacy parent that already added it at its
  // root is found by its decorator.
  const mask = registerCnpMask(app);
  // Registered FIRST (after the mask) so its onSend hook wraps every route declared below
  // (Fastify hooks are inherited by routes registered after the plugin, not before).
  await registerCompression(app);
  // Paging access: the REST gates and cache headers are on already when `buildRedesignApp`
  // composed this app (before its first route); otherwise they go on here. Then the identity hook.
  const pagingRegistry =
    deps.pagingAuthEnforced === true
      ? (pagingRegistryOf(app) ?? installPagingRoutes(app, deps.authProvider))
      : undefined;
  if (pagingRegistry !== undefined) registerPagingIdentity(app, deps.authProvider);

  const kernel = await makeKernel({
    ...deps.kernelConfig,
    logger: deps.kernelConfig.logger ?? app.log,
    // Site-wide D6 has its own switch, independent of the DA release flag.
    supplierDisclosureEnforced: deps.procurement?.supplierDisclosureEnforced === true,
  });

  mask.read = kernel.hiddenNames.read;

  // Release the kernel (pg pool + clients) when the owning scope closes.
  // Registered right after creation — BEFORE the wiring below — so that if any
  // step throws (the legacy mount catches it and continues legacy-only), the pool
  // is still owned by this scope and freed on `app.close()` rather than leaking.
  app.addHook('onClose', async () => {
    await kernel.close();
  });

  const userDataHealth =
    deps.userData === undefined
      ? undefined
      : makeDbHealthChecker(deps.userData.db, { name: 'user-database' });
  if (deps.userData !== undefined) {
    const userDb = deps.userData.db;
    app.addHook('onClose', async () => {
      await userDb.destroy();
    });
    if (deps.authProvider === undefined)
      throw new Error('User data requires configured authentication');
    // Verify required tombstone storage before registering the deletion receiver.
    await userDb.selectFrom('userdataanonymizationaudit').select('user_id_hash').limit(0).execute();
  }
  const userDataReady =
    deps.userData === undefined ? undefined : makePoolCheck(deps.userData.db, POOL_CHECK_LIMIT_MS);
  const procurementDbReady =
    deps.kernelConfig.procurementDatabaseUrl === undefined
      ? undefined
      : makePoolCheck(kernel.procurementDb, POOL_CHECK_LIMIT_MS);
  const procurementDbHealth =
    deps.kernelConfig.procurementDatabaseUrl === undefined
      ? undefined
      : makeDbHealthChecker(kernel.procurementDb, { name: 'procurement-database' });
  const queueRedisHealth =
    deps.queueRedis === undefined ? undefined : makeQueueRedisHealth(deps.queueRedis);
  if (queueRedisHealth !== undefined) {
    app.addHook('onClose', (_instance, done) => {
      queueRedisHealth.close();
      done();
    });
  }

  // ── Source modules (built on the kernel) ─────────────────────────────────────
  // Each module augments ProdDatabase, contributes a GraphQL slice + MCP tools,
  // and registers a SourceContributor. Order is data-independent EXCEPT parliament,
  // which reads the legal-registered `legalActLoader` for its bill↔act link — so
  // parliament is wired AFTER legal (it degrades to null if legal is disabled).
  // legal is wired before parliament + judicial (both read the legal-registered
  // `legalActLoader`); judicial's SDL references LegalAct, so legal must be in the
  // set whenever judicial is.
  const enabledModules = deps.modules ?? SHARED_DEFAULT_MODULES;
  const moduleSlices: GraphqlSlice[] = [];
  const moduleResolvers: Record<string, unknown>[] = [];
  const moduleMcpTools: KernelMcpTool[] = [];
  const moduleMcpResources: KernelMcpResource[] = [];
  let pnrrRestPlugin: import('fastify').FastifyPluginAsync | undefined;
  let parliamentRoutes: import('fastify').FastifyPluginAsync | undefined;
  let legalRoutes: import('fastify').FastifyPluginAsync | undefined;
  let judicialRoutes: import('fastify').FastifyPluginAsync | undefined;
  let electionsRoutes: import('fastify').FastifyPluginAsync | undefined;
  let ngoRoutes: import('fastify').FastifyPluginCallback | undefined;
  let eurostatRoutes: import('fastify').FastifyPluginCallback | undefined;
  // The sitemap candidates of the enabled modules' pages (kernel `/api/v1/sitemap`, step 1).
  const sitemapSources: SitemapListSource[] = [];
  let procurementDaRoutes: import('fastify').FastifyPluginAsync | undefined;
  let procurementCaRoutes: import('fastify').FastifyPluginAsync | undefined;

  if (enabledModules.includes('ngos')) {
    const clerkSecretKey = deps.userData?.clerkSecretKey?.trim() ?? '';
    const ngos = makeNgosModule({
      db: kernel.db,
      enabled: deps.ngoRegistryEnabled ?? false,
      ...(deps.clientBaseUrl === undefined ? {} : { clientBaseUrl: deps.clientBaseUrl }),
      ...(deps.authProvider === undefined ? {} : { authProvider: deps.authProvider }),
      ...(deps.ngoFinderEnabled === true &&
        deps.userData !== undefined &&
        clerkSecretKey !== '' && {
          finder: {
            permissions: makeClerkCampaignAdminPermissionAuthorizer({
              secretKey: clerkSecretKey,
              logger: app.log as Logger,
            }),
            exports: makeNgoFinderExportLog(deps.userData.db),
          },
        }),
    });
    moduleSlices.push(ngos.graphqlSlice);
    moduleResolvers.push(ngos.graphqlResolvers);
    moduleMcpTools.push(...ngos.mcpTools);
    ngoRoutes = ngos.routes;
  }

  if (enabledModules.includes('public-enterprises')) {
    // Reads only the five scraper R5 public views; names come from the kernel identity hub.
    const publicEnterprises = makePublicEnterprisesModule({
      db: kernel.db,
      identityRepo: kernel.identityRepo,
      enabled: deps.publicEnterprisesEnabled ?? false,
    });
    moduleSlices.push(publicEnterprises.graphqlSlice);
    moduleResolvers.push(publicEnterprises.graphqlResolvers);
    moduleMcpTools.push(...publicEnterprises.mcpTools);
    sitemapSources.push(...publicEnterprises.sitemapSources);
  }

  if (enabledModules.includes('court-audits')) {
    // One scraper view; a database without it answers that the reports are not here yet.
    const courtAudits = makeCourtAuditsModule({ db: kernel.db });
    moduleSlices.push(courtAudits.graphqlSlice);
    moduleResolvers.push(courtAudits.graphqlResolvers);
  }

  if (enabledModules.includes('elections')) {
    // Catalog + contest metadata over the elections dimension tables; results are not served.
    const elections = makeElectionsModule({
      db: kernel.db,
      enabled: deps.electionsEnabled ?? false,
    });
    moduleSlices.push(elections.graphqlSlice);
    moduleResolvers.push(elections.graphqlResolvers);
    moduleMcpTools.push(...elections.mcpTools);
    electionsRoutes = elections.restPlugin;
    sitemapSources.push(...elections.sitemapSources);
  }

  if (enabledModules.includes('eurostat') && deps.eurostatEnabled === true) {
    // Phoenix declares the site as its sole browser origin. Never build public
    // links from request headers or guess between multiple allowed origins.
    const eurostatClient =
      deps.clientBaseUrl ??
      (deps.corsAllowedOrigins?.length === 1 &&
      deps.corsAllowedOrigins[0] === 'https://dev.transparenta.eu'
        ? 'https://dev.transparenta.eu'
        : undefined);
    const eurostatQueue =
      deps.eurostatQueue === undefined
        ? undefined
        : makeEurostatQueuePool(deps.eurostatQueue, () => {
            app.log.warn({ event: 'eurostat_queue_connection' }, 'Eurostat queue connection lost');
          });
    if (eurostatQueue !== undefined) {
      app.addHook('onClose', async () => {
        await eurostatQueue.end();
      });
    }
    const eurostat = makeEurostatModule({
      db: kernel.db,
      logger: app.log,
      ...(eurostatQueue !== undefined && { queue: eurostatQueue }),
      ...(eurostatClient !== undefined && { clientBaseUrl: eurostatClient }),
    });
    moduleSlices.push(eurostat.graphqlSlice);
    moduleResolvers.push(eurostat.graphqlResolvers);
    moduleMcpTools.push(...eurostat.mcpTools);
    eurostatRoutes = eurostat.restPlugin;
  }

  // The pinned factor set, admitted only while its promotion is recorded (the legacy pin
  // below deliberately reads without the promotion requirement).
  const nativeBudgetFactors = makeNativeBudgetFactors(
    makeFactorSetReader(kernel.db, { requirePromotion: true })
  );
  if (enabledModules.includes('pnrr')) {
    const pnrr = makePnrrModule({
      db: kernel.db,
      registry: kernel.contributors,
      naturalPersonForms: kernel.naturalPersonForms,
      exchangeRates: makeNativeExchangeRates(nativeBudgetFactors),
      ...(deps.clientBaseUrl !== undefined && { clientBaseUrl: deps.clientBaseUrl }),
    });
    kernel.contributors.register(pnrr.contributor);
    moduleSlices.push(pnrr.graphqlSlice);
    moduleResolvers.push(pnrr.graphqlResolvers);
    moduleMcpTools.push(...pnrr.mcpTools);
    moduleMcpResources.push(...pnrr.mcpResources);
    pnrrRestPlugin = pnrr.restPlugin;
  }

  if (enabledModules.includes('reference')) {
    // Reference reuses the kernel identity + territory hubs (§0) — they are
    // injected, not constructed by the module.
    const reference = makeReferenceModule({
      db: kernel.db,
      identityRepo: kernel.identityRepo,
      territoryRepo: kernel.territoryRepo,
      registry: kernel.contributors,
      ...(deps.clientBaseUrl !== undefined && { clientBaseUrl: deps.clientBaseUrl }),
    });
    kernel.contributors.register(reference.contributor);
    moduleSlices.push(reference.graphqlSlice);
    moduleResolvers.push(reference.graphqlResolvers);
    moduleMcpTools.push(...reference.mcpTools);
  }

  if (enabledModules.includes('primarii-transparency')) {
    // Local-government transparency QA registry. Reuses the kernel identity hub for
    // CUI resolution + per-entity territory (`territoryForCui`). Geographic FILTERS
    // (region/siruta/isUat/population) compile through the kernel cui→territory
    // builder, so they are enabled here (the join is stable core schema).
    const primarii = makePrimariiTransparencyModule({
      db: kernel.db,
      identityRepo: kernel.identityRepo,
      registry: kernel.contributors,
      territoryFilterAvailable: true,
      ...(deps.clientBaseUrl !== undefined && { clientBaseUrl: deps.clientBaseUrl }),
    });
    kernel.contributors.register(primarii.contributor);
    moduleSlices.push(primarii.graphqlSlice);
    moduleResolvers.push(primarii.graphqlResolvers);
    moduleMcpTools.push(...primarii.mcpTools);
  }

  // INS supplies statistical sessions; published annual population supplies
  // budget denominators. INS context uses the full canonical
  // geographic anchor, including county/NUTS level.
  let createInsSession: (() => InsReadSession) | undefined;
  let createInsOperationSession: (() => InsReadSession) | undefined;
  let insPopulation: AnnualPopulationPort | undefined;
  if (enabledModules.includes('ins-native')) {
    const insNative = makeInsNativeModule({
      db: kernel.db,
      ...(deps.clientBaseUrl !== undefined && { clientBaseUrl: deps.clientBaseUrl }),
      territoryForCui: (cui) => kernel.identityRepo.territoryForCui(cui),
    });
    createInsSession = insNative.createReadSession;
    createInsOperationSession = insNative.createOperationSession;
    insPopulation = makeCuratedAnnualPopulationPort(kernel.db);
    moduleSlices.push(annualPopulationGraphql);
    moduleResolvers.push(annualPopulationResolvers(insPopulation));
    kernel.contributors.register(insNative.contributor);
    moduleSlices.push(insNative.graphqlSlice);
    moduleResolvers.push(insNative.graphqlResolvers);
    moduleMcpTools.push(...insNative.mcpTools);
    moduleMcpResources.push(...insNative.mcpResources);
    sitemapSources.push(...insNative.sitemapSources);
  }
  if (enabledModules.includes('budget')) {
    // The kernel build serves budget ONLY with the native composition: exact-
    // year population through the shared port and the promoted factor set. A
    // budget without `ins-native` would silently fall back to the legacy set-1
    // composition (review N/N6/N7), so it is a configuration error, not a mode.
    if (insPopulation === undefined) {
      throw new Error(
        "module 'budget' requires 'ins-native' on the kernel build: its population port and native factors are mandatory"
      );
    }
    // Normalization Phase A: set 1 is the immutable snapshot of the legacy YAML.
    // Explicit internal pin: promotion/current-pointer changes cannot change
    // legacy calculations before the release policy and parity gates land.
    const legacyFactors = makeFactorSetSource(
      makeFactorSetReader(kernel.db),
      LEGACY_FACTOR_SET_ID,
      LEGACY_FACTOR_SET_DIGEST
    );
    const budget = makeBudgetModule({
      db: kernel.db,
      native: {
        population: insPopulation,
        factors: nativeBudgetFactors,
      },
      registry: kernel.contributors,
      naturalPersonForms: kernel.naturalPersonForms,
      legacyFactors,
      logger: app.log,
      ...(deps.clientBaseUrl !== undefined && { clientBaseUrl: deps.clientBaseUrl }),
    });
    kernel.contributors.register(budget.contributor);
    sitemapSources.push(...budget.sitemapSources);
    moduleSlices.push(budget.graphqlSlice);
    // Saved chart datasets are bundled with the API image: their series (`staticChartAnalytics`) and the list the
    // chart editor's „Serie statică" searches and labels by (`datasets`, restored 6 Dec 2026 after d10d6e39).
    const datasetRepo = createDatasetRepo({ rootDir: './datasets/yaml' });
    moduleSlices.push({
      source: 'static-chart-datasets',
      typeDefs: `extend type Query { staticChartAnalytics(seriesIds: [ID!]!, lang: String): [AnalyticsSeries!]! }
${DATASETS_LIST_TYPEDEFS}`,
    });
    moduleResolvers.push(makeDatasetsListResolvers({ datasetRepo }));
    moduleResolvers.push({
      Query: {
        staticChartAnalytics: async (
          _root: unknown,
          args: { seriesIds: string[]; lang?: string | null }
        ) => {
          const result = await getStaticChartAnalytics(
            { datasetRepo },
            {
              seriesIds: args.seriesIds,
              lang: args.lang ?? undefined,
            }
          );
          if (result.isErr()) throw new Error('Static chart datasets could not be loaded');
          return result.value;
        },
      },
    });
    moduleResolvers.push(budget.graphqlResolvers);
    moduleMcpTools.push(...budget.mcpTools);
    moduleMcpResources.push(...budget.mcpResources);
  }
  const mapStore =
    deps.embeddedUserStore ??
    (deps.userData === undefined
      ? undefined
      : {
          userDb: deps.userData.db,
          userDeletionHandlerConfigured: true,
          ...(deps.userData.clerkSecretKey === undefined
            ? {}
            : { clerkSecretKey: deps.userData.clerkSecretKey }),
        });
  // Auth is optional here: an embedder with authentication disabled still
  // serves the public map reads while the owner-only operations fail closed.
  if (
    mapStore !== undefined &&
    enabledModules.includes('budget') &&
    createInsSession !== undefined
  ) {
    await registerNativeMapRoutes(app, {
      db: kernel.db,
      // Map traffic gets its own buckets (native-map-routes.ts), not the kernel's
      // 30/min search bucket; an embedder may switch the owner bucket off.
      ...(deps.embeddedUserStore?.ownerRateLimiter === undefined
        ? {}
        : { rateLimiter: deps.embeddedUserStore.ownerRateLimiter }),
      userDb: mapStore.userDb,
      ...(deps.authProvider === undefined ? {} : { authProvider: deps.authProvider }),
      ...(mapStore.clerkSecretKey === undefined ? {} : { clerkSecretKey: mapStore.clerkSecretKey }),
      createInsReadSession: createInsSession,
      // No root error handler on the standalone server; api.js has its own.
      installErrorHandler: deps.embeddedUserStore === undefined,
      budget: {
        repo: makeBudgetMapRepo(kernel.db, {
          onTotalsNotUsed: (error) => {
            app.log.warn(
              { err: error },
              `budget map read from the lines: totals not ${error === undefined ? 'current' : 'checked'}`
            );
          },
        }),
        factors: nativeBudgetFactors,
        // Both source pins are rechecked per read; unsupported years remain unavailable.
        population:
          deps.mapPopulation ??
          (insPopulation !== undefined
            ? makeNativeMapPopulation(insPopulation)
            : (() => {
                throw new Error('native map routes require the ins-native population port');
              })()),
      },
    });
  }
  if (mapStore !== undefined && createInsSession !== undefined) {
    await registerInsDatasetRequestRoutes(app, {
      userDb: mapStore.userDb,
      ...(deps.authProvider === undefined ? {} : { authProvider: deps.authProvider }),
      userDeletionHandlerConfigured: mapStore.userDeletionHandlerConfigured,
      createInsReadSession: createInsSession,
      installRateLimit: deps.embeddedUserStore === undefined,
    });
  }

  if (enabledModules.includes('procurement')) {
    // Composition settings come validated from the entrypoint (X/F13): the
    // ClickHouse analytics backend, the per-grain OpenSearch index map for
    // record lists, and the DA list window. Nothing here reads process.env.
    const composition = deps.procurement ?? {};
    const procurement = makeProcurementModule({
      // Its own login when PROCUREMENT_DATABASE_URL is set (PRJ-54YB), else kernel.db itself.
      db: kernel.procurementDb,
      logger: app.log,
      supplierDisclosure: kernel.supplierDisclosure,
      naturalPersonForms: kernel.naturalPersonForms,
      ...(composition.search !== undefined && {
        opensearch: {
          url: composition.search.url,
          indexes: composition.search.indexes,
          ...(composition.search.username !== undefined && {
            username: composition.search.username,
          }),
          ...(composition.search.password !== undefined && {
            password: composition.search.password,
          }),
          ...(composition.search.caFile !== undefined && {
            caCert: readFileSync(composition.search.caFile, 'utf8'),
          }),
          ...(composition.search.tlsServername !== undefined && {
            tlsServername: composition.search.tlsServername,
          }),
        },
      }),
      ...(composition.clickhouse !== undefined && { clickhouse: composition.clickhouse }),
      ...(deps.procurementWarmCache !== undefined && { warmCache: deps.procurementWarmCache }),
      ...(composition.daListMaxWindowDays !== undefined && {
        daListMaxWindowDays: composition.daListMaxWindowDays,
      }),
      ...(composition.daV3Enabled !== undefined && { daV3Enabled: composition.daV3Enabled }),
      ...(composition.caRecordsEnabled !== undefined && {
        caRecordsEnabled: composition.caRecordsEnabled,
      }),
      ...(composition.totalsV2Enabled !== undefined && {
        totalsV2Enabled: composition.totalsV2Enabled,
      }),
      ...(composition.caAnalysisEnabled !== undefined && {
        caAnalysisEnabled: composition.caAnalysisEnabled,
      }),
      ...(composition.legacyEnabled !== undefined && {
        legacyEnabled: composition.legacyEnabled,
      }),
      ...(composition.legacyDaListEnabled !== undefined && {
        legacyDaListEnabled: composition.legacyDaListEnabled,
      }),
      ...(deps.clientBaseUrl !== undefined && { clientBaseUrl: deps.clientBaseUrl }),
    });
    moduleSlices.push(procurement.graphqlSlice);
    moduleResolvers.push(procurement.graphqlResolvers);
    moduleMcpTools.push(...procurement.mcpTools);
    kernel.contributors.register(procurement.contributor);
    sitemapSources.push(...procurement.sitemapSources);
    procurementDaRoutes = procurement.daRestPlugin;
    procurementCaRoutes = procurement.caRestPlugin;
  }

  if (enabledModules.includes('companies')) {
    // The queue's existing Redis, when configured, carries the companies sitemap list between
    // pods (root, 3 Dec 2026): no new infrastructure; without it each pod builds in turn.
    const companiesShare =
      deps.queueRedis === undefined ? null : makeRedisSitemapShare(deps.queueRedis);
    const companies = makeCompaniesModule({
      anafSecondaryLinksEnabled: deps.anafSecondaryLinksEnabled ?? false,
      db: kernel.db,
      registry: kernel.contributors,
      flowsRepo: kernel.flowsRepo,
      naturalPersonForms: kernel.naturalPersonForms,
      supplierDisclosure: kernel.supplierDisclosure,
      directPurchases: kernel.directPurchases,
      meili: kernel.clients.meiliClient,
      // Same resolution as the kernel's global search (global-search.ts):
      // first configured index, `entities` by default.
      meiliEntitiesIndex: deps.kernelConfig.meiliIndexes?.[0] ?? 'entities',
      ...(deps.clientBaseUrl !== undefined && { clientBaseUrl: deps.clientBaseUrl }),
      ...(deps.companiesAnalytics !== undefined && {
        analytics: { clickhouse: deps.companiesAnalytics.clickhouse, logger: app.log },
      }),
      sitemapShare: companiesShare,
      logger: app.log,
    });
    // In-flight analytics reads are aborted when the owning scope closes.
    app.addHook('onClose', (_instance, done) => {
      companies.close();
      companiesShare?.close();
      done();
    });
    // The companies list (about 1.8M codes): one pod builds, the other reads its share.
    sitemapSources.push(...companies.sitemapSources);
    kernel.contributors.register(companies.contributor);
    // The global search's company contribution (fresh scope, parent access and
    // company values of every candidate page; both search surfaces read it).
    kernel.registerCompanySearch(companies.searchContribution);
    moduleSlices.push(companies.graphqlSlice);
    moduleResolvers.push(companies.graphqlResolvers);
    moduleMcpTools.push(...companies.mcpTools);
  }

  if (enabledModules.includes('legal')) {
    // The legal search engine connection comes validated from the entrypoint
    // (X/F13); present only when an acts or sections alias is named.
    const legalSearch = deps.legalSearch;
    const embedRes = await kernel.clients.syntheticClient.discoverEmbeddingModel();
    const embeddingModel = embedRes.isOk() ? embedRes.value : 'nomic-embed-text-v1.5';
    const legal = await makeLegalModule({
      db: kernel.db,
      ...(legalSearch !== undefined && {
        searchEngine: {
          url: legalSearch.url,
          ...(legalSearch.actsIndex !== undefined && { actsIndex: legalSearch.actsIndex }),
          ...(legalSearch.sectionsIndex !== undefined && {
            sectionsIndex: legalSearch.sectionsIndex,
          }),
          ...(legalSearch.username !== undefined && { username: legalSearch.username }),
          ...(legalSearch.password !== undefined && { password: legalSearch.password }),
          ...(legalSearch.caFile !== undefined && {
            caCert: readFileSync(legalSearch.caFile, 'utf8'),
          }),
          ...(legalSearch.tlsServername !== undefined && {
            tlsServername: legalSearch.tlsServername,
          }),
        },
      }),
      meiliClient: kernel.clients.meiliClient,
      openSearchClient: kernel.clients.openSearchClient,
      synthetic: kernel.clients.syntheticClient,
      capabilities: kernel.searchCapabilities,
      cache: kernel.cache,
      registry: kernel.contributors,
      identity: kernel.identityRepo,
      embeddingModel,
      logger: app.log,
      ...(deps.clientBaseUrl !== undefined && { clientBaseUrl: deps.clientBaseUrl }),
      ...(deps.legalSource !== undefined && { source: deps.legalSource }),
    });
    // The legal acts area registers NO contributor in v1 (§4); 06's MO area will.
    for (const c of legal.contributors) kernel.contributors.register(c);
    // Parliament (04) + judicial (08) resolve act_id → act through this loader.
    kernel.registerLegalActLoader(legal.legalActLoader);
    moduleSlices.push(legal.graphqlSlice);
    moduleResolvers.push(legal.graphqlResolvers);
    moduleMcpTools.push(...legal.mcpTools);
    moduleMcpResources.push(...legal.mcpResources);
    // The cacheable TLDF render routes (ETag / If-None-Match / Cache-Control on
    // a large immutable-per-generation artifact — the parliament-transcript
    // pattern). GraphQL carries only `LegalDocument.render` availability.
    legalRoutes = legal.routesPlugin;
  }

  if (enabledModules.includes('parliament')) {
    // Wired AFTER legal so the bill↔act loader is registered. The loader is
    // optional — if legal is disabled, `ParliamentBillActLink.legalAct` → null.
    const search = deps.parliamentSearch;
    const parliament = makeParliamentModule({
      ...(search !== undefined && {
        search: {
          client: makeOpenSearchClient({
            ...search,
            ...(search.caFile !== undefined && { caCert: readFileSync(search.caFile, 'utf8') }),
          }),
          index: search.index,
          staleHours: search.staleHours,
        },
      }),
      db: kernel.db,
      registry: kernel.contributors,
      legalActLoader: kernel.legalActLoader(),
      meili: kernel.clients.meiliClient,
      searchEngineUp:
        kernel.searchCapabilities.engines.meili || kernel.searchCapabilities.engines.opensearch,
      ...(deps.clientBaseUrl !== undefined && { clientBaseUrl: deps.clientBaseUrl }),
      ...(deps.parliamentSpeechCounts === true && {
        onSpeechDayCountFailure: (failure: SpeechDayCountFailure) => {
          app.log.warn(
            { failure },
            'parliament speech counts fail; kept ones or the database answer'
          );
        },
      }),
    });
    const { speechDayCounts } = parliament;
    if (speechDayCounts !== undefined) {
      app.addHook('onReady', (done) => {
        speechDayCounts.start();
        done();
      });
      app.addHook('onClose', (_instance, done) => {
        speechDayCounts.close();
        done();
      });
    }
    kernel.contributors.register(parliament.contributor);
    moduleSlices.push(parliament.graphqlSlice);
    moduleResolvers.push(parliament.graphqlResolvers);
    moduleMcpTools.push(...parliament.mcpTools);
    // The ONE REST route on the redesign surface: the cacheable canonical
    // full-transcript read. Registered here (not in the GraphQL/MCP block above)
    // because it needs its own path prefix; it serves the SAME usecase output as the
    // `parliamentStenogramSession` GraphQL root, and adds ETag / If-None-Match / 304
    // + Cache-Control, which a POSTed GraphQL query cannot express. Deferred to the
    // end of the module wiring so a route registration failure cannot prevent the
    // GraphQL slice from being collected.
    parliamentRoutes = parliament.routesPlugin;
  }

  if (enabledModules.includes('judicial')) {
    // PRIVACY-CRITICAL module. Reads the legal-act loader LAZILY (registered above
    // by legal if enabled) — registration order is data-independent.
    const judicial = makeJudicialModule({
      db: kernel.db,
      registry: kernel.contributors,
      legalActLoader: () => kernel.legalActLoader(),
      casesByActEnabled: deps.judicialCasesByActEnabled ?? false,
      ...(deps.clientBaseUrl !== undefined && { clientBaseUrl: deps.clientBaseUrl }),
    });
    kernel.contributors.register(judicial.contributor);
    moduleSlices.push(judicial.graphqlSlice);
    moduleResolvers.push(judicial.graphqlResolvers);
    moduleMcpTools.push(...judicial.mcpTools);
    // API-04: the public GET REST plugin over the SAME usecases (registered
    // with the other module REST plugins after GraphQL).
    judicialRoutes = judicial.restPlugin;
    sitemapSources.push(...judicial.sitemapSources);
    if (deps.judicialUsualCounts === true) {
      const usualCounts = makeUsualCounts({
        db: kernel.db,
        cases: judicial.repos.cases,
        onFailure: (reason) => {
          app.log.warn({ reason }, 'judicial usual counts fail; readers wait for theirs');
        },
      });
      app.addHook('onReady', (done) => {
        usualCounts.start();
        done();
      });
      app.addHook('onClose', (_instance, done) => {
        usualCounts.close();
        done();
      });
    }
  }

  deps.registerContributors?.(kernel);

  // ── GraphQL ────────────────────────────────────────────────────────────────
  const allSlices = [...moduleSlices, ...(deps.graphqlSlices ?? [])];
  const { typeDefs, resolvers } = kernel.buildGraphql(allSlices);
  let mergedResolvers = resolvers;
  for (const r of moduleResolvers) mergedResolvers = deepMergeResolvers(mergedResolvers, r);
  if (deps.graphqlResolvers !== undefined) {
    mergedResolvers = deepMergeResolvers(mergedResolvers, deps.graphqlResolvers);
  }

  // The kernel resolver map is a plain resolver object; @graphql-tools types it
  // as IResolvers. Cast through unknown — shape is correct at runtime.
  const executableSchema = makeExecutableSchema({
    typeDefs,
    resolvers: mergedResolvers as unknown as Record<string, never>,
  });
  // Source texts: every text field of the two modules' types, whichever module returns them.
  for (const texts of [ACT_TEXTS, PARLIAMENT_TEXTS]) {
    maskTextFields(executableSchema, texts);
    refuseMaskedNumbers(executableSchema, texts);
  }
  noteAmounts(executableSchema);
  // Paging access: every gated field of the final schema, root or nested, wrapped once.
  const schema =
    pagingRegistry === undefined
      ? executableSchema
      : guardSchemaPaging(executableSchema, pagingRegistry);

  const isProduction = process.env['NODE_ENV'] === 'production';

  const authContext =
    deps.authProvider === undefined
      ? undefined
      : makeGraphQLContext({ authProvider: deps.authProvider });
  const insLifecycle =
    createInsOperationSession === undefined
      ? undefined
      : makeInsGraphqlLifecycle(app, createInsOperationSession, authContext);
  // Every request also carries its own owning-result guard: resolvers of
  // guarded facts register final decisions that run once execution settled.
  const graphqlContext = withOwningResultGuard(insLifecycle?.context ?? authContext);

  await app.register(mercuriusPlugin, {
    schema,
    path: '/api/v1/graphql',
    graphiql: deps.enableGraphiQL ?? !isProduction,
    allowBatchedQueries: false,
    validationRules: makeGraphQLValidationRules(isProduction),
    // A refused gated list answers `data: null` for the whole operation (no partial data).
    errorFormatter:
      pagingRegistry === undefined
        ? makeGraphQLErrorFormatter(isProduction)
        : withPagingDenialFormatter(makeGraphQLErrorFormatter(isProduction)),
    context: graphqlContext,
  });
  insLifecycle?.registerHooks();
  registerOwningResultFinalizer(app);
  registerGraphqlAccessLog?.(schema);

  if (pnrrRestPlugin !== undefined) {
    await app.register(pnrrRestPlugin, { prefix: '/api/v1/pnrr' });
  }
  // Parliament's only REST route: the cacheable canonical full-transcript read.
  // It serves the SAME usecase output as the `parliamentStenogramSession` GraphQL
  // root and the `get_parliament_stenogram_session` MCP tool, and adds the HTTP
  // caching semantics (ETag / If-None-Match → 304 / Cache-Control) that a POSTed
  // GraphQL query cannot express. Any compression registered on this app applies
  // unchanged — the route sends a plain payload and only sets Vary: Accept-Encoding.
  if (parliamentRoutes !== undefined) {
    await app.register(parliamentRoutes, { prefix: '/api/v1/parliament' });
  }
  // The NGO finder's CSV file: a file cannot travel over GraphQL.
  if (ngoRoutes !== undefined) await app.register(ngoRoutes, { prefix: '/api/v1/ngos' });
  // Legal's REST routes: the TLDF render document/chunk reads (same cacheable
  // pattern; the body never travels over GraphQL).
  if (legalRoutes !== undefined) {
    await app.register(legalRoutes, { prefix: '/api/v1/legal' });
  }
  // Judicial's REST read surface (API-04): GET-only, no-store, the module
  // envelope; the legacy composer exempts only its GET/HEAD prefix from auth.
  if (judicialRoutes !== undefined) {
    await app.register(judicialRoutes, { prefix: '/api/v1/judicial' });
  }
  // Elections' GET metadata reads over the same usecases as its GraphQL/MCP
  // (no-store, the module envelope; a GET/HEAD-only public prefix on api.js).
  if (procurementDaRoutes !== undefined) {
    await app.register(procurementDaRoutes, { prefix: '/api/v1/procurement/da' });
  }
  if (procurementCaRoutes !== undefined) {
    await app.register(procurementCaRoutes, { prefix: '/api/v1/procurement/contract-awards' });
  }
  if (electionsRoutes !== undefined) {
    await app.register(electionsRoutes, { prefix: '/api/v1/elections' });
  }
  if (eurostatRoutes !== undefined) {
    await app.register(eurostatRoutes, { prefix: EUROSTAT_REST_PREFIX });
  }

  // ── Sitemap key lists (owner-approved design and storage, 1 Dec 2026; step 1) ──
  // One per-pod snapshot of every enabled type, built from the modules' candidates through the
  // kernel's guards (the directory rule, the name mask's own natural-person-form function, and for
  // the buyers the name markers and the organization label over the same identity read).
  // Builds start at the pod's first sitemap request, after a random stagger, one at a time.
  const sitemapStore = makeSitemapStore({
    sources: sitemapSources,
    guards: makeSitemapGuards(kernel.db, kernel.naturalPersonForms, kernel.identityRepo),
    logger: app.log,
  });
  app.addHook('onClose', (_instance, done) => {
    sitemapStore.close();
    done();
  });
  registerSitemapRoutes(app, {
    store: sitemapStore,
    limiter: createRateLimiter(SITEMAP_RATE_LIMIT),
  });

  // ── MCP (JSON-RPC over HTTP) ─────────────────────────────────────────────────
  // Direct JSON-RPC dispatch (no SDK hono/socket bridge, which crashes under
  // Fastify with `socket.destroySoon is not a function`). Works under a real
  // listen and inject() alike.
  const extraTools = [...moduleMcpTools, ...(deps.mcpTools ?? [])];
  const shadow = startMcpShadow(app, [...kernel.mcpTools, ...extraTools]);
  const mcpDispatcher = kernel.buildMcpDispatcher(
    extraTools,
    moduleMcpResources,
    pagingRegistry === undefined ? {} : { gateFor: mcpGateFor(pagingRegistry) }
  );

  if (deps.mcpOAuth !== undefined) registerMcpMetadata(app, deps.mcpOAuth);

  // All callers, including linked accounts, get the same
  // per-caller token bucket the searchEntities resolver uses (namespaced key, so
  // the budgets don't collide). One host turn is a handful of requests
  // (initialize, tools/list, tools/call, resources/read), well inside the
  // bucket; shared egress IPs (ChatGPT) may need tuning under real traffic.
  // PROC-VDWQ: a tool result can carry a DA supplier name, so no MCP reply is ever cacheable,
  // including the ones sent before the handler runs (body parsing, a global rate limit).
  app.post('/api/v1/mcp', mcpHttpOptions, async (request, reply) => {
    const observe = shadow?.(request, reply);
    const address = callerAddress(request);
    const limit = address === undefined ? undefined : kernel.rateLimiter.consume(`mcp:${address}`);
    if (limit?.allowed === false) {
      return reply
        .code(429)
        .header('retry-after', String(Math.max(1, Math.ceil(limit.retryAfterMs / 1000))))
        .send({
          jsonrpc: '2.0',
          id: null,
          error: { code: -32000, message: 'Rate limit exceeded — retry later' },
        });
    }
    let denial: { status: 401 | 403; challenge: string } | undefined;
    const response = await mcpDispatcher.dispatch(request.body, {
      ...(deps.mcpOAuth !== undefined && {
        checkConnection: connectionCheck(
          deps.mcpOAuth,
          request.headers.authorization,
          (status, challenge) => {
            denial = { status, challenge };
          }
        ),
      }),
      ...(pagingRegistry !== undefined && {
        pagingIdentity: pagingIdentityOf(request),
        onDenied: () => {
          markPagingDenied(request);
        },
        // The access log's paging fields: the decision the gate applies, on the validated args.
        onPagingDecision: (surface, args, decision) => {
          recordPagingDecision(request, surface, args, decision);
        },
      }),
    });
    observe?.(response);
    if (denial !== undefined)
      return reply.code(denial.status).header('www-authenticate', denial.challenge).send(response);
    if (response === null) return reply.code(202).send();
    if (response.id === null) {
      return reply.code(response.error?.code === -32_600 ? 400 : 503).send(response);
    }
    return reply.code(200).send(response);
  });

  // Streamable HTTP: a client MAY issue GET (server→client SSE stream) or
  // DELETE (session teardown). A stateless JSON server answers 405, not 404.
  const methodNotAllowed = async (_request: unknown, reply: FastifyReply) =>
    reply.code(405).header('allow', 'POST').send();
  app.get('/api/v1/mcp', mcpHttpOptions, methodNotAllowed);
  app.delete('/api/v1/mcp', mcpHttpOptions, methodNotAllowed);

  app.addHook('onClose', async () => {
    await mcpDispatcher.close();
  });

  // ── Agent (optional, authenticated) ──────────────────────────────────────────
  // Consumes the SAME tool definitions as /api/v1/mcp (shared registry, spec
  // §2.4). Dynamic import keeps the AI SDK out of the standalone server graph.
  if (deps.agent !== undefined) {
    const { makeAgentModule } = await import('../modules/agent/index.js');
    const agent = makeAgentModule({
      // In-process tool calls never pass the response hook: their output is CNP-masked here.
      tools: [...kernel.mcpTools, ...moduleMcpTools].map((tool) =>
        withCnpMaskedOutput(tool, {
          hiddenNames: kernel.hiddenNames.read,
          onNamesHidden: (hits) => {
            app.log.info(hits, 'Names hidden');
          },
          onToolError: (toolName) => {
            app.log.error({ toolName }, 'Agent tool failed');
          },
        })
      ),
      userDb: deps.agent.userDb,
      redis: deps.agent.redis,
      authProvider: deps.agent.authProvider,
      config: deps.agent.config,
    });
    if (agent.configuredProviders.length === 0) {
      app.log.warn(
        'Agent surface mounted with NO LLM provider key — /api/v1/agent/chat will return 503'
      );
    }
    await app.register(agent.routesPlugin, { prefix: '/api/v1/agent' });
  }

  const publicDbHealth = async (probe: typeof userDataHealth) => {
    const check = await probe?.();
    // Public status excludes the checker's database error message and connection details.
    return check === undefined ? undefined : { status: check.status, latencyMs: check.latencyMs };
  };

  // ── Health / readiness ───────────────────────────────────────────────────────
  // Liveness must not touch a dependency: the kernel probe bounds each check at
  // 4 s and the user-DB checker at 3 s, longer than a kubelet probe timeout, so a
  // hung Meili/OpenSearch or a saturated pool would restart a healthy process.
  // Kubernetes startup/liveness probes point here; `/api/v1/health` stays as the
  // dependency report and `/api/v1/ready` as the traffic gate.
  app.get('/api/v1/live', { logLevel: 'silent' }, async (_request, reply) => {
    return reply.code(200).send({ status: 'ok' });
  });

  // The public bodies carry status + latency + a coded reason; the raw
  // dependency error (driver message, host names, TLS details) goes to the log
  // only (X/F14).
  const configuredDependencyHealth = async () => {
    const [userDatabase, procurementDatabase, queueRedis] = await Promise.all([
      publicDbHealth(userDataHealth),
      publicDbHealth(procurementDbHealth),
      queueRedisHealth?.check(),
    ]);
    return {
      ...(userDatabase !== undefined && { userDatabase }),
      ...(procurementDatabase !== undefined && { procurementDatabase }),
      ...(queueRedis !== undefined && { queueRedis }),
    };
  };
  // Session check (owner, 1 Dec 2026): 204 or 401, private, no-store, no database read.
  if (deps.authProvider !== undefined) registerAuthSessionRoute(app, deps.authProvider);
  app.get('/api/v1/health', async (_request, reply) => {
    const [report, dependencies] = await Promise.all([
      kernel.health(),
      configuredDependencyHealth(),
    ]);
    const { publicReport, detail } = publicHealthReport(report);
    if (detail.length > 0) app.log.warn({ dependencies: detail }, 'dependency health errors');
    return reply.code(200).send({ ...publicReport, ...dependencies });
  });

  app.get(READY_PATH, { logLevel: 'silent' }, async (_request, reply) => {
    const [postgres, userDatabase, procurementDatabase, queueRedis] = await Promise.all([
      kernel.servingDatabaseReady(),
      userDataReady?.(),
      procurementDbReady?.(),
      queueRedisHealth?.check(),
    ]);
    const pools = {
      postgres,
      ...(userDatabase !== undefined && { userDatabase }),
      ...(procurementDatabase !== undefined && { procurementDatabase }),
    };
    // The queue carries background work: pages are served without it, so its state is only shown.
    const ready = Object.values(pools).every((pool) => pool.ok);
    if (!ready) app.log.warn({ event: 'ready_failed', ...pools }, 'Readiness check failed');
    const { ok: answers, ms: latencyMs, reason } = postgres;
    return reply
      .header('Cache-Control', 'no-store')
      .code(ready ? 200 : 503)
      .send({
        ready,
        overall: ready ? 'healthy' : 'degraded',
        postgres: answers ? { status: 'ok', latencyMs } : { status: 'error', latencyMs, reason },
        ...(userDatabase !== undefined && { userDatabase: publicPoolStatus(userDatabase) }),
        ...(procurementDatabase !== undefined && {
          procurementDatabase: publicPoolStatus(procurementDatabase),
        }),
        ...(queueRedis !== undefined && { queueRedis }),
      });
  });

  return kernel;
};
