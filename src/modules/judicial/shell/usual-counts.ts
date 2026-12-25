/**
 * The counts that the website's justice analysis page opens with, asked before a reader does.
 *
 * The case repo keeps each count until the next load. So these are asked when a process starts
 * and then every five minutes: one that is still kept costs a read of the load log, and after a
 * load it is counted again. Nobody waits for it: a question not prepared yet is counted when asked.
 */

import { readCasesState } from './repo/cases-repo.js';

import type { CaseAggregateOptions, JudicialCaseRepo } from '../core/ports.js';
import type { ProdDatabase } from '@/modules/shared/index.js';
import type { Kysely } from 'kysely';

const ROUND_MS = 5 * 60_000;

const ofYear = (year: number): readonly CaseAggregateOptions[] =>
  (['courtLevel', 'court', 'category'] as const).map((groupBy) => ({
    groupBy,
    filter: { year: { eq: year } },
  }));

/** The page opens with 2025, the last whole year, beside 2024 and all years since 1956. */
const USUAL_COUNTS: readonly CaseAggregateOptions[] = [
  ...ofYear(2025),
  { groupBy: 'year', filter: { year: { gte: 1956 } } },
  ...ofYear(2024),
  ...ofYear(2026),
];

export interface UsualCounts {
  /** Returns at once: a start never waits for the database. */
  start(): void;
  close(): void;
}

export interface UsualCountsDeps {
  readonly db: Kysely<ProdDatabase>;
  readonly cases: Pick<JudicialCaseRepo, 'aggregate'>;
  /** Hears why a round ended early; the next round asks again. */
  readonly onFailure: (reason: string) => void;
}

export const makeUsualCounts = ({ db, cases, onFailure }: UsualCountsDeps): UsualCounts => {
  let timer: ReturnType<typeof setTimeout> | undefined;
  let closed = false;
  /** Read through a function: it can be closed while a count runs. */
  const isClosed = (): boolean => closed;

  const askAll = async (): Promise<void> => {
    // What is not kept is counted for nobody.
    if ((await readCasesState(db)) === null) {
      onFailure('no receipt of a load');
      return;
    }
    for (const question of USUAL_COUNTS) {
      if (isClosed()) return;
      const counted = await cases.aggregate(question);
      if (counted.isErr()) {
        onFailure(counted.error.type);
        return;
      }
    }
  };

  const round = async (): Promise<void> => {
    try {
      await askAll();
    } catch {
      onFailure('thrown');
    }
    if (isClosed()) return;
    timer = setTimeout(() => {
      void round();
    }, ROUND_MS);
    timer.unref();
  };

  return {
    start: () => {
      void round();
    },
    close: () => {
      closed = true;
      clearTimeout(timer);
    },
  };
};
