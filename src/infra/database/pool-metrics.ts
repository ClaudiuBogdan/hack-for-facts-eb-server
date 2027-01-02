import { createHistogram, performance, type RecordableHistogram } from 'node:perf_hooks';

import pg from 'pg';

type PoolName = 'general' | 'procurement' | 'disclosure' | 'user' | 'eurostat_queue';
type Counts = Pick<pg.Pool, 'totalCount' | 'idleCount' | 'waitingCount'>;
type OnConnect = Parameters<pg.Pool['connect']>[0];

const INTERVAL_MS = 15_000;
const MAX_WAIT_US = 1_200_000_000;

const record = (histogram: RecordableHistogram, elapsedMs: number): void => {
  histogram.record(Math.min(MAX_WAIT_US, Math.max(1, Math.round(elapsedMs * 1000))));
};

/** Two fixed-memory histograms per pool: how long callers waited, how long connections were held. No SQL, request attributes or error text leave the process. */
export class PoolWindow {
  private readonly wait = createHistogram({ highest: MAX_WAIT_US, figures: 2 });
  private readonly hold = createHistogram({ highest: MAX_WAIT_US, figures: 2 });
  private busyPeak = 0;
  private waitingPeak = 0;
  private contended = 0;
  private failed = 0;
  private timedOut = 0;
  private refused = 0;

  constructor(
    private readonly name: PoolName,
    private readonly limit: number
  ) {}

  start(pool: Counts): void {
    this.observe(pool);
    // pg-pool also queues an idle checkout until the next tick. Count demand beyond
    // idle clients separately from this scheduling detail.
    if (pool.totalCount >= this.limit && pool.waitingCount >= pool.idleCount) {
      this.contended++;
      this.waitingPeak = Math.max(this.waitingPeak, pool.waitingCount + 1 - pool.idleCount);
    }
  }

  private observe(pool: Counts): void {
    this.busyPeak = Math.max(this.busyPeak, pool.totalCount - pool.idleCount);
    this.waitingPeak = Math.max(this.waitingPeak, pool.waitingCount - pool.idleCount);
  }

  finish(pool: Counts, elapsedMs: number, error?: unknown): void {
    this.observe(pool);
    if (error != null) {
      this.failed++;
      if (error instanceof Error) {
        const code = 'code' in error ? error.code : undefined;
        if (code === '53300') this.refused++;
        if (code === 'ETIMEDOUT' || /timeout|timed out/iu.test(error.message)) this.timedOut++;
      }
      return;
    }
    record(this.wait, elapsedMs);
  }

  /** A connection came back after this time: the trips of its caller, and all that lay between. */
  held(elapsedMs: number): void {
    record(this.hold, elapsedMs);
  }

  take(pool: Counts) {
    this.observe(pool);
    const us = (percentile: number, of = this.wait) =>
      of.count === 0 ? 0 : Math.min(MAX_WAIT_US, of.percentile(percentile));
    const metrics = {
      name: this.name,
      limit: this.limit,
      total: pool.totalCount,
      idle: pool.idleCount,
      busy: pool.totalCount - pool.idleCount,
      busy_peak: this.busyPeak,
      waiting: pool.waitingCount,
      waiting_peak: Math.max(this.waitingPeak, pool.waitingCount),
      acquired: this.wait.count,
      contended: this.contended,
      failed: this.failed,
      timeouts: this.timedOut,
      refused: this.refused,
      p95_us: us(95),
      p99_us: us(99),
      max_us: us(100),
      held_p95_us: us(95, this.hold),
      held_p99_us: us(99, this.hold),
    };
    this.wait.reset();
    this.hold.reset();
    this.busyPeak = 0;
    this.waitingPeak = 0;
    this.contended = 0;
    this.failed = 0;
    this.timedOut = 0;
    this.refused = 0;
    return metrics;
  }
}

export type PoolMetrics = ReturnType<PoolWindow['take']>;

function emit(metrics: PoolMetrics): void {
  if (!process.stdout.writable || process.stdout.writableNeedDrain) return;
  process.stdout.write(JSON.stringify({ event: 'transparenta.db.pool', pool: metrics }) + '\n');
}

/** Cover both Kysely's Promise checkout and the callback path used by pg.Pool.query. */
export class MeasuredPool extends pg.Pool {
  private readonly window: PoolWindow;
  private readonly timer: NodeJS.Timeout;

  constructor(
    name: PoolName,
    options: pg.PoolConfig,
    report: (metrics: PoolMetrics) => void = emit
  ) {
    super(options);
    this.window = new PoolWindow(name, this.options.max);
    const since = new WeakMap<pg.PoolClient, number>();
    this.on('acquire', (client) => {
      since.set(client, performance.now());
    });
    this.on('release', (_error, client) => {
      const start = since.get(client);
      if (start === undefined) return;
      since.delete(client);
      this.window.held(performance.now() - start);
    });
    this.timer = setInterval(() => {
      try {
        report(this.takeMetrics());
      } catch {
        // Observability must not affect database availability.
      }
    }, INTERVAL_MS);
    this.timer.unref();
  }

  /** Consume the counters for this interval. Gauges are snapshots of the pool. */
  takeMetrics(): PoolMetrics {
    return this.window.take(this);
  }

  override connect(): Promise<pg.PoolClient>;
  override connect(callback: OnConnect): void;
  override connect(callback?: OnConnect): Promise<pg.PoolClient> | void {
    const started = performance.now();
    this.window.start(this);
    const measure = (error?: unknown) => {
      this.window.finish(this, performance.now() - started, error);
    };
    if (callback !== undefined) {
      super.connect((error, client, release) => {
        measure(error);
        callback(error, client, release);
      });
      return;
    }
    return super.connect().then(
      (client) => {
        measure();
        return client;
      },
      (error: unknown) => {
        measure(error);
        throw error;
      }
    );
  }

  override end(): Promise<void>;
  override end(callback: () => void): void;
  override end(callback?: () => void): Promise<void> | void {
    clearInterval(this.timer);
    if (callback === undefined) return super.end();
    super.end(callback);
  }
}

export const makeDatabasePool = (name: PoolName, options: pg.PoolConfig): pg.Pool =>
  process.env['TRANSPARENTA_DB_POOL_METRICS'] === '1'
    ? new MeasuredPool(name, options)
    : new pg.Pool(options);
