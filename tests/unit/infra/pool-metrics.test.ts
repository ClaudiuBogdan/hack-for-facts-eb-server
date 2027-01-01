import { performance } from 'node:perf_hooks';

import { describe, expect, it, vi } from 'vitest';

import { MeasuredPool, PoolWindow, type PoolMetrics } from '@/infra/database/pool-metrics.js';

import type pg from 'pg';

const idle = { totalCount: 3, idleCount: 3, waitingCount: 0 };
const full = { totalCount: 3, idleCount: 0, waitingCount: 0 };

describe('PostgreSQL checkout telemetry', () => {
  it('distinguishes idle dispatch from contention and remembers short bursts', () => {
    const metrics = new PoolWindow('general', 3);
    metrics.start({ ...idle, waitingCount: 1 });
    metrics.finish({ ...idle, idleCount: 2 }, 1);
    metrics.start(full);
    metrics.start({ ...full, waitingCount: 1 });
    metrics.finish(full, 20);
    metrics.finish(full, 25);
    const first = metrics.take(idle);
    expect(first).toMatchObject({
      name: 'general',
      limit: 3,
      total: 3,
      idle: 3,
      busy: 0,
      busy_peak: 3,
      waiting: 0,
      waiting_peak: 2,
      acquired: 3,
      contended: 2,
      failed: 0,
    });
    expect(first.p95_us).toBeGreaterThanOrEqual(25_000);
    expect(first.max_us).toBeLessThan(25_200);
    expect(metrics.take(idle)).toMatchObject({
      acquired: 0,
      contended: 0,
      waiting_peak: 0,
      busy_peak: 0,
      p95_us: 0,
      p99_us: 0,
      max_us: 0,
    });
  });

  it('separates checkout failures from successful latency without sending error data', () => {
    const metrics = new PoolWindow('user', 3);
    metrics.finish(full, 5000, new Error('timeout exceeded when trying to connect'));
    metrics.finish(full, 3, Object.assign(new Error('private: fixture'), { code: '53300' }));
    metrics.finish(full, 4, new Error('private: something else'));
    const snapshot = metrics.take(idle);
    expect(snapshot).toMatchObject({ failed: 3, timeouts: 1, refused: 1, acquired: 0, max_us: 0 });
    expect(JSON.stringify(snapshot)).not.toContain('private');
    expect(metrics.take(idle)).toMatchObject({ failed: 0, timeouts: 0, refused: 0 });
  });

  it('tells how long a connection was held from how long a caller waited for it', () => {
    const metrics = new PoolWindow('procurement', 3);
    for (let i = 0; i < 96; i += 1) metrics.held(10);
    for (let i = 0; i < 4; i += 1) metrics.held(400);
    const first = metrics.take(idle);
    // The callers did not wait: only the connections were in use.
    expect(first).toMatchObject({ acquired: 0, p99_us: 0 });
    expect(first.held_p95_us).toBeGreaterThanOrEqual(10_000);
    expect(first.held_p95_us).toBeLessThan(10_200);
    expect(first.held_p99_us).toBeGreaterThanOrEqual(400_000);
    expect(first.held_p99_us).toBeLessThan(405_000);
    expect(metrics.take(idle)).toMatchObject({ held_p95_us: 0, held_p99_us: 0 });
  });

  it('measures every connection from its checkout to its release, whatever happened in between', () => {
    const lines: PoolMetrics[] = [];
    const pool = new MeasuredPool('procurement', { max: 5 }, (line) => lines.push(line));
    const [one, two] = [{}, {}] as [pg.PoolClient, pg.PoolClient];
    let clock = 1_000;
    const now = vi.spyOn(performance, 'now').mockImplementation(() => clock);
    try {
      pool.emit('acquire', one);
      clock += 40;
      pool.emit('acquire', two);
      clock += 60;
      pool.emit('release', new Error('the read failed'), one);
      // A connection that is still held is told when it comes back.
      const first = pool.takeMetrics();
      expect(first.held_p99_us).toBeGreaterThanOrEqual(100_000);
      expect(first.held_p99_us).toBeLessThan(101_000);
      clock += 140;
      pool.emit('release', undefined, two);
      const second = pool.takeMetrics();
      expect(second.held_p95_us).toBeGreaterThanOrEqual(200_000);
      expect(second.held_p95_us).toBeLessThan(202_000);
      // Released once more without a checkout: no measure.
      clock += 50;
      pool.emit('release', undefined, two);
      expect(pool.takeMetrics()).toMatchObject({ held_p95_us: 0, held_p99_us: 0 });
    } finally {
      now.mockRestore();
      void pool.end();
    }
  });

  it('preserves both pg error paths after shutdown', async () => {
    const pool = new MeasuredPool('procurement', { max: 5 });
    await pool.end();
    await expect(pool.connect()).rejects.toThrow('after calling end');
    await expect(pool.query('select 1')).rejects.toThrow('after calling end');
    expect(pool.takeMetrics()).toMatchObject({ failed: 2, acquired: 0 });
  });
});
