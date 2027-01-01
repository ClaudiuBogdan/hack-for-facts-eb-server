/**
 * Eurostat REST: `GET /api/v1/eurostat/{search,describe,members,series,compare,explorer}`.
 *
 * A success is the repository's own object, `publication` included, with no `{ ok, data }`
 * envelope: that is the contract the client reads. An error is the usual
 * `{ ok:false, error, message, field?, requestId }`. The explorer's 404 has `error:
 * 'CATALOGUE_ONLY'` when a catalogue is published without values. Every reply is `no-store`.
 */
import {
  callerAddress,
  httpStatusFor,
  retryAfterSecondsOf,
  type RateLimiter,
} from '@/modules/shared/index.js';

import { HTTP_MAX_BYTES, type EurostatFailure, type EurostatReader } from './reader.js';
import { decodeQuery, OPERATIONS, querystringOf } from './requests.js';

import type { FastifyPluginCallback, FastifyReply, FastifyRequest } from 'fastify';

/** The prefix the plugin is mounted under. */
export const EUROSTAT_REST_PREFIX = '/api/v1/eurostat';

const RATE_LIMITED = 'Too many Eurostat requests; retry later.';

export const makeEurostatRestPlugin =
  (deps: {
    readonly reader: EurostatReader;
    readonly limiter: RateLimiter;
  }): FastifyPluginCallback =>
  (fastify, _options, done) => {
    fastify.addHook('onSend', (_request, reply, payload, next) => {
      void reply.header('cache-control', 'no-store');
      next(null, payload);
    });

    // A framework 4xx keeps its status; anything else is a fixed 500 with no cause.
    fastify.setErrorHandler((error, request, reply) => {
      const status = (error as { statusCode?: unknown }).statusCode;
      const refused = typeof status === 'number' && status >= 400 && status < 500;
      if (!refused) request.log.error({ err: error }, '[eurostat] REST route failed');
      return reply.code(refused ? status : 500).send({
        ok: false,
        error: status === 429 ? 'RateLimited' : refused ? 'RequestRejected' : 'Database',
        message:
          status === 429 ? RATE_LIMITED : refused ? 'Request rejected.' : 'Internal server error',
        requestId: request.id,
      });
    });

    const fail = (request: FastifyRequest, reply: FastifyReply, error: EurostatFailure) => {
      const retryAfter = retryAfterSecondsOf(error);
      if (retryAfter !== undefined) void reply.header('retry-after', String(retryAfter));
      return reply.code(httpStatusFor(error)).send({
        ok: false,
        error: error.code ?? error.type,
        message: error.message,
        ...(error.type === 'InvalidInput' && error.field !== undefined && { field: error.field }),
        requestId: request.id,
      });
    };

    for (const operation of OPERATIONS) {
      fastify.get(
        `/${operation}`,
        { schema: { querystring: querystringOf(operation) } },
        async (request, reply) => {
          const address = callerAddress(request);
          const limit =
            address === undefined ? undefined : deps.limiter.consume(`eurostat:${address}`);
          if (limit?.allowed === false)
            return reply
              .code(429)
              .header('retry-after', String(Math.max(1, Math.ceil(limit.retryAfterMs / 1000))))
              .send({
                ok: false,
                error: 'RateLimited',
                message: RATE_LIMITED,
                requestId: request.id,
              });

          const query = decodeQuery(request.query);
          if (query.isErr()) return fail(request, reply, query.error);
          const answer = await deps.reader.read(operation, query.value, HTTP_MAX_BYTES);
          if (answer.isErr()) return fail(request, reply, answer.error);
          return reply.type('application/json; charset=utf-8').send(answer.value.text);
        }
      );
    }
    done();
  };
