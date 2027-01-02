/**
 * Read-only repository over the `eurostat` schema. Each run is one read-only snapshot of one
 * published release. A refusal is an `EurostatError`; a database failure keeps its own error,
 * whose SQLSTATE the caller maps.
 */
import { sql, type Kysely } from 'kysely';

import { describe, members, search } from './queries/catalog.js';
import { makeMemo, type Memo } from './queries/memo.js';
import { EurostatError, resolveRelease, type Release, type Trx } from './queries/release.js';
import { compare, series } from './queries/series.js';

import type { DemandSignal } from './demand.js';
import type { RefreshHint } from './queries/cache.js';
import type { Admission, ExplorerSeries, Input, Operation, Responses } from '../core/types.js';
import type { ProdDatabase } from '@/modules/shared/index.js';

export { EurostatError } from './queries/release.js';

const STATEMENT_TIMEOUT_MS = 5_000;
/** About 70 of the largest series pages, or thousands of usual ones. */
const MEMO_SIZE = 16 * 1024 * 1024;

export interface EurostatRepository {
  /** `afterRead` releases the read slot early when a cold read must wait for the inbox. */
  run<O extends Operation>(
    operation: O,
    input: Input,
    afterRead?: () => void
  ): Promise<Responses[O]>;
}

/** Each says only what is known. A declined attempt can follow an accepted one. */
const ADMISSION_MESSAGE: Readonly<Record<Admission, string>> = {
  accepted: 'The request was accepted. Check again shortly.',
  declined:
    'No new request was added. An earlier request may still be active. Check again shortly.',
  unknown: 'We could not confirm the request. Check again shortly.',
};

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

export const createEurostatRepository = (
  db: Kysely<ProdDatabase>,
  signal: DemandSignal
): EurostatRepository => {
  const memo = makeMemo(MEMO_SIZE);
  return {
    run: async (operation, input, afterRead) => {
      let hint: RefreshHint | undefined;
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
              requestRefresh: (asked) => {
                hint = asked;
              },
            },
            input,
            memo
          );
        });
      if (hint === undefined) return result;
      if (hint.reason === 'stale') {
        void signal(hint.code);
        return result;
      }
      // Return the serving connection's slot before waiting for a separate queue connection.
      afterRead?.();
      const admission = await signal(hint.code);
      return { ...result, admission, message: ADMISSION_MESSAGE[admission] };
    },
  };
};
