import { sql } from 'kysely';
import { err, ok, type Result } from 'neverthrow';

import {
  busyRetryLater,
  type ApiError,
  type ConcurrencyGate,
  type ConcurrencyGateOptions,
} from '@/modules/shared/index.js';

import { makeInsSnapshotRepo } from './ins-repo.js';
import {
  dbError,
  inTrxRunner,
  openSnapshot,
  INS_TRANSACTION_TIMEOUT_MS,
  type Db,
  type Runner,
} from './snapshot.js';

import type { InsRepo } from '../../core/ports.js';

/** One operation owns one lazily acquired, read-only publication snapshot. */
export interface InsReadSession {
  getRepo(): Promise<Result<InsRepo, ApiError>>;
  close(): Promise<Result<void, ApiError>>;
}

// Interactive policy limits, not measured query-performance thresholds. A
// deadline stops new work; PostgreSQL's transaction limit bounds admitted SQL.
export const INS_OPERATION_TIMEOUT_MS = 30_000;

/**
 * How many GraphQL operations of one copy read INS at the same time. Each holds one connection of
 * the shared pool from its first INS field to its end; the others wait here, without one.
 */
export const INS_OPERATION_PLACES: ConcurrencyGateOptions = {
  maxConcurrent: 3,
  maxQueued: 100,
  queueWaitMs: 10_000,
};
const NO_PLACE = busyRetryLater('Too many INS questions at the moment. Try again shortly.', 5);

/** With `places`, the session is opened once one of them is free, and gives it back at its end. */
export const makeInsReadSession = (db: Db, places?: ConcurrencyGate): InsReadSession => {
  // Promise executors run synchronously, before either resolver is used.
  let publish!: (value: Result<InsRepo, ApiError>) => void;
  const ready = new Promise<Result<InsRepo, ApiError>>((resolve) => {
    publish = resolve;
  });
  let finish!: () => void;
  const finished = new Promise<void>((resolve) => {
    finish = resolve;
  });
  const pending = new Set<Promise<unknown>>();
  let closing = false;
  let failed: ApiError | undefined;
  let readQueue: Promise<void> = Promise.resolve();
  let deadline: ReturnType<typeof setTimeout> | undefined;
  let lifetime: Promise<Result<void, ApiError>> | undefined;
  let closeResult: Promise<Result<void, ApiError>> | undefined;
  let closedError: ApiError = {
    type: 'ServiceUnavailable',
    message: 'INS operation has ended',
  };

  const close = (): Promise<Result<void, ApiError>> => {
    if (closeResult !== undefined) return closeResult;
    // Close admission synchronously, including while pool acquisition is pending.
    closing = true;
    if (deadline !== undefined) clearTimeout(deadline);
    publish(err(closedError));
    finish();
    closeResult = lifetime ?? Promise.resolve(ok(undefined));
    return closeResult;
  };

  const start = (): void => {
    deadline = setTimeout(() => {
      closedError = { type: 'Timeout', message: 'INS operation deadline exceeded' };
      void close(); // lifetime converts transaction failures to a handled Result.
    }, INS_OPERATION_TIMEOUT_MS);
    deadline.unref();
    lifetime = places === undefined ? open() : openInPlace(places);
  };

  const openInPlace = async (gate: ConcurrencyGate): Promise<Result<void, ApiError>> => {
    const asked = gate.acquire();
    const place = await Promise.race([asked, finished]);
    if (place === undefined || closing) {
      // Closed while it waited: nothing was opened, and the place goes on as soon as it comes.
      void asked.then((late) => {
        if (late.isOk()) late.value.release();
        return undefined;
      });
      return ok(undefined);
    }
    if (place.isErr()) {
      closedError = NO_PLACE;
      void close();
      return ok(undefined);
    }
    try {
      return await open();
    } finally {
      place.value.release();
    }
  };

  const open = (): Promise<Result<void, ApiError>> =>
    // The callback transaction's connection provider releases in finally, even
    // when BEGIN or transaction cleanup fails. Do not use a controlled Kysely
    // transaction here: its public API cannot release after those failures.
    openSnapshot(db, async (trx) => {
      await sql`set local transaction_timeout = ${sql.lit(INS_TRANSACTION_TIMEOUT_MS)}`.execute(
        trx
      );
      const read = inTrxRunner(trx);
      const admitted: Runner = (what, fn) => {
        if (closing) return Promise.resolve(err(closedError));
        // A savepoint belongs to the whole repository read, including hydration.
        // Serialize reads so sibling multi-statement queries cannot interleave
        // savepoints and accidentally undo each other's work.
        const work = readQueue.then(async () => {
          if (closing) return err(closedError);
          let readFailure: ApiError | undefined;
          try {
            await sql`savepoint ins_operation_read`.execute(trx);
            const result = await read(what, fn);
            if (result.isErr()) {
              readFailure = result.error;
              await sql`rollback to savepoint ins_operation_read`.execute(trx);
            }
            await sql`release savepoint ins_operation_read`.execute(trx);
            return result;
          } catch (cause) {
            // If savepoint recovery itself fails, preserve one original error
            // for every queued read and stop admitting work into this session.
            failed = readFailure ?? dbError(cause, what);
            closedError = failed;
            void close();
            return err(failed);
          }
        });
        readQueue = work.then(
          () => undefined,
          () => undefined
        );
        pending.add(work);
        // Both handlers remove the promise; no unhandled finally-derived reject.
        void work.then(
          () => pending.delete(work),
          () => pending.delete(work)
        );
        return work;
      };
      if (!closing) publish(ok(makeInsSnapshotRepo(db, admitted)));
      await finished;
      // Error bubbling can finish GraphQL before sibling resolver reads finish.
      // Admission is now closed, so this is the entire outstanding read set.
      await Promise.allSettled([...pending]);
      if (failed !== undefined) throw new Error('INS snapshot recovery failed', { cause: failed });
    }).then(
      () => ok(undefined),
      (cause: unknown) => {
        const error = failed ?? dbError(cause, 'readSession');
        closedError = error;
        closing = true;
        if (deadline !== undefined) clearTimeout(deadline);
        publish(err(error));
        return err(error);
      }
    );

  return {
    async getRepo() {
      if (closing) return err(closedError);
      if (lifetime === undefined) start();
      const result = await ready;
      // close() can run while awaiting acquisition; TypeScript retains the old narrowing.
      // eslint-disable-next-line @typescript-eslint/no-unnecessary-condition -- close() can change state during the await.
      return closing ? err(closedError) : result;
    },
    close,
  };
};
