/**
 * Keeps answers read from sealed releases, in this process. The database refuses any edit of a
 * published release, so an entry never goes stale and has no lifetime; the least recently used go
 * first when the budget is full.
 *
 * Only sealed facts belong here. What can change under the same release stays a live read before
 * the memo is asked: the release pointers, `privacy_class` and the Romanian translation.
 */
export interface Memo {
  /** The kept value, or the computed one. A failed computation is not kept. */
  through<T>(key: string, compute: () => Promise<T>): Promise<T>;
}

interface Entry {
  readonly value: unknown;
  readonly size: number;
}

/** `maxSize` is in characters of JSON; the objects take a few times that in memory. */
export const makeMemo = (maxSize: number): Memo => {
  const entries = new Map<string, Entry>();
  let held = 0;

  const drop = (key: string): void => {
    held -= entries.get(key)?.size ?? 0;
    entries.delete(key);
  };

  const keep = (key: string, value: unknown): void => {
    const size = key.length + JSON.stringify(value).length;
    if (size > maxSize / 4) return; // one answer must not push out most of the others
    drop(key);
    for (const oldest of entries.keys()) {
      if (held + size <= maxSize) break;
      drop(oldest);
    }
    entries.set(key, { value, size });
    held += size;
  };

  return {
    async through<T>(key: string, compute: () => Promise<T>): Promise<T> {
      const entry = entries.get(key);
      if (entry !== undefined) {
        entries.delete(key);
        entries.set(key, entry); // now the most recently used
        return entry.value as T;
      }
      const value = await compute();
      keep(key, value);
      return value;
    },
  };
};
