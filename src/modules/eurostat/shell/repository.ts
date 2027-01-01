/**
 * Read-only repository over the `eurostat` schema. Each run is one read-only snapshot of one
 * published release. A refusal is an `EurostatError`; a database failure keeps its own error,
 * whose SQLSTATE the caller maps.
 */
import { sql, type Kysely } from 'kysely';

import { makeDemandSignal } from './demand.js';
import { describe, members, search } from './queries/catalog.js';
import { makeMemo, type Memo } from './queries/memo.js';
import { EurostatError, resolveRelease, type Release, type Trx } from './queries/release.js';
import { compare, series } from './queries/series.js';

import type { ExplorerSeries, Input, Operation, Responses } from '../core/types.js';
import type { ProdDatabase } from '@/modules/shared/index.js';

export { EurostatError } from './queries/release.js';

const STATEMENT_TIMEOUT_MS = 5_000;
/** About 70 of the largest series pages, or thousands of usual ones. */
const MEMO_SIZE = 16 * 1024 * 1024;

export interface EurostatRepository {
  run<O extends Operation>(operation: O, input: Input): Promise<Responses[O]>;
}

type Reads = {
  readonly [O in Operation]: (
    trx: Trx,
    release: Release,
    input: Input,
    memo: Memo
  ) => Promise<Responses[O]>;
};

/** The chart series the loader prepared from the same release. */
const explorer = async (
  trx: Trx,
  release: Release,
  _input: Input,
  memo: Memo
): Promise<Responses['explorer']> => {
  if (release.kind !== 'full')
    throw new EurostatError(
      404,
      'This Eurostat release holds only the catalogue, without explorer series.',
      'CATALOGUE_ONLY'
    );
  return memo.through(JSON.stringify(['explorer', release.id]), async () => {
    const { rows } = await sql<{ explorer: unknown }>`
      select p.explorer from eurostat.publication p where p.id = ${release.id}`.execute(trx);
    const prepared = rows[0]?.explorer;
    if (!Array.isArray(prepared) || prepared.length === 0)
      throw new EurostatError(503, 'This Eurostat release has no explorer series.');
    return { publication: release.id, series: prepared as readonly ExplorerSeries[] };
  });
};

const READS: Reads = { search, describe, members, series, compare, explorer };

export const createEurostatRepository = (db: Kysely<ProdDatabase>): EurostatRepository => {
  const signal = makeDemandSignal(db);
  const memo = makeMemo(MEMO_SIZE);
  return {
    run: async (operation, input) => {
      let requested: string | undefined;
      const result = await db
        .transaction()
        .setIsolationLevel('repeatable read')
        .setAccessMode('read only')
        .execute(async (trx) => {
          await sql`
            select set_config('statement_timeout', ${String(STATEMENT_TIMEOUT_MS)}::text, true),
                   set_config('jit', 'off', true)`.execute(trx);
          const pointer = operation === 'explorer' ? 'full' : 'catalogue';
          const release = await resolveRelease(trx, input.publication, pointer);
          return READS[operation](
            trx,
            {
              ...release,
              requestRefresh: (hint) => {
                requested = hint.code;
              },
            },
            input,
            memo
          );
        });
      if (requested !== undefined) void signal(requested);
      return result;
    },
  };
};
