import { ok } from 'neverthrow';
import { describe, expect, it } from 'vitest';

import { makeInsNativeModule } from '@/modules/ins-native/index.js';
import { makeInsReadSession } from '@/modules/ins-native/shell/repo/read-session.js';
import { makeConcurrencyGate } from '@/modules/shared/index.js';

import { makeCapturingDb } from '../../fixtures/capturing-db.js';

type Resolve = (parent: unknown, args: unknown, context: unknown) => Promise<unknown>;
const PLACE = { territorialSirutaCode: '54975' } as never;

const settle = () => new Promise((resolve) => setImmediate(resolve));
/** How a promise stands now: its value, or `waiting`. */
const now = async <T>(promise: Promise<T>): Promise<T | 'waiting'> => {
  for (let turn = 0; turn < 5; turn += 1) await settle();
  return Promise.race([promise, Promise.resolve('waiting' as const)]);
};

const build = (options = { maxConcurrent: 1, maxQueued: 10, queueWaitMs: 60_000 }) => {
  let transactions = 0;
  const db = makeCapturingDb([], {
    onBeginTransaction: () => {
      transactions += 1;
    },
  });
  const places = makeConcurrencyGate(options);
  return {
    places,
    session: () => makeInsReadSession(db, places),
    /** Every session is one transaction, on its own connection: how many are open or were. */
    opened: () => transactions,
  };
};

describe('the places of INS operations', () => {
  it('an operation waits for a place without a connection and starts when one is given back', async () => {
    const { session, opened, places } = build();
    const [first, second] = [session(), session()];
    expect((await first.getRepo()).isOk()).toBe(true);
    const waiting = second.getRepo();
    expect(await now(waiting)).toBe('waiting');
    expect(opened()).toBe(1);
    await first.close();
    expect((await waiting).isOk()).toBe(true);
    expect(opened()).toBe(2);
    await second.close();
    expect(places.stats()).toEqual({ active: 0, queued: 0 });
  });

  it('one operation asks for one place, however many of its fields read', async () => {
    const { session, places } = build();
    const only = session();
    const read = await Promise.all([only.getRepo(), only.getRepo(), only.getRepo()]);
    expect(read.every((repo) => repo.isOk())).toBe(true);
    expect(places.stats()).toEqual({ active: 1, queued: 0 });
    await only.close();
    expect(places.stats().active).toBe(0);
  });

  it('a caller who leaves while waiting is let go at once, and its place goes to the next', async () => {
    const { session, opened, places } = build();
    const [first, left, third] = [session(), session(), session()];
    await first.getRepo();
    const leaving = left.getRepo();
    const waiting = third.getRepo();
    expect(await now(left.close())).not.toBe('waiting');
    expect((await leaving).isErr()).toBe(true);
    await first.close();
    expect((await waiting).isOk()).toBe(true);
    // The first and the third: the one that left never opened a session.
    expect(opened()).toBe(2);
    await third.close();
    expect(places.stats()).toEqual({ active: 0, queued: 0 });
  });

  it('refuses for a retry when no place comes free in time, or too many wait', async () => {
    const { session, opened, places } = build({ maxConcurrent: 1, maxQueued: 1, queueWaitMs: 200 });
    const first = session();
    await first.getRepo();
    const waiting = session().getRepo();
    const refusal = { type: 'ServiceUnavailable', retryAfterSeconds: 5 };
    // One too many is refused at once, while the one before it still waits.
    expect((await session().getRepo())._unsafeUnwrapErr()).toMatchObject(refusal);
    expect(places.stats()).toEqual({ active: 1, queued: 1 });
    expect((await waiting)._unsafeUnwrapErr()).toMatchObject(refusal);
    expect(opened()).toBe(1);
    await first.close();
  });

  it('gives the place back when the session cannot be opened', async () => {
    const places = makeConcurrencyGate({ maxConcurrent: 1, maxQueued: 1, queueWaitMs: 1_000 });
    const broken = makeCapturingDb([], {
      respond: () => {
        throw new Error('no connection');
      },
    });
    const session = makeInsReadSession(broken, places);
    expect((await session.getRepo()).isErr()).toBe(true);
    await session.close();
    expect(places.stats().active).toBe(0);
  });

  it('the module gives its operations three places, and other sessions none', async () => {
    const module = makeInsNativeModule({ db: makeCapturingDb([]) });
    const operations = Array.from({ length: 4 }, () => module.createOperationSession());
    const read = operations.map((session) => session.getRepo());
    expect((await Promise.all(read.slice(0, 3))).every((repo) => repo.isOk())).toBe(true);
    expect(await now(read[3]!)).toBe('waiting');
    // A map's or the catalogue's own session does not wait behind a question that may hold a place.
    const other = module.createReadSession();
    expect((await other.getRepo()).isOk()).toBe(true);
    await Promise.all([...operations, other].map((session) => session.close()));
  });

  it('GraphQL says when to ask again', async () => {
    const { session } = build({ maxConcurrent: 1, maxQueued: 0, queueWaitMs: 20 });
    const first = session();
    await first.getRepo();
    const { graphqlResolvers } = makeInsNativeModule({
      db: makeCapturingDb([]),
      territoryForCui: async () => ok(PLACE),
    });
    const field = (type: string, name: string) =>
      (graphqlResolvers[type] as Record<string, Resolve>)[name]!;
    for (const asked of [
      field('Query', 'insContexts')(null, {}, { insReadSession: session() }),
      field('Entity', 'ins')({ cui: '123' }, {}, { insReadSession: session() }),
    ])
      await expect(asked).rejects.toMatchObject({
        extensions: { code: 'SERVICE_UNAVAILABLE', retryAfterSeconds: 5 },
      });
    await first.close();
  });
});
