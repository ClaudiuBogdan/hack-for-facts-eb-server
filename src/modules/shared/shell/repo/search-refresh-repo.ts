/**
 * Shared Kernel — whether a requested rebuild of the search index is overdue, for the monitoring.
 *
 * A load that changes what the search shows asks for a rebuild in
 * `search.palette_refresh_requests`; the build that answers it sets `published_at`. A request
 * marked `ordinary` may wait for its turn. Any other is due at once and normally answered within
 * half an hour.
 */
import { sql, type Kysely } from 'kysely';

import type { ProdDatabase } from '../db/types.js';

/** Two builds in a row fit into this time, so one failed build is not reported. */
const OVERDUE_AFTER_MINUTES = 90;

/** Null: the requests could not be read, which the monitoring reports too. */
export type ReadSearchRefreshOverdue = () => Promise<boolean | null>;

export const makeReadSearchRefreshOverdue =
  (db: Kysely<ProdDatabase>): ReadSearchRefreshOverdue =>
  async () => {
    try {
      const { rows } = await sql<{ overdue: boolean }>`
        select exists (
          select 1 from search.palette_refresh_requests
           where published_at is null
             and kind is distinct from 'ordinary'
             and requested_at < clock_timestamp() - make_interval(mins => ${OVERDUE_AFTER_MINUTES}::int)
        ) as overdue`.execute(db);
      return rows[0]?.overdue ?? null;
    } catch {
      return null;
    }
  };
