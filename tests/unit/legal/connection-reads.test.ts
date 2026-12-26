/**
 * What the two legislation connections read, under the real executor: the total runs beside the
 * page, and a request for nothing but the total of recent changes reads no page. The answers and
 * the refusals stay the same.
 */
import { buildSchema, graphql, type ExecutionResult } from 'graphql';
import { err, ok } from 'neverthrow';
import { describe, expect, it, vi } from 'vitest';

import { makeLegalResolvers } from '@/modules/legal/shell/graphql/resolvers.js';
import { legalTypeDefs } from '@/modules/legal/shell/graphql/typedefs.js';
import { databaseError, invalidInput } from '@/modules/shared/core/errors.js';

const schema = buildSchema(`
  scalar BigInt
  scalar JSON
  scalar Date
  type PageInfo { hasNextPage: Boolean!, endCursor: String }
  type Query { _root: String }
  ${legalTypeDefs}
`);

type Root = (parent: unknown, args: unknown, context: unknown, info: unknown) => Promise<unknown>;
type Read = 'page' | 'total';

/** Runs one query; `reads` is the order in which the reads started and ended. */
const run = async (source: string, over: { page?: () => unknown; total?: () => unknown } = {}) => {
  const reads: string[] = [];
  const read = (name: Read, answer: () => unknown) => async () => {
    reads.push(name);
    await new Promise((resolve) => setImmediate(resolve));
    reads.push(`${name} done`);
    return answer();
  };
  const page = read('page', over.page ?? (() => ok({ items: [], next: null })));
  const total = read('total', over.total ?? (() => ok(42)));
  const { Query } = makeLegalResolvers({
    acts: {
      listActs: page,
      countActs: total,
      listRecentChanges: page,
      countRecentChanges: total,
    } as never,
    graph: {} as never,
    outline: {} as never,
    render: {} as never,
    searchDeps: {} as never,
    resolveDeps: {} as never,
  }) as { Query: Record<'legalActs' | 'legalRecentChanges', Root> };
  const field =
    (name: 'legalActs' | 'legalRecentChanges') => (args: unknown, ctx: unknown, info: unknown) =>
      Query[name](undefined, args, ctx, info);
  const result = await graphql({
    schema,
    source,
    rootValue: {
      legalActs: field('legalActs'),
      legalRecentChanges: field('legalRecentChanges'),
    },
  });
  return { reads, result };
};

const PAGE = 'edges { cursor } pageInfo { hasNextPage }';

/** What a caller sees of the errors. */
const errorsOf = (result: ExecutionResult) =>
  result.errors?.map((e) => [e.message, e.extensions['code'], e.path]);

describe.each(['legalActs', 'legalRecentChanges'] as const)('%s', (name) => {
  it('reads the page and the total side by side', async () => {
    const { reads, result } = await run(`{ ${name} { totalCount ${PAGE} } }`);
    expect([...reads.slice(0, 2)].sort()).toEqual(['page', 'total']);
    expect(reads).toHaveLength(4);
    expect(result.data?.[name]).toEqual({
      totalCount: 42,
      edges: [],
      pageInfo: { hasNextPage: false },
    });
  });

  it('reads no total when none is asked', async () => {
    expect((await run(`{ ${name} { ${PAGE} } }`)).reads).toEqual(['page', 'page done']);
  });

  it('answers the same through a fragment, the total after the page', async () => {
    const { reads, result } = await run(
      `query { ${name} { ...F } } fragment F on ${name === 'legalActs' ? 'LegalActConnection' : 'LegalRecentChangeConnection'} { totalCount ${PAGE} }`
    );
    expect(reads).toEqual(['page', 'page done', 'total', 'total done']);
    expect(result.data?.[name]).toMatchObject({ totalCount: 42 });
  });

  it('reads no total for one that a directive leaves out', async () => {
    const { reads } = await run(`{ ${name} { totalCount @include(if: false) ${PAGE} } }`);
    expect(reads).toEqual(['page', 'page done']);
  });

  it('a failed page fails the connection, and a failed total beside it is not left unhandled', async () => {
    const unhandled = vi.fn();
    process.on('unhandledRejection', unhandled);
    try {
      const { reads, result } = await run(`{ ${name} { totalCount ${PAGE} } }`, {
        page: () => err(databaseError('page failed')),
        total: () => err(databaseError('count failed')),
      });
      expect(result.data).toBeNull();
      expect(errorsOf(result)).toEqual([['page failed', 'INTERNAL_SERVER_ERROR', [name]]]);
      await vi.waitFor(() => {
        expect(reads).toContain('total done');
      });
      await new Promise((resolve) => setImmediate(resolve));
      expect(unhandled).not.toHaveBeenCalled();
    } finally {
      process.off('unhandledRejection', unhandled);
    }
  });

  it('a request with a cursor reads the page first, so a refused cursor costs no count', async () => {
    const { reads, result } = await run(`{ ${name}(after: "x") { totalCount ${PAGE} } }`, {
      page: () => err(invalidInput('bad cursor', 'after')),
    });
    expect(reads).toEqual(['page', 'page done']);
    expect(result.data).toBeNull();
    expect(errorsOf(result)).toEqual([['bad cursor', 'INVALID_INPUT', [name]]]);
  });

  it('a failed total leaves the page', async () => {
    const { result } = await run(`{ ${name} { totalCount ${PAGE} } }`, {
      total: () => err(databaseError('count failed')),
    });
    expect(result.data?.[name]).toMatchObject({ totalCount: null, edges: [] });
    expect(errorsOf(result)).toEqual([
      ['count failed', 'INTERNAL_SERVER_ERROR', [name, 'totalCount']],
    ]);
  });
});

describe('only the total', () => {
  it('of recent changes reads no page', async () => {
    const { reads, result } = await run('{ legalRecentChanges(first: 1) { totalCount } }');
    expect(reads).toEqual(['total', 'total done']);
    expect(result.data?.['legalRecentChanges']).toEqual({ totalCount: 42 });
  });

  it('of recent changes is refused as before for a bad first or cursor', async () => {
    const tooMany = await run('{ legalRecentChanges(first: 101) { totalCount } }');
    expect(tooMany.reads).toEqual([]);
    expect(tooMany.result.data).toBeNull();
    expect(errorsOf(tooMany.result)).toEqual([
      ["'first' accepts at most 100", 'INVALID_INPUT', ['legalRecentChanges']],
    ]);

    const cursor = await run('{ legalRecentChanges(after: "x") { totalCount } }', {
      page: () => err(invalidInput('bad cursor', 'after')),
    });
    expect(cursor.reads).toEqual(['page', 'page done']);
    expect(errorsOf(cursor.result)).toEqual([
      ['bad cursor', 'INVALID_INPUT', ['legalRecentChanges']],
    ]);
  });

  it('of acts still reads the page: the page read is what refuses a bad filter', async () => {
    expect((await run('{ legalActs { totalCount } }')).reads).toContain('page');
  });
});
