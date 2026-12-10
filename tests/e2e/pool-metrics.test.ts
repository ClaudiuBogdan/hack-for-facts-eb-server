import { expect, it } from 'vitest';

import { MeasuredPool } from '@/infra/database/pool-metrics.js';

import { startDisposablePostgres } from './disposable-postgres.js';

it('measures a real checkout queue, timeout, reuse and callback release', async ({ skip }) => {
  const database = await startDisposablePostgres('pool_metrics');
  if (database === undefined) {
    if (process.env['TEST_E2E_REQUIRED'] === '1') throw new Error('Disposable PostgreSQL required');
    return skip();
  }
  const pool = new MeasuredPool('procurement', {
    connectionString: database.getConnectionUri(),
    max: 1,
    connectionTimeoutMillis: 750,
  });
  try {
    const held = await pool.connect();
    try {
      const queued = pool.query('select 1');
      expect(pool.waitingCount).toBe(1);
      await expect(queued).rejects.toThrow('timeout');
    } finally {
      held.release();
    }
    const result = await pool.query<{ answer: number }>('select 42 as answer');
    expect(result.rows).toEqual([{ answer: 42 }]);
    await new Promise<void>((resolve, reject) => {
      pool.connect((err, client, release) => {
        if (err !== undefined && err !== null) {
          reject(err);
          return;
        }
        if (client === undefined) {
          reject(new Error('Missing client'));
          return;
        }
        release();
        resolve();
      });
    });
    expect(pool.takeMetrics()).toMatchObject({
      name: 'procurement',
      acquired: 3,
      contended: 1,
      failed: 1,
      timeouts: 1,
      busy: 0,
      total: 1,
      idle: 1,
      waiting: 0,
      waiting_peak: 1,
    });
  } finally {
    await pool.end();
    await database.stop();
  }
});
