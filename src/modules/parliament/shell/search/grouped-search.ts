import { err, ok, type Result } from 'neverthrow';

import { searchUnavailable, type ParliamentSearchUnavailableError } from '../../core/types.js';

const WAIT_MS = 1000;
let busy = false;
const waiting = new Set<() => boolean>();

const acquire = async (): Promise<boolean> => {
  if (!busy) {
    busy = true;
    return true;
  }
  const until = Date.now() + WAIT_MS;
  return new Promise((resolve) => {
    const take = (): boolean => {
      clearTimeout(timer);
      waiting.delete(take);
      const ready = Date.now() < until;
      resolve(ready);
      return ready;
    };
    const timer = setTimeout(() => {
      waiting.delete(take);
      resolve(false);
    }, WAIT_MS);
    waiting.add(take);
  });
};

/** One grouped request per process. Hand the turn directly to the oldest remaining waiter. */
export const groupedSearch = async <T>(
  run: () => Promise<T>
): Promise<Result<T, ParliamentSearchUnavailableError>> => {
  if (!(await acquire())) return err(searchUnavailable('too many searches'));
  try {
    return ok(await run());
  } catch {
    return err(searchUnavailable('engine failed'));
  } finally {
    busy = false;
    for (const take of waiting) {
      if (take()) {
        busy = true;
        break;
      }
    }
  }
};
