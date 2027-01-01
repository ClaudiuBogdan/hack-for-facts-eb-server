/**
 * The contract-award snapshot's after-read rule and the log reason it gives (25 Nov). The
 * answer to a client is the same retryable refusal either way; the reason tells a changed
 * release (`republished`) from a grant lost during the read (`not_readable`), and a missing
 * view (`not_deployed`) from a missing grant (`not_readable`).
 */

import { createHash } from 'node:crypto';

import { describe, expect, it } from 'vitest';

import {
  makeCaRecordsRepo,
  snapshotTimeoutMs,
} from '@/modules/procurement/shell/repo/ca-records-repo.js';

import { makeCapturingDb, type CapturedQuery } from '../../fixtures/capturing-db.js';

const P1 = '2026-11-18T03:10:00.000000Z';
const P2 = '2026-11-19T03:10:00.000000Z';

interface World {
  views: boolean;
  deployed: boolean;
  names: boolean;
  disclosure: boolean;
  release: boolean;
  asOf: string;
}

const WORLD: World = {
  views: true,
  deployed: true,
  names: true,
  disclosure: true,
  release: true,
  asOf: P1,
};

/** One snapshot; `after` changes the world once the read is done. */
const snapshot = async (start: Partial<World>, after: (world: World) => void = () => undefined) => {
  const world: World = { ...WORLD, ...start };
  const db = makeCapturingDb([], {
    respond: (text) => {
      if (text.includes('as views'))
        return [
          {
            views: world.views,
            deployed: world.deployed,
            names: world.names,
            registry: true,
            disclosure: world.disclosure,
            release: world.release,
          },
        ];
      if (text.includes('as as_of')) return [{ as_of: world.release ? world.asOf : null }];
      return [];
    },
  });
  return makeCaRecordsRepo(db, true).snapshot(async (reader) => {
    const asOf = await reader.dataAsOf();
    after(world);
    return asOf;
  });
};

const failure = (result: { _unsafeUnwrapErr: () => object }) =>
  result._unsafeUnwrapErr() as { type: string; message: string; reason?: string };

describe('contract-award snapshot reasons', () => {
  it('answers when nothing moved', async () => {
    expect((await snapshot({}))._unsafeUnwrap()).toBe(P1);
  });

  it('logs a changed release as republished', async () => {
    const error = failure(await snapshot({}, (w) => (w.asOf = P2)));
    expect(error.type).toBe('ServiceUnavailable');
    expect(error.message).toContain('republished');
    expect(error.reason).toBe('republished');
  });

  it.each([
    ['the release column', (w: World) => (w.release = false)],
    ['the views', (w: World) => (w.views = false)],
    ['the names view', (w: World) => (w.names = false)],
    ['the D6 view', (w: World) => (w.disclosure = false)],
  ])('logs %s lost during the read as not_readable, with the same answer', async (_, lose) => {
    const error = failure(await snapshot({}, lose));
    expect(error.type).toBe('ServiceUnavailable');
    expect(error.message).toContain('republished');
    expect(error.reason).toBe('not_readable');
  });

  it('tells a missing view from a missing grant before any read', async () => {
    const missing = failure(await snapshot({ views: false, deployed: false }));
    const denied = failure(await snapshot({ views: false, deployed: true }));
    expect(missing.message).toBe(denied.message);
    expect(missing.reason).toBe('not_deployed');
    expect(denied.reason).toBe('not_readable');
  });
});

describe('labelled contract-award descriptions', () => {
  const key = { sourceName: 'elicitatie_api_pub', matchId: 'ca:1:2' };
  const makeRead = (change: 'keep' | 'withdraw' | 'replace' | 'revoke' | 'unavailable') => {
    let afterRead = false;
    const captured: CapturedQuery[] = [];
    const db = makeCapturingDb(captured, {
      respond: (text) => {
        if (text.includes('as views')) return [{ ...WORLD, registry: true }];
        if (text.includes('as as_of')) return [{ as_of: P1 }];
        if (text.includes('as readable')) return [{ readable: change !== 'unavailable' }];
        if (!text.includes('ca_record_descriptions_public')) return [];
        const rows = [
          { lot_order: null, value: 'Labelled award' },
          { lot_order: 2, value: 'Second labelled lot' },
        ];
        if (!afterRead) return rows;
        if (change === 'revoke') throw Object.assign(new Error('revoked'), { code: '42501' });
        if (change === 'withdraw') return [];
        if (change === 'replace') rows[0] = { lot_order: null, value: 'Further redacted' };
        return rows.map((row) => ({
          lot_order: row.lot_order,
          value: createHash('sha256').update(row.value).digest('hex'),
        }));
      },
    });
    const result = makeCaRecordsRepo(db, true).snapshot(async (reader) => {
      if (reader.descriptionsOf === undefined) throw new Error('Description reader missing');
      const descriptions = await reader.descriptionsOf(key);
      afterRead = true;
      return descriptions;
    });
    return { result, captured };
  };

  it('serves the notice and its labelled lot after a matching fingerprint check', async () => {
    const { result, captured } = makeRead('keep');
    expect((await result)._unsafeUnwrap()).toEqual([
      { lotOrder: null, text: 'Labelled award' },
      { lotOrder: 2, text: 'Second labelled lot' },
    ]);
    const validation = captured.find((read) => read.sql.includes('sha256('));
    expect(validation?.parameters).toEqual([key.sourceName, key.matchId]);
  });

  it('omits descriptions when the public view is absent or unreadable', async () => {
    const { result, captured } = makeRead('unavailable');
    expect((await result)._unsafeUnwrap()).toEqual([]);
    expect(
      captured.some((read) =>
        read.sql.includes('from "procurement_v3"."ca_record_descriptions_public"')
      )
    ).toBe(false);
  });

  it.each(['withdraw', 'replace', 'revoke'] as const)(
    'refuses a label after %s without a new release timestamp',
    async (change) => {
      const result = await makeRead(change).result;
      expect(failure(result).type).toBe('ServiceUnavailable');
      expect(failure(result).reason).toBe(change === 'revoke' ? 'not_readable' : 'republished');
    }
  );
});

describe('contract-award snapshot statement timeout (PROC-JTCQ)', () => {
  const ACCESS = {
    views: true,
    deployed: true,
    names: true,
    registry: true,
    disclosure: true,
    release: true,
  };

  /** Every statement in order, each transaction's start marked `<begin>` with its access mode; `fail` throws on a statement. */
  const statements = async (
    statementTimeoutMs?: number,
    fail?: (text: string) => boolean
  ): Promise<{
    texts: string[];
    result: Awaited<ReturnType<ReturnType<typeof makeCaRecordsRepo>['snapshot']>>;
  }> => {
    const captured: CapturedQuery[] = [];
    const db = makeCapturingDb(captured, {
      onBeginTransaction: ({ accessMode }) =>
        captured.push({ sql: `<begin> ${String(accessMode)}`, parameters: [] }),
      respond: (text) => {
        if (fail?.(text) === true)
          throw Object.assign(new Error('canceling statement due to statement timeout'), {
            code: '57014',
          });
        if (text.includes('as views')) return [ACCESS];
        if (text.includes('as as_of')) return [{ as_of: P1 }];
        return [];
      },
    });
    const result = await makeCaRecordsRepo(db, true).snapshot(
      async (reader) => {
        const keys = await reader.winnerKeys('14399840', 10);
        return keys.map((value) => value.keys.length);
      },
      statementTimeoutMs === undefined ? undefined : { statementTimeoutMs }
    );
    return { texts: captured.map((q) => q.sql.trim().replace(/\s+/g, ' ')), result };
  };

  /** Each transaction's start, read only, and its first statement: the timeout, before any read. */
  const transactionHeads = (texts: string[]): string[][] =>
    texts.flatMap((text, at) => (text.startsWith('<begin>') ? [texts.slice(at, at + 2)] : []));

  it('sets the timeout first in the snapshot and in its after-read recheck: 10 s by default', async () => {
    const { texts, result } = await statements();
    expect(result.isOk()).toBe(true);
    expect(transactionHeads(texts)).toEqual([
      ['<begin> read only', 'set local statement_timeout = 10000'],
      ['<begin> read only', 'set local statement_timeout = 10000'],
    ]);
    // Every statement runs inside one of the two transactions, the winner scan in the first.
    expect(texts[0]).toBe('<begin> read only');
    const scan = texts.findIndex((text) => text.includes('select distinct w.source_name'));
    expect(scan).toBeGreaterThan(texts.indexOf('set local statement_timeout = 10000'));
    expect(scan).toBeLessThan(texts.lastIndexOf('<begin> read only'));
  });

  it('runs a caller’s shorter timeout in both transactions, and never a longer one', async () => {
    const short = await statements(5_000);
    expect(transactionHeads(short.texts)).toEqual([
      ['<begin> read only', 'set local statement_timeout = 5000'],
      ['<begin> read only', 'set local statement_timeout = 5000'],
    ]);
    const long = await statements(20_000);
    expect(transactionHeads(long.texts).map((head) => head[1])).toEqual([
      'set local statement_timeout = 10000',
      'set local statement_timeout = 10000',
    ]);
  });

  it('answers a scan cancelled by the timeout with the Timeout refusal and no value', async () => {
    const { result } = await statements(5_000, (text) =>
      text.includes('select distinct w.source_name')
    );
    const error = result._unsafeUnwrapErr() as { type: string; message: string };
    expect(error).toEqual({ type: 'Timeout', message: 'Contract-award read timed out.' });
  });

  it('never lengthens the timeout or takes a malformed one', () => {
    expect(snapshotTimeoutMs(undefined)).toBe(10_000);
    expect(snapshotTimeoutMs(5_000)).toBe(5_000);
    for (const asked of [10_000, 20_000, 0, -1, 2.5, Number.NaN, Number.POSITIVE_INFINITY])
      expect(snapshotTimeoutMs(asked)).toBe(10_000);
  });
});
