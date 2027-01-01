/** The facts of a list are read for one question at a time, and at most four reads of it at once. */
import { err, ok } from 'neverthrow';
import { describe, expect, it } from 'vitest';

import { DOSSIER_CHILD_READ_CONCURRENCY } from '@/modules/parliament/core/concurrency.js';
import { makeParliamentResolvers } from '@/modules/parliament/shell/graphql/resolvers.js';

type Field = (parent: { mandateKey: string }, args: unknown, ctx: unknown) => Promise<unknown>;
const fieldsOver = (repo: Record<string, unknown>) =>
  (
    makeParliamentResolvers({ repo } as unknown as Parameters<
      typeof makeParliamentResolvers
    >[0]) as { ParliamentMember: Record<'declarations' | 'activityCounts', Field> }
  ).ParliamentMember;

describe('the reads behind a list', () => {
  it('belong to one question: a failed read leaves another question alone', async () => {
    const reads: string[][] = [];
    const { declarations } = fieldsOver({
      listMemberDeclarations: (keys: string[]) => {
        reads.push(keys);
        return Promise.resolve(
          keys.includes('m:bad')
            ? err({ type: 'DatabaseError', message: 'failed' })
            : ok(new Map(keys.map((key) => [key, [{ label: key }]])))
        );
      },
    });
    const one = {};
    const other = {};
    const answers = await Promise.allSettled([
      declarations({ mandateKey: 'm:1' }, {}, one),
      declarations({ mandateKey: 'm:bad' }, {}, other),
      declarations({ mandateKey: 'm:2' }, {}, one),
    ]);
    expect(reads).toEqual([['m:1', 'm:2'], ['m:bad']]);
    expect(answers.map((answer) => answer.status)).toEqual(['fulfilled', 'rejected', 'fulfilled']);
  });

  it('run four at a time for one question, and another question does not wait for them', async () => {
    let running = 0;
    let most = 0;
    let goOn: () => void = () => undefined;
    const held = new Promise<void>((resolve) => {
      goOn = resolve;
    });
    const reads: string[][] = [];
    const declared: string[][] = [];
    const { activityCounts, declarations } = fieldsOver({
      listMemberDeclarations: (keys: string[]) => {
        declared.push(keys);
        return Promise.resolve(ok(new Map()));
      },
      membersActivityCounts: async (keys: string[]) => {
        reads.push(keys);
        if (keys.includes('m:alone')) return ok(new Map([['m:alone', { votes: 1 }]]));
        running += 1;
        most = Math.max(most, running);
        await held;
        running -= 1;
        return ok(new Map(keys.map((key) => [key, { votes: 2 }])));
      },
    });
    const long = {};
    const many = Array.from({ length: 95 }, (_, n) =>
      activityCounts({ mandateKey: `m:${String(n)}` }, {}, long)
    );
    await expect(activityCounts({ mandateKey: 'm:alone' }, {}, {})).resolves.toEqual({ votes: 1 });
    expect(running).toBe(DOSSIER_CHILD_READ_CONCURRENCY);
    // Every kind of read of the question waits in the same line; another question has its own.
    const inLine = declarations({ mandateKey: 'm:0' }, {}, long);
    await declarations({ mandateKey: 'm:1' }, {}, {});
    expect(declared).toEqual([['m:1']]);
    goOn();
    await inLine;
    expect(declared).toEqual([['m:1'], ['m:0']]);
    expect(await Promise.all(many)).toEqual(many.map(() => ({ votes: 2 })));
    expect(most).toBe(DOSSIER_CHILD_READ_CONCURRENCY);
    expect(reads.filter((keys) => !keys.includes('m:alone')).map((keys) => keys.length)).toEqual([
      ...Array.from({ length: 9 }, () => 10),
      5,
    ]);
  });

  it('that still wait in line are not started when the caller has gone', async () => {
    let started = 0;
    let goOn: () => void = () => undefined;
    const held = new Promise<void>((resolve) => {
      goOn = resolve;
    });
    const { activityCounts } = fieldsOver({
      membersActivityCounts: async (keys: string[]) => {
        started += 1;
        await held;
        return ok(new Map(keys.map((key) => [key, { votes: 1 }])));
      },
    });
    const raw = { destroyed: false };
    const question = { reply: { raw } };
    const counts = Array.from({ length: 60 }, (_, n) =>
      activityCounts({ mandateKey: `m:${String(n)}` }, {}, question)
    );
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(started).toBe(DOSSIER_CHILD_READ_CONCURRENCY);
    raw.destroyed = true;
    goOn();
    const answers = await Promise.all(counts);
    expect(started).toBe(DOSSIER_CHILD_READ_CONCURRENCY);
    expect(answers.filter((answer) => answer === null)).toHaveLength(20);
  });
});
