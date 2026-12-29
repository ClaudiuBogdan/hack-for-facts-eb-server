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
 * the changes feed and the filter hints: a rejection by Parliament that was
 * reviewed (I-29: an ordinance that a law rejects is out of force, never
 * repealed), then a repeal of the set in effect today, then the reviewed
 * status, then the old corpus's (`oldStatus`), then nothing.
 * The published data switches it: without the tables, or with empty ones, every
 * read answers from the old corpus.
 */

import { sql, type Kysely, type RawBuilder, type SqlBool } from 'kysely';

import { oldStatus, type BridgeRead, type LegalBridgeGate, type StatedStatus } from './gate.js';
import { makeSeveralActs } from './several-acts.js';
import { COURT_ISSUER } from '../../../core/court-reports.js';
import { linkedRight } from '../misread-laws.js';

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
         r.repealing_act_id as by_act_id, 'held_text' as signal, false as rejected
    from legal_v2.act_repeal r
    join legal_v2.act_repeal_set s on s.set_id = r.set_id and s.is_current
   where r.effective_date <= ${TODAY}`;

/** The publisher refuses `abrogat` before its day; such a row says nothing here either. */
const REVIEWS = sql`
  select n.act_id, case when n.rejected then 0 else 2 end as rank,
         case when n.repealed_from <= ${TODAY}
              then case when n.rejected then 'iesit-din-vigoare' else 'abrogat' end
              else n.status end as status,
         n.repealed_from, n.by_act_id, 'reviewed_text' as signal, n.rejected
    from (select distinct on (act_id) act_id, status, repealed_from, by_act_id,
                 verdict = 'REJECTED' as rejected
            from legal_v2.act_status_review order by act_id, review_id desc) n
   where n.status is not null
     and (n.repealed_from <= ${TODAY} or (n.status <> 'abrogat' and not n.rejected))`;

/**
 * The status the texts give, at most one row an act: `status` as of today,
 * `repealed_from` (possibly ahead), `by_act_id`, the `signal` it comes from, and
 * whether that act rejected it, which is no repeal.
 */
export const heldStatuses = ({ repeals, reviews }: HeldTables): RawBuilder<unknown> => {
  const sources = [...(repeals ? [REPEALS] : []), ...(reviews ? [REVIEWS] : [])];
  return sources.length === 0
    ? sql`(select null::bigint as act_id, null::text as status, null::date as repealed_from,
                  null::bigint as by_act_id, null::text as signal, null::boolean as rejected
             where false)`
    : sql`(select distinct on (u.act_id) u.act_id, u.status, u.repealed_from, u.by_act_id, u.signal,
                  u.rejected
             from (${sql.join(sources, sql` union all `)}) u order by u.act_id, u.rank)`;
};

/**
 * The only act linked as repealing the act, not counting court decisions and
 * references that name a fragment; null when there are several or none. The
 * Portal's mark says that an act is repealed, not by whom. Measured on
 * production on 2026-12-23:
 * - marked acts whose whole repeal was read in a text: this act was the right
 *   one for 2,194 of 2,195; of several, the last one for only 219 of 320;
 * - the about 3,500 others, a stratified sample of 60 read by an AI reader: 57
 *   whole repeals, one of all the norms that the act approved, one of a part
 *   only, one undecided. So a few in a hundred of these can be wrong;
 * - references that name a fragment: none of 12 was a whole repeal.
 */
const onlyRepealer = (actId: RawBuilder<unknown>): RawBuilder<unknown> => sql`(
  select case when count(distinct rs.act_id) = 1 then min(rs.act_id) end
    from legal.act_references rr
    join legal.act_documents rd on rd.document_id = rr.source_document_id
    join legal.acts rs on rs.act_id = rd.act_id
   where rr.target_act_id = ${actId} and rr.relation = 'abroga' and ${linkedRight('rr')}
     and coalesce(rr.target_fragment, '') = '' and rs.act_id <> ${actId}
     and not (coalesce(rs.issuer_slug, '') ~ ${COURT_ISSUER.source}
              and not (rs.act_type = 'hotarare' and rs.issuer_slug !~ '^curtea-europeana')))`;

/**
 * True when a decree is said to repeal an ordinance. The President's decree promulgates the law
 * that ends or approves an ordinance (I-29: promulgation is no event); the old corpus read its title.
 */
const onlyPromulgates = (
  sourceActId: RawBuilder<unknown>,
  targetActId: RawBuilder<unknown>
): RawBuilder<SqlBool> => sql<SqlBool>`exists (
  select 1 from legal.acts ps join legal.acts pt on pt.act_id = ${targetActId} and pt.act_type in ('og', 'oug')
   where ps.act_id = ${sourceActId} and ps.act_type = 'decret')`;

const statedRelation =
  (reviews: boolean): StatedStatus['relation'] =>
  (relation, sourceActId, targetActId) => {
    const rejects = reviews
      ? sql<SqlBool>`exists (select 1 from (select by_act_id, verdict from legal_v2.act_status_review
          where act_id = ${targetActId} order by review_id desc limit 1) n
          where n.verdict = 'REJECTED' and n.by_act_id = ${sourceActId})`
      : sql<SqlBool>`false`;
    return sql<string>`case when ${relation} is distinct from 'abroga' then ${relation}
      when ${rejects} then 'respinge'
      when ${onlyPromulgates(sourceActId, targetActId)} then 'face-referire' else 'abroga' end`;
  };

/**
 * Whether a total repeal in the old corpus's events may be stated. Where the
 * texts say something of the act, they decide: it is repealed today, and an
 * event read from a link names the same act and day. Elsewhere such an event
 * needs the Portal's own mark, as `oldStatus` does, and its act must be the
 * only one linked. A link stays among the act's links either way.
 */
const eventStated: StatedStatus['event'] = (events) => {
  const e = (column: string): RawBuilder<unknown> => sql.ref(`${events}.${column}`);
  const linked = sql`${e('evidence')} ->> 'signal' is not distinct from 'edge'`;
  return sql<SqlBool>`(${e('event_kind')} <> 'abrogare-totala' or case
    when ${linked} and ${onlyPromulgates(e('source_act_id'), e('act_id'))} then false
    when held.act_id is not null then held.status = 'abrogat' and (not ${linked}
      or (held.by_act_id = ${e('source_act_id')} and held.repealed_from = ${e('effective_date')}))
    else not ${linked}
      or (exists (select 1 from legal.acts gm where gm.act_id = ${e('act_id')}
                     and gm.status_evidence -> 'signals' @> '["marker"]'::jsonb)
          and coalesce(${e('source_act_id')} = ${onlyRepealer(e('act_id'))}, false)) end)`;
};

/** The rules for one query: the status sources that exist, and the acts with a mixed old record. */
export const bridgeRead = (tables: HeldTables, severalActs: readonly string[]): BridgeRead => {
  const several = (actId: RawBuilder<unknown>): RawBuilder<SqlBool> =>
    sql<SqlBool>`(${actId} = any(${severalActs}::bigint[]))`;
  const ofPublicAct = (
    documentId: RawBuilder<unknown>,
    also: RawBuilder<unknown>
  ): RawBuilder<SqlBool> => sql<SqlBool>`exists (select 1 from legal.act_documents gd
        join legal_v2.acts gv on gv.act_id = gd.act_id and gv.privacy_class = 'public'
        where gd.document_id = ${documentId} ${also})`;
  return {
    several,
    act: (actId) => sql<SqlBool>`(exists (select 1 from legal_v2.acts gv
        where gv.act_id = ${actId} and gv.privacy_class = 'public') and not ${several(actId)})`,
    document: (documentId) =>
      ofPublicAct(documentId, sql`and not ${several(sql.ref('gd.act_id'))}`),
    publicDocument: (documentId) => ofPublicAct(documentId, sql``),
    oldAct: (alias, actId) =>
      sql`left join legal.acts ${sql.table(alias)}
            on ${sql.ref(`${alias}.act_id`)} = ${actId} and not ${several(actId)}`,
    stated: {
      join: (actId) => sql`left join ${heldStatuses(tables)} held
            on held.act_id = ${actId} and not ${several(actId)}`,
      of: (acts) => sql<string>`coalesce(held.status, ${oldStatus(acts)})`,
      event: eventStated,
      relation: statedRelation(tables.reviews),
    },
  };
};

/** Every repo of the v2 source shares one gate, and so one reading of its rules. */
export const makeV2BridgeGate = (db: Kysely<ProdDatabase>): LegalBridgeGate => {
  const tables = makeHeldTablesProbe(db);
  const severalActs = makeSeveralActs(db);
  return { read: async () => bridgeRead(await tables(), await severalActs()) };
};

/** The columns of `held` in an act row. The repealing act is named only when it is public. */
export const HELD_COLUMNS = sql`
  held.status as held_status, held.signal as held_signal, held.repealed_from::text as held_repealed_from,
  held.rejected as held_rejected,
  (select g.act_id::text from legal_v2.acts g
    where g.act_id = held.by_act_id and g.privacy_class = 'public') as held_by_act_id`;
