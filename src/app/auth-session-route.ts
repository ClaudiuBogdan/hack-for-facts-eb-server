/**
 * `GET /api/v1/auth/session` (owner, 1 Dec 2026): whether the caller's bearer is a valid session.
 * 204 when it is; 401 `AUTH_REQUIRED` when it is missing, malformed, expired or unverifiable.
 *
 * - **Cheap:** it verifies the token with the same verifier as every other read, and touches no
 *   database. With the paging guard on, it reuses the guard's verdict for the request, so the
 *   token is verified once. Clients ask "is this session still good" here, rather than through a read that
 *   loads user data.
 * - **Private:** every answer is `Cache-Control: private, no-store`.
 * - **No body:** no identity, claims or user data is ever returned, and a 401 carries the
 *   error code only.
 */

import { recordedPagingIdentity } from './paging-guard.js';
import {
  authenticate,
  httpSessionExtractor,
  isAuthenticated,
  type AuthProvider,
} from '../modules/auth/index.js';
import { AUTH_REQUIRED_CODE } from '../modules/shared/index.js';

import type { FastifyInstance } from 'fastify';

export const AUTH_SESSION_PATH = '/api/v1/auth/session';

const sessionIsValid = async (token: string, authProvider: AuthProvider): Promise<boolean> => {
  try {
    const result = await authenticate({ authProvider }, { token });
    return result.isOk() && isAuthenticated(result.value);
  } catch {
    return false;
  }
};

/** Registers the session check; only where a verifier exists (without one, nothing is valid). */
export const registerAuthSessionRoute = (
  app: FastifyInstance,
  authProvider: AuthProvider
): void => {
  app.get(AUTH_SESSION_PATH, async (request, reply) => {
    void reply.header('cache-control', 'private, no-store');
    // With the paging guard on, its verdict for this request is the answer: one verification, and
    // the session check never disagrees with the identity the gates use.
    const recorded = recordedPagingIdentity(request);
    const token = httpSessionExtractor.extractToken(request);
    const valid =
      recorded !== undefined
        ? recorded === 'user'
        : token !== null && (await sessionIsValid(token, authProvider));
    if (valid) {
      return reply.code(204).send();
    }
    return reply.code(401).send({ ok: false, error: AUTH_REQUIRED_CODE });
  });
};
