/** The floor of the contract awards is read in its own read-only transaction, opened in one message. */
import { expect, it } from 'vitest';

import { makeClickhouseMoneyRepo } from '@/modules/procurement/shell/repo/clickhouse-money-repo.js';

import { makeCapturingDb, type CapturedQuery } from '../../fixtures/capturing-db.js';

import type { ClickhouseReader } from '@/modules/procurement/shell/repo/clickhouse-reader.js';

it('opens a read-only transaction and sets only the statement timeout before it reads', async () => {
  const captured: CapturedQuery[] = [];
  const modes: unknown[] = [];
  const db = makeCapturingDb(captured, {
    onBeginTransaction: ({ accessMode }) => modes.push(accessMode),
  });
  const repo = makeClickhouseMoneyRepo({ db, reader: {} as ClickhouseReader });
  expect((await repo.caFloor('1'))._unsafeUnwrap()).toBeNull();
  expect(modes).toEqual(['read only']);
  expect(captured.filter(({ sql }) => sql.startsWith('set '))).toHaveLength(1);
  expect(captured[0]?.sql).toMatch(/^set local statement_timeout = \d+$/u);
});
