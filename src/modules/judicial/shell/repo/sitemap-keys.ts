/**
 * Judicial — the candidates of the client's child sitemaps (kernel `/api/v1/sitemap`, step 1):
 * `courts`, every institution code the court page looks up. Courts are institutions, not
 * parties: no party or case is listed. The kernel screens these keys.
 */

import { sql, type Kysely } from 'kysely';

import { makeSqlSitemapSource, type ProdDatabase } from '@/modules/shared/index.js';

export const makeJudicialSitemapSources = (db: Kysely<ProdDatabase>) => [
  makeSqlSitemapSource(
    'courts',
    async () =>
      (
        await sql<{ key: unknown }>`select c.institution_code as key from justice.courts c`.execute(
          db
        )
      ).rows
  ),
];
