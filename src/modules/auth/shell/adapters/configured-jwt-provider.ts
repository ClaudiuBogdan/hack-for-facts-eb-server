/** Import the configured key at startup; verify signature, issuer and client on every request. */
import { importSPKI, jwtVerify } from 'jose';

import { makeJWTAdapter } from './jwt-adapter.js';
import { isTrustedHttpsOrigin } from '../../../../common/utils/trusted-https-origin.js';

import type { AuthProvider } from '../../core/ports.js';

export const makeConfiguredJWTProvider = async (config: {
  readonly jwtKey: string;
  readonly issuer: string;
  readonly authorizedParties: readonly string[];
  readonly devPreviewHosts?: readonly string[];
}): Promise<AuthProvider> => {
  const key = await importSPKI(config.jwtKey, 'RS256');
  return makeJWTAdapter({
    jwtVerify: async (token, _key, options) => {
      const verified = await jwtVerify(token, key, { ...options, algorithms: ['RS256'] });
      // An OAuth access token never establishes a website session, even with a matching azp.
      const type = verified.protectedHeader.typ?.toLowerCase();
      if (type === 'at+jwt' || type === 'application/at+jwt')
        throw new Error('Expected a Clerk session');
      // Clerk browser origin is azp. An audience is not an alternate origin.
      const origin = verified.payload['azp'];
      if (
        typeof origin !== 'string' ||
        (!config.authorizedParties.includes(origin) &&
          !isTrustedHttpsOrigin(origin, config.devPreviewHosts))
      )
        throw new Error('Clerk authorized party is missing or invalid');
      return verified;
    },
    importSPKI: () => Promise.resolve(key),
    publicKeyPEM: config.jwtKey,
    algorithm: 'RS256',
    issuer: config.issuer,
  });
};
