/** A pool is ready when a statement through it succeeded in the last seconds; only else it is asked. */
import { Duplex } from 'node:stream';

import { sql } from 'kysely';
import pg from 'pg';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { makePoolCheck, openTrackedDatabase } from '@/infra/database/readiness.js';

const RECENT_READ_MS = 5000;

const LIMIT_MS = 3000;
const answered = () => Promise.resolve({ command: 'SELECT', rowCount: 0, rows: [] });
const forever = () => new Promise<never>(() => undefined);

/** A pool whose visitors' reads and whose own question are answered as the test says. */
const database = (answer: { read?: () => Promise<unknown>; question?: () => Promise<unknown> }) => {
  const question = vi.fn(answer.question ?? answered);
  const pool = {
    options: {},
    connect: () =>
      Promise.resolve({ query: () => (answer.read ?? answered)(), release: () => undefined }),
    query: question,
  };
  const db = openTrackedDatabase<unknown>(pool as unknown as pg.Pool);
  return { question, check: makePoolCheck(db, LIMIT_MS), read: () => sql`select 1`.execute(db) };
};

describe('the check of one pool', () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] });
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it('passes at once after a read that succeeded, without asking', async () => {
    const pool = database({ question: forever });
    await pool.read();
    await vi.advanceTimersByTimeAsync(RECENT_READ_MS - 1);
    expect(await pool.check()).toEqual({
      ok: true,
      reason: 'recent',
      ms: 0,
      lastReadMs: RECENT_READ_MS - 1,
    });
    expect(pool.question).not.toHaveBeenCalled();
  });

  it('asks once the last read is too old, or when there was none', async () => {
    const pool = database({});
    expect(await pool.check()).toMatchObject({ ok: true, reason: 'answered', lastReadMs: 0 });
    await vi.advanceTimersByTimeAsync(RECENT_READ_MS);
    expect(await pool.check()).toMatchObject({ ok: true, reason: 'answered', lastReadMs: 0 });
    expect(pool.question).toHaveBeenCalledTimes(2);
  });

  it('fails when nothing answers in time, and says how old the last read is', async () => {
    const pool = database({ question: forever });
    await pool.read();
    await vi.advanceTimersByTimeAsync(RECENT_READ_MS + 1000);
    const result = pool.check();
    await vi.advanceTimersByTimeAsync(LIMIT_MS);
    expect(await result).toEqual({
      ok: false,
      reason: 'timeout',
      ms: LIMIT_MS,
      lastReadMs: RECENT_READ_MS + 1000 + LIMIT_MS,
    });
  });

  it('takes no failed read as a sign that the pool works', async () => {
    const refused = () => Promise.reject(new Error('password=secret host=db.internal'));
    const pool = database({ read: refused, question: refused });
    await expect(pool.read()).rejects.toThrow();
    expect(await pool.check()).toEqual({ ok: false, reason: 'error', ms: 0, lastReadMs: null });
  });

  it('passes when a read succeeds while it waits for its own answer', async () => {
    const pool = database({ question: forever });
    const result = pool.check();
    await vi.advanceTimersByTimeAsync(LIMIT_MS - 1000);
    await pool.read();
    await vi.advanceTimersByTimeAsync(1000);
    expect(await result).toMatchObject({ ok: true, reason: 'recent', lastReadMs: 1000 });
  });

  it('leaves one question waiting, however many checks give up, and takes its late answer', async () => {
    let answer: (rows: unknown) => void = () => undefined;
    const pool = database({
      question: () =>
        new Promise((resolve) => {
          answer = resolve;
        }),
    });
    for (let i = 0; i < 3; i += 1) {
      const both = Promise.all([pool.check(), pool.check()]);
      await vi.advanceTimersByTimeAsync(LIMIT_MS);
      expect((await both).map((result) => result.reason)).toEqual(['timeout', 'timeout']);
    }
    expect(pool.question).toHaveBeenCalledTimes(1);
    answer([]);
    await vi.advanceTimersByTimeAsync(0);
    expect(await pool.check()).toMatchObject({ ok: true, reason: 'recent' });
  });

  it('gives its question an end of its own, and asks anew after it', async () => {
    let fail: (error: Error) => void = () => undefined;
    const pool = database({
      question: () =>
        new Promise((_resolve, reject) => {
          fail = reject;
        }),
    });
    const stuck = pool.check();
    await vi.advanceTimersByTimeAsync(LIMIT_MS);
    expect(await stuck).toMatchObject({ ok: false, reason: 'timeout' });
    // A connection that went dead answers nothing: the driver gives it up after this time.
    expect(pool.question).toHaveBeenCalledWith({ text: 'select 1', query_timeout: 10_000 });
    fail(new Error('Query read timeout'));
    await vi.advanceTimersByTimeAsync(0);
    pool.question.mockImplementation(answered);
    expect(await pool.check()).toMatchObject({ ok: true, reason: 'answered' });
  });

  it('knows each pool by its own reads', async () => {
    const working = database({});
    const stuck = database({ question: forever });
    await working.read();
    const result = stuck.check();
    await vi.advanceTimersByTimeAsync(LIMIT_MS);
    expect(await working.check()).toMatchObject({ ok: true });
    expect(await result).toMatchObject({ ok: false, reason: 'timeout', lastReadMs: null });
  });

  it('leaves no timer behind', async () => {
    const pool = database({});
    await pool.check();
    expect(vi.getTimerCount()).toBe(0);
  });
});

/** A server that lets a client in and answers its questions only while `alive`. */
class Server extends Duplex {
  static alive = false;
  static opened: Server[] = [];
  private greeted = false;
  constructor() {
    super();
    Server.opened.push(this);
  }
  connect() {
    process.nextTick(() => this.emit('connect'));
    return this;
  }
  setNoDelay() {
    return this;
  }
  ref() {
    return this;
  }
  unref() {
    return this;
  }
  override _read() {
    // What the server says is pushed as it comes.
  }
  override _write(chunk: Buffer, _encoding: string, done: () => void) {
    const message = (type: string, body: Buffer) => {
      const length = Buffer.alloc(4);
      length.writeInt32BE(body.length + 4);
      return Buffer.concat([Buffer.from(type), length, body]);
    };
    const ready = message('Z', Buffer.from('I'));
    const say = (answer: Buffer) => {
      process.nextTick(() => this.push(answer));
    };
    if (!this.greeted) say(Buffer.concat([message('R', Buffer.alloc(4)), ready]));
    else if (Server.alive && chunk.toString('latin1', 0, 1) === 'Q')
      say(Buffer.concat([message('C', Buffer.from('SELECT 1\0')), ready]));
    this.greeted = true;
    done();
  }
}

describe('the check over the real driver', () => {
  const openPool = () =>
    new pg.Pool({
      max: 1,
      ssl: false,
      stream: () => new Server(),
      connectionTimeoutMillis: 10_000,
    });
  beforeEach(() => {
    Server.alive = false;
    Server.opened = [];
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] });
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it('drops a connection that went dead and gets its answer over a new one', async () => {
    const pool = openPool();
    const check = makePoolCheck(openTrackedDatabase(pool), LIMIT_MS);
    const first = check();
    await vi.advanceTimersByTimeAsync(LIMIT_MS);
    expect(await first).toMatchObject({ ok: false, reason: 'timeout' });
    expect([Server.opened.length, pool.totalCount]).toEqual([1, 1]);
    await vi.advanceTimersByTimeAsync(10_000 - LIMIT_MS);
    expect([Server.opened[0]?.destroyed, pool.totalCount]).toEqual([true, 0]);
    Server.alive = true;
    const second = check();
    await vi.advanceTimersByTimeAsync(0);
    expect(await second).toMatchObject({ ok: true, reason: 'answered' });
    expect(Server.opened).toHaveLength(2);
    await pool.end();
  });

  it('closes with its database, also when nothing but the check has used it', async () => {
    Server.alive = true;
    const pool = openPool();
    const db = openTrackedDatabase(pool);
    const check = makePoolCheck(db, LIMIT_MS);
    const first = check();
    await vi.advanceTimersByTimeAsync(0);
    expect(await first).toMatchObject({ ok: true, reason: 'answered' });
    // A question on its way: whoever closes, also a second time, waits until it is over.
    Server.alive = false;
    await vi.advanceTimersByTimeAsync(RECENT_READ_MS);
    void check();
    await vi.advanceTimersByTimeAsync(0);
    const closed: string[] = [];
    const close = async (who: string) => {
      await db.destroy();
      closed.push(who);
    };
    const both = [close('first'), close('second')];
    await vi.advanceTimersByTimeAsync(9000);
    expect([pool.ending, closed]).toEqual([true, []]);
    await vi.advanceTimersByTimeAsync(1001);
    await Promise.all(both);
    expect(pool.ended).toBe(true);
  });
});
