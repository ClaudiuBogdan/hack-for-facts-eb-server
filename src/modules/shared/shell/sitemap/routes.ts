/**
 * Shared Kernel — the REST routes of the sitemap key lists (anonymous, GET only):
 *
 *   GET /api/v1/sitemap               → { types: [{ type, parts, total }] }
 *   GET /api/v1/sitemap/:type?part=n  → { type, part, parts, total, keys }
 *
 * - The index answers 200 only when every type it waits for has a fresh list; otherwise 503 with
 *   `Retry-After`. A type it does not wait for (the companies, a long build) is left out until
 *   its list is fresh, and that index is cached five minutes at most. A ready type's list serves
 *   on its own; a type not yet built answers 503 no-store, never an empty part.
 * - 404 for an unknown type, a malformed part, or a part outside a known range; 503 when the
 *   type's list is missing or expired (its range is unknown); 429 from the routes' own per-IP
 *   bucket (`sitemap:<ip>`, 60 a minute), taken before any build is scheduled.
 * - A 200 is `public, max-age` of at most an hour and never past the list's expiry (the index:
 *   the earliest expiry of its types); every error is `no-store`. The paging hook still makes a
 *   request with credentials `private, no-store`.
 * - The first request of a pod starts its builds (after their stagger, `SitemapStore.start`).
 *
 * Ids only. No body of these routes, and nothing they log, carries more than the type and the
 * part; an error echoes no input.
 */

import {
  ELEVEN_DIGIT_RUN,
  maxAgeSeconds,
  parsePart,
  partOf,
  partsFor,
  sitemapType,
} from '../../core/sitemap.js';

import type { SitemapStore } from './snapshot-store.js';
import type { RateLimiter } from '../middleware/rate-limiter.js';
import type { FastifyInstance, FastifyReply, FastifyRequest, onSendHookHandler } from 'fastify';

/** The routes' own per-IP bucket. */
export const SITEMAP_RATE_LIMIT = { maxTokens: 60, windowMs: 60_000 } as const;

export interface SitemapRoutesDeps {
  readonly store: SitemapStore;
  readonly limiter: RateLimiter;
  readonly now?: () => number;
}

const NOT_FOUND_MESSAGE = 'No such sitemap list or part.';
const UNAVAILABLE_MESSAGE = 'The sitemap list is being built; retry later.';
const RATE_LIMITED_MESSAGE = 'Too many sitemap requests; retry later.';

const fail = (
  request: FastifyRequest,
  reply: FastifyReply,
  status: 404 | 429 | 503,
  error: string,
  message: string,
  retryAfterSeconds?: number
): FastifyReply => {
  void reply.header('cache-control', 'no-store');
  if (retryAfterSeconds !== undefined) {
    void reply.header('retry-after', String(Math.max(1, retryAfterSeconds)));
  }
  return reply.code(status).send({ ok: false, error, message, requestId: request.id });
};

/**
 * Every answer of these routes that is not a 200 is `no-store`, including one an earlier hook gave
 * (a sign-in refusal, a global rate limit) before the handler ran.
 */
const noStoreUnlessOk: onSendHookHandler = (_request, reply, payload, done) => {
  if (reply.statusCode !== 200) void reply.header('cache-control', 'no-store');
  done(null, payload);
};

/** The client address as the bucket key; an address no network gives is one shared key. */
const bucketKey = (ip: string): string =>
  ELEVEN_DIGIT_RUN.test(ip) || ip.length > 64 ? 'sitemap:unreadable' : `sitemap:${ip}`;

/** The longest public lifetime of an index that still leaves a type out, in seconds. */
const INCOMPLETE_INDEX_SECONDS = 300;

export const registerSitemapRoutes = (app: FastifyInstance, deps: SitemapRoutesDeps): void => {
  const now = deps.now ?? (() => Date.now());

  /** The routes' own bucket, before anything else; true when the request was refused. */
  const refusedByRate = (request: FastifyRequest, reply: FastifyReply): boolean => {
    const limit = deps.limiter.consume(bucketKey(request.ip));
    if (limit.allowed) return false;
    fail(
      request,
      reply,
      429,
      'RateLimited',
      RATE_LIMITED_MESSAGE,
      Math.ceil(limit.retryAfterMs / 1000)
    );
    return true;
  };

  app.get(
    '/api/v1/sitemap',
    { schema: { querystring: { type: 'object', properties: {} } }, onSend: noStoreUnlessOk },
    async (request, reply) => {
      if (refusedByRate(request, reply)) return reply;
      deps.store.start();
      const index = deps.store.index();
      if (index.kind === 'unavailable') {
        return fail(
          request,
          reply,
          503,
          'ServiceUnavailable',
          UNAVAILABLE_MESSAGE,
          index.retryAfterSeconds
        );
      }
      // An index still missing a type it does not wait for is kept briefly, so the type appears
      // soon after its list is built.
      const listed = maxAgeSeconds(index.expiresAt, now());
      const maxAge = index.complete ? listed : Math.min(listed, INCOMPLETE_INDEX_SECONDS);
      // Expired since it was read: as unavailable, never a 200 that may not be kept.
      if (maxAge === 0) {
        return fail(request, reply, 503, 'ServiceUnavailable', UNAVAILABLE_MESSAGE, 1);
      }
      return reply
        .header('cache-control', `public, max-age=${String(maxAge)}`)
        .send({ types: index.entries });
    }
  );

  app.get(
    '/api/v1/sitemap/:type',
    {
      schema: {
        params: { type: 'object', properties: { type: {} } },
        // `part` stays unconstrained here: a malformed part is a 404 of the handler, not a 400.
        querystring: { type: 'object', properties: { part: {} } },
      },
      onSend: noStoreUnlessOk,
    },
    async (request, reply) => {
      if (refusedByRate(request, reply)) return reply;
      const { type } = request.params as { readonly type?: unknown };
      const spec = typeof type === 'string' ? sitemapType(type) : null;
      const part = parsePart((request.query as { readonly part?: unknown }).part);
      if (spec === null || part === null) {
        return fail(request, reply, 404, 'NotFound', NOT_FOUND_MESSAGE);
      }
      deps.store.start();
      const read = deps.store.read(spec.type);
      if (read === null) return fail(request, reply, 404, 'NotFound', NOT_FOUND_MESSAGE);
      if (read.kind === 'unavailable') {
        return fail(
          request,
          reply,
          503,
          'ServiceUnavailable',
          UNAVAILABLE_MESSAGE,
          read.retryAfterSeconds
        );
      }
      const { snapshot } = read;
      const keys = partOf(snapshot.keys, part);
      if (keys === null) return fail(request, reply, 404, 'NotFound', NOT_FOUND_MESSAGE);
      const maxAge = maxAgeSeconds(snapshot.expiresAt, now());
      if (maxAge === 0) {
        return fail(request, reply, 503, 'ServiceUnavailable', UNAVAILABLE_MESSAGE, 1);
      }
      return reply.header('cache-control', `public, max-age=${String(maxAge)}`).send({
        type: snapshot.type,
        part,
        parts: partsFor(snapshot.keys.length),
        total: snapshot.keys.length,
        keys,
      });
    }
  );
};
