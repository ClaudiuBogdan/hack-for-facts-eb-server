import { ok } from 'neverthrow';
import { describe, expect, it } from 'vitest';

import { speechSearchFilterSpec } from '@/modules/parliament/core/speech-search-query.js';
import {
  searchParliamentSpeeches,
  type SpeechSearchPage,
} from '@/modules/parliament/core/speech-search.js';
import { makeParliamentResolvers } from '@/modules/parliament/shell/graphql/resolvers.js';
import { makeParliamentMcpTools } from '@/modules/parliament/shell/mcp/tools.js';
import {
  canonicalizeFilters,
  decodeCursor,
  encodeCursor,
  filterHash,
} from '@/modules/shared/index.js';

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

const setup = (count = 5) => {
  const calls: unknown[] = [];
  const session = stenogramSession({
    sessionKey: 'one',
    presidingText: null,
    title: 'Test',
    chamber: 'comun',
    sourceUrl: 'https://example.invalid/one',
  });
  const text = 'Stea ' + syntheticCnp() + ' rest';
  const rows = Array.from({ length: count }, (_, position) => ({
    session,
    textHash: hash,
    segment: stenogramSegment({
      sessionKey: 'one',
      position,
      text,
      textChars: text.length,
      speechKey: String(position),
      mandateKey: 'm',
      speakerName: 'Test One',
      sourceUrl: 'https://example.invalid/turn',
    }),
  }));
  const repo = makeFakeParliamentRepo(
    {},
    {
      readSpeechSearchRows: async (keys, filter) => {
        calls.push(['rows', keys, filter]);
        return ok(rows);
      },
      listSpeeches: async (page, filter, q, full) => {
        calls.push(['recent', page, filter, q, full]);
        return ok({
          items: [],
          total: 0,
          totalEstimated: false,
          next: null,
          searchDepth:
            q === undefined ? null : full ? ('FULL_TEXT' as const) : ('TITLE_SUMMARY' as const),
          population: 'LEGACY' as const,
        });
      },
    }
  );
  const speechSearch: ParliamentSpeechSearchPort = {
    rank: async (q, filter) => {
      calls.push(['rank', q, filter]);
      const keys = ['hidden', ...rows.map((row) => String(row.segment.position)).reverse()];
      return ok({
        asOf,
        stale: false,
        hits: keys.map((speechKey) => ({
          speechKey,
          sessionKey: 'one',
          textHash: speechKey === '3' ? 'b'.repeat(64) : hash,
        })),
      });
    },
    fragments: async (q, keys) => {
      calls.push(['fragments', q, keys]);
      return new Map(keys.map((key) => [key, '\uE000Stea\uE001 #############']));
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
        parliamentSpeechSearch: (parent: null, args: unknown) => Promise<SpeechSearchPage>;
      };
    }
  ).Query.parliamentSpeechSearch;
  const tool = makeParliamentMcpTools({ ...deps, clientBaseUrl: 'https://example.invalid' }).find(
    (t) => t.name === 'search_parliament_speeches'
  )!;
  return { calls, deps, query, tool };
};

describe('ranked speech pages', () => {
  it('hydrates once, drops hidden and changed hits, then pages and highlights in rank order', async () => {
    const { calls, deps } = setup();
    const first = (await searchParliamentSpeeches(deps, input))._unsafeUnwrap();
    expect(calls).toEqual([
      ['rank', 'nori', {}],
      ['rows', ['hidden', '4', '3', '2', '1', '0'], {}],
      ['fragments', 'nori', ['4', '2']],
    ]);
    expect(first.edges.map((e) => e.node.segment.speechKey)).toEqual(['4', '2']);
    expect(first.pageInfo).toEqual({ hasNextPage: true, endCursor: first.edges[1]?.cursor });
    expect(JSON.stringify(first)).not.toContain(hash);
    expect(first.edges.map((e) => e.node.excerpt?.text)).toEqual(
      Array(2).fill('Stea #############')
    );
    const second = (
      await searchParliamentSpeeches(deps, {
        ...input,
        q: 'nori',
        page: { first: 2, after: first.edges[1]!.cursor },
      })
    )._unsafeUnwrap();
    expect(second.edges.map((e) => e.node.segment.speechKey)).toEqual(['1', '0']);
    expect(second.pageInfo).toEqual({ hasNextPage: false, endCursor: null });
    expect(calls.at(-1)).toEqual(['fragments', 'nori', ['1', '0']]);
  });

  it('drops a hit whose key now belongs to another sitting', async () => {
    const { deps } = setup(1);
    const rank: ParliamentSpeechSearchPort['rank'] = async () =>
      ok({ asOf, stale: null, hits: [{ speechKey: '0', sessionKey: 'moved', textHash: hash }] });
    const page = (
      await searchParliamentSpeeches(
        { ...deps, speechSearch: { ...deps.speechSearch, rank } },
        input
      )
    )._unsafeUnwrap();
    expect(page.edges).toEqual([]);
  });

  it('rejects foreign cursors, invalid positions and wrong arity before ranking', async () => {
    const { deps, calls } = setup();
    const first = (await searchParliamentSpeeches(deps, input))._unsafeUnwrap();
    const after = first.edges[0]!.cursor;
    const envelope = decodeCursor(after, {
      sort: 'relevance',
      dir: 'desc',
      fhash: filterHash(canonicalizeFilters(speechSearchFilterSpec, {}) + ':nori'),
    })._unsafeUnwrap();
    expect(envelope).toMatchObject({ keys: ['0'], sort: 'relevance' });
    const page = { first: 1, after };
    for (const request of [
      { ...input, page, q: 'alt' },
      { ...input, page, filter: { year: { eq: 2025 } } },
      ...[[], ['-1'], ['1.5'], ['200'], ['1', '2'], ['1e1'], ['']].map((keys) => ({
        ...input,
        page: { first: 1, after: encodeCursor({ ...envelope, keys }) },
      })),
    ]) {
      expect((await searchParliamentSpeeches(deps, request))._unsafeUnwrapErr().type).toBe(
        'InvalidInput'
      );
    }
    expect(calls).toHaveLength(3);
  });

  it('returns freshness for empty pages and retains rows when there are no fragments', async () => {
    const { deps, calls } = setup(0);
    const empty = (await searchParliamentSpeeches(deps, input))._unsafeUnwrap();
    expect(empty).toEqual({
      edges: [],
      asOf,
      stale: false,
      pageInfo: { hasNextPage: false, endCursor: null },
    });
    expect(calls).toHaveLength(2);
    const other = setup().deps;
    const page = (
      await searchParliamentSpeeches(
        { ...other, speechSearch: { ...other.speechSearch, fragments: async () => new Map() } },
        input
      )
    )._unsafeUnwrap();
    expect(page.edges.map((e) => e.node.excerpt)).toEqual([null, null]);
  });

  it('flags stale results even on an empty page', async () => {
    const { deps, tool } = setup();
    deps.speechSearch.rank = async () => ok({ hits: [], asOf, stale: true });
    const result = await tool.handler({ sort: 'best_match', q: 'burse' });
    expect(result.summary).toContain('Even the last page');
    expect(result.summary).toContain(`${asOf} (stale)`);
  });

  it('requires normalized text and an available index', async () => {
    const { deps, query, tool } = setup();
    for (const q of [undefined, '  ', 'x'.repeat(301), `stea ${'٣'.repeat(13)}`]) {
      expect((await tool.handler({ q, sort: 'best_match' })).errorCode).toBe('INVALID_INPUT');
      await expect(query(null, { q })).rejects.toMatchObject({
        extensions: { code: 'INVALID_INPUT' },
      });
    }
    expect(
      (await searchParliamentSpeeches({ repo: deps.repo, meili: null }, input))._unsafeUnwrapErr()
        .type
    ).toBe('SearchUnavailable');
    expect((await tool.handler({ sort: 'best_match', q: 'x'.repeat(300) })).ok).toBe(true);
  });

  it('agrees across surfaces and omits the full text, query and engine data from the tool', async () => {
    const { query, tool, calls } = setup();
    const q = 'invented-token';
    const common = { q, mandateKey: 'm', chamber: 'comun', from: '2003-01-01', to: '2003-10-01' };
    const gql = await query(null, {
      q,
      first: 1,
      filter: {
        mandateKey: { eq: 'm' },
        chamber: { eq: 'comun' },
        sessionDate: { gte: common.from, lte: common.to },
      },
    });
    const result = await tool.handler({ ...common, sort: 'best_match', limit: 1 });
    const { segment, session, excerpt } = gql.edges[0]!.node;
    expect(result.items).toEqual([
      {
        speechKey: segment.speechKey,
        segmentKey: segment.segmentKey,
        sessionKey: session.sessionKey,
        position: segment.position,
        speakerName: segment.speakerName,
        mandateKey: segment.mandateKey,
        chamber: session.chamber,
        sessionDate: session.sessionDate,
        sourceUrl: segment.sourceUrl,
        sourceUrlKind: segment.sourceUrlKind,
        textChars: segment.textChars,
        excerpt,
      },
    ]);
    expect(result.summary).toContain('Showing 1 ranked hit (up to 200)');
    expect(result.meta).toEqual({
      sort: 'best_match',
      asOf,
      stale: false,
      hasNextPage: true,
      nextCursor: gql.pageInfo.endCursor,
    });
    for (const token of [hash, q, ' rest']) expect(JSON.stringify(result)).not.toContain(token);
    expect(calls.slice(0, 3)).toEqual(calls.slice(3));
    const next = await tool.handler({
      ...common,
      sort: 'best_match',
      limit: 1,
      after: gql.pageInfo.endCursor,
    });
    expect(next.items?.[0]).toMatchObject({ speechKey: '2' });
  });

  it('distinguishes population from transcript availability in a bounded window', async () => {
    const repo = makeFakeParliamentRepo(
      {},
      {
        listSpeeches: async () =>
          ok({
            items: [],
            next: null,
            total: 0,
            totalEstimated: false,
            searchDepth: 'TITLE_SUMMARY' as const,
            population: 'CANONICAL_PREFERRED' as const,
          }),
      }
    );
    const tool = makeParliamentMcpTools({
      repo,
      meili: null,
      clientBaseUrl: 'https://demo.invalid',
    }).find((t) => t.name === 'search_parliament_speeches');
    if (tool === undefined) throw new Error('Missing speech tool');
    const within = await tool.handler({ q: 'orange', from: '2025-01-01', to: '2025-04-02' });
    const beyond = await tool.handler({ q: 'orange', from: '2025-01-01', to: '2025-04-03' });
    expect(within.meta).toMatchObject({
      population: 'CANONICAL_PREFERRED',
      total: 0,
      searchDepth: 'TITLE_SUMMARY',
    });
    expect(within.summary).toContain('unavailable for this request');
    expect(within.summary).toContain('and legacy records');
    expect(beyond.summary).toContain('92 days');
  });

  it('defaults to 20, caps at 100 and keeps recent as the default tool behavior', async () => {
    const { query, tool, calls } = setup(150);
    expect((await query(null, { q: 'stea' })).edges).toHaveLength(20);
    expect((await query(null, { q: 'stea', first: 110 })).edges).toHaveLength(100);
    const recent = { mandateKey: 'm', q: 'Stea' };
    const implicit = await tool.handler(recent);
    expect(implicit.ok).toBe(true);
    expect(implicit.meta).toMatchObject({ population: 'LEGACY', searchDepth: 'FULL_TEXT' });
    expect(implicit.summary).toContain('available public transcripts');
    expect(implicit.summary).toContain('Legacy records can split');
    expect(await tool.handler({ ...recent, sort: 'recent' })).toEqual(implicit);
    expect(calls.at(-1)).toEqual([
      'recent',
      { first: 20 },
      { mandateKey: { eq: 'm' } },
      'stea',
      true,
    ]);
    expect((await tool.handler({ q: 'stea' })).ok).toBe(false);
  });
});
