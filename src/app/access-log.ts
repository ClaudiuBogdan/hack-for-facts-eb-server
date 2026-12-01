import { randomUUID } from 'node:crypto';

import { defaultFieldResolver, getOperationAST, type GraphQLSchema } from 'graphql';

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
  'companyAnalysisRecords',
  'companyAnalysisStats',
  'insDataset',
  'insObservations',
  'parliamentStenogramSession',
  'pnrrEntity',
  'pnrrOverview',
  'pnrrProjects',
  'procurementContract',
  'procurementContracts',
  'procurementDirectAcquisition',
  'procurementDirectAcquisitions',
  'procurementProcedure',
  'procurementProcedures',
  'procurementBreakdown',
  'procurementSeries',
  'procurementStats',
]);

interface GraphqlAccess {
  operation: 'query' | 'mutation' | 'subscription' | 'unknown';
  outcome: 'success' | 'error' | 'rejected';
  fields: Set<string>;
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

/** Register the HTTP hooks before routes, then GraphQL hooks after the result finalizer. */
export function registerAccessLog(
  app: FastifyInstance,
  mode: AccessLogMode
): (schema: GraphQLSchema) => void {
  const synthetic = mode === 'synthetic';
  const requests = new WeakMap<FastifyRequest, { id: string; graphql?: GraphqlAccess }>();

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
          graphql: { operation: 'unknown', outcome: 'rejected', fields: new Set<string>() },
        }),
      });
      if (synthetic && route === graphqlPath && request.method === 'POST')
        reply.header(correlationHeader, id);
    }
    done();
  });

  app.addHook('onResponse', (request, reply, done) => {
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
      app.log.info(
        {
          event: synthetic ? 'transparenta.http.access.synthetic' : 'transparenta.http.access',
          access: {
            'request.id': access.id,
            'access.source': 'api',
            ...(synthetic && { 'client.address': '192.0.2.10' }),
            'server.address': hosts.has(host) ? host : 'other',
            'http.request.method': methods.has(request.method) ? request.method : '_OTHER',
            'http.route': routeGroup(request.routeOptions.url),
            'http.response.status_code': reply.statusCode,
            'http.server.duration_ms': Math.min(Math.round(reply.elapsedTime), 1_200_000),
            'http.transport.outcome': 'completed',
            ...(size !== undefined && { 'http.response.body.size': size }),
            ...(graphql !== undefined && {
              'graphql.operation.type': graphql.operation,
              'graphql.outcome': graphql.outcome,
              'graphql.root_fields': names.join(','),
            }),
          },
        },
        'HTTP access'
      );
    }
    done();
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
          if (context.reply !== undefined)
            requests.get(context.reply.request)?.graphql?.fields.add(name);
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
      }
    );
  };
}
