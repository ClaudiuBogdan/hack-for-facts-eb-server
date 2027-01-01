/**
 * Every test database is stopped only once nobody is connected to it.
 *
 * A pool says that it has ended before its connections are closed (`pg-pool`, `end`). A database
 * stopped in that moment sends its farewell (57P01) to a connection nobody listens to any more: an
 * uncaught error, and a red run of green tests, more often on a busy machine. So `stop` first asks
 * the database who is still there. Loaded by the shared setup, it holds for every suite, however
 * the suite ends its own connections.
 */
import { setTimeout as sleep } from 'node:timers/promises';

import { StartedPostgreSqlContainer } from '@testcontainers/postgresql';

/** A connection that is never closed does not keep a suite from ending. */
const LONGEST_WAIT_MS = 3_000;
const OTHERS = `select count(*) from pg_stat_activity
  where backend_type = 'client backend' and pid <> pg_backend_pid()`;

const untilNobodyIsConnected = async (container: StartedPostgreSqlContainer): Promise<void> => {
  const ask = [
    'psql',
    '-U',
    container.getUsername(),
    '-d',
    container.getDatabase(),
    '-Atc',
    OTHERS,
  ];
  const end = performance.now() + LONGEST_WAIT_MS;
  for (;;) {
    const answer = await container.exec(ask);
    // A database that no longer answers has nobody to say farewell to.
    if (answer.exitCode !== 0 || answer.output.trim() === '0') return;
    if (performance.now() >= end) {
      console.warn(`a test database is stopped with ${answer.output.trim()} open connection(s)`);
      return;
    }
    await sleep(50);
  }
};

const { stop } = StartedPostgreSqlContainer.prototype;

StartedPostgreSqlContainer.prototype.stop = async function (options) {
  await untilNobodyIsConnected(this).catch(() => undefined);
  return stop.call(this, options);
};
