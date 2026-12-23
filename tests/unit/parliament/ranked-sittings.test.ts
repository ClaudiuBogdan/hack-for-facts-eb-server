import { ok } from 'neverthrow';
import { describe, expect, it } from 'vitest';

import {
  searchParliamentSpeeches,
  type SittingPage,
} from '@/modules/parliament/core/speech-search.js';
import { listParliamentStenogramSessions } from '@/modules/parliament/core/usecases.js';
import { makeParliamentResolvers } from '@/modules/parliament/shell/graphql/resolvers.js';
import { makeParliamentMcpTools } from '@/modules/parliament/shell/mcp/tools.js';
import { makeParliamentRepo } from '@/modules/parliament/shell/repo/parliament-repo.js';
import { makeSpeechSearch } from '@/modules/parliament/shell/search/speech-search.js';
import { buildNextCursor, type FilterInput } from '@/modules/shared/index.js';

import { makeCapturingDb } from '../../fixtures/capturing-db.js';
import { syntheticCnp } from '../../fixtures/parliament/synthetic-cnp.js';
import {
  makeFakeParliamentRepo,
  stenogramSegment,
  stenogramSession,
} from '../../fixtures/parliament-stenogram.js';

import type { ParliamentSpeechSearchPort } from '@/modules/parliament/core/ports.js';

const asOf = '2026-12-22T13:00:00Z';
const hash = 'a'.repeat(64);
const input = { q: '  NORI  ', filter: {}, page: { first: 2 } };
const session = (sessionKey: string) =>
  stenogramSession({
    sessionKey,
    title: 'Test',
    presidingText: null,
    sourceUrl: 'https://example.invalid/sitting',
  });
const setup = (count = 6, drop = false) => {
  const calls: unknown[] = [];
  const rows = Array.from({ length: count }, (_, i) => ({
    session: session('s' + String(i)),
    segment: stenogramSegment({
      sessionKey: 's' + String(i),
      speechKey: String(i),
      text: 'Stea luminoasă',
      speakerName: 'Test One',
      mandateKey: 'one',
      sourceUrl: 'https://example.invalid/turn',
      position: 2,
    }),
    textHash: hash,
  }));
  const repo = makeFakeParliamentRepo(
    { sessions: rows.map(({ session }) => ({ session })) },
    {
      readSpeechSearchRows: async (keys, filter, target) => {
        calls.push(['rows', keys, filter, target]);
        return ok(rows.filter((row) => !drop || row.segment.speechKey !== '5'));
      },
    }
  );
  const speechSearch: ParliamentSpeechSearchPort = {
    rank: async (q, filter, target) => {
      calls.push(['rank', q, filter, target]);
      return ok({
        asOf,
        stale: false,
        hits: rows
          .map(({ session }, i) => ({
            speechKey: String(i),
            sessionKey: session.sessionKey,
            textHash: drop && i === 3 ? 'b'.repeat(64) : hash,
          }))
          .reverse(),
      });
    },
    fragments: async (q, keys) => {
      calls.push(['fragments', q, keys]);
      return new Map(
        keys.map((key) => [key, key === '2' ? '\uE000Luna\uE001' : '\uE000Stea\uE001'])
      );
    },
  };
  const deps = { repo, meili: null, speechSearch };
  const query = (
    makeParliamentResolvers({
      ...deps,
      legalActLoader: undefined,
      searchEngineUp: false,
      isApiKeyAuthorized: () => false,
    }) as {
      Query: {
        parliamentStenogramSessions: (
          root: null,
          args: unknown
        ) => Promise<
          Pick<SittingPage, 'edges' | 'total' | 'totalEstimated' | 'asOf' | 'stale'> & {
            pageInfo: { hasNextPage: boolean; endCursor: string | null };
          }
        >;
      };
    }
  ).Query.parliamentStenogramSessions;
  const tool = makeParliamentMcpTools({ ...deps, clientBaseUrl: 'https://example.invalid' }).find(
    (t) => t.name === 'search_parliament_stenogram_sessions'
  )!;
  return { calls, deps, query, tool };
};

describe('ranked sittings', () => {
  it('orders sittings by the selected speaker’s own best speech', async () => {
    const candidates = [
      ['north', 'one', 'first'],
      ['south', 'two', 'second'],
      ['north', 'two', 'third'],
    ] as const;
    const rows = candidates.map(([sessionKey, mandateKey, speechKey], position) => ({
      session: session(sessionKey),
      textHash: hash,
      segment: stenogramSegment({
        sessionKey,
        speechKey,
        mandateKey,
        position,
        speakerName: 'Test ' + mandateKey,
        text: 'Stea',
        sourceUrl: 'https://example.invalid/speech',
      }),
    }));
    const repo = makeFakeParliamentRepo(
      {},
      {
        readSpeechSearchRows: async () => ok(rows),
      }
    );
    const speechSearch: ParliamentSpeechSearchPort = {
      rank: async (_q, filter) => {
        const seen = new Set<string>();
        const hits = candidates.flatMap(([sessionKey, mandateKey, speechKey]) => {
          if (filter.mandateKey?.in.includes(mandateKey) === false || seen.has(sessionKey))
            return [];
          seen.add(sessionKey);
          return [{ sessionKey, speechKey, textHash: hash }];
        });
        return ok({ hits, asOf, stale: null });
      },
      fragments: async () => new Map(),
    };
    const read = async (filter: FilterInput) =>
      (
        await listParliamentStenogramSessions(
          { repo, meili: null, speechSearch },
          { ...input, filter }
        )
      )
        ._unsafeUnwrap()
        .edges.map(({ node, bestSpeech }) => [node.sessionKey, bestSpeech?.speechKey]);
    expect(await read({})).toEqual([
      ['north', 'first'],
      ['south', 'second'],
    ]);
    expect(await read({ mandateKey: { eq: 'two' } })).toEqual([
      ['south', 'second'],
      ['north', 'third'],
    ]);
  });

  it('drops hidden and changed winners before paging and requests only the page fragments', async () => {
    const { calls, query } = setup(6, true);
    const page = await query(null, { q: input.q, first: 2 });
    expect(calls).toEqual([
      ['rank', 'nori', {}, 'sittings'],
      ['rows', ['5', '4', '3', '2', '1', '0'], {}, 'sittings'],
      ['fragments', 'nori', ['4', '2']],
    ]);
    expect(page).toMatchObject({
      asOf,
      stale: false,
      total: 4,
      totalEstimated: false,
      pageInfo: { hasNextPage: true, endCursor: page.edges[1]!.cursor },
    });
    expect(page.edges.map((e) => e.node.sessionKey)).toEqual(['s4', 's2']);
    expect(page.edges[0]!.bestSpeech).toEqual({
      speechKey: '4',
      position: 2,
      speakerName: 'Test One',
      mandateKey: 'one',
      excerpt: { text: 'Stea', matches: [{ start: 0, end: 4 }] },
    });
    expect(page.edges[1]!.bestSpeech?.excerpt).toBeNull();
    const next = await query(null, { q: 'nori', first: 2, after: page.pageInfo.endCursor });
    expect(next.edges.map((e) => e.node.sessionKey)).toEqual(['s1', 's0']);
    expect(next.total).toBe(4);
    expect(next.pageInfo).toEqual({ hasNextPage: false, endCursor: null });
    expect(calls.at(-1)).toEqual(['fragments', 'nori', ['1', '0']]);
  });

  it.each([
    [0, false, 0, false],
    [99, false, 99, false],
    [100, false, 100, true],
    [100, true, 98, true],
  ] as const)('counts %i candidates with drops=%s', async (count, drop, total, totalEstimated) => {
    const { query } = setup(count, drop);
    const page = await query(null, { q: 'stea', first: 100 });
    expect(page).toMatchObject({ asOf, stale: false, total, totalEstimated });
    expect(page.edges).toHaveLength(total);
    expect(page.pageInfo.hasNextPage).toBe(false);
  });

  it('binds relevance positions to the list, text and filter and rejects crossed cursors', async () => {
    const { query, deps } = setup(100);
    const plain = await query(null, { first: 1 });
    const old = buildNextCursor({
      sort: 'sessionDate',
      dir: 'desc',
      fhash: '18gfz15s5hue',
      lastKeys: ['2003-09-29', 's99'],
    });
    expect(plain.edges[0]!.cursor).toBe(old);
    const q = 'nori';
    const page = await query(null, { q, first: 100 });
    const after = page.edges[99]!.cursor;
    const envelope = Buffer.from(after, 'base64url').toString();
    expect(envelope).toContain('"sort":"relevance"');
    expect(envelope).toContain('"keys":["99"]');
    for (const args of [
      { q, after: old },
      { q: 'alt', after },
      { q, after, filter: { sourceSystem: { eq: 'cdep_stenogram' } } },
      { q, after, filter: { includeAlternateCaptures: { eq: true } } },
      ...['"100"', '"1","2"', '"-1"'].map((key) => ({
        q,
        after: Buffer.from(envelope.replace('"99"', key)).toString('base64url'),
      })),
    ]) {
      await expect(query(null, args)).rejects.toMatchObject({
        extensions: { code: 'INVALID_INPUT' },
      });
    }
    const result = await listParliamentStenogramSessions(
      { ...deps, repo: makeParliamentRepo(makeCapturingDb([])) },
      { filter: {}, page: { first: 1, after } }
    );
    expect(result._unsafeUnwrapErr().type).toBe('InvalidInput');
  });

  it('agrees across surfaces on filtered sittings, winning speech and continuation', async () => {
    const { query, tool, calls } = setup();
    const q = 'invented-token';
    const args = {
      chamber: 'camera_deputatilor',
      year: 2003,
      availability: 'COMPLETE',
      mandateKey: 'one',
      includeAlternateCaptures: true,
      from: '2003-01-01',
      to: '2003-12-31',
    };
    const filter = {
      chamber: { eq: args.chamber },
      year: { eq: args.year },
      availability: { eq: args.availability },
      mandateKey: { eq: args.mandateKey },
      includeAlternateCaptures: { eq: true },
      sessionDate: { gte: args.from, lte: args.to },
    };
    const page = await query(null, { q, first: 1, filter });
    const result = await tool.handler({ q, limit: 1, ...args });
    expect(calls.slice(0, 3)).toEqual(calls.slice(3));
    const { node, bestSpeech } = page.edges[0]!;
    expect(result.items).toEqual([{ ...node, bestSpeech }]);
    expect(result.meta).toMatchObject({
      asOf,
      stale: false,
      sort: 'best_match',
      total: 6,
      totalEstimated: false,
      hasNextPage: true,
      nextCursor: page.pageInfo.endCursor,
    });
    expect(result.summary).toBe(`1 sitting(s), best match first; index as of ${asOf}.`);
    for (const token of [hash, q, 'luminoasă']) expect(JSON.stringify(result)).not.toContain(token);
    const next = await tool.handler({ q, limit: 1, ...args, after: page.pageInfo.endCursor });
    expect(next.items?.[0]).toMatchObject({ sessionKey: 's4', bestSpeech: { mandateKey: 'one' } });
  });

  it('keeps the sitting when the fragment request fails', async () => {
    const { deps } = setup(1);
    const index = 'parliament-speeches-20261222';
    const speechSearch = makeSpeechSearch({
      index,
      client: {
        requestJson: async (method, _path, body) => {
          if (method === 'GET')
            return ok({
              status: 200,
              body: {
                [index]: {
                  mappings: {
                    _meta: {
                      index_contract: 'parliament-speeches/1',
                      built_at: asOf,
                      synced_at: asOf,
                    },
                  },
                },
              },
            });
          if (typeof body === 'object' && body !== null && 'highlight' in body)
            throw new Error('test');
          return ok({
            status: 200,
            body: {
              timed_out: false,
              _shards: { total: 1, successful: 1, failed: 0 },
              hits: { hits: [{ _id: '0', _source: { session_key: 's0', text_hash: hash } }] },
            },
          });
        },
      },
    });
    const page = (
      await listParliamentStenogramSessions({ ...deps, speechSearch }, input)
    )._unsafeUnwrap();
    expect(page.edges[0]?.bestSpeech).toMatchObject({ speechKey: '0', excerpt: null });
  });

  it('validates text and up to 20 distinct keys before ranking', async () => {
    const { query, tool, calls } = setup();
    const keys = Array.from({ length: 21 }, (_, i) => String(i));
    for (const q of ['x'.repeat(301), 'test ' + syntheticCnp()]) {
      await expect(query(null, { q })).rejects.toMatchObject({
        extensions: { code: 'INVALID_INPUT' },
      });
      const failure = await tool.handler({ q });
      expect(failure.errorCode).toBe('INVALID_INPUT');
      expect(JSON.stringify(failure)).not.toContain(q);
    }
    const filter = (values: string[]) => ({ mandateKey: { in: values } });
    await expect(query(null, { q: 'stea', filter: filter(keys) })).rejects.toMatchObject({
      extensions: { code: 'INVALID_INPUT' },
    });
    expect(calls).toEqual([]);
    const most = await query(null, { q: 'x'.repeat(300), filter: filter(keys.slice(1)) });
    expect(most.edges).toHaveLength(6);
  });

  it('refuses a cursor of the ranked speeches', async () => {
    const { deps, query } = setup();
    const speeches = await searchParliamentSpeeches(deps, { ...input, q: 'nori' });
    const after = speeches._unsafeUnwrap().edges[0]!.cursor;
    await expect(query(null, { q: 'nori', after })).rejects.toMatchObject({
      extensions: { code: 'INVALID_INPUT' },
    });
  });

  it.each([undefined, null, '', '  '])('keeps date paging without a term (%j)', async (q) => {
    const { query, tool, calls } = setup();
    const plain = await query(null, { first: 1 });
    expect(await query(null, { first: 1, q })).toEqual(plain);
    expect(plain).toMatchObject({
      asOf: null,
      stale: null,
      total: 6,
      totalEstimated: false,
      edges: [{ bestSpeech: null }],
    });
    const result = await tool.handler({ limit: 1, q });
    expect(result.items).toEqual([plain.edges[0]!.node]);
    expect(result.meta).toEqual({
      total: 6,
      totalEstimated: false,
      hasNextPage: true,
      nextCursor: plain.pageInfo.endCursor,
      searchScope: null,
    });
    expect(calls).toEqual([]);
  });
});
