import { PostgreSqlContainer, type StartedPostgreSqlContainer } from '@testcontainers/postgresql';
import pg from 'pg';
import { afterEach, describe, expect, it } from 'vitest';

import { dockerCliUp } from './disposable-postgres.js';

let container: StartedPostgreSqlContainer | undefined;

/** A connection that tells what the server says to it at any time. */
const connected = async () => {
  const told: string[] = [];
  const client = new pg.Client({ connectionString: container?.getConnectionUri() ?? '' });
  client.on('error', (error) => told.push(error.message));
  await client.connect();
  return { client, told };
};

describe.runIf(dockerCliUp() || process.env['TEST_E2E_REQUIRED'] === '1')(
  'stopping a test database',
  () => {
    afterEach(async () => {
      await container?.stop().catch(() => undefined);
      container = undefined;
    });

    it('waits for a connection that is still being closed', async () => {
      container = await new PostgreSqlContainer('postgres:16-alpine').start();
      const { client, told } = await connected();
      // As a pool does: it says that it has ended, its connection closes a moment later.
      const closed = new Promise((resolve) => setTimeout(resolve, 700)).then(() => client.end());
      await container.stop();
      container = undefined;
      await closed.catch(() => undefined);
      expect(told).toEqual([]);
    });

    it('stops all the same when a connection is never closed', async () => {
      container = await new PostgreSqlContainer('postgres:16-alpine').start();
      const { client, told } = await connected();
      const started = performance.now();
      await container.stop();
      container = undefined;
      expect(performance.now() - started).toBeLessThan(20_000);
      await expect.poll(() => told.length).toBeGreaterThan(0);
      await client.end().catch(() => undefined);
    });
  }
);
