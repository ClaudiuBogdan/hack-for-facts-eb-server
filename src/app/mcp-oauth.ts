import { errors, importSPKI, jwtVerify } from 'jose';

import type { FastifyInstance } from 'fastify';

const metadataPath = '/.well-known/oauth-protected-resource/api/v1/mcp';
const scope = 'profile';

export interface McpOAuth {
  readonly resource: string;
  readonly issuer: string;
  verify(
    authorization: string | undefined
  ): Promise<'connected' | 'missing' | 'invalid_token' | 'insufficient_scope'>;
}

/** Clerk signs sessions and access tokens with the same key. Never accept a session here. */
export async function makeMcpOAuth(
  resource: string,
  { issuer, jwtKey }: { issuer: string; jwtKey: string }
): Promise<McpOAuth> {
  const key = await importSPKI(jwtKey, 'RS256');
  return {
    issuer,
    resource,
    async verify(authorization) {
      if (authorization === undefined) return 'missing';
      const token = /^Bearer +([^\s,]+)$/i.exec(authorization)?.[1];
      if (token === undefined) return 'invalid_token';
      try {
        const { payload } = await jwtVerify(token, key, {
          issuer,
          audience: resource,
          algorithms: ['RS256'],
          typ: 'at+jwt',
          requiredClaims: ['exp', 'sub', 'client_id'],
        });
        if (
          typeof payload.sub !== 'string' ||
          payload.sub.trim() === '' ||
          typeof payload['client_id'] !== 'string' ||
          payload['client_id'].trim() === ''
        )
          return 'invalid_token';
        // Clerk emits scp (array) or scope (space-delimited). Never union permissions.
        const scp: unknown = payload['scp'];
        const scopes = payload['scope'];
        if (
          scp !== undefined &&
          (!Array.isArray(scp) ||
            !scp.every((v: unknown) => typeof v === 'string') ||
            !scp.includes(scope))
        )
          return 'insufficient_scope';
        if (
          scopes !== undefined &&
          (typeof scopes !== 'string' || !scopes.split(' ').includes(scope))
        )
          return 'insufficient_scope';
        return scp === undefined && scopes === undefined ? 'insufficient_scope' : 'connected';
      } catch (error) {
        if (error instanceof errors.JOSEError) return 'invalid_token';
        throw error;
      }
    },
  };
}

export function registerMcpMetadata(app: FastifyInstance, oauth: McpOAuth): void {
  // Always use the configured public URL. Host and forwarded headers are untrusted.
  app.get(metadataPath, (_request, reply) =>
    reply.send({
      resource: oauth.resource,
      authorization_servers: [oauth.issuer],
      bearer_methods_supported: ['header'],
      scopes_supported: [scope],
    })
  );
}

/** Only an explicit connection check can request consent. Existing tools stay public. */
export function connectionCheck(
  oauth: McpOAuth,
  authorization: string | undefined,
  deny: (status: 401 | 403, challenge: string) => void
) {
  return async () => {
    const outcome = await oauth.verify(authorization);
    if (outcome === 'connected') return undefined;
    const url = new URL(metadataPath, oauth.resource).href;
    const error =
      outcome === 'missing'
        ? ''
        : `, error="${outcome}", error_description="Reconnect to Transparenta.eu"`;
    const challenge = `Bearer resource_metadata="${url}", scope="${scope}"` + error;
    deny(outcome === 'insufficient_scope' ? 403 : 401, challenge);
    return challenge;
  };
}
