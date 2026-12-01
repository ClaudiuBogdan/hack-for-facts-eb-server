/**
 * `GET /api/v1/auth/session` (owner, 1 Dec 2026): whether the caller's bearer is a valid session.
 * 204 when it is; 401 `AUTH_REQUIRED` when it is missing, malformed, expired or unverifiable.
 *
 * - **Cheap:** it verifies the token with the same verifier as every other read, and touches no
 *   database. Clients ask "is this session still good" here, rather than through a read that
 *   loads user data.
 * - **Private:** every answer is `Cache-Control: private, no-store`.
 * - **No body:** no identity, claims or user data is ever returned, and a 401 carries the
 *   error code only.
 */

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
    const token = httpSessionExtractor.extractToken(request);
    if (token !== null && (await sessionIsValid(token, authProvider))) {
      return reply.code(204).send();
    }
    return reply.code(401).send({ ok: false, error: AUTH_REQUIRED_CODE });
  });
};
