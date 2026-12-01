/**
 * INS — the candidates of the client's child sitemaps (kernel `/api/v1/sitemap`, step 1):
 *  - `ins-datasets`: every dataset code the dataset page looks up;
 *  - `ins-territories`: every SIRUTA that resolves to exactly one LAU node, the only territory
 *    the territory page renders.
 * The kernel screens these keys.
 */

import { sql, type Kysely } from 'kysely';

import { makeSqlSitemapSource, type ProdDatabase } from '@/modules/shared/index.js';

export const makeInsSitemapSources = (db: Kysely<ProdDatabase>) => [
  makeSqlSitemapSource(
    'ins-datasets',
    async () =>
      (await sql<{ key: unknown }>`select d.dataset_code as key from ins.datasets d`.execute(db))
        .rows
  ),
  makeSqlSitemapSource(
    'ins-territories',
    async () =>
      (
        await sql<{ key: unknown }>`
          select t.siruta_code::text as key
            from ins.territory_nodes t
           where t.level = 'LAU' and t.siruta_code is not null
           group by t.siruta_code
          having count(*) = 1`.execute(db)
      ).rows
  ),
];
