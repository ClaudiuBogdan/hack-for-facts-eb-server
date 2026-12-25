import { createHash } from 'node:crypto';

import { sql } from 'kysely';

import { makeHiddenNames, type HiddenName } from '@/common/privacy/hidden-names.js';

import type { ProdDb } from '../db/pool.js';

interface Row extends HiddenName {
  readonly id: string;
  readonly liftedOn: string | null;
}

export type LoadHiddenNames = () => Promise<readonly Row[]>;

export const readHiddenNames =
  (db: ProdDb['db']): LoadHiddenNames =>
  async () =>
    (
      await sql<Row>`
    select removal_id::text as id, request_no as "requestNo", name, context,
           lifted_on::text as "liftedOn"
    from core.text_removals order by removal_id
  `.execute(db)
    ).rows;

function snapshot(rows: readonly Row[]) {
  const versions = rows.map(({ id, liftedOn }) => [id, liftedOn]);
  const version = createHash('sha256').update(JSON.stringify(versions)).digest('hex').slice(0, 16);
  return { version, ...makeHiddenNames(rows.filter((row) => row.liftedOn === null)) };
}

export async function makeHiddenNamesReader(load: LoadHiddenNames, onError: () => void) {
  const read = async () => snapshot(await load());
  let current = await read().catch(() => {
    onError();
    throw new Error('The list of hidden names is unavailable');
  });
  let flight: Promise<void> | undefined;
  let closed = false;
  const refresh = (): Promise<void> => {
    if (closed) return Promise.resolve();
    flight ??= read()
      .then((next) => {
        if (!closed) current = next;
        return undefined;
      })
      .catch(() => {
        // Neither a driver error nor a matcher error is safe to log.
        onError();
      })
      .finally(() => {
        flight = undefined;
      });
    return flight;
  };
  const timer = setInterval(() => {
    void refresh();
  }, 60_000);
  timer.unref();
  return {
    read: () => current,
    refresh,
    close: () => {
      closed = true;
      clearInterval(timer);
    },
  };
}
