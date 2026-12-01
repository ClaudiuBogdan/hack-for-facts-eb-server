import { createHash, timingSafeEqual } from 'node:crypto';

import { createClerkClient } from '@clerk/backend';
import { Type } from '@sinclair/typebox';

import type { AuthProvider } from '../modules/auth/index.js';
import type { FastifyInstance } from 'fastify';

export interface AuthDocumentConfig {
  readonly jwtKey: string;
  readonly issuer: string;
  readonly publishableKey: string;
  readonly secretKey: string;
  readonly relayKey: string;
  readonly authorizedParties: readonly string[];
}

const AUTH_DOCUMENT_PATH = '/api/v1/auth/document-session';
const CALLBACK = '/auth/session-callback';
const CALLBACK_QUERY = new Set([
  'state',
  '__clerk_handshake_nonce',
  '__clerk_handshake',
  '__clerk_db_jwt',
]);
const STATE_PATTERN = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/u;
const BODY_SCHEMA = Type.Object(
  {
    origin: Type.String({ maxLength: 255 }),
    query: Type.String({ maxLength: 10000 }),
  },
  { additionalProperties: false }
);

type Clerk = ReturnType<typeof createClerkClient>;

function callbackUrl(origin: string, query: string, allowedOrigins: readonly string[]): URL | null {
  if (!allowedOrigins.includes(origin)) return null;
  const callback = new URL(CALLBACK, origin);
  const params = new URLSearchParams(query);
  for (const [name, value] of params) {
    if (!CALLBACK_QUERY.has(name) || callback.searchParams.has(name)) return null;
    callback.searchParams.set(name, value);
  }
  return STATE_PATTERN.test(callback.searchParams.get('state') ?? '') ? callback : null;
}

function allowedHandshakeRedirect(location: string | null, issuer: string): string | null {
  if (location === null) return null;
  try {
    const url = new URL(location);
    return url.origin === issuer &&
      url.pathname === '/v1/client/handshake' &&
      url.username === '' &&
      url.password === ''
      ? url.href
      : null;
  } catch {
    return null;
  }
}

function digest(key: string): Buffer {
  return createHash('sha256').update(key, 'utf8').digest();
}

/** Run Clerk's document handshake using the existing API credential. Never send the auth token in a body. */
export function registerAuthDocumentRoute(
  app: FastifyInstance,
  config: AuthDocumentConfig,
  authProvider: AuthProvider,
  consumeRateLimit: (key: string) => boolean,
  clerk: Pick<Clerk, 'authenticateRequest'> = createClerkClient({
    jwtKey: config.jwtKey,
    publishableKey: config.publishableKey,
    secretKey: config.secretKey,
    telemetry: { disabled: true },
  })
): void {
  const credential = digest(config.relayKey);
  app.post<{ Body: { origin: string; query: string } }>(
    AUTH_DOCUMENT_PATH,
    { schema: { body: BODY_SCHEMA }, bodyLimit: 16000 },
    async (request, reply) => {
      void reply.header('cache-control', 'private, no-store');
      const supplied = request.headers['x-auth-document-key'];
      if (typeof supplied !== 'string' || !timingSafeEqual(credential, digest(supplied))) {
        return reply.code(404).send();
      }
      if (!consumeRateLimit(`clerk:document:${request.ip}`)) return reply.code(429).send();

      const callback = callbackUrl(
        request.body.origin,
        request.body.query,
        config.authorizedParties
      );
      if (callback === null) return reply.code(400).send();
      // The callback origin and query are allowlisted. No forwarded host, origin or authorization reaches Clerk.
      const document = new Request(callback, {
        headers: {
          accept: 'text/html',
          cookie: request.headers.cookie ?? '',
          'sec-fetch-dest': 'document',
          'sec-fetch-mode': 'navigate',
        },
      });

      try {
        const session = await clerk.authenticateRequest(document, {
          acceptsToken: 'session_token',
          authorizedParties: [...config.authorizedParties],
        });
        if (session.status === 'handshake') {
          const location = allowedHandshakeRedirect(session.headers.get('location'), config.issuer);
          if (location === null) return await reply.code(401).send();
          const cookies = session.headers.getSetCookie();
          if (cookies.length > 0) void reply.header('set-cookie', cookies);
          return await reply.code(307).header('location', location).send();
        }
        if (session.isAuthenticated && (await authProvider.verifyToken(session.token)).isOk()) {
          const cookies = session.headers.getSetCookie();
          if (cookies.length > 0) void reply.header('set-cookie', cookies);
          return await reply.code(204).send();
        }
        // A signed-out Clerk response can also clear stale cookies.
        if (!session.isAuthenticated) {
          const cookies = session.headers.getSetCookie();
          if (cookies.length > 0) void reply.header('set-cookie', cookies);
        }
        return await reply.code(401).send();
      } catch {
        return reply.code(503).send();
      }
    }
  );
}
