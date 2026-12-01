/**
 * Budget — the candidates of the client's child sitemaps (kernel `/api/v1/sitemap`, step 1):
 * `entities`, every public body (`core.public_entities`, the public-body test) with the budget
 * presence the entity page reads: a row of the annual execution summary up to the latest
 * complete year, of the body's default report type when it has one (`profileSlice`).
 * The kernel screens and guards these keys (the directory rule and the natural-person forms).
 */

import { sql, type Kysely } from 'kysely';

import { makeSqlSitemapSource, type ProdDatabase } from '@/modules/shared/index.js';

import { execMvTable } from './budget-repo-shared.js';

import type { BudgetRepo } from '../../core/ports.js';

export const makeBudgetSitemapSources = (
  db: Kysely<ProdDatabase>,
  repo: Pick<BudgetRepo, 'asOf'>,
  reportedExecutionSummaries: boolean
) => [
  makeSqlSitemapSource('entities', async () => {
    const asOf = await repo.asOf();
    if (asOf.isErr()) throw new Error('budget as-of unreadable');
    const { latestCompleteYear } = asOf.value;
    return (
      await sql<{ key: unknown }>`
        select pe.cui as key
          from core.public_entities pe
         where exists (
           select 1
             from ${sql.table(execMvTable('YEAR', reportedExecutionSummaries))} mv
            where mv.entity_cui = pe.cui
              and mv.year <= ${latestCompleteYear}
              and (pe.default_report_type is null or mv.report_type = pe.default_report_type))`.execute(
        db
      )
    ).rows;
  }),
];
