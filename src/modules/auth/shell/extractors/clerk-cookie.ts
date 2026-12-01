import { createHash } from 'node:crypto';

import { decodeJwt } from 'jose';

export interface ClerkCookieScope {
  readonly issuer: string;
  readonly suffix?: string;
}

export function clerkCookieScope(issuer: string, publishableKey?: string): ClerkCookieScope {
  if (publishableKey === undefined) return { issuer };
  const encoded = /^pk_(?:test|live)_([A-Za-z0-9+/_=-]+)$/u.exec(publishableKey)?.[1];
  if (
    encoded === undefined ||
    `https://${Buffer.from(encoded, 'base64url').toString('utf8')}` !== `${issuer}$`
  ) {
    throw new Error('Clerk publishable key must identify the configured issuer');
  }
  return {
    issuer,
    suffix: createHash('sha1').update(publishableKey).digest('base64url').slice(0, 8),
  };
}

function readClerkSession(token: string | null | undefined, issuer: string) {
  if (token === null || token === undefined || token.length === 0 || token.length > 4096)
    return null;
  try {
    const { iss, iat, exp, nbf, sub, sid } = decodeJwt(token);
    if (
      iss !== issuer ||
      typeof sub !== 'string' ||
      sub === '' ||
      typeof sid !== 'string' ||
      sid === '' ||
      iat === undefined ||
      !Number.isSafeInteger(iat) ||
      !Number.isSafeInteger(exp) ||
      (nbf !== undefined && !Number.isSafeInteger(nbf))
    ) {
      return null;
    }
    return { token, issuedAt: iat, userId: sub, sessionId: sid };
  } catch {
    return null;
  }
}

function readSessionCookies(header: string): ReadonlyMap<string, string | null> {
  const values = new Map<string, string | null>();
  for (const part of header.split(';')) {
    const separator = part.indexOf('=');
    if (separator === -1) continue;
    const name = part.slice(0, separator).trim();
    if (name.startsWith('__'))
      values.set(name, values.has(name) ? null : part.slice(separator + 1).trim());
  }
  return values;
}

/** Select the instance's cookie. The configured AuthProvider still verifies the JWT. */
export function selectClerkCookie(header: string, scope?: ClerkCookieScope): string | null {
  const cookies = readSessionCookies(header);
  const plainToken = cookies.get('__session');
  if (scope === undefined)
    return plainToken === '' || cookies.get('__client_uat') === '0' ? null : (plainToken ?? null);

  const ownState =
    scope.suffix === undefined ? undefined : cookies.get(`__client_uat_${scope.suffix}`);
  const ownToken =
    scope.suffix === undefined ? undefined : cookies.get(`__session_${scope.suffix}`);
  if (ownState === '0' || ownState === null || ownToken === null) return null;

  const plain = readClerkSession(plainToken, scope.issuer);
  const scoped = readClerkSession(ownToken, scope.issuer);
  if (
    scoped !== null &&
    plain !== null &&
    (scoped.sessionId !== plain.sessionId || scoped.userId !== plain.userId)
  )
    return null;

  const selected =
    scoped !== null && (plain === null || scoped.issuedAt >= plain.issuedAt) ? scoped : plain;
  // A plain marker cannot veto an independently scoped token (it can belong to a sibling).
  const state = ownState ?? (scoped === null ? cookies.get('__client_uat') : undefined);
  const uat = Number(state);
  if (
    selected === null ||
    state === null ||
    state === '0' ||
    (Number.isFinite(uat) && uat > selected.issuedAt)
  )
    return null;
  return selected.token;
}
