import { createHmac } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { isIP } from 'node:net';
import { performance } from 'node:perf_hooks';

import { Redis } from 'ioredis';

import { pagingAccessOf } from './paging-guard.js';
import { SAME_DATA_GROUPS } from './paging-registry.js';
import { HEAVY_BUDGET_FIELD_NAMES } from '../infra/graphql/security.js';

import type { FastifyInstance, FastifyRequest } from 'fastify';

// Observation only. These thresholds label completed calls, never reject them.
const WINDOW_SECONDS = 10;
const MAX_PENDING = 64;
const MAX_COUNT = 2_147_483_647;
const LIMITS = { read: 100, heavy: 30, account: 15 };
const expensive = new Set([
  ...HEAVY_BUDGET_FIELD_NAMES.map((name) => 'graphql Query.' + name),
  'graphql Query.entityAnalytics',
  'graphql Query.legalAnalytics',
  'graphql Query.companyAnalysisRecords',
  'graphql Query.companyAnalysisStats',
  'graphql Query.procurementRecords',
  'graphql Query.procurementSeries',
  'graphql Query.procurementStats',
  'graphql Query.procurementBreakdown',
  'graphql Query.procurementDaTotals',
  'graphql Query.insObservations',
  'mcp aggregate_budget_by_classification',
  'mcp get_budget_timeseries',
]);
for (const group of SAME_DATA_GROUPS) {
  if (group.some((name) => expensive.has(name))) {
    for (const name of group) expensive.add(name);
  }
}

function largeRead(args: unknown): boolean {
  if (typeof args !== 'object' || args === null) return false;
  return (
    ('forExport' in args && args.forExport === true) ||
    ('limit' in args && typeof args.limit === 'number' && args.limit > 100) ||
    ('first' in args && typeof args.first === 'number' && args.first > 100) ||
    ('pageSize' in args && typeof args.pageSize === 'number' && args.pageSize > 100)
  );
}

/** Called for each resolved root field, including repeated aliases and fragments. */
export function expensiveField(name: string, args: unknown): boolean {
  return expensive.has('graphql Query.' + name) || largeRead(args);
}

function expensiveTool(body: unknown): boolean {
  if (
    typeof body !== 'object' ||
    body === null ||
    !('method' in body) ||
    body.method !== 'tools/call' ||
    !('params' in body)
  )
    return false;
  const params = body.params;
  return (
    typeof params === 'object' &&
    params !== null &&
    'name' in params &&
    typeof params.name === 'string' &&
    (expensive.has('mcp ' + params.name) || ('arguments' in params && largeRead(params.arguments)))
  );
}

/** Accept exactly one address supplied by the Cloudflare path or the private website. */
function addressOf(value: unknown): string | undefined {
  if (typeof value !== 'string' || value.includes('%') || value.length > 45) return undefined;
  const family = isIP(value);
  if (family === 4) return value;
  if (family !== 6) return undefined;
  const normalized = new URL('http://[' + value + ']').hostname.slice(1, -1);
  if (!normalized.startsWith('::ffff:')) return normalized;
  const hex = normalized
    .slice(7)
    .split(':')
    .map((part) => part.padStart(4, '0'))
    .join('');
  return [...Buffer.from(hex, 'hex')].join('.');
}

export type Observe = (
  request: FastifyRequest,
  heavyFields: number,
  account?: string
) => Promise<Record<string, string | number>>;

type Increment = (key: string, cost: number) => Promise<unknown>;

export function makeObserver(increment: Increment, secret: string): Observe {
  let pending = 0;
  const key = (group: string, type: string, id: string) =>
    'rl:prod:' + group + ':' + type + ':' + createHmac('sha256', secret).update(id).digest('hex');
  const count = async (name: string, cost: number): Promise<number> => {
    const reply = await increment(name, cost);
    if (
      !Array.isArray(reply) ||
      !Number.isSafeInteger(reply[0]) ||
      reply[0] < cost ||
      reply[1] !== cost
    )
      throw new Error('Invalid rate observation');
    return Math.min(MAX_COUNT, reply[0] as number);
  };
  return async (request, heavyFields, account) => {
    const route = request.routeOptions.url;
    if (
      route === undefined ||
      request.method === 'OPTIONS' ||
      route.startsWith('/api/v1/sitemap') ||
      route.startsWith('/api/v1/webhooks/') ||
      !route.startsWith('/api/')
    )
      return {};
    const page = pagingAccessOf(request)?.representative;
    const heavy =
      heavyFields > 0 ||
      expensive.has('rest ' + request.method + ' ' + route) ||
      (route === '/api/v1/mcp' && expensiveTool(request.body)) ||
      (page?.pageSize ?? 0) > 100 ||
      (page?.rank ?? 0) === 2;
    const group = heavy ? 'heavy' : 'read';
    const cost = Math.max(1, heavyFields);
    const fields = { 'rate.group': group, 'rate.cost': cost };
    const address = addressOf(request.headers['cf-connecting-ip']);
    if (address === undefined) return { ...fields, 'rate.outcome': 'unattributed' };
    if (pending >= MAX_PENDING) return { ...fields, 'rate.outcome': 'saturated' };
    pending++;
    const start = performance.now();
    try {
      const [ipCount, accountCount] = await Promise.all([
        count(key(group, 'ip', address), cost),
        heavy && account !== undefined ? count(key(group, 'account', account), cost) : undefined,
      ]);
      const over = ipCount > LIMITS[group] || (accountCount ?? 0) > LIMITS.account;
      return {
        ...fields,
        'rate.outcome': over ? 'would_limit' : 'observed',
        'rate.ip_count': ipCount,
        ...(accountCount !== undefined && { 'rate.account_count': accountCount }),
        'rate.redis_ms': Math.min(60_000, Math.round(performance.now() - start)),
      };
    } catch {
      return { ...fields, 'rate.outcome': 'unavailable' };
    } finally {
      pending--;
    }
  };
}

export function createProductionObserver(
  app: FastifyInstance,
  env: NodeJS.ProcessEnv
): Observe | undefined {
  if (env['RATE_OBSERVATION_MODE'] !== 'observe') return undefined;
  const username = env['RATE_REDIS_USERNAME'];
  const password = env['RATE_REDIS_PASSWORD'];
  const secret = env['RATE_OBSERVATION_HMAC_KEY'];
  if (
    username !== 'transparenta_api_rate_observer' ||
    password === undefined ||
    password.length < 32 ||
    secret === undefined ||
    secret.length < 32
  )
    throw new Error('Incomplete production rate observation configuration');
  const host = 'transparenta-eu-prod-redis-cache.transparenta-eu-prod.svc.cluster.local';
  const redis = new Redis({
    host,
    port: 6379,
    username,
    password,
    tls: {
      ca: readFileSync('/var/run/secrets/chronos-app-ca/cache.crt'),
      servername: host,
      rejectUnauthorized: true,
    },
    disableClientInfo: true,
    enableReadyCheck: false,
    enableOfflineQueue: false,
    autoResendUnfulfilledCommands: false,
    maxRetriesPerRequest: 0,
    connectTimeout: 1000,
    commandTimeout: 100,
    retryStrategy: () => 2000,
  });
  // Observe failure in aggregate. Driver errors may contain connection details.
  redis.on('error', () => undefined);
  app.addHook('onClose', (_app, done) => {
    redis.disconnect();
    done();
  });
  return makeObserver(
    (key, cost) => redis.call('INCREX', key, 'BYINT', cost, 'EX', WINDOW_SECONDS, 'ENX'),
    secret
  );
}
