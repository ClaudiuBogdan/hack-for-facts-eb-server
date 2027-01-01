/**
 * Tells the raw worker, which alone may reach Eurostat, that a reader asked for a dataset this
 * server holds stale or not at all. The hint is a NOTIFY on the serving database: it carries only
 * the public dataset code, writes no row, and may be lost. A read never depends on it.
 *
 * Call it for public datasets only, and after the read's own transaction has ended.
 */
import { sql, type Kysely } from 'kysely';

import type { ProdDatabase } from '@/modules/shared/index.js';

/** The canonical (upper case) code, as `Code` in `requests.ts` accepts it. */
const CODE = /^[A-Z0-9_$-]{1,64}$/u;

/** One hint per code in this time, also when the hint failed. */
const REPEAT_MS = 15_000;
// Bound the number of distinct extraction hints retained during one cooldown.
// Caller quotas are already applied at the transport, before this worker signal.
const MAX_RECENT_CODES = 5;
/** Connections of the shared pool that hints may hold or wait for. Past it a hint is dropped. */
const MAX_IN_FLIGHT = 2;
const STATEMENT_TIMEOUT_MS = 250;
/** The caller's longest wait. It also covers the wait for a connection, which the pool lets last 10 s. */
const DEADLINE_MS = 500;

/** Resolves when the hint was sent, dropped, failed or ran out of time. It never rejects. */
export type DemandSignal = (code: string) => Promise<void>;

export const makeDemandSignal = (db: Kysely<ProdDatabase>): DemandSignal => {
  /** When each code was last tried, by a clock that never jumps. */
  const tried = new Map<string, number>();
  const inFlight = new Map<string, Promise<void>>();

  const notify = async (code: string): Promise<void> => {
    await db.transaction().execute(async (trx) => {
      await sql`set local statement_timeout = ${sql.lit(STATEMENT_TIMEOUT_MS)}`.execute(trx);
      await sql`select pg_notify('eurostat_demand', ${code}::text)`.execute(trx);
    });
  };

  const send = async (code: string): Promise<void> => {
    // The place is given back when the database is done, not when the caller stops waiting.
    const settle = (): void => {
      inFlight.delete(code);
    };
    const sent = notify(code).then(settle, settle);
    let timer: NodeJS.Timeout | undefined;
    const deadline = new Promise<void>((resolve) => {
      timer = setTimeout(resolve, DEADLINE_MS);
      timer.unref();
    });
    await Promise.race([sent, deadline]);
    clearTimeout(timer);
  };

  return async (code) => {
    if (!CODE.test(code)) return;
    const running = inFlight.get(code);
    if (running !== undefined) {
      await running;
      return;
    }

    const now = performance.now();
    for (const [key, at] of tried) if (now - at >= REPEAT_MS) tried.delete(key);
    if (tried.has(code) || inFlight.size >= MAX_IN_FLIGHT) return;
    if (tried.size >= MAX_RECENT_CODES) return;

    tried.set(code, now);
    const sending = send(code);
    inFlight.set(code, sending);
    await sending;
  };
};
