/**
 * Which direct purchases are served.
 *
 * The data platform loads the years of the old portal in many parts and serves a year once it is
 * whole: `da_release.da_day_from` is the first day served of that portal, and it moves only together
 * with `data_as_of`. Until then the purchases stand in the table beside the others, so every read of
 * the table takes its name and this condition from here. The monthly sums hold served purchases only.
 *
 * A purchase of the other portal is always served. One of the old portal without a day never is.
 */

import { sql, type Kysely, type RawBuilder } from 'kysely';

import { DIRECT_PURCHASES_FROM } from '../../core/direct-purchases.js';

import type { IsoDate } from '../../core/types.js';
import type { ProdDatabase } from '../db/types.js';

const RELEASE_NAME = 'procurement_v3.da_release';

export const PURCHASES_TABLE = 'da_purchases';
export const PURCHASES_NAME = `procurement_v3.${PURCHASES_TABLE}`;
/** The table of purchases, always read as `p`. */
export const PURCHASES = sql.table(PURCHASES_NAME);

/** Purchase `p` is not of the old portal: it is served whatever its day. */
export const alwaysServedPurchase = sql`p.source_name <> 'elicitatie_istoric_api_pub'`;

/** Purchase `p` is served, with `firstDay` from `firstServedDay`. */
export const servedPurchase = (firstDay: IsoDate): RawBuilder<unknown> =>
  sql`(${alwaysServedPurchase} or p.finalization_day >= ${sql.lit(firstDay)}::date)`;

/** Whether the release has the column of the first day served, and this login may read it. */
export const FIRST_DAY_READABLE_SQL = sql`exists (
      select 1 from pg_attribute a
      where a.attrelid = to_regclass(${RELEASE_NAME}) and a.attname = 'da_day_from'
        and a.attnum > 0 and not a.attisdropped
        and has_column_privilege(a.attrelid, a.attnum, 'SELECT'))`;

/** The first day served as the release names it; only where `FIRST_DAY_READABLE_SQL` holds. */
export const FIRST_DAY_SQL = sql`to_char(max(da_day_from), 'YYYY-MM-DD')`;

/**
 * The first day served of the old portal, read anew for every answer. `DIRECT_PURCHASES_FROM` while
 * the release names none, or while this login has no right on the column.
 */
export const firstServedDay = async (db: Kysely<ProdDatabase>): Promise<IsoDate> => {
  const access = await sql<{ readable: boolean }>`
    select ${FIRST_DAY_READABLE_SQL} as readable`.execute(db);
  if (access.rows[0]?.readable !== true) return DIRECT_PURCHASES_FROM;
  const release = await sql<{ day: string | null }>`
    select ${FIRST_DAY_SQL} as day from ${sql.table(RELEASE_NAME)}`.execute(db);
  return release.rows[0]?.day ?? DIRECT_PURCHASES_FROM;
};
