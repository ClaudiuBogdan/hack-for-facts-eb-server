/**
 * Acts of the old corpus that hold two or more different acts under one number
 * (LEG-B6WH; owner, 2026-12-23). Its key took a military, an emergency and an
 * ordinary ordinance, or a decree and a decree-law, for one kind, and some
 * numbers were used twice in a year. Such a record keeps one summary, one day
 * and one status, which can be another act's than the one the page names.
 *
 * Until the acts are separated, the bridge treats the old record as absent, and
 * what a held text says of such an act's status is withheld with it.
 * The rule: the act's own documents (`original`) carry different days in their
 * titles. Measured on production on 2026-12-23: 69 acts, 24 ordinances and 45
 * decrees. The day of publication is no sign: an act printed twice has two.
 */

import { sql, type Kysely } from 'kysely';

import type { ProdDatabase } from '@/modules/shared/index.js';

/** The search index of the site copies this statement (scrapper, palette-contract.ts). */
export const SEVERAL_ACTS = sql<{ act_id: string }>`
  select d.act_id::text as act_id
    from legal.act_documents d
   where d.version_kind = 'original'
   group by d.act_id
  having count(*) > 1
     and count(distinct substring(lower(d.den) from ' din ([0-9]+ [a-z]+ [0-9]{4})')) > 1`;

const REFRESH_MS = 60 * 60_000;
const RETRY_MS = 60_000;

/**
 * The ids, read once and kept: the statement reads every document (0.85 s on
 * production), and nothing writes the old corpus any more. After an hour the
 * next caller starts a new read and is answered from the last one, which also
 * stands when the read fails; that is tried again after a minute. Without a
 * first answer the caller fails: the mixed facts are never served.
 */
export const makeSeveralActs = (
  db: Kysely<ProdDatabase>,
  now: () => number = Date.now
): (() => Promise<readonly string[]>) => {
  let last: { readonly ids: readonly string[]; readonly at: number } | null = null;
  let pending: Promise<readonly string[]> | null = null;
  const refresh = (): Promise<readonly string[]> => {
    pending ??= SEVERAL_ACTS.execute(db)
      .then(({ rows }) => {
        last = { ids: rows.map((r) => r.act_id), at: now() };
        return last.ids;
      })
      .finally(() => {
        pending = null;
      });
    return pending;
  };
  return async () => {
    if (last === null) return refresh();
    const { ids, at } = last;
    if (now() - at >= REFRESH_MS) {
      last = { ids, at: now() - REFRESH_MS + RETRY_MS };
      refresh().catch(() => undefined);
    }
    return ids;
  };
};
