import { randomUUID } from 'node:crypto';

import { defaultFieldResolver, getOperationAST, type GraphQLSchema } from 'graphql';

import {
  accessIdentityChannelRequested,
  openAccessIdentityChannel,
  type AccessIdentityChannel,
} from './access-identity-channel.js';
import { pagingAccessOf } from './paging-guard.js';
import { createProductionObserver, expensiveField, type Observe } from './rate-observation.js';
import {
  formattedGraphQLErrorsOf,
  graphqlErrorCategories,
  type GraphQLErrorCategory,
} from '../infra/graphql/security.js';
import { GRAPHQL_ERROR_CODE } from '../modules/shared/index.js';

import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { MercuriusContext } from 'mercurius';

type AccessContext = Partial<Pick<MercuriusContext, 'reply'>>;

export type AccessLogMode = 'synthetic' | 'production';

const graphqlPath = '/api/v1/graphql';
const correlationHeader = 'x-transparenta-synthetic-request-id';
const methods = new Set([
  'GET',
  'HEAD',
  'POST',
  'PUT',
  'DELETE',
  'CONNECT',
  'OPTIONS',
  'TRACE',
  'PATCH',
  'QUERY',
]);
const hosts = new Set([
  'transparenta.eu',
  'api.transparenta.eu',
  'prod-chronos.transparenta.eu',
  'prod-chronos-api.transparenta.eu',
  'hack-for-facts-eb-server.transparenta-eu-prod.svc.cluster.local',
]);
const routeGroups = [
  '/api/v1/agent',
  '/api/v1/budget',
  '/api/v1/campaigns',
  '/api/v1/ins',
  '/api/v1/judicial',
  '/api/v1/legal',
  '/api/v1/mcp',
  '/api/v1/notifications',
  '/api/v1/parliament',
  '/api/v1/pnrr',
  '/api/v1/procurement',
  '/api/v1/short-links',
];
const roots = new Set([
  'health',
  'entityAnalytics',
  'budgetAggregateByClassification',
  'budgetAggregateTimeseries',
  'company',
  'companyFinancials',
  'companyAnalysisRecords',
  'companyAnalysisStats',
  'insDataset',
  'insObservations',
  'parliamentStenogramSession',
  'pnrrEntity',
  'pnrrOverview',
  'pnrrProjects',
  'pnrrCurrentRelease',
  'pnrrProjectFacets',
  'procurementDaPurchases',
  'procurementDaRelease',
  'procurementContract',
  'procurementContractAwardWinnerSummary',
  'procurementContractAwardsByWinner',
  'procurementContracts',
  'procurementDirectAcquisition',
  'procurementDirectAcquisitions',
  'procurementProcedure',
  'procurementProcedures',
  'procurementBreakdown',
  'procurementRecords',
  'procurementSeries',
  'procurementStats',
  'procurementSupplierRecords',
]);

/**
 * A Clerk account ID as the verifier returns it. Anything else is never sent, even when verified.
 * The launcher and the collector check the same pattern.
 */
const VERIFIED_USER_ID = /^user_[A-Za-z0-9]{1,64}$/u;

/** The bound of the logged gated-read counts (the launcher and the collector check it too). */
const PAGING_COUNT_MAX = 100_000;

/**
 * The values of `graphql.error.code` (the collector checks the same list). Several distinct values
 * in one response are MULTIPLE; anything else is OTHER.
 */
const ERROR_CODES: ReadonlySet<string> = new Set([
  'AUTH_REQUIRED',
  'UNAUTHENTICATED',
  'FORBIDDEN',
  'BAD_USER_INPUT',
  'INVALID_INPUT',
  'NOT_FOUND',
  'RATE_LIMITED',
  'QUOTA_EXCEEDED',
  'SERVICE_UNAVAILABLE',
  'INTERNAL_SERVER_ERROR',
  'GRAPHQL_PARSE_FAILED',
  'GRAPHQL_VALIDATION_FAILED',
  'TIMEOUT',
  'BAD_GATEWAY',
  'GATEWAY_TIMEOUT',
  'RELEASE_MISMATCH',
]);

/**
 * Kernel error types some resolvers put in `extensions.code` (the population roots), read as the
 * kernel's own code for them (GRAPHQL_ERROR_CODE) where that is unambiguous and in the vocabulary.
 * `Timeout` is not: the kernel answers it as GATEWAY_TIMEOUT and the INS roots as TIMEOUT.
 */
const AMBIGUOUS_TYPES: ReadonlySet<string> = new Set(['Timeout']);
const TYPE_CODES: ReadonlyMap<string, string> = new Map(
  Object.entries(GRAPHQL_ERROR_CODE).filter(
    ([type, code]) => !AMBIGUOUS_TYPES.has(type) && ERROR_CODES.has(code)
  )
);

/**
 * One error's value: its refusal stage, else its category when the vocabulary has it (or the
 * kernel's code of a kernel error type), else OTHER.
 */
function errorCodeOf({ category, stage }: GraphQLErrorCategory): string {
  if (stage === 'parse') return 'GRAPHQL_PARSE_FAILED';
  if (stage === 'validation') return 'GRAPHQL_VALIDATION_FAILED';
  if (ERROR_CODES.has(category)) return category;
  return TYPE_CODES.get(category) ?? 'OTHER';
}

/** A response's `graphql.error.code`: nothing without errors, MULTIPLE for distinct values. */
function graphqlErrorCode(errors: readonly GraphQLErrorCategory[]): string | undefined {
  const codes = new Set(errors.map(errorCodeOf));
  if (codes.size > 1) return 'MULTIPLE';
  return codes.values().next().value;
}

interface GraphqlAccess {
  heavyFields: number;
  operation: 'query' | 'mutation' | 'subscription' | 'unknown';
  outcome: 'success' | 'error' | 'rejected';
  fields: Set<string>;
  /**
   * The categories of the final result's errors, once Mercurius resolved the operation; undefined
   * for a request it refused before execution (then the formatter's categories are read).
   */
  errors?: readonly GraphQLErrorCategory[];
}

function operationName(input: unknown): string | undefined {
  if (typeof input !== 'object' || input === null || !('operationName' in input)) return undefined;
  return typeof input.operationName === 'string' ? input.operationName : undefined;
}

function routeGroup(route: string | undefined): string {
  if (route === undefined) return 'unmatched';
  if (route === graphqlPath) return route;
  return routeGroups.find((group) => route === group || route.startsWith(group + '/')) ?? 'other';
}

function bodySize(header: unknown): number | undefined {
  const size =
    typeof header === 'string' && /^[0-9]{1,10}$/u.test(header) ? Number(header) : header;
  return typeof size === 'number' && Number.isSafeInteger(size) && size >= 0 && size <= 2147483647
    ? size
    : undefined;
}

/**
 * The paging fields of a production row (the paging guard's record of the request): the most
 * significant gated read and the counts of all of them. Nothing when no gated read was decided.
 */
function pagingFields(request: FastifyRequest): Record<string, string | number | boolean> {
  const access = pagingAccessOf(request);
  const attempt = access?.representative;
  if (access === undefined || attempt === undefined || access.attemptCount < 1) return {};
  return {
    'paging.surface': attempt.surface,
    'paging.transport': attempt.transport,
    'paging.decision': attempt.decision,
    'paging.attempts': Math.min(access.attemptCount, PAGING_COUNT_MAX),
    'paging.denied': Math.min(access.deniedCount, PAGING_COUNT_MAX),
    ...(attempt.page !== undefined && { 'paging.page': attempt.page }),
    ...(attempt.offset !== undefined && { 'paging.offset': attempt.offset }),
    ...(attempt.pageSize !== undefined && { 'paging.page_size': attempt.pageSize }),
    ...(attempt.effectivePageSize !== undefined && {
      'paging.effective_page_size': attempt.effectivePageSize,
    }),
    ...(attempt.cursorPresent !== undefined && { 'paging.cursor_present': attempt.cursorPresent }),
  };
}

/** The account the paging hook verified for this request's own session, when it is one. */
function verifiedUserIdOf(request: FastifyRequest): string | undefined {
  const access = pagingAccessOf(request);
  const userId = access?.identity === 'user' ? access.verifiedUserId : undefined;
  return typeof userId === 'string' && VERIFIED_USER_ID.test(userId) ? userId : undefined;
}

export interface AccessLogOptions {
  /**
   * Production only: where rows of verified sessions go with their account ID. Defaults to the
   * launcher's private pipe when it set the flag; without a channel no row carries an ID.
   */
  readonly identityChannel?: AccessIdentityChannel;
  readonly observe?: Observe;
}

/** Register the HTTP hooks before routes, then GraphQL hooks after the result finalizer. */
export function registerAccessLog(
  app: FastifyInstance,
  mode: AccessLogMode,
  options: AccessLogOptions = {}
): (schema: GraphQLSchema) => void {
  const synthetic = mode === 'synthetic';
  const observe = synthetic
    ? undefined
    : (options.observe ?? createProductionObserver(app, process.env));
  const requests = new WeakMap<FastifyRequest, { id: string; graphql?: GraphqlAccess }>();
  let identityChannel: AccessIdentityChannel | undefined;
  if (!synthetic) {
    identityChannel =
      options.identityChannel ??
      openAccessIdentityChannel(() => {
        app.log.warn({ accessIdentityChannel: 'failed' }, 'Access identity channel closed');
      });
    if (options.identityChannel === undefined && accessIdentityChannelRequested()) {
      // One ID-free startup line: an unavailable pipe means rows of verified sessions carry no ID.
      if (identityChannel === undefined) {
        app.log.warn({ accessIdentityChannel: 'unavailable' }, 'Access identity channel');
      } else {
        app.log.info({ accessIdentityChannel: 'open' }, 'Access identity channel');
      }
    }
  }

  app.addHook('onRequest', (request, reply, done) => {
    const route = request.routeOptions.url;
    if (
      route !== '/api/v1/health' &&
      route !== '/api/v1/ready' &&
      route !== '/api/v1/live' &&
      route !== '/metrics'
    ) {
      const id = randomUUID();
      requests.set(request, {
        id,
        ...(route === graphqlPath && {
          graphql: {
            operation: 'unknown',
            outcome: 'rejected',
            fields: new Set<string>(),
            heavyFields: 0,
          },
        }),
      });
      if (synthetic && route === graphqlPath && request.method === 'POST')
        reply.header(correlationHeader, id);
    }
    done();
  });

  app.addHook('onResponse', async (request, reply) => {
    const access = requests.get(request);
    if (access !== undefined) {
      const host = request.headers.host?.split(':', 1)[0]?.toLowerCase() ?? '';
      const size =
        request.method === 'HEAD' || reply.statusCode === 204 || reply.statusCode === 304
          ? 0
          : bodySize(reply.getHeader('content-length'));
      const graphql = access.graphql;
      const fields = [...(graphql?.fields ?? [])].filter((name) => name !== 'other').sort();
      const names = fields.slice(0, 7);
      if (graphql?.fields.has('other') === true || fields.length > 7) names.push('other');
      const userId = synthetic ? undefined : verifiedUserIdOf(request);
      // Only observe after the response is on the wire. The user's request never waits for Redis.
      const duration = Math.min(Math.round(reply.elapsedTime), 1_200_000);
      const rate =
        observe === undefined ? {} : await observe(request, graphql?.heavyFields ?? 0, userId);
      // Production rows only: the collector strips it from synthetic rows by design.
      const errorCode =
        synthetic || graphql === undefined
          ? undefined
          : graphqlErrorCode(graphql.errors ?? formattedGraphQLErrorsOf(reply) ?? []);
      // Correlation only. Never use a header as request identity or for access decisions.
      const parent = request.headers['x-transparenta-ssr-id'];
      const correlated =
        !synthetic &&
        graphql !== undefined &&
        request.method === 'POST' &&
        host === 'hack-for-facts-eb-server.transparenta-eu-prod.svc.cluster.local' &&
        typeof parent === 'string' &&
        parent.length === 36 &&
        /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u.test(parent);
      const record = {
        event: synthetic ? 'transparenta.http.access.synthetic' : 'transparenta.http.access',
        access: {
          'request.id': access.id,
          ...(correlated && { 'ssr.request_id': parent }),
          'access.source': 'api',
          ...(synthetic && { 'client.address': '192.0.2.10' }),
          'server.address': hosts.has(host) ? host : 'other',
          'http.request.method': methods.has(request.method) ? request.method : '_OTHER',
          'http.route': routeGroup(request.routeOptions.url),
          'http.response.status_code': reply.statusCode,
          'http.server.duration_ms': duration,
          ...rate,
          'http.transport.outcome': 'completed',
          ...(size !== undefined && { 'http.response.body.size': size }),
          ...(graphql !== undefined && {
            'graphql.operation.type': graphql.operation,
            'graphql.outcome': graphql.outcome,
            'graphql.root_fields': names.join(','),
            ...(errorCode !== undefined && { 'graphql.error.code': errorCode }),
          }),
          ...(!synthetic && pagingFields(request)),
        },
      };
      // A verified session's row goes to the private channel with its account ID, or, when the
      // channel can't take it, to the ordinary log without one. Never both.
      const sentPrivately =
        userId !== undefined &&
        identityChannel?.write({
          event: record.event,
          access: { ...record.access, 'auth.state': 'verified', 'enduser.id': userId },
        }) === true;
      if (!sentPrivately) app.log.info(record, 'HTTP access');
    }
  });

  return (schema) => {
    app.graphql.addHook<AccessContext>('preExecution', (_schema, document, context) => {
      const access =
        context.reply === undefined ? undefined : requests.get(context.reply.request)?.graphql;
      if (access !== undefined && context.reply !== undefined) {
        const request = context.reply.request;
        access.operation =
          getOperationAST(
            document,
            operationName(request.method === 'GET' ? request.query : request.body)
          )?.operation ?? 'unknown';
      }
    });
    for (const root of [
      schema.getQueryType(),
      schema.getMutationType(),
      schema.getSubscriptionType(),
    ]) {
      for (const field of Object.values(root?.getFields() ?? {})) {
        const resolve = field.resolve ?? defaultFieldResolver;
        const name = roots.has(field.name) ? field.name : 'other';
        field.resolve = function (this: unknown, source, args, context: AccessContext, info) {
          const entry =
            context.reply === undefined ? undefined : requests.get(context.reply.request)?.graphql;
          if (entry !== undefined) {
            entry.fields.add(name);
            if (observe !== undefined && expensiveField(field.name, args)) entry.heavyFields++;
          }
          return resolve.call(this, source, args, context, info);
        };
      }
    }
    app.graphql.addHook<Record<string, unknown>, AccessContext>(
      'onResolution',
      (execution, context) => {
        const access =
          context.reply === undefined ? undefined : requests.get(context.reply.request)?.graphql;
        if (access !== undefined && access.operation !== 'unknown') {
          access.outcome = (execution.errors?.length ?? 0) > 0 ? 'error' : 'success';
        }
        // The final result: formatted, then finalized by the owning-result hook registered before
        // this one. Its errors carry their codes only (`graphqlErrorCategories` never throws).
        if (access !== undefined) access.errors = graphqlErrorCategories(execution.errors);
      }
    );
  };
}
