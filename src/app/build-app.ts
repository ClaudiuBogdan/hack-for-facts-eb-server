/**
 * Fastify application factory
 * Creates and configures the Fastify instance with all plugins and routes
 */

import { timingSafeEqual } from 'node:crypto';

import rateLimit from '@fastify/rate-limit';
import fastifyLib, { type FastifyInstance, type FastifyError } from 'fastify';
import { err, ok, type Result } from 'neverthrow';

import { resolveBuildPlan, type AppOptions } from './build-plan.js';
import { cnpSafeLogPath, registerCnpMask } from './cnp-mask.js';
// NOTE: `registerRedesignSurface` (and the whole redesign module graph it pulls in)
// is loaded via a dynamic import() inside the feature-gated block below — NOT a
// static import — so that when the kernel config is omitted (unit-test
// servers) the redesign code is never even imported, and an import-time error in
// that subtree can never affect legacy boot.
import { makePublicDebateSelfSendContextLookup } from './public-debate-self-send-context-lookup.js';
import { registerUsageSignals, usageSignalFrameworkErrors } from './usage-signals.js';
import {
  BUDGET_DOCUMENT_INTERACTION_ID,
  DEBATE_REQUEST_INTERACTION_ID,
} from '../common/campaign-user-interactions.js';
import { maskCnpForLog } from '../common/privacy/cnp.js';
import { CacheNamespace, initCache } from '../infra/cache/index.js';
import { systemClock } from '../infra/clock/index.js';
import {
  makeEmailClient,
  makeReceivedEmailFetcher,
  makeWebhookVerifier,
} from '../infra/email/client.js';
import { uuidIds } from '../infra/ids/index.js';
import { registerCors, registerSecurityHeaders } from '../infra/plugins/index.js';
import { makeUnsubscribeTokenSigner } from '../infra/unsubscribe/token.js';
import {
  INSTITUTION_CORRESPONDENCE_REPLY_REVIEW_PENDING_EVENT_TYPE,
  makeDefaultAdminEventRegistry,
  queueAdminEvent,
  startAdminEventRuntime,
  type AdminEventRegistry,
  type AdminEventRuntime,
} from '../modules/admin-events/index.js';
import {
  makeAggregatedLineItemsRepo,
  makePopulationRepo,
} from '../modules/aggregated-line-items/index.js';
import { ANONYMOUS_SESSION, registerSessionCookieCache } from '../modules/auth/index.js';
import { makeAuthMiddleware } from '../modules/auth/shell/middleware/fastify-auth.js';
import { makeClerkCampaignAdminPermissionAuthorizer } from '../modules/campaign-admin/index.js';
import {
  makeCampaignAdminEntitiesRepo,
  makeCampaignAdminEntitiesRoutes,
} from '../modules/campaign-admin-entities/index.js';
import {
  makeAdminReviewedInteractionTriggerDefinition,
  makeCampaignAdminNotificationRoutes,
  makeCampaignNotificationOutboxAuditRepo,
  makeCampaignNotificationRunnablePlanRepo,
  makeCampaignNotificationRunnableTemplateRegistry,
  makeCampaignNotificationTemplatePreviewService,
  makeCampaignNotificationTriggerRegistry,
} from '../modules/campaign-admin-notifications/index.js';
import {
  makeCampaignAdminStatsReader,
  makeCampaignAdminStatsRoutes,
} from '../modules/campaign-admin-stats/index.js';
import { makeCampaignEntityConfigRoutes } from '../modules/campaign-entity-config/index.js';
import {
  makeCampaignSubscriptionStatsReader,
  makeCampaignSubscriptionStatsRoutes,
} from '../modules/campaign-subscription-stats/index.js';
import {
  type ClerkWebhookEventVerifiedHandler,
  makeClerkUserDeletedAnonymizationHandler,
  makeClerkWebhookRoutes,
  makeClerkWebhookVerifier,
} from '../modules/clerk-webhooks/index.js';
import { makeUserDataAnonymizationAdminEmailNotifier } from '../modules/clerk-webhooks/shell/anonymization/admin-email-notifier.js';
import { makeUserDataAnonymizer } from '../modules/clerk-webhooks/shell/anonymization/user-data-anonymizer.js';
import { makeEmailRenderer } from '../modules/email-templates/index.js';
import { makeEntityRepo, makeEntityProfileRepo } from '../modules/entity/index.js';
import {
  makeHealthRoutes,
  makeDbHealthChecker,
  makeCacheHealthChecker,
  type HealthChecker,
} from '../modules/health/index.js';
import {
  createDatabaseError as createCorrespondenceDatabaseError,
  makeCampaignAdminThreadNotificationService,
  makeCampaignAdminInstitutionThreadRoutes,
  makePublicDebateNotificationOrchestrator,
  makeInstitutionCorrespondenceRepo,
  makeInstitutionCorrespondenceResendSideEffect,
  makeOfficialEmailLookup,
  makePlatformSendSuccessEvidenceLookup,
  makePublicDebateTemplateRenderer,
  startCorrespondenceRecoveryRuntime,
  type CorrespondenceRecoveryRuntime,
  type CampaignAdminThreadNotificationService,
  type InstitutionCorrespondenceRepository,
  type InstitutionCorrespondenceError,
  type PublicDebateEntityUpdatePublisher,
  type PublicDebateSelfSendApprovalService,
} from '../modules/institution-correspondence/index.js';
import {
  createDatabaseError as createLearningProgressDatabaseError,
  makeCampaignAdminUserInteractionRoutes,
  makeLearningProgressRoutes,
  makeLearningProgressRepo,
  syncEvents,
  updateInteractionReview,
  type LearningProgressError,
  type PrepareReviewSideEffectsInput,
  type ReviewDecision,
  type ReviewSideEffectPlan,
  type SyncEventsInput,
} from '../modules/learning-progress/index.js';
import { createLearningProgressAutoReviewReuseHook } from '../modules/learning-progress/shell/auto-review-reuse-hook.js';
import { createLearningProgressPostSyncHookRunner } from '../modules/learning-progress/shell/post-sync-hooks.js';
import { NormalizationService } from '../modules/normalization/index.js';
import {
  enqueueTransactionalWelcomeNotification,
  getErrorMessage,
  makeAnafForexebugDigestTriggerRoutes,
  makeBudgetDataFetcher,
  makeBudgetMonthlyYtdTotalsReader,
  makeBudgetPeriodTotalsReader,
  makeClerkUserEmailFetcher,
  makeDeliveryRepo,
  makeExtendedNotificationsRepo,
  makePublicDebateEntityAudienceSummaryReader,
  makeResendEmailSender,
  makeResendWebhookDeliverySideEffect,
  makeTriggerRoutes,
  startNotificationDeliveryRuntime,
  createWeeklyProgressDigestPostSendReconciler,
  type NotificationDeliveryRuntime,
} from '../modules/notification-delivery/index.js';
import {
  ALL_NOTIFICATION_KINDS,
  createValidationError as createNotificationPlatformValidationError,
  makeAnonymizationCheckRepo,
  makeAuditLedgerRepo,
  makeChannelDestinationRepo,
  makeDeliveryAttemptRepo as makePlatformDeliveryAttemptRepo,
  makeDeliveryRepo as makePlatformDeliveryRepo,
  makeDigestBatchRepo,
  makeEmailChannelAdapter,
  makeInboxRoutes,
  makeKindRegistry,
  makeLogicalNotificationRepo,
  makeNotificationEventRepo,
  makePlatformAdminRoutes,
  makePreferenceRepo,
  makePreferenceRoutes,
  makeResendPlatformWebhookSideEffect,
  makeRetentionRunner,
  makeSourceWatermarkRepo,
  makeSubscriptionRepo,
  makeSubscriptionRoutes,
  startNotificationPlatformRuntime,
  type LegacyOutboxReader,
  type LoggerPort as NotificationPlatformLoggerPort,
  type NotificationEventRepo as PlatformNotificationEventRepo,
  type NotificationEventTraceReader,
} from '../modules/notification-platform/index.js';
import {
  type CampaignSubscriptionStatsInvalidator,
  makeNotificationRoutes,
  makeNotificationsRepo,
  makeDeliveriesRepo,
  sha256Hasher,
} from '../modules/notifications/index.js';
import {
  makeResendWebhookEmailEventsRepo,
  makeResendWebhookRoutes,
  combineResendWebhookSideEffects,
} from '../modules/resend-webhooks/index.js';
import {
  makeShareRoutes,
  makeShortLinkRepo,
  noopCache,
  cryptoHasher,
  type ShareConfig,
} from '../modules/share/index.js';
import {
  ALL_USER_DATA_CATEGORIES,
  makeCategoryRegistry,
  makeRedisMutationRateLimiter,
  makeUserDataErasureRepo,
  makeUserDataMaintenanceRuntime,
  makeUserDataAdminReadRepo,
  makeUserDataAdminRoutes,
  makeUserDataMutationRepo,
  makeUserDataOwnerRoutes,
  makeUserDataReadRepo,
  makeUserDataReconciliationRepo,
  makeUserDataStoreEraser,
  type CategoryRegistry,
  type MutationRateLimiterPort,
} from '../modules/user-data/index.js';
import {
  createLearningProgressUserEventSyncHook,
  makeEntityTermsAcceptedUserEventHandler,
  makeEntityTermsAcceptedSyncHandler,
  makePublicDebateRequestUserEventHandler,
  prepareApprovedPublicDebateReviewSideEffects,
  processLearningProgressAppliedEvents,
  startUserEventRuntime,
  type LearningProgressAppliedEventHandler,
  type UserEventHandler,
  type UserEventRuntime,
} from '../modules/user-events/index.js';

export type { AppDeps, AppOptions } from './build-plan.js';

const HEALTH_ROUTE_PATHS = new Set(['/health', '/health/live', '/health/ready']);
// Redesign kernel surface (mounted on the same port when the kernel config is given).
// Public read-only data — the standalone redesign server has no auth — so these are
// exempt from the legacy global auth preHandler.
const REDESIGN_SURFACE_ROUTE_PATHS = new Set([
  '/api/v1/graphql',
  '/api/v1/mcp',
  '/api/v1/live',
  '/api/v1/health',
  '/api/v1/ready',
  // The session check verifies the bearer itself: the legacy middleware must not answer first.
  '/api/v1/auth/session',
]);
// GET/HEAD-only public data prefixes of the redesign REST surface. Every route
// registered under these prefixes is a public read (legal render additionally
// fails closed on privacy_class/render_status in its usecase; judicial is the
// API-04 GET-only read surface). /api/v1/agent/ is deliberately NOT here — it
// is the one authenticated redesign REST prefix.
const REDESIGN_SURFACE_PUBLIC_GET_PREFIXES = [
  '/api/v1/legal/',
  '/api/v1/parliament/',
  '/api/v1/pnrr/',
  '/api/v1/judicial/',
  // Elections metadata reads; the module serves public rows only.
  '/api/v1/elections/',
];
const NOTIFICATION_ADMIN_ROUTE_PREFIX = '/api/v1/admin/notifications';
const WEBHOOK_CLERK_ROUTE_PATH = '/api/v1/webhooks/clerk';
const WEBHOOK_RESEND_ROUTE_PATH = '/api/v1/webhooks/resend';
const NOTIFICATIONS_UNSUBSCRIBE_ROUTE_PREFIX = '/api/v1/notifications/unsubscribe/';
const CAMPAIGN_SUBSCRIPTION_STATS_ROUTE_SUFFIX = '/subscription-stats';
const CAMPAIGN_SUBSCRIPTION_STATS_ROUTE_PREFIX = '/api/v1/campaigns/';
const SHORT_LINK_RESOLVE_ROUTE_PREFIX = '/api/v1/short-links/';
const ADVANCED_MAP_PUBLIC_ROUTE_PREFIX = '/api/v1/advanced-map-analytics/public/';

const makeNotificationPlatformLogger = (
  logger: import('pino').Logger
): NotificationPlatformLoggerPort => ({
  child(bindings) {
    return makeNotificationPlatformLogger(logger.child(bindings));
  },
  debug(message, data) {
    if (data === undefined) logger.debug(message);
    else logger.debug(data, message);
  },
  info(message, data) {
    if (data === undefined) logger.info(message);
    else logger.info(data, message);
  },
  warn(message, data) {
    if (data === undefined) logger.warn(message);
    else logger.warn(data, message);
  },
  error(message, data) {
    if (data === undefined) logger.error(message);
    else logger.error(data, message);
  },
});

const makeUserDataLogger = (logger: import('pino').Logger) => ({
  debug(message: string, context?: Record<string, unknown>) {
    if (context === undefined) logger.debug(message);
    else logger.debug(context, message);
  },
  info(message: string, context?: Record<string, unknown>) {
    if (context === undefined) logger.info(message);
    else logger.info(context, message);
  },
  warn(message: string, context?: Record<string, unknown>) {
    if (context === undefined) logger.warn(message);
    else logger.warn(context, message);
  },
  error(message: string, context?: Record<string, unknown>) {
    if (context === undefined) logger.error(message);
    else logger.error(context, message);
  },
});

const makeUnavailableLegacyOutboxReader = (): LegacyOutboxReader => ({
  listComparisonRecipients: () =>
    Promise.resolve(
      err(
        createNotificationPlatformValidationError(
          'Notification shadow comparison is not available until the Phase 4 legacy reader is implemented'
        )
      )
    ),
});

function combineReviewSideEffectPlans(
  plans: readonly (ReviewSideEffectPlan | null | undefined)[]
): ReviewSideEffectPlan | null {
  const activePlans = plans.filter(
    (plan): plan is ReviewSideEffectPlan => plan !== null && plan !== undefined
  );

  if (activePlans.length === 0) {
    return null;
  }

  return {
    async afterCommit(): Promise<void> {
      for (const plan of activePlans) {
        await plan.afterCommit();
      }
    },
  };
}
const ADVANCED_MAP_DATASET_PUBLIC_ROUTE_PATH = '/api/v1/advanced-map-datasets/public';
const ADVANCED_MAP_DATASET_PUBLIC_ROUTE_PREFIX = '/api/v1/advanced-map-datasets/public/';
const SAFE_ERROR_CODES = new Set([
  'ValidationError',
  'NotFoundError',
  'AuthenticationRequiredError',
  'ForbiddenError',
  'RateLimitExceededError',
  'BadRequestError',
  'ConflictError',
]);
const GENERIC_MESSAGES: Record<number, string> = {
  400: 'Invalid request',
  401: 'Authentication required',
  403: 'Access denied',
  404: 'Resource not found',
  409: 'Conflict with current state',
  422: 'Unprocessable request',
  429: 'Too many requests',
};

/** The path of a request target: everything before its first `?` or a raw `#` (Node accepts both). */
export function getRequestPath(url: string): string {
  const end = url.search(/[?#]/u);
  return end === -1 ? url : url.slice(0, end);
}

function isHealthRoute(url: string): boolean {
  return HEALTH_ROUTE_PATHS.has(getRequestPath(url));
}

function isNotificationAdminRoute(url: string): boolean {
  return getRequestPath(url).startsWith(NOTIFICATION_ADMIN_ROUTE_PREFIX);
}

function isCampaignSubscriptionStatsRoute(url: string): boolean {
  const path = getRequestPath(url);

  return (
    path.startsWith(CAMPAIGN_SUBSCRIPTION_STATS_ROUTE_PREFIX) &&
    path.endsWith(CAMPAIGN_SUBSCRIPTION_STATS_ROUTE_SUFFIX)
  );
}

// Exported for unit tests only — the auth-bypass matrix (method × prefix) is
// pinned in tests/unit/app/global-auth-bypass.test.ts. The kernel surface is
// always mounted since slice 1, so its public routes are always in the matrix.
export function shouldBypassGlobalAuthValidation(
  request: Pick<import('fastify').FastifyRequest, 'method' | 'url'>
): boolean {
  const path = getRequestPath(request.url);

  if (request.method === 'OPTIONS') {
    return true;
  }

  if (isHealthRoute(path)) {
    return true;
  }

  if (isNotificationAdminRoute(path)) {
    return true;
  }

  // Only bypass for the redesign surface when it is actually mounted — with the
  // flag off these paths are unregistered, and an unauthenticated request to
  // them must behave exactly as before the flag existed (401 from the auth
  // middleware, not a 404 short-circuit).
  if (REDESIGN_SURFACE_ROUTE_PATHS.has(path)) {
    return true;
  }

  if (
    (request.method === 'GET' || request.method === 'HEAD') &&
    REDESIGN_SURFACE_PUBLIC_GET_PREFIXES.some((prefix) => path.startsWith(prefix))
  ) {
    return true;
  }

  if (
    path === WEBHOOK_CLERK_ROUTE_PATH ||
    path === WEBHOOK_RESEND_ROUTE_PATH ||
    isCampaignSubscriptionStatsRoute(path) ||
    path.startsWith(NOTIFICATIONS_UNSUBSCRIBE_ROUTE_PREFIX) ||
    path.startsWith(ADVANCED_MAP_PUBLIC_ROUTE_PREFIX) ||
    path === ADVANCED_MAP_DATASET_PUBLIC_ROUTE_PATH ||
    path.startsWith(ADVANCED_MAP_DATASET_PUBLIC_ROUTE_PREFIX)
  ) {
    return true;
  }

  if (
    (request.method === 'GET' || request.method === 'HEAD') &&
    path.startsWith(SHORT_LINK_RESOLVE_ROUTE_PREFIX)
  ) {
    return true;
  }

  return false;
}

function getPublicErrorCode(error: FastifyError, statusCode: number): string {
  if (error.validation != null) {
    return 'ValidationError';
  }

  if (SAFE_ERROR_CODES.has(error.name)) {
    return error.name;
  }

  if (SAFE_ERROR_CODES.has(error.code)) {
    return error.code;
  }

  switch (statusCode) {
    case 400:
    case 422:
      return 'ValidationError';
    case 401:
      return 'AuthenticationRequiredError';
    case 403:
      return 'ForbiddenError';
    case 404:
      return 'NotFoundError';
    case 409:
      return 'ConflictError';
    case 429:
      return 'RateLimitExceededError';
    default:
      return statusCode >= 400 && statusCode < 500 ? 'BadRequestError' : 'InternalServerError';
  }
}

function getLogBindingUserId(request: import('fastify').FastifyRequest): string | undefined {
  const candidate = request.log as unknown as {
    bindings?: () => Record<string, unknown>;
  };

  if (typeof candidate.bindings !== 'function') {
    return undefined;
  }

  const userId = candidate.bindings()['userId'];
  return typeof userId === 'string' && userId.length > 0 ? userId : undefined;
}

function getRequestUserId(request: import('fastify').FastifyRequest): string | undefined {
  const authCandidate = request as unknown as {
    auth?: {
      userId?: unknown;
    };
  };

  const authUserId = authCandidate.auth?.userId;
  if (typeof authUserId === 'string' && authUserId.length > 0) {
    return authUserId;
  }

  return getLogBindingUserId(request);
}

function hasMatchingSpecialRateLimitKey(
  request: import('fastify').FastifyRequest,
  headerName: string | undefined,
  expectedKey: string | undefined
): boolean {
  if (headerName === undefined || expectedKey === undefined || expectedKey === '') {
    return false;
  }

  const providedKey = request.headers[headerName];
  if (typeof providedKey !== 'string') {
    return false;
  }

  const expectedBuffer = Buffer.from(expectedKey, 'utf-8');
  const providedBuffer = Buffer.from(providedKey, 'utf-8');

  if (expectedBuffer.length !== providedBuffer.length) {
    timingSafeEqual(expectedBuffer, expectedBuffer);
    return false;
  }

  return timingSafeEqual(expectedBuffer, providedBuffer);
}

class LearningProgressSyncRollbackError extends Error {
  readonly failure: LearningProgressError;

  constructor(failure: LearningProgressError) {
    super('Learning progress sync transaction rolled back');
    this.failure = failure;
  }
}

/**
 * Creates and configures the Fastify application
 * This is the composition root where all modules are wired together
 */
export const buildApp = async (options: AppOptions = {}): Promise<FastifyInstance> => {
  const { fastifyOptions = {}, deps: inputDeps = {}, version } = options;
  const { deps, features } = resolveBuildPlan(inputDeps);

  const budgetDb = deps.budgetDb;
  const datasetRepo = deps.datasetRepo;
  const config = deps.config;
  const {
    hasBullmqRedisConfig,
    shouldRegisterNotificationAdminRoutes,
    shouldEnqueueClerkWelcomeNotifications,
    shouldStartNotificationWorkers,
    shouldInitializeNotificationDeliveryRuntime,
    shouldInitializeNotificationPlatform,
    shouldInitializeUserDataStore,
    shouldInitializeUserEventRuntime,
    enabledCampaignAdminKeys,
    emailFromAddress,
    funkyEmailFromAddress,
    campaignAuditCcRecipients,
    campaignReplyToAddress,
  } = features;

  // Create Fastify instance
  const app = fastifyLib({
    ...fastifyOptions,
    // Fastify's own request log writes the full URL (query included) before any hook: the custom
    // onRequest/onResponse logs below write the CNP-masked path instead.
    disableRequestLogging: true,
    // A URL the router cannot decode is answered outside the hooks: never echo it (CNP mask),
    // and it carries the usage signals like every other answer.
    frameworkErrors: usageSignalFrameworkErrors,
    routerOptions: {
      maxParamLength: 512,
      ...fastifyOptions.routerOptions,
    },
  });
  if (deps.authProvider !== undefined) registerSessionCookieCache(app);
  // The usage signals before every other hook, plugin and route: one registration covers every
  // legacy route and the redesign surface mounted below.
  registerUsageSignals(app);
  // The CNP mask (owner decision of 30 Nov 2026) before any other hook, plugin or route: every
  // legacy route and the redesign surface mounted below are masked by this one registration.
  registerCnpMask(app);
  const repoLogger = app.log as unknown as import('pino').Logger;

  app.setErrorHandler((error: FastifyError, request, reply) => {
    // The message and stack can echo a caller's input (a header, a body value): CNP-masked.
    request.log.error(
      {
        err: {
          type: error.name,
          code: error.code,
          statusCode: error.statusCode,
          message: maskCnpForLog(error.message),
          stack: maskCnpForLog(error.stack ?? ''),
        },
      },
      'Request error'
    );

    const isProduction = config.server.isProduction;

    if (error.validation != null) {
      return reply.status(400).send({
        ok: false,
        error: 'ValidationError',
        message: 'Request validation failed',
        retryable: false,
        ...(isProduction ? {} : { details: error.validation }),
      });
    }

    if (error.statusCode != null) {
      const statusCode = error.statusCode;
      const isSafeError = SAFE_ERROR_CODES.has(error.name) || SAFE_ERROR_CODES.has(error.code);

      const message =
        isSafeError || statusCode < 500
          ? isProduction
            ? (GENERIC_MESSAGES[statusCode] ?? error.message)
            : error.message
          : isProduction
            ? 'An unexpected error occurred'
            : error.message;

      return reply.status(statusCode).send({
        ok: false,
        error: getPublicErrorCode(error, statusCode),
        message,
        retryable: false,
      });
    }

    return reply.status(500).send({
      ok: false,
      error: 'InternalServerError',
      message: isProduction ? 'An unexpected error occurred' : error.message,
      retryable: false,
    });
  });

  app.setNotFoundHandler((request, reply) => {
    return reply.status(404).send({
      ok: false,
      error: 'NotFoundError',
      message: config.server.isProduction
        ? 'Not found'
        : // The path only, as in the request logs: a query string may carry a personal code.
          `Route ${request.method} ${getRequestPath(request.url)} not found`,
      retryable: false,
    });
  });

  const requestStartTimes = new WeakMap<import('fastify').FastifyRequest, bigint>();
  let notificationDeliveryRuntime: NotificationDeliveryRuntime | undefined;
  let correspondenceRecoveryRuntime: CorrespondenceRecoveryRuntime | undefined;
  let userEventRuntime: UserEventRuntime | undefined;
  let adminEventRuntime: AdminEventRuntime | undefined;
  let adminEventRegistry: AdminEventRegistry | undefined;
  const clerkWebhookEventVerifiedHandlers: ClerkWebhookEventVerifiedHandler[] = [];

  // Emit a consistent completion log where userId is included if auth middleware enriched request.log.
  app.addHook('onRequest', (request, _reply, done) => {
    if (isHealthRoute(request.url)) {
      done();
      return;
    }

    requestStartTimes.set(request, process.hrtime.bigint());

    const userId = getRequestUserId(request);

    app.log.info(
      {
        reqId: request.id,
        req: {
          method: request.method,
          // The path only: a query string can carry a personal code a caller typed (a value the
          // route refuses still arrives in the URL), and request logs are kept. A CNP in the path
          // (percent-encoded too) is masked.
          url: cnpSafeLogPath(request.url),
          host: request.host,
          remoteAddress: request.ip,
          remotePort: request.socket.remotePort,
        },
        ...(userId !== undefined ? { userId } : {}),
      },
      'incoming request'
    );

    done();
  });

  app.addHook('onResponse', (request, reply, done) => {
    if (isHealthRoute(request.url)) {
      done();
      return;
    }

    const startedAt = requestStartTimes.get(request);
    const responseTime =
      startedAt !== undefined ? Number(process.hrtime.bigint() - startedAt) / 1_000_000 : undefined;

    const userId = getRequestUserId(request);

    app.log.info(
      {
        reqId: request.id,
        req: {
          method: request.method,
          // The path only: a query string can carry a personal code a caller typed (a value the
          // route refuses still arrives in the URL), and request logs are kept. A CNP in the path
          // (percent-encoded too) is masked.
          url: cnpSafeLogPath(request.url),
          host: request.host,
          remoteAddress: request.ip,
          remotePort: request.socket.remotePort,
        },
        res: { statusCode: reply.statusCode },
        ...(responseTime !== undefined ? { responseTime } : {}),
        ...(userId !== undefined ? { userId } : {}),
      },
      'request completed'
    );

    done();
  });

  // Register CORS plugin
  await registerCors(app, config);

  // Register security headers plugin (SEC-003)
  await registerSecurityHeaders(app, config);

  // Register global rate limiting
  const rateLimitMax = config.rateLimit.max;
  const rateLimitWindow = config.rateLimit.window;
  const rateLimitSpecialHeader = config.rateLimit.specialHeader;
  const rateLimitSpecialKey = config.rateLimit.specialKey;
  const rateLimitSpecialMax = config.rateLimit.specialMax;

  await app.register(rateLimit, {
    max: (request) => {
      // Allow higher limits only for trusted service-to-service calls.
      if (hasMatchingSpecialRateLimitKey(request, rateLimitSpecialHeader, rateLimitSpecialKey)) {
        return rateLimitSpecialMax;
      }
      return rateLimitMax;
    },
    timeWindow: rateLimitWindow,
  });

  // ─────────────────────────────────────────────────────────────────────────────
  // Initialize Cache Infrastructure
  // ─────────────────────────────────────────────────────────────────────────────
  const { cache, keyBuilder, rawCache } =
    deps.cacheClient ?? initCache({ config: config.cache, logger: repoLogger });
  const campaignSubscriptionStatsCacheInvalidator: CampaignSubscriptionStatsInvalidator = {
    async invalidateCampaign(campaignId) {
      const key = keyBuilder.build(CacheNamespace.CAMPAIGN_SUBSCRIPTION_STATS, campaignId);
      await cache.delete(key);
    },
    async invalidateAll() {
      const prefix = keyBuilder.getPrefix(CacheNamespace.CAMPAIGN_SUBSCRIPTION_STATS);
      await cache.clearByPrefix(prefix);
    },
  };

  app.addHook('onClose', async () => {
    await rawCache.close?.();
  });

  // ─────────────────────────────────────────────────────────────────────────────
  // Create Health Checkers
  // ─────────────────────────────────────────────────────────────────────────────
  // Create checkers from actual infrastructure dependencies.
  // - Database checkers are critical (failure = 503 unhealthy)
  // - Cache checker is non-critical (failure = 200 degraded)
  const infrastructureCheckers: HealthChecker[] = [];

  // Budget database checker (always required)
  infrastructureCheckers.push(makeDbHealthChecker(budgetDb, { name: 'database' }));
  // User database checker (when configured)
  if (deps.userDb !== undefined) {
    infrastructureCheckers.push(makeDbHealthChecker(deps.userDb, { name: 'user-database' }));
  }

  // Cache checker (non-critical)
  infrastructureCheckers.push(makeCacheHealthChecker(rawCache, { name: 'cache' }));

  // Combine infrastructure checkers with any custom checkers from deps
  const allHealthCheckers = [...infrastructureCheckers, ...(deps.healthCheckers ?? [])];

  // Register health routes
  // SECURITY: SEC-009 - Only expose version in non-production environments
  await app.register(
    makeHealthRoutes({
      ...(!config.server.isProduction && version !== undefined && { version }),
      checkers: allHealthCheckers,
    })
  );

  // Setup GraphQL
  // SECURITY: SEC-009 - Only expose version in non-production environments
  // Repositories the platform modules still read (notification delivery,
  // campaign admin, institution correspondence, the map routes until slice 1
  // commit 4, the INS dataset-request routes until commit 5). The legacy
  // GraphQL surface that used to be assembled here was retired on 2026-09-09
  // (review INS-01 / slice 1): the kernel serves /api/v1/graphql.
  const rawPopulationRepo = makePopulationRepo(budgetDb);
  const normalizationService = await NormalizationService.create(datasetRepo);
  const rawAggregatedLineItemsRepo = makeAggregatedLineItemsRepo(budgetDb);
  const entityRepo = makeEntityRepo(budgetDb);
  const entityProfileRepo = makeEntityProfileRepo(budgetDb);
  // ─────────────────────────────────────────────────────────────────────────────
  // Optionally mount the redesign kernel surface on the SAME port (/api/v1/*)
  // ─────────────────────────────────────────────────────────────────────────────
  // Mounted whenever the kernel config is provided (api.ts makes it mandatory;
  // unit tests of the legacy composer may omit it and then serve no GraphQL).
  //
  // Registered in an ENCAPSULATED child scope so its Mercurius instance, hooks and
  // decorators stay in a sibling context of the legacy REST routes (the legacy
  // Mercurius endpoint this once had to avoid colliding with is gone since slice 1).
  // The surface reuses the legacy global CORS (no second CORS) and is mounted with
  // GraphiQL disabled. The kernel pg pool is lazy and Meili/OpenSearch capability
  // probing degrades rather than throwing, so unavailable Chronos services do not
  // fail boot; a mount error itself DOES fail the boot (there is no legacy-only
  // fallback any more).
  if (deps.redesignKernelConfig !== undefined) {
    const redesignKernelConfig = deps.redesignKernelConfig;
    const redesignClientBaseUrl = deps.redesignClientBaseUrl;
    // Dynamic import: the redesign module graph is only loaded when the kernel config is given.
    const { registerRedesignSurface } = await import('./build-redesign-app.js');

    // Agent surface deps (docs/AGENT-MODULE-SPEC.md): needs the user DB, the
    // Clerk auth provider, and (optionally) Redis for quota counters. Auth on
    // /api/v1/agent/* is enforced INSIDE the agent plugin (strict Clerk), so
    // the paths need no entry in the global-auth bypass set.
    let agentDeps: import('./build-redesign-app.js').RedesignAgentDeps | undefined;
    if (config.agent.enabled) {
      const redisUrl = config.redis.url;
      const redisConfigured = redisUrl !== undefined && redisUrl !== '';
      if (config.server.isProduction && !redisConfigured) {
        app.log.error('AGENT_ENABLED without REDIS_URL in production — agent surface NOT mounted');
      } else if (deps.userDb !== undefined && deps.authProvider !== undefined) {
        let agentRedis: import('ioredis').Redis | null = null;
        if (redisConfigured) {
          const { Redis } = await import('ioredis');
          const redisClient = new Redis(redisUrl, {
            ...(config.redis.password !== undefined && config.redis.password !== ''
              ? { password: config.redis.password }
              : {}),
            lazyConnect: true,
            maxRetriesPerRequest: 2,
          });
          redisClient.on('error', (error) => {
            app.log.warn({ err: error }, 'Agent quota Redis connection error');
          });
          app.addHook('onClose', async () => {
            await redisClient.quit().catch(() => {
              redisClient.disconnect();
            });
          });
          agentRedis = redisClient;
        } else {
          app.log.warn('AGENT_ENABLED without REDIS_URL — using in-memory quota counters');
        }
        agentDeps = {
          userDb: deps.userDb,
          redis: agentRedis,
          authProvider: deps.authProvider,
          config: {
            clientBaseUrl:
              redesignClientBaseUrl ?? config.cors.clientBaseUrl ?? 'https://transparenta.eu',
            adaptiveTools: config.agent.adaptiveTools,
            dailyTokenBudget: config.agent.dailyTokenBudget,
            unlimitedUserIds: config.agent.unlimitedUserIds,
            ...(config.agent.anthropicApiKey !== undefined && {
              anthropicApiKey: config.agent.anthropicApiKey,
            }),
            ...(config.agent.openaiApiKey !== undefined && {
              openaiApiKey: config.agent.openaiApiKey,
            }),
            ...(config.agent.openrouterApiKey !== undefined && {
              openrouterApiKey: config.agent.openrouterApiKey,
            }),
            tierModels: {
              ...(config.agent.chatModel !== undefined && { chat: config.agent.chatModel }),
              ...(config.agent.titleModel !== undefined && { title: config.agent.titleModel }),
              ...(config.agent.researchModel !== undefined && {
                research: config.agent.researchModel,
              }),
            },
          },
        };
      } else {
        app.log.warn(
          'AGENT_ENABLED=true but USER_DATABASE_URL or Clerk auth is not configured — agent surface NOT mounted'
        );
      }
    }

    const trimmedClerkSecretKey = config.auth.clerkSecretKey?.trim();
    const embeddedStoreClerkSecretKey =
      trimmedClerkSecretKey === undefined || trimmedClerkSecretKey === ''
        ? undefined
        : trimmedClerkSecretKey;
    await app.register(async (child) => {
      try {
        await registerRedesignSurface(child, {
          kernelConfig: redesignKernelConfig,
          ...(deps.redesignComposition !== undefined && {
            procurement: deps.redesignComposition.procurement,
            ngoRegistryEnabled: deps.redesignComposition.ngoRegistryEnabled ?? false,
            publicEnterprisesEnabled: deps.redesignComposition.publicEnterprisesEnabled ?? false,
            anafSecondaryLinksEnabled: deps.redesignComposition.anafSecondaryLinksEnabled ?? false,
            electionsEnabled: deps.redesignComposition.electionsEnabled ?? false,
            judicialCasesByActEnabled: deps.redesignComposition.judicialCasesByActEnabled ?? false,
            ...(deps.redesignComposition.legalSearch !== undefined && {
              legalSearch: deps.redesignComposition.legalSearch,
            }),
            ...(deps.redesignComposition.parliamentSearch !== undefined && {
              parliamentSearch: deps.redesignComposition.parliamentSearch,
            }),
            ...(deps.redesignComposition.legalSource !== undefined && {
              legalSource: deps.redesignComposition.legalSource,
            }),
          }),
          // Disabled to avoid a duplicate `GET /graphiql` route (legacy owns it).
          enableGraphiQL: false,
          // The INS kernel module (`ins-native`, in the default composition)
          // serves the INS roots on /api/v1/graphql; the S1-7 interim mount of
          // the legacy INS module ended with review INS-01 (2026-09-09).
          logLevel: config.logger.level,
          ...(redesignClientBaseUrl !== undefined && { clientBaseUrl: redesignClientBaseUrl }),
          ...(agentDeps !== undefined && { agent: agentDeps }),
          // Auth context for the redesign GraphQL: verified bearer → authenticated
          // resolver context; missing/invalid → anonymous. Never a 401 here.
          ...(deps.authProvider !== undefined && { authProvider: deps.authProvider }),
          // Saved maps / uploaded datasets and INS dataset requests live in the
          // legacy-owned user DB; the surface registers those routes over it (no
          // second webhook receiver, no second pool owner).
          ...(deps.userDb !== undefined && {
            embeddedUserStore: {
              userDb: deps.userDb,
              // The Clerk user.deleted receiver only registers with its signing
              // secret; the INS route refuses user-linked PII without it.
              userDeletionHandlerConfigured: config.auth.clerkWebhookSigningSecret !== undefined,
              // The root @fastify/rate-limit (RATE_LIMIT_MAX + special key) already
              // covers owner/grouped-series traffic, as it did for the legacy routes.
              ownerRateLimiter: false,
              ...(embeddedStoreClerkSecretKey === undefined
                ? {}
                : { clerkSecretKey: embeddedStoreClerkSecretKey }),
            },
          }),
          ...(deps.registerRedesignContributors !== undefined && {
            registerContributors: deps.registerRedesignContributors,
          }),
        });
        child.log.info(
          'Redesign surface mounted on this port at /api/v1/graphql (+ /api/v1/mcp, /api/v1/health, /api/v1/ready)'
        );
      } catch (error) {
        // Fail closed: the surface is explicitly enabled here, so a boot that
        // silently continues legacy-only would drop /api/v1/graphql and
        // /api/v1/mcp while readiness reports healthy. A schema collision
        // (e.g. ins-native beside the interim INS slice) is exactly this path.
        child.log.error({ err: error }, 'Failed to mount the enabled redesign surface');
        throw error;
      }
    });
  }

  // ─────────────────────────────────────────────────────────────────────────────
  // Setup Notifications Module (REST API)
  // ─────────────────────────────────────────────────────────────────────────────
  // Notifications requires userDb to be configured for repositories.
  // Auth middleware requires authProvider - if not configured, protected routes will fail.
  if (deps.userDb !== undefined) {
    const userDb = deps.userDb;

    // Add global auth middleware for REST routes
    if (deps.authProvider !== undefined) {
      // Full auth middleware with token verification
      const authMiddleware = makeAuthMiddleware({ authProvider: deps.authProvider });
      app.addHook('preHandler', async (request, reply) => {
        if (shouldBypassGlobalAuthValidation(request)) {
          request.auth = ANONYMOUS_SESSION;
          return;
        }

        await (authMiddleware as (req: typeof request, rep: typeof reply) => Promise<void>)(
          request,
          reply
        );
      });
    } else {
      // Fallback: set anonymous session when no auth provider configured
      // This allows routes to be registered but protected endpoints will return 401
      app.addHook('preHandler', (request, _reply, done) => {
        request.auth = ANONYMOUS_SESSION;
        done();
      });
    }

    // Create notification repositories
    const notificationsRepo = makeNotificationsRepo({
      db: userDb,
      logger: repoLogger,
      campaignSubscriptionStatsInvalidator: campaignSubscriptionStatsCacheInvalidator,
    });
    const userDataStoreOverrides = deps.userDataStoreOverrides;
    let userDataStoreRegistry: CategoryRegistry | undefined;
    let userDataStoreEraser: ReturnType<typeof makeUserDataStoreEraser> | undefined;
    if (shouldInitializeUserDataStore) {
      const registryResult = makeCategoryRegistry(
        userDataStoreOverrides?.categories ?? ALL_USER_DATA_CATEGORIES
      );
      if (registryResult.isErr()) {
        throw new Error(`User Data Store category registry is invalid: ${registryResult.error}`);
      }
      userDataStoreRegistry = registryResult.value;
      userDataStoreEraser = makeUserDataStoreEraser({
        erasurePort: userDataStoreOverrides?.erasurePort ?? makeUserDataErasureRepo({ db: userDb }),
        registry: userDataStoreRegistry,
      });
    }
    const userDataAnonymizer = makeUserDataAnonymizer({
      db: userDb,
      logger: repoLogger,
      ...(userDataStoreEraser === undefined ? {} : { userDataStoreEraser }),
      ...(config.email.enabled
        ? {
            adminNotifier: makeUserDataAnonymizationAdminEmailNotifier({
              emailSender: makeEmailClient({
                apiKey: config.email.apiKey ?? '',
                fromAddress: funkyEmailFromAddress ?? emailFromAddress ?? '',
                logger: repoLogger,
              }),
              recipientEmail: funkyEmailFromAddress ?? emailFromAddress ?? '',
              unsubscribeUrl: config.notifications.apiBaseUrl,
              logger: repoLogger,
            }),
          }
        : {}),
    });
    clerkWebhookEventVerifiedHandlers.push(
      makeClerkUserDeletedAnonymizationHandler({
        userDataAnonymizer,
        logger: repoLogger,
      })
    );
    const extendedNotificationsRepo = makeExtendedNotificationsRepo({
      db: userDb,
      logger: repoLogger,
    });
    const publicDebateEntityAudienceSummaryReader = makePublicDebateEntityAudienceSummaryReader({
      db: userDb,
      logger: repoLogger,
    });
    const deliveriesRepo = makeDeliveriesRepo({ db: userDb, logger: repoLogger });
    const deliveryRepo = makeDeliveryRepo({ db: userDb, logger: repoLogger });
    const learningProgressRepo = makeLearningProgressRepo({ db: userDb, logger: repoLogger });
    const emailRenderer = makeEmailRenderer({ logger: repoLogger });
    const emailEventsRepo =
      config.email.webhookSecret !== undefined
        ? makeResendWebhookEmailEventsRepo({
            db: userDb,
            logger: repoLogger,
          })
        : undefined;
    const resendWebhookSideEffects: {
      handle(input: {
        event: import('../modules/resend-webhooks/index.js').ResendEmailWebhookEvent;
        storedEvent: import('../modules/resend-webhooks/index.js').StoredResendEmailEvent;
      }): Promise<void>;
    }[] = [];
    const userEventHandlers: UserEventHandler[] = [];
    const learningProgressSyncHooks: {
      name: string;
      run(input: {
        userId: string;
        events: readonly import('../modules/learning-progress/index.js').LearningProgressEvent[];
      }): Promise<void>;
    }[] = [];
    let learningProgressOnSyncEventsApplied:
      | ((input: {
          userId: string;
          events: readonly import('../modules/learning-progress/index.js').LearningProgressEvent[];
        }) => Promise<void>)
      | undefined;
    let prepareLearningProgressReviewSideEffects:
      | ((
          input: PrepareReviewSideEffectsInput
        ) => Promise<
          Result<
            ReviewSideEffectPlan | null,
            LearningProgressError | InstitutionCorrespondenceError
          >
        >)
      | undefined;
    let prepareLearningProgressReviewedInteractionSideEffects:
      | ((
          input: PrepareReviewSideEffectsInput
        ) => Promise<Result<ReviewSideEffectPlan | null, LearningProgressError>>)
      | undefined;

    learningProgressSyncHooks.push({
      name: 'auto-review-reuse',
      run: createLearningProgressAutoReviewReuseHook({
        repo: learningProgressRepo,
        logger: repoLogger,
      }),
    });
    let correspondenceRepo: InstitutionCorrespondenceRepository | undefined;
    let publicDebateUpdatePublisher: PublicDebateEntityUpdatePublisher | undefined;
    let campaignAdminThreadNotificationService: CampaignAdminThreadNotificationService | undefined;

    const unsubscribeSecret = config.notifications.unsubscribeHmacSecret?.trim() ?? '';
    const tokenSigner = makeUnsubscribeTokenSigner(unsubscribeSecret);
    const weeklyProgressDigestPostSendReconciler = createWeeklyProgressDigestPostSendReconciler({
      learningProgressRepo,
      logger: repoLogger,
    });

    // Register notification routes
    await app.register(
      makeNotificationRoutes({
        notificationsRepo,
        deliveriesRepo,
        tokenSigner,
        hasher: sha256Hasher,
      })
    );

    // INS dataset requests (POST /api/ins/dataset-requests) are registered by
    // the kernel surface over `embeddedUserStore` (slice 1 commit 5): the
    // catalog check reads the native INS repository.

    const campaignSubscriptionStatsReader = makeCampaignSubscriptionStatsReader({
      userDb,
      budgetDb,
      logger: repoLogger,
      cache,
      keyBuilder,
    });

    await app.register(
      makeCampaignSubscriptionStatsRoutes({
        reader: campaignSubscriptionStatsReader,
      })
    );

    if (shouldInitializeNotificationDeliveryRuntime) {
      const createNotificationDeliveryRuntime =
        deps.notificationDeliveryRuntimeFactory ?? startNotificationDeliveryRuntime;

      notificationDeliveryRuntime = await createNotificationDeliveryRuntime({
        redisUrl: config.jobs.redisUrl ?? '',
        bullmqPrefix: config.jobs.prefix,
        logger: repoLogger,
        concurrency: config.jobs.concurrency,
        intervalMinutes: config.jobs.notificationRecoverySweepIntervalMinutes,
        thresholdMinutes: config.jobs.notificationStuckSendingThresholdMinutes,
        ...(config.jobs.redisPassword !== undefined
          ? { redisPassword: config.jobs.redisPassword }
          : {}),
        ...(shouldStartNotificationWorkers
          ? {
              workerDeps: {
                deliveryRepo,
                notificationsRepo: extendedNotificationsRepo,
                userEmailFetcher: makeClerkUserEmailFetcher({
                  secretKey: config.auth.clerkSecretKey ?? '',
                  logger: repoLogger,
                }),
                emailSender: makeResendEmailSender({
                  sender: makeEmailClient({
                    apiKey: config.email.apiKey ?? '',
                    fromAddress: emailFromAddress ?? '',
                    logger: repoLogger,
                  }),
                  ...(funkyEmailFromAddress !== undefined && funkyEmailFromAddress !== ''
                    ? {
                        campaignSender: makeEmailClient({
                          apiKey: config.email.apiKey ?? '',
                          fromAddress: funkyEmailFromAddress,
                          logger: repoLogger,
                        }),
                      }
                    : {}),
                }),
                tokenSigner,
                dataFetcher: makeBudgetDataFetcher({
                  entityRepo,
                  entityProfileRepo,
                  periodTotalsReader: makeBudgetPeriodTotalsReader({
                    budgetDb,
                    logger: repoLogger,
                  }),
                  monthlyYtdTotalsReader: makeBudgetMonthlyYtdTotalsReader({
                    budgetDb,
                    logger: repoLogger,
                  }),
                  aggregatedLineItemsRepo: rawAggregatedLineItemsRepo,
                  normalization: normalizationService,
                  populationRepo: rawPopulationRepo,
                  datasetRepo,
                  logger: repoLogger,
                }),
                emailRenderer,
                platformBaseUrl: config.notifications.platformBaseUrl,
                apiBaseUrl: config.notifications.apiBaseUrl,
                environment: config.server.isProduction
                  ? 'production'
                  : config.server.isDevelopment
                    ? 'development'
                    : 'test',
                weeklyProgressDigestPostSendReconciler,
                maxSendRps: config.email.maxRps,
              },
            }
          : {}),
      });

      if (
        shouldRegisterNotificationAdminRoutes &&
        config.notifications.triggerApiKey !== undefined
      ) {
        await app.register(
          makeTriggerRoutes({
            collectQueue: notificationDeliveryRuntime.collectQueue,
            notificationsRepo: extendedNotificationsRepo,
            triggerApiKey: config.notifications.triggerApiKey,
            logger: repoLogger,
          }),
          { prefix: NOTIFICATION_ADMIN_ROUTE_PREFIX }
        );

        await app.register(
          makeAnafForexebugDigestTriggerRoutes({
            notificationsRepo: extendedNotificationsRepo,
            deliveryRepo,
            composeJobScheduler: notificationDeliveryRuntime.composeJobScheduler,
            triggerApiKey: config.notifications.triggerApiKey,
            logger: repoLogger,
          }),
          { prefix: NOTIFICATION_ADMIN_ROUTE_PREFIX }
        );
      }

      if (shouldEnqueueClerkWelcomeNotifications) {
        const composeJobScheduler = notificationDeliveryRuntime.composeJobScheduler;
        clerkWebhookEventVerifiedHandlers.push(async ({ event, svixId }) => {
          if (event.type !== 'user.created') {
            return;
          }

          const userId = typeof event.data['id'] === 'string' ? event.data['id'].trim() : '';
          if (userId.length === 0) {
            repoLogger.warn(
              { svixId, eventType: event.type },
              'Skipping Clerk welcome enqueue because user id is missing'
            );
            return;
          }

          const registeredAt = new Date(event.timestamp);
          if (Number.isNaN(registeredAt.getTime())) {
            repoLogger.warn(
              { svixId, eventType: event.type, timestamp: event.timestamp },
              'Skipping Clerk welcome enqueue because timestamp is invalid'
            );
            return;
          }

          const enqueueResult = await enqueueTransactionalWelcomeNotification(
            {
              deliveryRepo,
              composeJobScheduler,
            },
            {
              runId: `clerk-${svixId}`,
              source: 'clerk_webhook.user_created',
              sourceEventId: svixId,
              userId,
              registeredAt: registeredAt.toISOString(),
            }
          );

          if (enqueueResult.isErr()) {
            throw new Error(getErrorMessage(enqueueResult.error));
          }
        });
      }
    }

    // ─────────────────────────────────────────────────────────────────────────
    // Setup Notification Platform (feature-gated runtime + REST + webhooks)
    // ─────────────────────────────────────────────────────────────────────────
    if (shouldInitializeNotificationPlatform) {
      const registryResult = makeKindRegistry(ALL_NOTIFICATION_KINDS);
      if (registryResult.isErr()) {
        throw new Error(
          `Notification platform kind registry is invalid: ${registryResult.error.message}`
        );
      }

      const platformLogger = makeNotificationPlatformLogger(repoLogger);
      const platformOverrides = deps.notificationPlatformOverrides;
      const platformWorkerDeps =
        platformOverrides?.workerDeps ??
        (() => {
          const events = makeNotificationEventRepo(userDb);
          const watermarks = makeSourceWatermarkRepo(userDb);
          const subscriptions = makeSubscriptionRepo(userDb);
          const preferences = makePreferenceRepo(userDb);
          const logicalNotifications = makeLogicalNotificationRepo(userDb);
          const deliveries = makePlatformDeliveryRepo(userDb);
          const attempts = makePlatformDeliveryAttemptRepo(userDb);
          const destinations = makeChannelDestinationRepo(userDb);
          const digests = makeDigestBatchRepo(userDb);
          const audit = makeAuditLedgerRepo(userDb);
          const retentionRunner = makeRetentionRunner(userDb);
          const emailAdapter = makeEmailChannelAdapter({
            emailClient: makeEmailClient({
              apiKey: config.email.apiKey ?? '',
              fromAddress: emailFromAddress ?? '',
              logger: repoLogger,
            }),
            emailRenderer,
            tokenSigner,
            userEmailFetcher: makeClerkUserEmailFetcher({
              secretKey: config.auth.clerkSecretKey ?? '',
              logger: repoLogger,
            }),
            fingerprintSecret: config.notificationPlatform.destinationFingerprintSecret ?? '',
            fromAddress: emailFromAddress ?? '',
            platformBaseUrl: config.notifications.platformBaseUrl,
            apiBaseUrl: config.notifications.apiBaseUrl,
            logger: platformLogger,
          });

          return {
            events,
            watermarks,
            subscriptions,
            preferences,
            anonymization: makeAnonymizationCheckRepo(userDb),
            logicalNotifications,
            deliveries,
            attempts,
            destinations,
            digests,
            audit,
            registry: registryResult.value,
            channelAdapters: new Map([['email', emailAdapter] as const]),
            // Phase 3/4 domain modules add their EventSourcePort adapters here.
            eventSources: [],
            retention: {
              applyRetention: (input) =>
                retentionRunner.applyRetention({
                  now: input.now,
                  batchLimit: config.notificationPlatform.retentionBatchLimit,
                }),
            },
            clock: systemClock,
            ids: uuidIds,
            maxSendRps: config.notificationPlatform.maxSendRps,
          };
        })();

      const createNotificationPlatformRuntime =
        deps.notificationPlatformRuntimeFactory ?? startNotificationPlatformRuntime;
      const notificationPlatformRuntime = await createNotificationPlatformRuntime({
        redisUrl: config.jobs.redisUrl ?? '',
        bullmqPrefix: config.jobs.prefix,
        logger: repoLogger,
        concurrency: config.jobs.concurrency,
        ingestionScanIntervalSeconds: config.notificationPlatform.ingestionScanSeconds,
        recoveryScanIntervalMinutes: config.notificationPlatform.recoveryScanMinutes,
        digestSweepIntervalMinutes: config.notificationPlatform.digestSweepMinutes,
        recoveryThresholdMinutes: config.notificationPlatform.recoveryThresholdMinutes,
        workerDeps: platformWorkerDeps,
        ...(config.jobs.redisPassword === undefined
          ? {}
          : { redisPassword: config.jobs.redisPassword }),
      });
      let runtimeStopped = false;
      const stopNotificationPlatformRuntime = async (): Promise<void> => {
        if (runtimeStopped) {
          return;
        }
        runtimeStopped = true;
        await notificationPlatformRuntime.stop();
      };
      app.addHook('onClose', stopNotificationPlatformRuntime);

      try {
        const routeDeps = {
          ...platformWorkerDeps,
          logger: platformLogger,
        };
        const subjectAuthorizers =
          platformOverrides?.subjectAuthorizers ?? new Map<string, never>();

        await app.register(makeInboxRoutes(routeDeps));
        await app.register(
          makeSubscriptionRoutes({
            ...routeDeps,
            subjectAuthorizers,
          })
        );
        await app.register(makePreferenceRoutes(routeDeps));

        const adminEvents = platformWorkerDeps.events as PlatformNotificationEventRepo &
          NotificationEventTraceReader;
        const adminPermissionAuthorizer =
          platformOverrides?.adminPermissionAuthorizer ??
          makeClerkCampaignAdminPermissionAuthorizer({
            secretKey: config.auth.clerkSecretKey ?? '',
            logger: repoLogger,
          });
        const makeAdminRoutes = platformOverrides?.adminRoutesFactory ?? makePlatformAdminRoutes;

        await app.register(
          makeAdminRoutes({
            ...routeDeps,
            events: adminEvents,
            deliveries: platformWorkerDeps.deliveries,
            sendScheduler: notificationPlatformRuntime.sendScheduler,
            legacyOutboxReader:
              platformOverrides?.legacyOutboxReader ?? makeUnavailableLegacyOutboxReader(),
            permissionAuthorizer: adminPermissionAuthorizer,
          })
        );

        resendWebhookSideEffects.push(
          makeResendPlatformWebhookSideEffect({
            deliveries: platformWorkerDeps.deliveries,
            destinations: platformWorkerDeps.destinations,
            audit: platformWorkerDeps.audit,
            clock: platformWorkerDeps.clock,
            ids: platformWorkerDeps.ids,
            logger: platformLogger,
            fingerprintSecret: config.notificationPlatform.destinationFingerprintSecret ?? '',
          })
        );
      } catch (error) {
        try {
          await stopNotificationPlatformRuntime();
        } catch (stopError) {
          repoLogger.error(
            { err: stopError },
            'Failed to stop notification platform runtime after boot failure'
          );
        }
        throw error;
      }
    }

    // ───────────────────────────────────────────────────────────────────────
    // Setup User Data Store v2 (feature-gated REST surface)
    // ───────────────────────────────────────────────────────────────────────
    if (shouldInitializeUserDataStore) {
      const overrides = userDataStoreOverrides;
      const registry = userDataStoreRegistry;
      if (registry === undefined) throw new Error('User Data Store registry was not initialized');
      const logger = makeUserDataLogger(repoLogger);
      const mutationPort =
        overrides?.mutationPort ?? makeUserDataMutationRepo({ db: userDb, clock: systemClock });
      const readPort = overrides?.readPort ?? makeUserDataReadRepo({ db: userDb });
      const adminReadPort =
        overrides?.adminReadPort ?? makeUserDataAdminReadRepo({ db: userDb, registry });

      let rateLimiter: MutationRateLimiterPort;
      if (overrides?.rateLimiter !== undefined) {
        rateLimiter = overrides.rateLimiter;
      } else {
        const redisUrl = config.redis.url ?? config.jobs.redisUrl;
        if (redisUrl === undefined || redisUrl === '') {
          repoLogger.warn('User Data Store has no Redis connection; mutations will fail open');
          rateLimiter = { consume: () => Promise.resolve(ok({ allowed: true as const })) };
        } else {
          const { Redis } = await import('ioredis');
          const redis = new Redis(redisUrl, {
            ...(config.redis.password === undefined || config.redis.password === ''
              ? config.jobs.redisPassword === undefined
                ? {}
                : { password: config.jobs.redisPassword }
              : { password: config.redis.password }),
            lazyConnect: true,
            maxRetriesPerRequest: 2,
          });
          redis.on('error', (error) => {
            repoLogger.warn({ err: error }, 'User Data Store Redis connection error');
          });
          app.addHook('onClose', async () => {
            await redis.quit().catch(() => {
              redis.disconnect();
            });
          });
          rateLimiter = makeRedisMutationRateLimiter({ redis, logger: repoLogger });
        }
      }

      const permissionAuthorizer =
        overrides?.adminPermissionAuthorizer ??
        makeClerkCampaignAdminPermissionAuthorizer({
          secretKey: config.auth.clerkSecretKey ?? '',
          logger: repoLogger,
        });
      const routeDeps = {
        registry,
        mutationPort,
        readPort,
        adminReadPort,
        rateLimiter,
        ids: overrides?.ids ?? uuidIds,
        logger,
      };
      await app.register(makeUserDataOwnerRoutes(routeDeps));
      await app.register(makeUserDataAdminRoutes({ ...routeDeps, permissionAuthorizer }));

      if (hasBullmqRedisConfig) {
        const reconciliationPort =
          overrides?.reconciliationPort ??
          makeUserDataReconciliationRepo({ db: userDb, clock: systemClock });
        const runtimeFactory =
          overrides?.maintenanceRuntimeFactory ?? makeUserDataMaintenanceRuntime;
        const maintenanceRuntime = await runtimeFactory({
          redisUrl: config.jobs.redisUrl ?? '',
          bullmqPrefix: config.jobs.prefix,
          mutationPort,
          reconciliationPort,
          clock: systemClock,
          logger: repoLogger,
          config: {
            receiptCleanupCron: config.userDataStore.receiptCleanupCron,
            reconcileMinutes: config.userDataStore.reconcileMinutes,
          },
          ...(config.jobs.redisPassword === undefined
            ? {}
            : { redisPassword: config.jobs.redisPassword }),
        });
        app.addHook('onClose', async () => maintenanceRuntime.stop());
      }
    }

    if (notificationDeliveryRuntime?.composeJobScheduler !== undefined) {
      userEventHandlers.push(
        makeEntityTermsAcceptedUserEventHandler({
          learningProgressRepo,
          notificationsRepo,
          extendedNotificationsRepo,
          deliveryRepo,
          composeJobScheduler: notificationDeliveryRuntime.composeJobScheduler,
          entityRepo,
          logger: repoLogger,
        })
      );
    }

    const createLearningProgressSyncHandlers = (
      db: Parameters<typeof makeNotificationsRepo>[0]['db'],
      campaignSubscriptionStatsInvalidatorOverride?: CampaignSubscriptionStatsInvalidator
    ): readonly LearningProgressAppliedEventHandler[] => [
      makeEntityTermsAcceptedSyncHandler({
        notificationsRepo: makeNotificationsRepo({
          db,
          logger: repoLogger,
          ...(campaignSubscriptionStatsInvalidatorOverride !== undefined
            ? {
                campaignSubscriptionStatsInvalidator: campaignSubscriptionStatsInvalidatorOverride,
              }
            : {}),
        }),
        hasher: sha256Hasher,
        logger: repoLogger,
      }),
    ];

    const learningProgressSyncEventsWithSideEffects = async (input: SyncEventsInput) => {
      try {
        const deferredCampaignSubscriptionStatsInvalidation = {
          invalidatedCampaignIds: new Set<string>(),
          shouldInvalidateAll: false,
        };

        const value = await userDb.transaction().execute(async (transaction) => {
          const transactionalLearningProgressRepo = makeLearningProgressRepo({
            db: transaction,
            logger: repoLogger,
          });

          const syncResult = await syncEvents({ repo: transactionalLearningProgressRepo }, input);

          if (syncResult.isErr()) {
            throw new LearningProgressSyncRollbackError(syncResult.error);
          }

          if (syncResult.value.appliedEvents.length > 0) {
            await processLearningProgressAppliedEvents(
              {
                handlers: createLearningProgressSyncHandlers(transaction, {
                  invalidateCampaign(campaignId) {
                    if (deferredCampaignSubscriptionStatsInvalidation.shouldInvalidateAll) {
                      return Promise.resolve();
                    }

                    deferredCampaignSubscriptionStatsInvalidation.invalidatedCampaignIds.add(
                      campaignId
                    );
                    return Promise.resolve();
                  },
                  invalidateAll() {
                    deferredCampaignSubscriptionStatsInvalidation.shouldInvalidateAll = true;
                    deferredCampaignSubscriptionStatsInvalidation.invalidatedCampaignIds.clear();
                    return Promise.resolve();
                  },
                }),
                logger: repoLogger,
              },
              {
                userId: input.userId,
                events: syncResult.value.appliedEvents,
              }
            );
          }

          return syncResult.value;
        });

        if (deferredCampaignSubscriptionStatsInvalidation.shouldInvalidateAll) {
          await campaignSubscriptionStatsCacheInvalidator.invalidateAll();
        } else {
          for (const campaignId of deferredCampaignSubscriptionStatsInvalidation.invalidatedCampaignIds) {
            await campaignSubscriptionStatsCacheInvalidator.invalidateCampaign(campaignId);
          }
        }

        return ok(value);
      } catch (error) {
        if (error instanceof LearningProgressSyncRollbackError) {
          return err(error.failure);
        }

        return err(
          createLearningProgressDatabaseError(
            'Failed to execute learning progress sync with synchronous side effects',
            error
          )
        );
      }
    };

    const publicDebateSelfSendApprovalService: PublicDebateSelfSendApprovalService = {
      async approvePendingRecord({ userId, recordKey }) {
        const recordResult = await learningProgressRepo.getRecord(userId, recordKey);
        if (recordResult.isErr()) {
          return err(
            createCorrespondenceDatabaseError(
              'Failed to load learning progress record for self-send approval',
              recordResult.error
            )
          );
        }

        const recordRow = recordResult.value;
        if (recordRow?.record.phase !== 'pending') {
          return ok(undefined);
        }

        const reviewResult = await updateInteractionReview(
          { repo: learningProgressRepo },
          {
            userId,
            recordKey,
            expectedUpdatedAt: recordRow.updatedAt,
            status: 'approved',
            actor: {
              actor: 'system',
              actorSource: 'user_event_worker',
            },
          }
        );

        if (reviewResult.isErr()) {
          if (
            reviewResult.error.type === 'ConflictError' &&
            reviewResult.error.message.includes('is no longer reviewable because it is not pending')
          ) {
            return ok(undefined);
          }

          return err(
            createCorrespondenceDatabaseError(
              'Failed to approve self-send learning progress record',
              reviewResult.error
            )
          );
        }

        return ok(undefined);
      },
    };

    const publicDebateComposeJobScheduler = notificationDeliveryRuntime?.composeJobScheduler;

    // ─────────────────────────────────────────────────────────────────────────
    // Setup Institution Correspondence Module (Admin REST API + Webhook Side Effects)
    // ─────────────────────────────────────────────────────────────────────────
    if (config.email.enabled) {
      const emailApiKey = config.email.apiKey ?? '';

      correspondenceRepo = makeInstitutionCorrespondenceRepo({
        db: userDb,
        logger: repoLogger,
      });
      const correspondenceRepoInstance = correspondenceRepo;
      const emailSender = makeEmailClient({
        apiKey: emailApiKey,
        fromAddress: funkyEmailFromAddress ?? '',
        logger: repoLogger,
      });
      const correspondenceTemplateRenderer = makePublicDebateTemplateRenderer();
      const officialEmailLookup = makeOfficialEmailLookup({
        db: budgetDb,
        logger: repoLogger,
      });
      const selfSendContextLookup = makePublicDebateSelfSendContextLookup({
        db: userDb,
        logger: repoLogger,
      });
      const platformSendSuccessEvidenceLookup = makePlatformSendSuccessEvidenceLookup({
        db: userDb,
        logger: repoLogger,
      });
      const receivedEmailFetcher = makeReceivedEmailFetcher({
        apiKey: emailApiKey,
        fromAddress: funkyEmailFromAddress ?? '',
        logger: repoLogger,
      });
      const correspondenceInboxAddress = campaignReplyToAddress ?? '';
      if (publicDebateComposeJobScheduler === undefined) {
        throw new Error(
          'Public debate correspondence requires notification delivery compose scheduling.'
        );
      }

      const publicDebateNotificationOrchestrator = makePublicDebateNotificationOrchestrator({
        repo: correspondenceRepoInstance,
        entityRepo,
        notificationsRepo,
        extendedNotificationsRepo,
        deliveryRepo,
        composeJobScheduler: publicDebateComposeJobScheduler,
        hasher: sha256Hasher,
        campaignAuditCcRecipients,
        logger: repoLogger,
      });
      campaignAdminThreadNotificationService = makeCampaignAdminThreadNotificationService({
        entityRepo,
        audienceSummaryReader: publicDebateEntityAudienceSummaryReader,
        extendedNotificationsRepo,
        deliveryRepo,
        composeJobScheduler: publicDebateComposeJobScheduler,
        logger: repoLogger,
      });
      publicDebateUpdatePublisher = publicDebateNotificationOrchestrator.updatePublisher;
      const publicDebateSubscriptionService =
        publicDebateNotificationOrchestrator.subscriptionService;
      const adminReviewedInteractionTrigger = makeAdminReviewedInteractionTriggerDefinition({
        learningProgressRepo,
        extendedNotificationsRepo,
        deliveryRepo,
        composeJobScheduler: publicDebateComposeJobScheduler,
        entityRepo,
        platformBaseUrl: config.notifications.platformBaseUrl,
      });

      userEventHandlers.push(
        makePublicDebateRequestUserEventHandler({
          learningProgressRepo,
          entityRepo,
          entityProfileRepo,
          repo: correspondenceRepoInstance,
          emailSender,
          templateRenderer: correspondenceTemplateRenderer,
          auditCcRecipients: campaignAuditCcRecipients,
          platformBaseUrl: config.notifications.platformBaseUrl,
          captureAddress: correspondenceInboxAddress,
          subscriptionService: publicDebateSubscriptionService,
          updatePublisher: publicDebateUpdatePublisher,
          logger: repoLogger,
        })
      );

      prepareLearningProgressReviewSideEffects = async (input) => {
        const approvedSideEffectPlanResult = await prepareApprovedPublicDebateReviewSideEffects(
          {
            learningProgressRepo,
            entityRepo,
            entityProfileRepo,
            repo: correspondenceRepoInstance,
            emailSender,
            templateRenderer: correspondenceTemplateRenderer,
            auditCcRecipients: campaignAuditCcRecipients,
            platformBaseUrl: config.notifications.platformBaseUrl,
            captureAddress: correspondenceInboxAddress,
            subscriptionService: publicDebateSubscriptionService,
            ...(publicDebateUpdatePublisher !== undefined
              ? { updatePublisher: publicDebateUpdatePublisher }
              : {}),
          },
          input
        );

        if (approvedSideEffectPlanResult.isErr()) {
          return approvedSideEffectPlanResult;
        }

        if (prepareLearningProgressReviewedInteractionSideEffects === undefined) {
          return approvedSideEffectPlanResult;
        }

        if (!input.sendNotification) {
          return approvedSideEffectPlanResult;
        }

        const reviewedInteractionPlanResult =
          await prepareLearningProgressReviewedInteractionSideEffects(input);

        if (reviewedInteractionPlanResult.isErr()) {
          return reviewedInteractionPlanResult;
        }

        return ok(
          combineReviewSideEffectPlans([
            approvedSideEffectPlanResult.value,
            reviewedInteractionPlanResult.value,
          ])
        );
      };

      prepareLearningProgressReviewedInteractionSideEffects = async (input) => {
        if (!input.sendNotification) {
          return ok(null);
        }

        const directItems: ReviewDecision[] = [];

        for (const item of input.items) {
          const rowResult = await learningProgressRepo.getRecord(item.userId, item.recordKey);
          if (rowResult.isErr()) {
            return err(rowResult.error);
          }

          const row = rowResult.value;
          if (row?.record.scope.type !== 'entity') {
            continue;
          }

          if (row.record.interactionId === BUDGET_DOCUMENT_INTERACTION_ID) {
            directItems.push(item);
            continue;
          }

          if (
            row.record.interactionId === DEBATE_REQUEST_INTERACTION_ID &&
            item.status === 'rejected'
          ) {
            directItems.push(item);
          }
        }

        if (directItems.length === 0) {
          return ok(null);
        }

        return ok({
          async afterCommit(): Promise<void> {
            for (const item of directItems) {
              const executionResult = await adminReviewedInteractionTrigger.execute({
                campaignKey: input.campaignKey,
                triggerId: adminReviewedInteractionTrigger.triggerId,
                actorUserId: input.reviewerUserId,
                payload: {
                  userId: item.userId,
                  recordKey: item.recordKey,
                },
              });

              if (executionResult.isErr()) {
                throw new Error(executionResult.error.message, {
                  cause: executionResult.error,
                });
              }
            }
          },
        });
      };

      if (hasBullmqRedisConfig && adminEventRuntime === undefined) {
        const createAdminEventRuntime = deps.adminEventRuntimeFactory ?? startAdminEventRuntime;

        adminEventRuntime = await createAdminEventRuntime({
          redisUrl: config.jobs.redisUrl ?? '',
          bullmqPrefix: config.jobs.prefix,
          logger: repoLogger,
          ...(config.jobs.redisPassword !== undefined
            ? { redisPassword: config.jobs.redisPassword }
            : {}),
        });

        adminEventRegistry = makeDefaultAdminEventRegistry({
          institutionCorrespondenceRepo: correspondenceRepoInstance,
          updatePublisher: publicDebateNotificationOrchestrator.updatePublisher,
        });
      }

      const pendingReplyAdminEventHook =
        adminEventRegistry !== undefined && adminEventRuntime !== undefined
          ? (() => {
              const registry = adminEventRegistry;
              const queue = adminEventRuntime.queue;

              return async (eventInput: { threadId: string; basedOnEntryId: string }) => {
                const queueResult = await queueAdminEvent(
                  {
                    registry,
                    queue,
                  },
                  {
                    eventType: INSTITUTION_CORRESPONDENCE_REPLY_REVIEW_PENDING_EVENT_TYPE,
                    payload: eventInput,
                  }
                );
                if (queueResult.isErr()) {
                  throw new Error(queueResult.error.message);
                }
              };
            })()
          : undefined;

      resendWebhookSideEffects.push(
        makeInstitutionCorrespondenceResendSideEffect({
          repo: correspondenceRepoInstance,
          officialEmailLookup,
          selfSendContextLookup,
          selfSendApprovalService: publicDebateSelfSendApprovalService,
          emailEventsRepo:
            emailEventsRepo ??
            makeResendWebhookEmailEventsRepo({
              db: userDb,
              logger: repoLogger,
            }),
          receivedEmailFetcher,
          captureAddress: correspondenceInboxAddress,
          auditCcRecipients: campaignAuditCcRecipients,
          updatePublisher: publicDebateUpdatePublisher,
          ...(pendingReplyAdminEventHook !== undefined
            ? { onPendingReplyCreated: pendingReplyAdminEventHook }
            : {}),
          logger: repoLogger,
        })
      );

      if (hasBullmqRedisConfig) {
        const createCorrespondenceRecoveryRuntime =
          deps.correspondenceRecoveryRuntimeFactory ?? startCorrespondenceRecoveryRuntime;

        correspondenceRecoveryRuntime = await createCorrespondenceRecoveryRuntime({
          redisUrl: config.jobs.redisUrl ?? '',
          bullmqPrefix: config.jobs.prefix,
          repo: correspondenceRepoInstance,
          evidenceLookup: platformSendSuccessEvidenceLookup,
          notificationsRepo: extendedNotificationsRepo,
          deliveryRepo,
          updatePublisher: publicDebateUpdatePublisher,
          logger: repoLogger,
          intervalMinutes: config.jobs.notificationRecoverySweepIntervalMinutes,
          thresholdMinutes: config.jobs.notificationStuckSendingThresholdMinutes,
          ...(config.jobs.redisPassword !== undefined
            ? { redisPassword: config.jobs.redisPassword }
            : {}),
        });
      }
    }

    if (shouldInitializeUserEventRuntime) {
      const createUserEventRuntime = deps.userEventRuntimeFactory ?? startUserEventRuntime;

      userEventRuntime = await createUserEventRuntime({
        redisUrl: config.jobs.redisUrl ?? '',
        bullmqPrefix: config.jobs.prefix,
        logger: repoLogger,
        concurrency: config.jobs.concurrency,
        handlers: userEventHandlers,
        ...(config.jobs.redisPassword !== undefined
          ? { redisPassword: config.jobs.redisPassword }
          : {}),
      });

      learningProgressSyncHooks.push({
        name: 'user-events',
        run: createLearningProgressUserEventSyncHook({
          publisher: userEventRuntime.publisher,
          logger: repoLogger,
        }),
      });
    }

    if (learningProgressSyncHooks.length > 0) {
      learningProgressOnSyncEventsApplied = createLearningProgressPostSyncHookRunner({
        hooks: learningProgressSyncHooks,
        logger: repoLogger,
      });
    }

    // ─────────────────────────────────────────────────────────────────────────
    // Setup Notification Delivery Module (Background Jobs + Webhooks)
    // ─────────────────────────────────────────────────────────────────────────
    // This module handles the delivery pipeline for email notifications:
    // - BullMQ workers for collect/compose/send
    // - REST endpoints for manual trigger and webhook ingestion
    // - Shared startup: any process with BullMQ configured runs producers and workers
    //
    // The shared runtime now owns the BullMQ queues, workers, and recovery scheduler.
    // Admin trigger routes are mounted under /api/v1/admin/notifications and protected
    // by the existing API key plus Istio's /api/v1/admin/ ingress block.
    if (config.email.webhookSecret !== undefined) {
      const webhookVerifier = makeWebhookVerifier({
        webhookSecret: config.email.webhookSecret,
        logger: repoLogger,
      });

      resendWebhookSideEffects.push(
        makeResendWebhookDeliverySideEffect({
          deliveryRepo,
          notificationsRepo,
          logger: repoLogger,
          weeklyProgressDigestPostSendReconciler,
        })
      );

      const resendWebhookSideEffect = combineResendWebhookSideEffects(
        resendWebhookSideEffects,
        repoLogger
      );

      await app.register(
        makeResendWebhookRoutes({
          webhookVerifier,
          emailEventsRepo:
            emailEventsRepo ??
            makeResendWebhookEmailEventsRepo({
              db: userDb,
              logger: repoLogger,
            }),
          logger: repoLogger,
          ...(resendWebhookSideEffect !== undefined ? { sideEffect: resendWebhookSideEffect } : {}),
        })
      );

      app.log.info('Resend webhook endpoint enabled at /api/v1/webhooks/resend');
    }

    // ─────────────────────────────────────────────────────────────────────────
    // Setup Learning Progress Module (REST API)
    // ─────────────────────────────────────────────────────────────────────────
    // Register learning progress routes
    await app.register(
      makeLearningProgressRoutes({
        learningProgressRepo,
        syncEventsWithSideEffects: learningProgressSyncEventsWithSideEffects,
        ...(learningProgressOnSyncEventsApplied !== undefined
          ? { onSyncEventsApplied: learningProgressOnSyncEventsApplied }
          : {}),
      })
    );

    // Spec: docs/specs/specs-202604110932-campaign-admin-fail-closed-authorization.md
    if (enabledCampaignAdminKeys.length > 0) {
      const campaignAdminClerkSecret = config.auth.clerkSecretKey?.trim() ?? '';

      if (prepareLearningProgressReviewSideEffects === undefined) {
        throw new Error(
          'Campaign admin routes require public debate correspondence wiring when the campaign admin API is enabled.'
        );
      }

      if (correspondenceRepo === undefined) {
        throw new Error(
          'Campaign admin notification routes require public debate correspondence wiring when the campaign admin API is enabled.'
        );
      }

      if (publicDebateComposeJobScheduler === undefined) {
        throw new Error(
          'Campaign admin notification routes require notification delivery compose scheduling when the campaign admin API is enabled.'
        );
      }

      if (campaignAdminThreadNotificationService === undefined) {
        throw new Error(
          'Campaign admin routes require thread notification service wiring when the campaign admin API is enabled.'
        );
      }

      const campaignAdminPermissionAuthorizer = makeClerkCampaignAdminPermissionAuthorizer({
        secretKey: campaignAdminClerkSecret,
        logger: repoLogger,
      });
      const campaignAdminEnabledKeys =
        enabledCampaignAdminKeys as readonly import('../modules/learning-progress/index.js').CampaignAdminCampaignKey[];
      const campaignAdminEntitiesRepository = makeCampaignAdminEntitiesRepo({
        db: userDb,
        entityRepo,
        logger: repoLogger,
      });

      await app.register(
        makeCampaignAdminUserInteractionRoutes({
          learningProgressRepo,
          entityRepo,
          entityProfileRepo,
          enabledCampaignKeys: campaignAdminEnabledKeys,
          permissionAuthorizer: campaignAdminPermissionAuthorizer,
          platformBaseUrl: config.notifications.platformBaseUrl,
          prepareReviewSideEffects: prepareLearningProgressReviewSideEffects,
        })
      );

      await app.register(
        makeCampaignAdminEntitiesRoutes({
          enabledCampaignKeys: campaignAdminEnabledKeys,
          permissionAuthorizer: campaignAdminPermissionAuthorizer,
          entitiesRepository: campaignAdminEntitiesRepository,
          platformBaseUrl: config.notifications.platformBaseUrl,
        })
      );

      await app.register(
        makeCampaignEntityConfigRoutes({
          learningProgressRepo,
          entityRepo,
          enabledCampaignKeys: campaignAdminEnabledKeys,
          permissionAuthorizer: campaignAdminPermissionAuthorizer,
        })
      );

      await app.register(
        makeCampaignAdminInstitutionThreadRoutes({
          repo: correspondenceRepo,
          entityRepo,
          notificationService: campaignAdminThreadNotificationService,
          enabledCampaignKeys: campaignAdminEnabledKeys,
          permissionAuthorizer: campaignAdminPermissionAuthorizer,
        })
      );

      await app.register(
        makeCampaignAdminStatsRoutes({
          enabledCampaignKeys: campaignAdminEnabledKeys,
          permissionAuthorizer: campaignAdminPermissionAuthorizer,
          reader: makeCampaignAdminStatsReader({
            userDb,
            learningProgressRepo,
            entitiesRepository: campaignAdminEntitiesRepository,
            entityRepo,
            logger: repoLogger,
          }),
        })
      );

      await app.register(
        makeCampaignAdminNotificationRoutes({
          enabledCampaignKeys: campaignAdminEnabledKeys,
          permissionAuthorizer: campaignAdminPermissionAuthorizer,
          auditRepository: makeCampaignNotificationOutboxAuditRepo({
            db: userDb,
            logger: repoLogger,
          }),
          triggerRegistry: makeCampaignNotificationTriggerRegistry({
            learningProgressRepo,
            notificationsRepo,
            extendedNotificationsRepo,
            deliveryRepo,
            composeJobScheduler: publicDebateComposeJobScheduler,
            entityRepo,
            correspondenceRepo,
            campaignAdminThreadNotificationService,
            platformBaseUrl: config.notifications.platformBaseUrl,
          }),
          runnableTemplateRegistry: makeCampaignNotificationRunnableTemplateRegistry({
            learningProgressRepo,
            extendedNotificationsRepo,
            deliveryRepo,
            composeJobScheduler: publicDebateComposeJobScheduler,
            entityRepo,
            platformBaseUrl: config.notifications.platformBaseUrl,
          }),
          planRepository: makeCampaignNotificationRunnablePlanRepo({
            db: userDb,
            logger: repoLogger,
          }),
          templatePreviewService: makeCampaignNotificationTemplatePreviewService({
            logger: repoLogger,
            renderer: emailRenderer,
          }),
        })
      );
    }

    // ─────────────────────────────────────────────────────────────────────────
    // Setup Share Module (REST API)
    // ─────────────────────────────────────────────────────────────────────────
    const shortLinkRepo = makeShortLinkRepo({ db: userDb, logger: repoLogger });

    // Build share config from app config
    const shareConfig: ShareConfig = {
      allowedOrigins: [
        ...(config.cors.allowedOrigins
          ?.split(',')
          .map((s) => s.trim())
          .filter(Boolean) ?? []),
        ...(config.cors.clientBaseUrl !== undefined ? [config.cors.clientBaseUrl] : []),
        ...(config.cors.publicClientBaseUrl !== undefined ? [config.cors.publicClientBaseUrl] : []),
      ],
      publicBaseUrl: config.cors.publicClientBaseUrl ?? config.cors.clientBaseUrl ?? '',
      dailyLimit: config.shortLinks.dailyLimit,
      cacheTtlSeconds: config.shortLinks.cacheTtlSeconds,
    };

    // Register share routes
    await app.register(
      makeShareRoutes({
        shortLinkRepo,
        cache: noopCache, // Using noop cache - share links are cached at DB level
        hasher: cryptoHasher,
        config: shareConfig,
      })
    );

    // The advanced-map routes (datasets, saved maps, grouped series) are served
    // by the kernel surface's native provider (`embeddedUserStore` in the mount below;
    // slice 1 commit 4, 2026-09-09). Their legacy composition over the budget-viz
    // repos is gone.
  }

  if (config.auth.clerkWebhookSigningSecret !== undefined) {
    const clerkWebhookVerifier = makeClerkWebhookVerifier({
      signingSecret: config.auth.clerkWebhookSigningSecret,
      logger: repoLogger,
    });
    const onClerkWebhookEventVerified =
      clerkWebhookEventVerifiedHandlers.length > 0
        ? async (input: Parameters<ClerkWebhookEventVerifiedHandler>[0]) => {
            for (const handler of clerkWebhookEventVerifiedHandlers) {
              await handler(input);
            }
          }
        : undefined;

    await app.register(
      makeClerkWebhookRoutes({
        webhookVerifier: clerkWebhookVerifier,
        logger: repoLogger,
        ...(onClerkWebhookEventVerified !== undefined
          ? { onEventVerified: onClerkWebhookEventVerified }
          : {}),
      })
    );

    app.log.info('Clerk webhook endpoint enabled at /api/v1/webhooks/clerk');
  }

  if (notificationDeliveryRuntime !== undefined) {
    app.addHook('onClose', async () => {
      await notificationDeliveryRuntime.stop();
    });
  }

  if (correspondenceRecoveryRuntime !== undefined) {
    app.addHook('onClose', async () => {
      await correspondenceRecoveryRuntime.stop();
    });
  }

  if (userEventRuntime !== undefined) {
    app.addHook('onClose', async () => {
      await userEventRuntime.stop();
    });
  }

  if (adminEventRuntime !== undefined) {
    app.addHook('onClose', async () => {
      await adminEventRuntime.stop();
    });
  }

  return app;
};

/**
 * Build app and prepare it (await all plugins)
 */
export const createApp = async (options: AppOptions = {}): Promise<FastifyInstance> => {
  const app = await buildApp(options);
  await app.ready();
  return app;
};
