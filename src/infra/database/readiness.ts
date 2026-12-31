import { Kysely, PostgresDialect, sql, type KyselyConfig, type PostgresPool } from 'kysely';

import type pg from 'pg';

/**
 * How long a statement that succeeded shows that its pool works. While visitors use every
 * connection, a question of the check's own only stands in their line; what they get answered says
 * more. Measured on 31 December 2026; measure again when a pool's size or a statement's limit changes.
 */
export const RECENT_READ_MS = 5_000;

/**
 * The check's own question. A connection that went dead never answers: this long after it got its
 * connection the driver gives the question up and the pool drops the connection, so that a later
 * check can ask anew.
 */
const QUESTION = { text: 'select 1', query_timeout: 10_000 };

interface Tracked {
  /** When a statement last succeeded, by a clock that never jumps. */
  lastRead: number;
  readonly ask: () => Promise<unknown>;
}

const databases = new WeakMap<object, Tracked>();

/** Closes its pool also when nothing but the check has used it: Kysely then has not opened it. */
class TrackedDatabase<Database> extends Kysely<Database> {
  private closing: Promise<void> | undefined;

  constructor(
    private readonly pool: pg.Pool,
    config: KyselyConfig
  ) {
    super(config);
  }

  override destroy(): Promise<void> {
    this.closing ??= this.close();
    return this.closing;
  }

  private async close(): Promise<void> {
    await super.destroy();
    if (!this.pool.ending) await this.pool.end();
  }
}

/** Opens a database on `pool` that notes when its statements succeed. `reads` may wrap the pool. */
export const openTrackedDatabase = <Database>(
  pool: pg.Pool,
  reads: PostgresPool = pool
): Kysely<Database> => {
  const tracked: Tracked = {
    lastRead: Number.NEGATIVE_INFINITY,
    ask: () => pool.query(QUESTION),
  };
  const db = new TrackedDatabase<Database>(pool, {
    dialect: new PostgresDialect({ pool: reads }),
    log: (event) => {
      if (event.level === 'query') tracked.lastRead = performance.now();
    },
  });
  databases.set(db, tracked);
  return db;
};

export interface PoolCheck {
  readonly ok: boolean;
  /** `recent`: a statement succeeded in the last seconds; the others: what the check's question got. */
  readonly reason: 'recent' | 'answered' | 'error' | 'timeout';
  readonly ms: number;
  /** The age of the last statement that succeeded; null when there was none. */
  readonly lastReadMs: number | null;
}

/**
 * The check of one pool: it works when a statement through it succeeded in the last seconds, else
 * it is asked. A question that nobody waits for any more stays in the pool's line; the next check
 * waits for that one and adds none. Of a database not opened here only the questions are known.
 */
export const makePoolCheck = <Database>(
  db: Kysely<Database>,
  limitMs: number
): (() => Promise<PoolCheck>) => {
  const tracked = databases.get(db) ?? {
    lastRead: Number.NEGATIVE_INFINITY,
    ask: () => sql`select 1`.execute(db),
  };
  let asking: Promise<'answered' | 'error'> | undefined;
  const ask = async (): Promise<'answered' | 'error'> => {
    try {
      await tracked.ask();
      tracked.lastRead = performance.now();
      return 'answered';
    } catch {
      return 'error';
    }
  };

  return async () => {
    const start = performance.now();
    const age = () => performance.now() - tracked.lastRead;
    const result = (ok: boolean, reason: PoolCheck['reason']): PoolCheck => ({
      ok,
      reason,
      ms: Math.round(performance.now() - start),
      lastReadMs: Number.isFinite(age()) ? Math.round(age()) : null,
    });

    if (age() < RECENT_READ_MS) return result(true, 'recent');
    let timer: NodeJS.Timeout | undefined;
    const limit = new Promise<'timeout'>((resolve) => {
      timer = setTimeout(() => {
        resolve('timeout');
      }, limitMs);
    });
    asking ??= ask().finally(() => {
      asking = undefined;
    });
    const outcome = await Promise.race([asking, limit]);
    clearTimeout(timer);
    if (outcome === 'answered') return result(true, outcome);
    return age() < RECENT_READ_MS ? result(true, 'recent') : result(false, outcome);
  };
};
