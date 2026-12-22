import rateLimit, { type RateLimitPluginOptions } from '@fastify/rate-limit';

import { callerAddress } from '../modules/shared/index.js';

import type { FastifyInstance } from 'fastify';

/**
 * The rate limit plugin for one scope, counting by `callerAddress` like the kernel's own limiter.
 * A request without that address belongs to no visitor and is let through. A route's own
 * `config.rateLimit` is merged over these options, so it must set its size only.
 */
export const registerCallerRateLimit = async (
  scope: FastifyInstance,
  options: Pick<RateLimitPluginOptions, 'global' | 'max' | 'timeWindow'>
): Promise<void> => {
  await scope.register(rateLimit, {
    ...options,
    keyGenerator: (request) => callerAddress(request) ?? '',
    allowList: (request) => callerAddress(request) === undefined,
  });
};
