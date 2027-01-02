/**
 * Eurostat: a published catalog and approved bulk datasets of schema `eurostat`, read from one
 * published release per answer: the one the caller pins, else the latest catalogue (for the
 * explorer, the latest full release). REST, GraphQL and MCP share one request check, one
 * concurrency gate and one repository.
 *
 * The app builds this module only when `EUROSTAT_ENABLED=true`; otherwise it adds no route, no
 * GraphQL field and no tool. The REST plugin also runs on a bare Fastify app, mounted under
 * `EUROSTAT_REST_PREFIX`.
 */
import {
  createRateLimiter,
  type GraphqlSlice,
  type Logger,
  type ProdDatabase,
} from '@/modules/shared/index.js';

import { makeDemandSignal, notifyChannel, queueChannel, type DemandQueue } from './shell/demand.js';
import { eurostatTypeDefs, makeEurostatResolvers } from './shell/graphql.js';
import { makeEurostatMcpTools } from './shell/mcp.js';
import { makeEurostatReader } from './shell/reader.js';
import { createEurostatRepository } from './shell/repository.js';
import { makeEurostatRestPlugin } from './shell/rest.js';

import type { Kysely } from 'kysely';

/** Per caller, REST and GraphQL together: one search of the client can take several requests. */
const RATE_LIMIT = { maxTokens: 240, windowMs: 60_000 } as const;

export const makeEurostatModule = (deps: {
  readonly db: Kysely<ProdDatabase>;
  /** The restricted login of the raw database; the app closes it. Absent: NOTIFY on `db`. */
  readonly queue?: DemandQueue;
  readonly clientBaseUrl?: string;
  readonly logger?: Pick<Logger, 'error' | 'info' | 'warn'>;
}) => {
  const channel = deps.queue === undefined ? notifyChannel(deps.db) : queueChannel(deps.queue);
  const reader = makeEurostatReader({
    repository: createEurostatRepository(deps.db, makeDemandSignal(channel, deps.logger)),
    ...(deps.logger !== undefined && { logger: deps.logger }),
  });
  const limiter = createRateLimiter(RATE_LIMIT);
  return {
    restPlugin: makeEurostatRestPlugin({ reader, limiter }),
    graphqlSlice: { source: 'eurostat', typeDefs: eurostatTypeDefs } satisfies GraphqlSlice,
    graphqlResolvers: makeEurostatResolvers({ reader, limiter }),
    mcpTools: makeEurostatMcpTools(reader, deps.clientBaseUrl),
  };
};

export { EUROSTAT_REST_PREFIX } from './shell/rest.js';
