/**
 * What the texts legal_v2 holds say about an act's status (owner, 2026-12-22),
 * from two published sources:
 * - the current set of whole-act repeals (LEG-N168, scrapper migration
 *   20261223T100000): repeals the old corpus is too old to know;
 * - the reviewed statuses (LEG-70J5, 20261223T100001): acts whose status in the
 *   old corpus rests on a link alone or ignores a day still ahead. The newest
 *   row of an act counts; one without a status is a withdrawal.
 *
 * The rule, in one place for the act pages, the lists, the filters, the counts,
 * the changes feed and the filter hints: a repeal of the set in effect today,
 * then the reviewed status, then the old corpus's (`oldStatus`), then nothing.
 * The published data switches it: without the tables, or with empty ones, every
 * read answers from the old corpus.
 */

import { sql, type Kysely, type RawBuilder, type SqlBool } from 'kysely';

import {
  oldStatus,
  v2ActVisible,
  v2DocumentVisible,
  type LegalBridgeGate,
  type StatedStatus,
} from './gate.js';

import type { ProdDatabase } from '@/modules/shared/index.js';

const RECHECK_MS = 60_000;

/** Which of the two sources can be read. */
export interface HeldTables {
  readonly repeals: boolean;
  readonly reviews: boolean;
}

/**
 * A server deployed before a migration must answer, and so must one whose login
 * may not read the tables: both read as absent. Rechecked after a minute either
 * way (a rolled-back migration reads as absent again).
 */
export const makeHeldTablesProbe = (
  db: Kysely<ProdDatabase>,
  now: () => number = Date.now
): (() => Promise<HeldTables>) => {
  let seen: { readonly tables: HeldTables; readonly at: number } | null = null;
  return async () => {
    if (seen !== null && now() - seen.at < RECHECK_MS) return seen.tables;
    const { rows } = await sql<HeldTables>`
      select ${readable('act_repeal')} and ${readable('act_repeal_set')} as repeals,
             ${readable('act_status_review')} as reviews
    `.execute(db);
    seen = {
      tables: { repeals: rows[0]?.repeals === true, reviews: rows[0]?.reviews === true },
      at: now(),
    };
    return seen.tables;
  };
};

/** The table exists and this login may select from it (null when it does not exist). */
const readable = (table: string): RawBuilder<boolean> =>
  sql<boolean>`coalesce(has_table_privilege(to_regclass(${`legal_v2.${table}`}), 'select'), false)`;

const TODAY = sql`(now() at time zone 'Europe/Bucharest')::date`;

const REPEALS = sql`
  select r.act_id, 1 as rank, 'abrogat' as status, r.effective_date as repealed_from,
         r.repealing_act_id as by_act_id, 'held_text' as signal
    from legal_v2.act_repeal r
    join legal_v2.act_repeal_set s on s.set_id = r.set_id and s.is_current
   where r.effective_date <= ${TODAY}`;

/** The publisher refuses `abrogat` before its day; such a row says nothing here either. */
const REVIEWS = sql`
  select n.act_id, 2 as rank,
         case when n.repealed_from <= ${TODAY} then 'abrogat' else n.status end as status,
         n.repealed_from, n.by_act_id, 'reviewed_text' as signal
    from (select distinct on (act_id) act_id, status, repealed_from, by_act_id
            from legal_v2.act_status_review order by act_id, review_id desc) n
   where n.status is not null and (n.status <> 'abrogat' or n.repealed_from <= ${TODAY})`;

/**
 * The status the texts give, at most one row an act: `status` as of today,
 * `repealed_from` (possibly ahead), `by_act_id` and the `signal` it comes from.
 */
export const heldStatuses = ({ repeals, reviews }: HeldTables): RawBuilder<unknown> => {
  const sources = [...(repeals ? [REPEALS] : []), ...(reviews ? [REVIEWS] : [])];
  return sources.length === 0
    ? sql`(select null::bigint as act_id, null::text as status, null::date as repealed_from,
                  null::bigint as by_act_id, null::text as signal where false)`
    : sql`(select distinct on (u.act_id) u.act_id, u.status, u.repealed_from, u.by_act_id, u.signal
             from (${sql.join(sources, sql` union all `)}) u order by u.act_id, u.rank)`;
};

/**
 * Whether a total repeal in the old corpus's events may be stated. Where the
 * texts say something of the act, they decide: it is repealed today, and an
 * event read from a link names the same act and day. Elsewhere such an event
 * needs the Portal's own mark, as `oldStatus` does. A link stays among the
 * act's links either way.
 */
const eventStated: StatedStatus['event'] = (events) => {
  const e = (column: string): RawBuilder<unknown> => sql.ref(`${events}.${column}`);
  const linked = sql`${e('evidence')} ->> 'signal' is not distinct from 'edge'`;
  return sql<SqlBool>`(${e('event_kind')} <> 'abrogare-totala' or case
    when held.act_id is not null then held.status = 'abrogat' and (not ${linked}
      or (held.by_act_id = ${e('source_act_id')} and held.repealed_from = ${e('effective_date')}))
    else not ${linked}
      or exists (select 1 from legal.acts gm where gm.act_id = ${e('act_id')}
                    and gm.status_evidence -> 'signals' @> '["marker"]'::jsonb) end)`;
};

/** The status rule over the sources that exist. */
export const statedStatus = (tables: HeldTables): StatedStatus => ({
  join: (actId) => sql`left join ${heldStatuses(tables)} held on held.act_id = ${actId}`,
  of: (acts) => sql<string>`coalesce(held.status, ${oldStatus(acts)})`,
  event: eventStated,
});

/** Reads the status rule for one query; every repo of the v2 source shares it. */
export const makeStatedStatus = (db: Kysely<ProdDatabase>): (() => Promise<StatedStatus>) => {
  const tables = makeHeldTablesProbe(db);
  return async () => statedStatus(await tables());
};

export const makeV2BridgeGate = (db: Kysely<ProdDatabase>): LegalBridgeGate => ({
  act: v2ActVisible,
  document: v2DocumentVisible,
  status: makeStatedStatus(db),
});

/** The columns of `held` in an act row. The repealing act is named only when it is public. */
export const HELD_COLUMNS = sql`
  held.status as held_status, held.signal as held_signal, held.repealed_from::text as held_repealed_from,
  (select g.act_id::text from legal_v2.acts g
    where g.act_id = held.by_act_id and g.privacy_class = 'public') as held_by_act_id`;
