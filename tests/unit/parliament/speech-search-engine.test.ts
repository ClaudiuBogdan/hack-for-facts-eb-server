import { EventEmitter } from 'node:events';

import { ok } from 'neverthrow';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { makeParliamentResolvers } from '@/modules/parliament/shell/graphql/resolvers.js';
import { makeParliamentMcpTools } from '@/modules/parliament/shell/mcp/tools.js';
import { makeSpeechSearch } from '@/modules/parliament/shell/search/speech-search.js';
import { makeOpenSearchClient, type OpenSearchClient } from '@/modules/shared/index.js';

import { makeFakeParliamentRepo } from '../../fixtures/parliament-stenogram.js';

import type { ClientRequest, IncomingMessage } from 'node:http';

const index = 'parliament-speeches-20261222';
const asOf = '2026-12-22T13:00:00Z';
const meta = { index_contract: 'parliament-speeches/1', built_at: asOf, synced_at: asOf };
const mapping = { mappings: { _meta: meta } };
const root = { [index]: mapping };
const hash = 'a'.repeat(64);
const hit = { _id: 's', _source: { session_key: 'one', text_hash: hash } };
const shards = { total: 1, successful: 1, skipped: 0, failed: 0 };
const complete = { timed_out: false, _shards: shards, hits: { hits: [hit] } };
const q = 'invented-token';
const clientFor = (reply: (method: string) => unknown): Pick<OpenSearchClient, 'requestJson'> => ({
  requestJson: async (method) => ok({ status: 200, body: reply(method) }),
});
const engine = (response: unknown, map: unknown = root) =>
  makeSpeechSearch({ index, client: clientFor((method) => (method === 'GET' ? map : response)) });

afterEach(() => {
  vi.useRealTimers();
});

describe('speech search engine', () => {
  it('uses the configured mapping, three-second requests and only validated keys', async () => {
    const calls: unknown[] = [];
    const search = makeSpeechSearch({
      index,
      client: {
        requestJson: async (method, path, _body, deadline) => {
          calls.push([method, path, deadline]);
          return ok({
            status: 200,
            body:
              method === 'GET'
                ? root
                : calls.length === 2
                  ? complete
                  : {
                      ...complete,
                      hits: { hits: [{ _id: 's', highlight: { text: ['\uE000text\uE001'] } }] },
                    },
          });
        },
      },
    });
    expect((await search.rank(q, {}))._unsafeUnwrap()).toEqual({
      asOf,
      stale: null,
      hits: [{ speechKey: 's', sessionKey: 'one', textHash: hash }],
    });
    expect(await search.fragments(q, ['s'])).toEqual(new Map([['s', '\uE000text\uE001']]));
    expect(calls).toEqual([
      ['GET', '/' + index + '/_mapping', 3000],
      ...Array(2).fill(['POST', '/' + index + '/_search?allow_partial_search_results=false', 3000]),
    ]);
  });

  it('keeps queries and engine diagnostics out of the errors both surfaces give', async () => {
    const body = { reason: 'engine-response', text_hash: hash, query: q };
    const speechSearch = makeSpeechSearch({
      index,
      client: clientFor((method) => {
        if (method === 'GET') return root;
        throw new Error(JSON.stringify(body));
      }),
    });
    const deps = { repo: makeFakeParliamentRepo(), meili: null, speechSearch };
    const resolvers = makeParliamentResolvers({
      ...deps,
      legalActLoader: undefined,
      searchEngineUp: false,
      isApiKeyAuthorized: () => false,
    }) as Record<string, Record<string, (parent: null, args: unknown) => Promise<unknown>>>;
    const tool = makeParliamentMcpTools({ ...deps, clientBaseUrl: 'https://example.invalid' }).find(
      (t) => t.name === 'search_parliament_speeches'
    )!;
    const failure: unknown = await resolvers['Query']!['parliamentSpeechSearch']!(null, {
      q,
    }).catch((error: unknown) => error);
    expect(failure).toMatchObject({
      extensions: { code: 'SEARCH_UNAVAILABLE', docType: 'parliament-speeches' },
    });
    const result = await tool.handler({ q, sort: 'best_match' });
    expect(result).toMatchObject({
      ok: false,
      errorCode: 'SEARCH_UNAVAILABLE',
      meta: { docType: 'parliament-speeches' },
    });
    for (const token of [hash, q, body.reason, index])
      expect(JSON.stringify([failure, result])).not.toContain(token);
  });

  it('refuses other mappings and incomplete or invalid stamps', async () => {
    for (const bad of [
      null,
      {},
      { other: mapping },
      { ...root, other: mapping },
      { [index]: {} },
      { [index]: { mappings: {} } },
      ...[
        {},
        { ...meta, index_contract: 'parliament-speeches/2' },
        { ...meta, built_at: undefined },
        { ...meta, synced_at: undefined },
        { ...meta, built_at: '2026-02-31T12:00:00Z' },
        { ...meta, synced_at: 'bad' },
        { ...meta, synced_at: 42 },
      ].map((value) => ({ [index]: { mappings: { _meta: value } } })),
    ]) {
      expect((await engine(complete, bad).rank(q, {}))._unsafeUnwrapErr().type).toBe(
        'SearchUnavailable'
      );
    }
  });

  it('retains a refusal for 30 seconds, success for five minutes and recomputes age on every result', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(Date.parse(asOf) + 3_550_000);
    let reads = 0;
    const search = makeSpeechSearch({
      index,
      staleHours: 1,
      client: clientFor((method) => {
        if (method === 'POST') return { ...complete, hits: { hits: [] } };
        reads++;
        return reads === 1 ? {} : root;
      }),
    });
    expect((await search.rank(q, {})).isErr()).toBe(true);
    vi.advanceTimersByTime(29_999);
    expect((await search.rank(q, {})).isErr()).toBe(true);
    vi.advanceTimersByTime(1);
    expect((await search.rank(q, {}))._unsafeUnwrap()).toEqual({ hits: [], asOf, stale: false });
    vi.advanceTimersByTime(299_999);
    expect((await search.rank(q, {}))._unsafeUnwrap().stale).toBe(true);
    expect(reads).toBe(2);
    vi.advanceTimersByTime(1);
    await search.rank(q, {});
    expect(reads).toBe(3);
  });

  it('shares one mapping read and does not remember a failed one', async () => {
    let reads = 0;
    let answer: unknown = null;
    const search = makeSpeechSearch({
      index,
      client: clientFor((method) => {
        if (method === 'POST') return complete;
        reads++;
        return answer;
      }),
    });
    expect((await search.rank(q, {})).isErr()).toBe(true);
    answer = root;
    const both = await Promise.all([search.rank(q, {}), search.rank(q, {})]);
    expect(both.every((result) => result.isOk())).toBe(true);
    expect(reads).toBe(2);
  });

  it('rejects incomplete or malformed results as a whole', async () => {
    for (const bad of [
      null,
      {},
      { ...complete, timed_out: true },
      { ...complete, timed_out: undefined },
      { ...complete, error: { reason: q + hash } },
      { ...complete, terminated_early: true },
      { ...complete, terminated_early: 'false' },
      ...[
        undefined,
        {},
        { ...shards, failed: 1 },
        { ...shards, total: 2 },
        { ...shards, successful: 0 },
        { ...shards, skipped: -1 },
      ].map((_shards) => ({ ...complete, _shards })),
      ...[
        null,
        {},
        [hit, hit],
        [{ ...hit, _index: 'other' }],
        Array(201).fill(hit),
        [hit, null],
        [{ _id: 's' }],
        [{ ...hit, _id: '' }],
        [{ ...hit, _source: { text_hash: hash } }],
        [{ ...hit, _source: { ...hit._source, text_hash: 'a' } }],
      ].map((hits) => ({ ...complete, hits: { hits } })),
    ]) {
      const failure = (await engine(bad).rank(q, {}))._unsafeUnwrapErr();
      expect(failure).toEqual({
        type: 'SearchUnavailable',
        message: 'parliamentary speech search is unavailable: engine failed',
        docType: 'parliament-speeches',
      });
    }
  });

  it('keeps the fragments it has when a row of the page is gone from the index', async () => {
    const one = { _id: 's', highlight: { text: ['\uE000text\uE001'] } };
    const found = await engine({ ...complete, hits: { hits: [one] } }).fragments(q, ['s', 't']);
    expect([...found.keys()]).toEqual(['s']);
  });

  it('discards all fragments on incomplete answers, unknown keys, duplicates or malformed highlights', async () => {
    const first = { _id: 's', highlight: { text: ['\uE000text\uE001'] } };
    for (const bad of [
      { ...complete, timed_out: true },
      ...[first, { _id: 'other' }, { _id: 't', highlight: { text: 42 } }, null].map((second) => ({
        ...complete,
        hits: { hits: [first, second] },
      })),
    ]) {
      expect((await engine(bad).fragments(q, ['s', 't'])).size).toBe(0);
    }
    const unavailable = makeSpeechSearch({
      index,
      client: clientFor(() => {
        throw new Error(q + hash);
      }),
    });
    expect((await unavailable.fragments(q, ['s'])).size).toBe(0);
    expect(JSON.stringify((await unavailable.rank(q, {}))._unsafeUnwrapErr())).not.toContain(q);
  });
});

describe('OpenSearch JSON exchange', () => {
  it('destroys a busy request at the deadline', async () => {
    vi.useFakeTimers();
    const res = new EventEmitter();
    let destroyed = false;
    const client = makeOpenSearchClient({ url: 'https://example.invalid' }, (_options, receive) => {
      receive(res as IncomingMessage);
      return Object.assign(new EventEmitter(), {
        end: () => undefined,
        destroy: () => {
          destroyed = true;
        },
      }) as unknown as ClientRequest;
    });
    const answer = client.requestJson('POST', '/search', { q }, 3000);
    for (let i = 0; i < 3; i++) {
      vi.advanceTimersByTime(999);
      res.emit('data', Buffer.from(q));
    }
    expect(destroyed).toBe(false);
    vi.advanceTimersByTime(3);
    expect(destroyed).toBe(true);
    expect((await answer)._unsafeUnwrapErr().message).toBe('opensearch POST');
  });

  it('returns parsed JSON and keeps only operation and status on errors', async () => {
    for (const [status, payload] of [
      [200, '{"ok":true}'],
      [503, JSON.stringify({ q, hash })],
      [200, q + hash],
    ] as const) {
      const client = makeOpenSearchClient(
        { url: 'https://example.invalid' },
        (_options, receive) => {
          const res = Object.assign(new EventEmitter(), { statusCode: status });
          const end = () => {
            receive(res as IncomingMessage);
            res.emit('data', Buffer.from(payload));
            res.emit('end');
          };
          return Object.assign(new EventEmitter(), { end }) as unknown as ClientRequest;
        }
      );
      const result = await client.requestJson('POST', '/search', { q }, 3000);
      if (payload === '{"ok":true}')
        expect(result._unsafeUnwrap()).toEqual({ status, body: { ok: true } });
      else {
        const failure = result._unsafeUnwrapErr();
        expect(failure.message).toBe('opensearch POST ' + String(status));
        for (const value of [q, hash, 'example.invalid', payload])
          expect(JSON.stringify(failure)).not.toContain(value);
      }
    }
  });
});
