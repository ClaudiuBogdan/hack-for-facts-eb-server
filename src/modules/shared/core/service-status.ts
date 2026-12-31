import type { ServiceStatus } from './types.js';

export type PublicServiceReason = 'timeout' | 'error';

/** The coded reason of a service that is down: what REST and GraphQL answer. */
export const publicServiceReason = (s: ServiceStatus): PublicServiceReason | undefined =>
  s.status !== 'error' ? undefined : s.error === 'health probe timeout' ? 'timeout' : 'error';
