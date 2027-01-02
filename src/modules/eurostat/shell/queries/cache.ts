/**
 * Datasets loaded on demand, beside the curated products of a release. A cached snapshot never
 * changes; `cache_state` names the latest one. This only reads: the caller sends the refresh hint
 * to the loader after the transaction ends.
 */
import { sql, type RawBuilder, type Transaction } from 'kysely';

import type { CacheStatus } from '../../core/types.js';
import type { ProdDatabase } from '@/modules/shared/index.js';

// The application pool reads timestamps as strings. Format UTC in SQL for every driver.
export const ISO = sql.lit('YYYY-MM-DD"T"HH24:MI:SS.MS"Z"');

/** Asks the loader for a dataset that is not cached, or whose last check is too old. */
export interface RefreshHint {
  readonly publication: string;
  readonly code: string;
  readonly reason: 'missing' | 'stale';
}

export interface CacheRequest {
  readonly publication: string;
  /** In upper case, as the catalogue stores it. */
  readonly code: string;
  /** One exact snapshot, never replaced by another one or refreshed. Absent: the latest. */
  readonly snapshot: string | undefined;
  /** The columns of `Row`, read from `p`. */
  readonly columns: RawBuilder<unknown>;
}

export interface CacheRead<Row> {
  readonly status?: CacheStatus;
  readonly checkedAt?: string | null;
  readonly product: (Row & { readonly snapshot: string }) | undefined;
  readonly refresh: RefreshHint | undefined;
}

interface StateRow {
  readonly status: string | null;
  readonly checked_at: string | null;
  readonly stale: boolean;
  readonly snapshot: string | null;
  readonly reason: RefreshHint['reason'] | null;
  /** Whether `cached_product` has the column `series_publication_id`. */
  readonly names_series: boolean;
}

const NOTHING = { product: undefined, refresh: undefined } as const;

/** A staged rollout can have the reader before the tables or their grants. */
export const isInstalled = async (trx: Transaction<ProdDatabase>): Promise<boolean> => {
  const { rows } = await sql<{ installed: boolean }>`
    select bool_and(coalesce(has_table_privilege(to_regclass(t.name), 'SELECT'), false)) as installed
    from unnest(array['eurostat.cached_product', 'eurostat.cached_series', 'eurostat.cache_state'])
      as t(name)`.execute(trx);
  return rows[0]?.installed === true;
};

/**
 * No row when the dataset is not eligible: it is not public, not from Eurostat itself, or has a
 * product in the release. A restricted product counts too, so the cache cannot reveal it.
 *
 * Only the current catalogue gets a hint, and never before `retry_at`. Without a `retry_at` the
 * loader may try at once, except for a dataset held for review.
 *
 * The column check reads the catalog in the same snapshot as the rows, so a migration that commits
 * during the read changes neither.
 */
const readState = async (
  trx: Transaction<ProdDatabase>,
  { publication, code }: CacheRequest
): Promise<StateRow | undefined> => {
  const { rows } = await sql<StateRow>`
    select s.snapshot,s.status,
            to_char(s.checked_at at time zone 'UTC', ${ISO}) as checked_at,
            coalesce(s.checked_at <= now() - interval '24 hours',true) as stale,
           case
             when exists (select 1 from eurostat.product existing where existing.code=d.code) then null
             when not exists (
               select 1 from eurostat.current_catalogue c
               where c.singleton and c.publication_id = d.publication_id
             ) then null
             when not coalesce(s.retry_at <= now(), s.status <> 'held', true) then null
             when s.snapshot is null then 'missing'
             when coalesce(s.checked_at < now() - interval '24 hours', true) then 'stale'
           end as reason,
           exists (
             select 1 from pg_catalog.pg_attribute a
             where a.attrelid = to_regclass('eurostat.cached_product')
               and a.attname = 'series_publication_id' and not a.attisdropped
           ) as names_series
    from eurostat.dataset d
    left join eurostat.cache_state s on s.publication_id = d.publication_id and s.code = d.code
    where d.publication_id = ${publication} and d.code = ${code}
      and d.privacy_class = 'public' and d.family = 'main'
      and d.metadata ->> 'agency' = 'ESTAT' and d.metadata ->> 'institution' = 'Eurostat'
      and not exists (
        select 1 from eurostat.product p
        where p.publication_id=d.publication_id and p.code = d.code
      )`.execute(trx);
  return rows[0];
};

/** The cached product of a dataset without a curated one, and whether to ask for a refresh. */
export const readCached = async <Row>(
  trx: Transaction<ProdDatabase>,
  request: CacheRequest
): Promise<CacheRead<Row>> => {
  if (!(await isInstalled(trx))) return NOTHING;
  const state = await readState(trx, request);
  if (state === undefined) return NOTHING;

  const { publication, code, columns } = request;
  // A caller that names a snapshot wants that one, also when it is the latest and its check is old.
  const refresh =
    state.reason === null || request.snapshot !== undefined
      ? undefined
      : { publication, code, reason: state.reason };
  const snapshot = request.snapshot ?? state.snapshot;
  if (snapshot === null) {
    if (refresh === undefined && state.status === null) return NOTHING;
    const status =
      refresh !== undefined
        ? 'pending'
        : state.status === 'failed'
          ? 'failed'
          : state.status === 'loading'
            ? 'pending'
            : 'held';
    return { product: undefined, refresh, status };
  }
  const seriesPublication = state.names_series ? sql`p.series_publication_id` : sql`null::text`;
  const { rows } = await sql<Row & { readonly snapshot: string }>`
    select ${columns}, p.snapshot,p.source_updated,
           ${seriesPublication} as series_publication_id,
           to_char(p.verified_at at time zone 'UTC', ${ISO}) as verified_at
    from eurostat.cached_product p
    where p.publication_id = ${publication} and p.code = ${code} and p.snapshot = ${snapshot}
      and p.privacy_class = 'public'`.execute(trx);
  const product = rows[0];
  // A snapshot that is there but not public is not a gap for the loader to fill.
  if (product === undefined) return NOTHING;
  const pinned = state.snapshot !== snapshot;
  return {
    product,
    refresh,
    status: pinned ? 'pinned' : state.stale ? 'stale' : 'fresh',
    checkedAt: pinned ? null : state.checked_at,
  };
};
