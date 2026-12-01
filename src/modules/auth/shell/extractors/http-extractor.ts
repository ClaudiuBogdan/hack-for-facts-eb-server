import { selectClerkCookie, type ClerkCookieScope } from './clerk-cookie.js';
import { AUTH_HEADER, BEARER_PREFIX } from '../../core/types.js';

import type { SessionExtractor } from '../../core/ports.js';
import type { FastifyRequest } from 'fastify';

const cookieScopes = new WeakMap<FastifyRequest, ClerkCookieScope>();

export function setSessionCookieScope(request: FastifyRequest, scope: ClerkCookieScope): void {
  cookieScopes.set(request, scope);
}

export function sessionCookieToken(request: FastifyRequest): string | null {
  return selectClerkCookie(request.headers.cookie ?? '', cookieScopes.get(request));
}

function acceptsSessionCookie(request: FastifyRequest): boolean {
  const site = request.headers['sec-fetch-site'];
  const origin = request.headers.origin;
  if (site !== undefined && site !== 'same-origin' && site !== 'none') return false;
  if (origin !== undefined) return origin === `${request.protocol}://${request.host}`;
  return site === 'same-origin' || request.method === 'GET' || request.method === 'HEAD';
}

/**
 * The explicit Authorization header takes precedence, including when malformed.
 * Browser requests may use the Clerk session cookie from the same origin.
 * A server-side proxy can forward that cookie after checking the browser origin.
 */
export const httpSessionExtractor: SessionExtractor<FastifyRequest> = {
  extractToken(request: FastifyRequest): string | null {
    const authHeader = request.headers[AUTH_HEADER];
    if (authHeader !== undefined) {
      if (typeof authHeader !== 'string' || !authHeader.startsWith(BEARER_PREFIX)) return null;
      const token = authHeader.slice(BEARER_PREFIX.length).trim();
      return token === '' ? null : token;
    }
    return acceptsSessionCookie(request) ? sessionCookieToken(request) : null;
  },
};

export const makeHttpSessionExtractor = (): SessionExtractor<FastifyRequest> => {
  return httpSessionExtractor;
};
