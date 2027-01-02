/**
 * Tells the raw worker, which alone may reach Eurostat, that a reader asked for a dataset this
 * server holds stale or not at all. The signal carries only the public dataset code, writes no
 * serving row, and may be lost. A read never depends on it.
 *
 * It goes one way, chosen at startup: to the queue of the raw database when that login is
 * configured, else as a NOTIFY on the serving database. A failure never switches to the other way.
 *
 * Call it for public datasets only, and after the read's own transaction has ended.
 */
import { sql, type Kysely } from 'kysely';

import type { Logger, ProdDatabase } from '@/modules/shared/index.js';
import type pg from 'pg';

/** The canonical (upper case) code, as `Code` in `requests.ts` accepts it. */
const CODE = /^[A-Z0-9_$-]{1,64}$/u;

/** One signal per code in this time, also when the signal failed. */
const REPEAT_MS = 15_000;
// Bound the number of distinct extraction hints retained during one cooldown.
// Caller quotas are already applied at the transport, before this worker signal.
const MAX_RECENT_CODES = 5;
/** Connections that signals may hold or wait for. Past it a signal is dropped. */
const MAX_IN_FLIGHT = 2;
const NOTIFY_TIMEOUT_MS = 250;
/** The caller's longest wait. It also covers the wait for a connection. */
const DEADLINE_MS = 500;

/** Resolves when the signal was sent, dropped, failed or ran out of time. It never rejects. */
export type DemandSignal = (code: string) => Promise<void>;

/** One way to the worker. False means the worker's side did not accept the code. */
export interface DemandChannel {
  readonly name: 'notify' | 'queue';
  send(code: string): Promise<boolean>;
}

export type DemandQueue = Pick<pg.Pool, 'query'>;

export const notifyChannel = (db: Kysely<ProdDatabase>): DemandChannel => ({
  name: 'notify',
  send: async (code) => {
    await db.transaction().execute(async (trx) => {
      await sql`set local statement_timeout = ${sql.lit(NOTIFY_TIMEOUT_MS)}`.execute(trx);
      await sql`select pg_notify('eurostat_demand', ${code}::text)`.execute(trx);
    });
    return true;
  },
});

/** The pool has its own deadlines. This function is all its login may use. */
export const queueChannel = (queue: DemandQueue): DemandChannel => ({
  name: 'queue',
  send: async (code) => {
    const { rows } = await queue.query<{ accepted: unknown }>(
      'select eurostat_raw.enqueue_demand($1::text) as accepted',
      [code]
    );
    const accepted = rows[0]?.accepted;
    if (typeof accepted !== 'boolean')
      throw Object.assign(new Error('enqueue_demand did not return a boolean'), {
        code: 'INVALID_RESULT',
      });
    return accepted;
  },
});

/** A SQLSTATE, a system error code or a fixed word. Driver text can name hosts and logins. */
const reasonOf = (error: unknown): string => {
  if (!(error instanceof Error)) return 'UNKNOWN';
  const code = 'code' in error ? error.code : undefined;
  if (typeof code === 'string' && /^[A-Z0-9_]{1,40}$/u.test(code)) return code;
  return /timeout|timed out/iu.test(error.message) ? 'TIMEOUT' : 'UNKNOWN';
};

export const makeDemandSignal = (
  channel: DemandChannel,
  logger?: Pick<Logger, 'info' | 'warn'>
): DemandSignal => {
  /** When each code was last tried, by a clock that never jumps. */
  const tried = new Map<string, number>();
  const inFlight = new Map<string, Promise<void>>();

  /** Logs are bounded as the signals are: one per code and cooldown. */
  const deliver = async (code: string): Promise<void> => {
    const about = { event: 'eurostat_demand', channel: channel.name, dataset: code };
    try {
      if (!(await channel.send(code)))
        logger?.info({ ...about, outcome: 'not_accepted' }, '[eurostat] demand not accepted');
    } catch (error) {
      logger?.warn(
        { ...about, outcome: 'failed', reason: reasonOf(error) },
        '[eurostat] demand signal failed'
      );
    }
  };

  const send = async (code: string): Promise<void> => {
    // The place is given back when the database is done, not when the caller stops waiting.
    const settle = (): void => {
      inFlight.delete(code);
    };
    const sent = deliver(code).then(settle, settle);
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
