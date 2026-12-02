/**
 * Elections — the candidates of the client's child sitemaps (kernel `/api/v1/sitemap`, step 1):
 *  - `elections`: every event with an active generation, the key the event page looks up;
 *  - `election-places`: the SIRUTA of every UAT whose 2024 mayor contest the place page reads
 *    (the Capital through its general mayor), with a territory name.
 * Contests are not listed (privacy hold). The kernel screens and guards these keys.
 */

import { sql, type Kysely } from 'kysely';

import { makeSqlSitemapSource, type ProdDatabase } from '@/modules/shared/index.js';

export const makeElectionsSitemapSources = (db: Kysely<ProdDatabase>) => [
  makeSqlSitemapSource(
    'elections',
    async () =>
      (
        await sql<{
          key: unknown;
        }>`select distinct s.event_key as key from elections.serving_active s`.execute(db)
      ).rows
  ),
  makeSqlSitemapSource(
    'election-places',
    async () =>
      (
        await sql<{ key: unknown }>`
          select distinct substr(c.jurisdiction_key, 5) as key
            from elections.active_serving_contests c
            join elections.serving_occurrences o
              on o.publication_id = c.publication_id and o.occurrence_key = c.occurrence_key
           where ((c.contest_key like 'ro:local:2024:2024-06-09:mayor:uat:%'
                   and c.jurisdiction_key <> 'uat:179132')
                  or c.contest_key = 'ro:local:2024:2024-06-09:general_mayor:uat:179132')
             and exists (select 1 from core.territories t
                          where t.privacy_class = 'public' and t.siruta_code::text = substr(c.jurisdiction_key, 5))`.execute(
          db
        )
      ).rows
  ),
];
