import { readFileSync } from 'node:fs';

import { makeDatabasePool } from './pool-metrics.js';

import type pg from 'pg';

/** Validated by `redesign-env.ts`: the URL has its own login and no connection overrides. */
export interface EurostatQueueConfig {
  readonly url: string;
  /** Absent only for a loopback host. Without `caFile` the public CAs of Node are trusted. */
  readonly tls?: { readonly servername: string; readonly caFile?: string };
}

/**
 * The restricted login that may only ask the raw database to queue a Eurostat dataset. It is apart
 * from the serving pools, and every step is short: a signal is worth less than a held connection.
 * The caller closes it.
 */
export const makeEurostatQueuePool = (
  config: EurostatQueueConfig,
  reportConnectionFailure: () => void
): pg.Pool => {
  const { tls } = config;
  const pool = makeDatabasePool('eurostat_queue', {
    connectionString: config.url,
    max: 2,
    connectionTimeoutMillis: 2_000,
    idleTimeoutMillis: 30_000,
    statement_timeout: 1_000,
    // Also ends the wait for a server that stopped answering. pg-pool then drops the connection.
    query_timeout: 1_500,
    // An explicit `false` keeps PGSSLMODE from deciding.
    ssl:
      tls === undefined
        ? false
        : {
            rejectUnauthorized: true,
            servername: tls.servername,
            ...(tls.caFile !== undefined && { ca: readFileSync(tls.caFile, 'utf8') }),
          },
  });
  // Without listeners a lost connection would end the process. Never log the error or the client:
  // they can carry the connection settings.
  pool.on('connect', (client) => {
    client.on('error', () => {
      reportConnectionFailure();
    });
  });
  pool.on('error', () => {
    reportConnectionFailure();
  });
  return pool;
};
