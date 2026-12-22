/**
 * The whole-act repeals read from the texts legal_v2 holds (owner, 2026-12-22;
 * scrapper migration 20261223T100000, LEG-N168). The old corpus's status does
 * not know a repeal published after 19 May 2026; the current repeal set does.
 *
 * The rule, in one place for the act pages, the lists, the filters and the
 * counts: a repeal in effect today wins, then the bridged status, then
 * `necunoscut`. The published data switches it: without the tables, or without
 * a current set, every read answers as before, so pages and lists change in the
 * same moment, and taking a set back restores the bridged status.
 */

import { sql, type Kysely } from 'kysely';

import type { ProdDatabase } from '@/modules/shared/index.js';

const RECHECK_MS = 60_000;

/**
 * Whether the repeal tables exist: a server deployed before the migration must
 * answer. Rechecked after a minute either way (a rolled-back migration reads as
 * absent again).
 */
export const makeRepealTablesProbe = (
  db: Kysely<ProdDatabase>,
  now: () => number = Date.now
): (() => Promise<boolean>) => {
  let seen: { readonly present: boolean; readonly at: number } | null = null;
  return async () => {
    if (seen !== null && now() - seen.at < RECHECK_MS) return seen.present;
    const result = await sql<{ present: boolean }>`
      select to_regclass('legal_v2.act_repeal') is not null
         and to_regclass('legal_v2.act_repeal_set') is not null as present
    `.execute(db);
    seen = { present: result.rows[0]?.present === true, at: now() };
    return seen.present;
  };
};

/** The repeal in effect of act `v`, from the current set, as `rep` (at most one row). */
export const REPEAL_JOIN = sql`
  left join (legal_v2.act_repeal rep
             join legal_v2.act_repeal_set reps on reps.set_id = rep.set_id and reps.is_current)
    on rep.act_id = v.act_id
   and rep.effective_date <= (now() at time zone 'Europe/Bucharest')::date
`;

/**
 * The repeal's columns of an act row. The repealing act is named only when it
 * is public. `repeals_read` says whether a current set exists at all: only then
 * is an act without any status stated as `necunoscut` instead of null.
 */
export const repealColumns = (repeals: boolean) =>
  repeals
    ? sql`rep.effective_date::text as repeal_date,
          (select g.act_id::text from legal_v2.acts g
            where g.act_id = rep.repealing_act_id and g.privacy_class = 'public') as repealing_act_id,
          exists (select 1 from legal_v2.act_repeal_set where is_current) as repeals_read`
    : sql`null::text as repeal_date, null::text as repealing_act_id, false as repeals_read`;
