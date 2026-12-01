import { type ClerkCookieScope } from '../extractors/clerk-cookie.js';
import { sessionCookieToken, setSessionCookieScope } from '../extractors/http-extractor.js';

import type { FastifyInstance, onSendHookHandler } from 'fastify';

const setSessionCacheHeaders: onSendHookHandler = (request, reply, payload, done) => {
  if (sessionCookieToken(request) !== null) {
    void reply.header('cache-control', 'private, no-store');
    for (const header of [
      'etag',
      'last-modified',
      'expires',
      'cdn-cache-control',
      'cloudflare-cdn-cache-control',
      'surrogate-control',
    ]) {
      reply.removeHeader(header);
    }
  } else if (request.method === 'GET' || request.method === 'HEAD') {
    const current = reply.getHeader('vary');
    const vary = Array.isArray(current) ? current.map(String).join(', ') : String(current ?? '');
    const names = vary
      .toLowerCase()
      .split(',')
      .map((name) => name.trim());
    if (!names.includes('cookie') && !names.includes('*')) {
      void reply.header('vary', vary === '' ? 'Cookie' : `${vary}, Cookie`);
    }
  }
  done(null, payload);
};

/** Keep cookie-authenticated responses private even when paging enforcement is off. */
export function registerSessionCookieCache(app: FastifyInstance, scope?: ClerkCookieScope): void {
  app.addHook('onRequest', (request, _reply, done) => {
    if (scope !== undefined) setSessionCookieScope(request, scope);
    if (sessionCookieToken(request) !== null) {
      delete request.headers['if-none-match'];
      delete request.headers['if-modified-since'];
    }
    done();
  });
  app.addHook('onRoute', (route) => {
    const previous = route.onSend === undefined ? [] : [route.onSend].flat();
    route.onSend = [...previous, setSessionCacheHeaders];
  });
}
