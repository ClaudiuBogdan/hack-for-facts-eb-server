import { Type } from '@sinclair/typebox';
import { Value } from '@sinclair/typebox/value';

import {
  authenticate,
  httpSessionExtractor,
  isAuthenticated,
  type AuthProvider,
} from '@/modules/auth/index.js';
import {
  callerAddress,
  createRateLimiter,
  GRAPHQL_ERROR_CODE,
  httpStatusFor,
  toTypeBox,
  type FilterInput,
} from '@/modules/shared/index.js';

import { mayUseNgoFinder, type PermissionCheck } from '../../core/finder-access.js';
import {
  exportNgoFinder,
  MAX_EXPORT_ROWS,
  type NgoFinderExportLog,
} from '../../core/finder-export.js';
import { ngoFinderFilterSpec, type NgoFinderRepository } from '../../core/finder.js';

import type { FastifyError, FastifyPluginCallback, FastifyReply, FastifyRequest } from 'fastify';

const BodySchema = Type.Object(
  {
    filter: Type.Optional(toTypeBox(ngoFinderFilterSpec)),
    includeNeighbours: Type.Optional(Type.Boolean()),
    hideOutOfFocus: Type.Optional(Type.Boolean()),
    includeNotes: Type.Optional(Type.Boolean()),
    ownList: Type.Optional(Type.Array(Type.Array(Type.String()))),
    ownListLabels: Type.Optional(Type.Array(Type.String({ minLength: 1, maxLength: 40 }))),
  },
  { additionalProperties: false }
);
/** Files of one caller in one process: five at once, then one every two minutes. */
const FILES = { maxTokens: 5, windowMs: 10 * 60_000 };

const refuse = (reply: FastifyReply, status: number, error: string, message: string, more = {}) =>
  reply.code(status).send({ ok: false, error, message, ...more });

/** What the finder needs beside its data; absent, the finder is off. */
export interface NgoFinderDeps {
  readonly permissions: PermissionCheck;
  readonly exports: NgoFinderExportLog;
}

/** `POST /finder/export`: the filtered list as a CSV file, for a user with the permission. */
export const makeNgoFinderExportRoutes =
  (deps: {
    readonly authProvider: AuthProvider | undefined;
    readonly finder: NgoFinderDeps | undefined;
    readonly repo: NgoFinderRepository;
  }): FastifyPluginCallback =>
  (app, _options, done) => {
    const { authProvider, finder, repo } = deps;
    const limiter = createRateLimiter(FILES);
    const allowedUsers = new WeakMap<FastifyRequest, string>();
    const signedInUser = async (request: FastifyRequest): Promise<string | null> => {
      if (authProvider === undefined) return null;
      const token = httpSessionExtractor.extractToken(request);
      const session = await authenticate({ authProvider }, { token });
      return session.isOk() && isAuthenticated(session.value) ? session.value.userId : null;
    };
    // Before the body is read: one refusal for everybody without the permission.
    app.addHook('onRequest', async (request, reply) => {
      void reply.header('cache-control', 'private, no-store');
      const userId = await signedInUser(request).catch(() => null);
      if (userId === null || !(await mayUseNgoFinder(finder?.permissions, userId)))
        return refuse(reply, 403, 'FORBIDDEN', 'Requires a permission.');
      allowedUsers.set(request, userId);
      return undefined;
    });
    // A body that is not JSON, too large or of another type.
    app.setErrorHandler((error: FastifyError, _request, reply) => {
      if (error.statusCode !== undefined && error.statusCode < 500)
        return refuse(reply, 400, 'INVALID_INPUT', 'The request is not valid.');
      throw error;
    });
    app.post('/finder/export', async (request, reply) => {
      const userId = allowedUsers.get(request);
      if (finder === undefined || userId === undefined)
        return refuse(reply, 403, 'FORBIDDEN', 'Requires a permission.');
      const { body } = request;
      if (!Value.Check(BodySchema, body) || body.ownList?.length !== body.ownListLabels?.length)
        return refuse(reply, 400, 'INVALID_INPUT', 'The request is not valid.');
      const address = callerAddress(request);
      const limit = address === undefined ? undefined : limiter.consume(address);
      if (limit?.allowed === false) {
        void reply.header('retry-after', String(Math.ceil(limit.retryAfterMs / 1000)));
        return refuse(reply, 429, 'RATE_LIMITED', 'Too many files in a short time.');
      }
      const result = await exportNgoFinder(repo, finder.exports, {
        userId,
        filter: (body.filter ?? {}) as FilterInput,
        includeNeighbours: body.includeNeighbours ?? false,
        hideOutOfFocus: body.hideOutOfFocus ?? false,
        includeNotes: body.includeNotes ?? false,
        ...(body.ownList !== undefined && { ownList: body.ownList }),
        ...(body.ownListLabels !== undefined && { ownListLabels: body.ownListLabels }),
        exportedOn: new Date().toLocaleDateString('sv-SE', { timeZone: 'Europe/Bucharest' }),
      });
      if (result.isErr()) {
        const { error } = result;
        return error.type === 'TooManyRows'
          ? refuse(reply, 413, 'TOO_MANY_ROWS', 'Too many rows for one file.', {
              rowCount: error.rowCount,
              limit: MAX_EXPORT_ROWS,
            })
          : refuse(reply, httpStatusFor(error), GRAPHQL_ERROR_CODE[error.type], error.message);
      }
      return reply
        .type('text/csv; charset=utf-8')
        .header('content-disposition', `attachment; filename="${result.value.name}"`)
        .send(result.value.text);
    });
    done();
  };
