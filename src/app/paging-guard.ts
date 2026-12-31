/**
 * Paging access (owner decision, 1 Dec 2026): the transports of the rule in
 * `shared/core/paging-access.ts`.
 *
 * Installed only when the switch is on (`PAGING_AUTH_ENFORCED`); off, nothing here runs.
 *  - Identity: one request hook verifies the bearer (the auth module's verifier) and records
 *    `user` or `anonymous`. A missing, malformed, expired or unverifiable token is anonymous: a
 *    public first page still works with a stale session. It never rejects.
 *  - GraphQL: every registered gated field of the executable schema (root or nested, default
 *    resolvers too) is wrapped; the wrapper decides on the field's coerced arguments, so aliases,
 *    fragments and variables meet the same check. A refusal throws `AUTH_REQUIRED`, and the error
 *    formatter then answers `data: null` for the whole operation (never partial data).
 *  - REST: a registered gated route gets a first pre-handler that decides on the decoded query and
 *    path parameters before the handler, its cache lookups and its 304s: 401 `AUTH_REQUIRED`, or
 *    the trimmed size written into the query the handler reads.
 *  - MCP: the dispatcher builds each request's server with a gate for that request's identity.
 *  - Caches: a response to a request that carried an `Authorization` header, or that a gate
 *    refused, is `Cache-Control: private, no-store` with no validators; any other cacheable
 *    response varies on `Authorization`. Set as the last send hook of every route, after the
 *    route's own cache headers.
 *  - Access log: each transport records the decision it applies (`recordPagingDecision`), and the
 *    production access log reads the request's record (`pagingAccessOf`) once it has answered.
 */

import {
  defaultFieldResolver,
  GraphQLError,
  isObjectType,
  OperationTypeNode,
  type GraphQLSchema,
} from 'graphql';

import {
  authenticate,
  httpSessionExtractor,
  isAuthenticated,
  sessionCookieToken,
  type AuthProvider,
} from '../modules/auth/index.js';
import {
  AUTH_REQUIRED_CODE,
  AUTH_REQUIRED_MESSAGE,
  decidePaging,
  isGatedCall,
  pagingLogArguments,
  type McpDispatchContext,
  type McpToolGate,
  type PagedSurface,
  type PagingDecision,
  type PagingIdentity,
  type PagingLogArguments,
  type PagingTransport,
} from '../modules/shared/index.js';

import type {
  FastifyInstance,
  FastifyReply,
  FastifyRequest,
  onSendHookHandler,
  preHandlerHookHandler,
  RouteOptions,
} from 'fastify';
import type { MercuriusOptions } from 'mercurius';

// ── Registry ─────────────────────────────────────────────────────────────────

/** The declared paged surfaces, looked up by transport and name. */
export interface PagingRegistry {
  readonly surfaces: readonly PagedSurface[];
  find(transport: PagingTransport, name: string): PagedSurface | undefined;
}

/** Builds the registry; a duplicate entry or an `open` one without a reason is a startup error. */
export const makePagingRegistry = (surfaces: readonly PagedSurface[]): PagingRegistry => {
  const byKey = new Map<string, PagedSurface>();
  for (const surface of surfaces) {
    const key = `${surface.transport} ${surface.name}`;
    if (byKey.has(key)) throw new Error(`paging registry: duplicate entry ${key}`);
    if (surface.access === 'open' && (surface.reason ?? '').trim() === '') {
      throw new Error(`paging registry: open entry ${key} has no reason`);
    }
    byKey.set(key, surface);
  }
  return { surfaces, find: (transport, name) => byKey.get(`${transport} ${name}`) };
};

// ── Per-request state ────────────────────────────────────────────────────────

/**
 * One gated read of a request as the access log records it: the registered surface (a schema
 * coordinate, a static route or a tool name, never the request's own text), its decision
 * (`clamp`: allowed with a trimmed size) and its paging controls.
 */
export interface PagingAttempt extends PagingLogArguments {
  readonly surface: string;
  readonly transport: PagingTransport;
  readonly decision: 'allow' | 'deny' | 'clamp';
  /** deny 3, a later page 2, clamp 1, allow 0: the highest one represents the request. */
  readonly rank: number;
}

/** What the guard knows of one request; read by the access log once it has answered. */
export interface PagingAccess {
  readonly identity: PagingIdentity;
  /**
   * The account the Clerk verifier accepted for this request's own session token; set only with
   * `identity: 'user'`. Never logged: the access log sends it only on its private channel.
   */
  readonly verifiedUserId?: string;
  /** The request carried session credentials (valid or not). */
  readonly credentialsSent: boolean;
  /** A gate refused part of this request. */
  readonly denied: boolean;
  /** Gated reads decided for this request, every field and call of it. */
  readonly attemptCount: number;
  /** Of them, refused. */
  readonly deniedCount: number;
  /** The most significant of them: a refusal, else a later page, else a trimmed size. */
  readonly representative?: PagingAttempt;
}

type PagingState = { -readonly [K in keyof PagingAccess]: PagingAccess[K] };

const states = new WeakMap<object, PagingState>();

/** The identity the guard verified for this request, or undefined when the guard is not on. */
export const recordedPagingIdentity = (request: FastifyRequest): PagingIdentity | undefined =>
  states.get(request)?.identity;

/** The paging identity the guard recorded for a request (anonymous when it recorded none). */
export const pagingIdentityOf = (request: FastifyRequest): PagingIdentity =>
  states.get(request)?.identity ?? 'anonymous';

/** The guard's record of this request, or undefined when the guard is not on. */
export const pagingAccessOf = (request: FastifyRequest): PagingAccess | undefined =>
  states.get(request);

/**
 * Counts one decision of a gated call for the access log and keeps it when it outranks the
 * request's representative. Open surfaces and ungated variants are not counted.
 */
export const recordPagingDecision = (
  request: FastifyRequest | undefined,
  surface: PagedSurface,
  args: Readonly<Record<string, unknown>>,
  decision: PagingDecision
): void => {
  const state = request === undefined ? undefined : states.get(request);
  if (state === undefined || !isGatedCall(surface, args)) return;
  state.attemptCount++;
  if (decision.kind === 'deny') state.deniedCount++;

  const controls = pagingLogArguments(surface, args, decision);
  const outcome = decision.kind === 'deny' ? 'deny' : decision.args === args ? 'allow' : 'clamp';
  const laterPage =
    (controls.page ?? 1) > 1 || (controls.offset ?? 0) > 0 || controls.cursorPresent === true;
  const rank = outcome === 'deny' ? 3 : laterPage ? 2 : outcome === 'clamp' ? 1 : 0;
  if (state.representative === undefined || rank > state.representative.rank) {
    state.representative = {
      surface: surface.name,
      transport: surface.transport,
      decision: outcome,
      rank,
      ...controls,
    };
  }
};

/** Records that a gate refused part of this request (its answer is then private, no-store). */
export const markPagingDenied = (request: FastifyRequest | undefined): void => {
  const state = request === undefined ? undefined : states.get(request);
  if (state !== undefined) state.denied = true;
};

/** Verifies the session token once; never rejects (a bad or expired token reads as anonymous). */
const resolveIdentity = async (
  request: FastifyRequest,
  authProvider: AuthProvider
): Promise<Pick<PagingState, 'identity' | 'verifiedUserId'>> => {
  const token = httpSessionExtractor.extractToken(request);
  if (token === null) return { identity: 'anonymous' };
  try {
    const result = await authenticate({ authProvider }, { token });
    if (result.isOk() && isAuthenticated(result.value)) {
      return { identity: 'user', verifiedUserId: result.value.userId };
    }
    request.log.info(
      { pagingAuth: result.isErr() ? result.error.type : 'anonymous' },
      'paging access: token not accepted, anonymous'
    );
  } catch {
    request.log.warn({ pagingAuth: 'verifier_error' }, 'paging access: verifier failed, anonymous');
  }
  return { identity: 'anonymous' };
};

// ── GraphQL ──────────────────────────────────────────────────────────────────

const DENIED = Symbol('pagingDenied');

const requestOfContext = (context: unknown): FastifyRequest | undefined => {
  const reply = (context as { reply?: FastifyReply } | null)?.reply;
  return reply?.request;
};

const wrappedFields = new WeakMap<GraphQLSchema, ReadonlySet<string>>();

/**
 * Wraps the resolver of every gated field of `schema` in place and returns the schema. The
 * wrapped coordinates are recorded for the completeness test (`guardedFieldsOf`).
 */
export const guardSchemaPaging = (
  schema: GraphQLSchema,
  registry: PagingRegistry
): GraphQLSchema => {
  const wrapped = new Set<string>();
  for (const type of Object.values(schema.getTypeMap())) {
    if (!isObjectType(type) || type.name.startsWith('__')) continue;
    for (const field of Object.values(type.getFields())) {
      const coordinate = `${type.name}.${field.name}`;
      const surface = registry.find('graphql', coordinate);
      if (surface?.access !== 'gated') continue;
      const inner = field.resolve ?? defaultFieldResolver;
      field.resolve = (source, args: Record<string, unknown>, context: unknown, info) => {
        const parentPath = info.path.prev;
        // A direct ParliamentVote is a single public record. The composed schema test pins
        // its sole root field. Path depth leaves nested ballots gated, even with aliases.
        if (
          coordinate === 'ParliamentVote.ballots' &&
          info.operation.operation === OperationTypeNode.QUERY &&
          parentPath !== undefined &&
          parentPath.prev === undefined
        ) {
          return inner(source, args, context, info);
        }
        const request = requestOfContext(context);
        const identity = request === undefined ? 'anonymous' : pagingIdentityOf(request);
        const decision = decidePaging(surface, identity, args);
        recordPagingDecision(request, surface, args, decision);
        if (decision.kind === 'deny') {
          markPagingDenied(request);
          if (typeof context === 'object' && context !== null) {
            (context as Record<symbol, unknown>)[DENIED] = true;
          }
          throw new GraphQLError(AUTH_REQUIRED_MESSAGE, {
            extensions: { code: AUTH_REQUIRED_CODE },
          });
        }
        return inner(source, { ...decision.args }, context, info);
      };
      wrapped.add(coordinate);
    }
  }
  wrappedFields.set(schema, wrapped);
  return schema;
};

/** The coordinates `guardSchemaPaging` wrapped in this schema. */
export const guardedFieldsOf = (schema: GraphQLSchema): ReadonlySet<string> =>
  wrappedFields.get(schema) ?? new Set();

/** Whether a gate refused part of the GraphQL operation run with this context. */
export const operationWasDenied = (context: unknown): boolean =>
  typeof context === 'object' &&
  context !== null &&
  (context as Record<symbol, unknown>)[DENIED] === true;

type ErrorFormatter = NonNullable<MercuriusOptions['errorFormatter']>;

/**
 * The error formatter of a guarded schema: an operation a gate refused anywhere answers
 * `data: null` and its refusals only, so neither a successful sibling nor a failing one leaks
 * beside a refused list.
 */
export const withPagingDenialFormatter =
  (format: ErrorFormatter): ErrorFormatter =>
  (execution, context) => {
    const formatted = format(execution, context);
    if (!operationWasDenied(context)) return formatted;
    // Only the refusal: a sibling's error can carry its own data (an extension with a record's
    // reference), which a refused operation must not answer.
    const errors = (formatted.response.errors ?? []).filter(
      (error: { readonly extensions?: { readonly code?: unknown } | undefined }) =>
        error.extensions?.code === AUTH_REQUIRED_CODE
    );
    const response = { ...formatted.response, data: null, errors } as typeof formatted.response;
    return { ...formatted, response };
  };

// ── MCP ──────────────────────────────────────────────────────────────────────

/** The per-request gate of the MCP tools: the request's identity, the registry's entries. */
export const mcpGateFor =
  (registry: PagingRegistry) =>
  (context: McpDispatchContext | undefined): McpToolGate =>
  (toolName, args) => {
    const surface = registry.find('mcp', toolName);
    if (surface === undefined) return { kind: 'allow', args };
    const decision = decidePaging(surface, context?.pagingIdentity ?? 'anonymous', args);
    context?.onPagingDecision?.(surface, args, decision);
    if (decision.kind === 'deny') context?.onDenied?.();
    return decision;
  };

// ── REST and caches ──────────────────────────────────────────────────────────

/** A REST route as the registry names it: `GET /path/:param` (HEAD reads as its GET). */
export const restSurfaceName = (method: string, url: string): string =>
  `${method === 'HEAD' ? 'GET' : method} ${url}`;

/** Every route the guard saw, for the completeness test. */
export interface GuardedRouteRecord {
  readonly method: string;
  readonly url: string;
  readonly querystringKeys: readonly string[] | null;
  /** The route's own query and body schemas, as declared (defaults, nested properties). */
  readonly querystringSchema: unknown;
  readonly bodySchema: unknown;
  readonly gated: boolean;
}

const routeCatalogs = new WeakMap<FastifyInstance, GuardedRouteRecord[]>();

const installedRegistries = new WeakMap<FastifyInstance, PagingRegistry>();

/** The registry `registerPagingRoutes` installed on this instance, if any. */
export const pagingRegistryOf = (app: FastifyInstance): PagingRegistry | undefined =>
  installedRegistries.get(app);

/** The routes declared after the guard was installed in this scope. */
export const pagingRouteCatalogOf = (app: FastifyInstance): readonly GuardedRouteRecord[] =>
  routeCatalogs.get(app) ?? [];

/** The property names of a JSON schema, through allOf/anyOf/oneOf (a TypeBox Intersect, Union). */
const schemaKeys = (schema: unknown, depth = 0): string[] => {
  if (typeof schema !== 'object' || schema === null || depth > 10) return [];
  const node = schema as Record<string, unknown>;
  const own = Object.keys((node['properties'] as Record<string, unknown> | undefined) ?? {});
  const nested = ['allOf', 'anyOf', 'oneOf'].flatMap((key) =>
    ((node[key] as unknown[] | undefined) ?? []).flatMap((part) => schemaKeys(part, depth + 1))
  );
  return [...new Set([...own, ...nested])];
};

const querystringKeysOf = (route: RouteOptions): readonly string[] | null => {
  const schema = (route.schema as { querystring?: unknown } | undefined)?.querystring;
  if (typeof schema !== 'object' || schema === null) return null;
  return schemaKeys(schema);
};

const asArray = <T>(value: T | readonly T[] | undefined): T[] =>
  value === undefined ? [] : Array.isArray(value) ? [...(value as T[])] : [value as T];

const restGate =
  (surface: PagedSurface): preHandlerHookHandler =>
  async (request, reply) => {
    const query =
      typeof request.query === 'object' && request.query !== null
        ? (request.query as Record<string, unknown>)
        : {};
    const params =
      typeof request.params === 'object' && request.params !== null
        ? (request.params as Record<string, unknown>)
        : {};
    const args = { query, params };
    const decision = decidePaging(surface, pagingIdentityOf(request), args);
    recordPagingDecision(request, surface, args, decision);
    if (decision.kind === 'deny') {
      markPagingDenied(request);
      // Returning the reply ends the request here: the handler never runs. Its own serializer, so
      // a route's response schema (written for its own envelopes) cannot reject the refusal.
      return reply
        .code(401)
        .header('cache-control', 'private, no-store')
        .type('application/json; charset=utf-8')
        .serializer((payload) => JSON.stringify(payload))
        .send({
          ok: false,
          error: AUTH_REQUIRED_CODE,
          message: AUTH_REQUIRED_MESSAGE,
          requestId: request.id,
        });
    }
    const trimmed = decision.args['query'];
    if (trimmed !== query && typeof trimmed === 'object' && trimmed !== null) {
      // The handler reads `request.query`: the trimmed size goes there.
      Object.assign(query, trimmed);
    }
    return undefined;
  };

const headerText = (value: unknown): string =>
  typeof value === 'string' ? value : Array.isArray(value) ? value.join(', ') : '';

const mergeVary = (current: unknown, value: string): string => {
  const parts = headerText(current)
    .split(',')
    .map((part) => part.trim())
    .filter((part) => part !== '');
  if (parts.some((part) => part === '*' || part.toLowerCase() === value.toLowerCase())) {
    return parts.join(', ');
  }
  return [...parts, value].join(', ');
};

const cacheHeaders: onSendHookHandler = (request, reply, payload, done) => {
  const state = states.get(request);
  if (state === undefined) {
    done(null, payload);
    return;
  }
  if (state.credentialsSent || state.denied) {
    void reply.header('cache-control', 'private, no-store');
    reply.removeHeader('etag');
    reply.removeHeader('last-modified');
    done(null, payload);
    return;
  }
  const cacheControl = headerText(reply.getHeader('cache-control')).toLowerCase();
  if (!cacheControl.includes('no-store')) {
    void reply.header(
      'vary',
      mergeVary(mergeVary(reply.getHeader('vary'), 'Authorization'), 'Cookie')
    );
  }
  done(null, payload);
};

export interface PagingGuardOptions {
  readonly registry: PagingRegistry;
  readonly authProvider: AuthProvider | undefined;
}

/**
 * Installs the REST gates and the cache headers on every route of `app`'s scope declared after
 * it. Adds no request hook, so it may go first, before the usage signals' own route.
 */
export const registerPagingRoutes = (app: FastifyInstance, registry: PagingRegistry): void => {
  const catalog: GuardedRouteRecord[] = [];
  routeCatalogs.set(app, catalog);
  installedRegistries.set(app, registry);
  app.addHook('onRoute', (route) => {
    const methods = asArray(route.method).map(String);
    let gated = false;
    for (const method of methods) {
      const surface = registry.find('rest', restSurfaceName(method, route.url));
      if (surface?.access === 'gated') {
        route.preHandler = [restGate(surface), ...asArray(route.preHandler)];
        gated = true;
        break;
      }
    }
    // Last in line: after the route's own send hooks, which set its public cache rules.
    route.onSend = [...asArray(route.onSend), cacheHeaders];
    for (const method of methods) {
      const schema = route.schema as { querystring?: unknown; body?: unknown } | undefined;
      catalog.push({
        method,
        url: route.url,
        querystringKeys: querystringKeysOf(route),
        querystringSchema: schema?.querystring,
        bodySchema: schema?.body,
        gated,
      });
    }
  });
};

/**
 * Installs the identity hook in `app`'s scope. A request carrying session credentials loses its
 * conditional headers: a token answer is never a 304 against a validator another identity got.
 * Without a verifier the switch cannot be honoured: a startup error.
 */
export const registerPagingIdentity = (
  app: FastifyInstance,
  authProvider: AuthProvider | undefined
): void => {
  if (authProvider === undefined) {
    throw new Error(
      'Paging access needs the Clerk verifier (CLERK_JWT_KEY, issuer, parties); a local start without it sets PAGING_AUTH_ENFORCED=false'
    );
  }
  app.addHook('onRequest', async (request) => {
    const credentialsSent =
      request.headers.authorization !== undefined || sessionCookieToken(request) !== null;
    if (credentialsSent) {
      delete request.headers['if-none-match'];
      delete request.headers['if-modified-since'];
    }
    states.set(request, {
      ...(await resolveIdentity(request, authProvider)),
      credentialsSent,
      denied: false,
      attemptCount: 0,
      deniedCount: 0,
    });
  });
};

/** Both halves of the guard in one scope, before any of its routes (tests, small apps). */
export const registerPagingGuard = (app: FastifyInstance, options: PagingGuardOptions): void => {
  if (options.authProvider === undefined) registerPagingIdentity(app, undefined);
  registerPagingRoutes(app, options.registry);
  registerPagingIdentity(app, options.authProvider);
};
