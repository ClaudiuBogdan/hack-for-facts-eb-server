/**
 * Kernel — Meili client `searchEntities` + the (non-exported) `mapHit`, tested
 * THROUGH the public client by stubbing global `fetch`.
 *
 * Asserts the request contract (`showRankingScore`, filter/facets/limit/offset
 * passthrough, NO `attributesToHighlight`), the degrade signal (any non-OK
 * response — including an `index_not_found` body — surfaces as `err`), and the
 * hit mapping (subtitle→snippet, _rankingScore→score, doc_type from the doc,
 * `attrs` = the WHOLE raw hit, tolerant of missing fields — including the
 * retired per-source doc shape, pinned through the live method).
 * The fixture must be generated under C collation (prod's).
 */

import { createHash } from 'node:crypto';

import { fromThrowable } from 'neverthrow';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { validEntityTags, buildEntitiesFilter } from '@/modules/shared/core/filters/meili-array.js';
import { parseGenerationControl } from '@/modules/shared/core/search-generation.js';
import { makeMeiliClient } from '@/modules/shared/shell/clients/meili-client.js';

import { nonPublicAttrs } from './search-fixtures.js';
import fixture from '../../fixtures/palette-generation.json' with { type: 'json' };

/** Result-based JSON parse (the codebase bans bare `JSON.parse`). */
const safeJsonParse = fromThrowable(JSON.parse);

const HOST = 'http://meili.test';
const KEY = 'search-key';

const client = makeMeiliClient({ host: HOST, apiKey: KEY });

/** Build a `fetch` Response-like object the client consumes (json + text). */
const jsonResponse = (body: unknown, ok = true, status = 200): Response =>
  ({
    ok,
    status,
    json: async () => body,
    text: async () => JSON.stringify(body),
  }) as unknown as Response;

const errorResponse = (status: number, text: string): Response =>
  ({
    ok: false,
    status,
    json: async () => ({}),
    text: async () => text,
  }) as unknown as Response;

let fetchSpy: ReturnType<typeof vi.fn>;

beforeEach(() => {
  fetchSpy = vi.fn();
  vi.stubGlobal('fetch', fetchSpy);
});

afterEach(() => {
  vi.unstubAllGlobals();
});

/** Parse the request body of the first fetch call. */
const firstBody = (): Record<string, unknown> => {
  const init = fetchSpy.mock.calls[0]?.[1] as RequestInit;
  const parsed = safeJsonParse(init.body as string);
  expect(parsed.isOk()).toBe(true);
  return parsed._unsafeUnwrap() as Record<string, unknown>;
};

// ─────────────────────────────────────────────────────────────────────────────
// Request contract
// ─────────────────────────────────────────────────────────────────────────────

describe('searchEntities — request contract', () => {
  it('targets the per-index search URL with the bearer key', async () => {
    fetchSpy.mockResolvedValue(jsonResponse({ hits: [] }));
    await client.searchEntities('acme', 'entities', { limit: 20 });

    const url = fetchSpy.mock.calls[0]?.[0] as string;
    const init = fetchSpy.mock.calls[0]?.[1] as RequestInit;
    expect(url).toBe(`${HOST}/indexes/entities/search`);
    expect(init.method).toBe('POST');
    expect((init.headers as Record<string, string>)['Authorization']).toBe(`Bearer ${KEY}`);
  });

  it('always sets showRankingScore:true and NEVER requests attributesToHighlight', async () => {
    fetchSpy.mockResolvedValue(jsonResponse({ hits: [] }));
    await client.searchEntities('acme', 'entities', { limit: 20 });

    const body = firstBody();
    expect(body['showRankingScore']).toBe(true);
    expect(body).not.toHaveProperty('attributesToHighlight');
  });

  it('preserves public filters, facets, limit and offset', async () => {
    fetchSpy.mockResolvedValue(jsonResponse({ hits: [] }));
    const filter = ['privacy_class = "public"', 'doc_type IN ["company"]'];
    await client.searchEntities('acme', 'entities', {
      filter,
      facets: ['doc_type'],
      limit: 10,
      offset: 30,
    });

    const body = firstBody();
    expect(body['q']).toBe('acme');
    expect(body['filter']).toEqual(filter);
    expect(body['facets']).toEqual(['doc_type']);
    expect(body['limit']).toBe(10);
    expect(body['offset']).toBe(30);
  });

  it.each([
    'privacy_class = "public" OR privacy_class = "restricted"',
    'privacy_class != "public"',
  ])('ANDs a separate public term with %s', async (clause) => {
    fetchSpy.mockResolvedValue(jsonResponse({ hits: [] }));
    await client.searchEntities('demo', 'entities', { limit: 5, filter: [clause] });
    expect(firstBody()['filter']).toEqual(['privacy_class = "public"', clause]);
  });

  it('refuses nested OR arrays and bare strings before sending', async () => {
    for (const filter of [
      [['privacy_class = "public"', 'privacy_class = "restricted"']],
      'privacy_class = "public"',
    ]) {
      const result = await client.searchEntities('demo', 'entities', { limit: 5, filter });
      expect(result.isErr()).toBe(true);
    }
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('rejects the entire page when any hit is malformed or lacks the public label', async () => {
    for (const hit of [...nonPublicAttrs, null, [], 'invalid', 1]) {
      fetchSpy.mockResolvedValue(
        jsonResponse({
          hits: [{ id: 'visible', privacy_class: 'public' }, hit],
          facetDistribution: { doc_type: { mo_act: 98765 } },
          estimatedTotalHits: 98765,
        })
      );
      const result = await client.searchEntities('demo', 'entities', { limit: 2 });
      expect(result._unsafeUnwrapErr().message).toBe('meilisearch entities invalid response');
      expect(JSON.stringify(result)).not.toContain('98765');
    }
  });

  it('pins public without a caller filter and omits optional facets and offset', async () => {
    fetchSpy.mockResolvedValue(jsonResponse({ hits: [] }));
    await client.searchEntities('acme', 'entities', { limit: 20 });

    const body = firstBody();
    expect(body['filter']).toEqual(['privacy_class = "public"']);
    expect(body).not.toHaveProperty('facets');
    expect(body).not.toHaveProperty('offset');
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// Degrade signal — any non-OK response is an err
// ─────────────────────────────────────────────────────────────────────────────

describe('searchEntities — degrade signal', () => {
  it('reports HTTP status without reading an error body', async () => {
    const response = new Response('BODY_SENTINEL', { status: 403 });
    fetchSpy.mockResolvedValue(response);
    const result = await client.searchEntities('demo', 'entities', { limit: 5 });
    expect(result._unsafeUnwrapErr().message).toBe('meilisearch entities 403');
    expect(response.bodyUsed).toBe(false);
  });

  it('keeps parse and network messages and causes out of search errors', async () => {
    fetchSpy
      .mockResolvedValueOnce(new Response('BODY_SENTINEL'))
      .mockRejectedValueOnce(new Error('BODY_SENTINEL'));
    for (let i = 0; i < 2; i++) {
      const error = (
        await client.searchEntities('demo', 'entities', { limit: 5 })
      )._unsafeUnwrapErr();
      expect(error.message).toBe('meilisearch entities request failed');
      expect(error).toHaveProperty('cause', undefined);
      expect(JSON.stringify(error)).not.toContain('BODY_SENTINEL');
    }
  });

  it('surfaces a 503 as an Upstream err (not an empty ok)', async () => {
    fetchSpy.mockResolvedValue(errorResponse(503, 'service unavailable'));
    const res = await client.searchEntities('acme', 'entities', { limit: 20 });

    expect(res.isErr()).toBe(true);
    expect(res._unsafeUnwrapErr().type).toBe('Upstream');
  });

  it('surfaces an index_not_found 404 body as an err (degrade — never silent empty)', async () => {
    fetchSpy.mockResolvedValue(
      errorResponse(404, '{"code":"index_not_found","message":"Index `entities` not found."}')
    );
    const res = await client.searchEntities('acme', 'entities', { limit: 20 });

    expect(res.isErr()).toBe(true);
    expect(res._unsafeUnwrapErr().type).toBe('Upstream');
  });

  it('surfaces a thrown fetch (network/timeout) as an Upstream err', async () => {
    fetchSpy.mockRejectedValue(new Error('AbortError: timed out'));
    const res = await client.searchEntities('acme', 'entities', { limit: 20 });

    expect(res.isErr()).toBe(true);
    expect(res._unsafeUnwrapErr().type).toBe('Upstream');
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// mapHit (through searchEntities)
// ─────────────────────────────────────────────────────────────────────────────

describe('searchEntities — mapHit', () => {
  it('maps subtitle→snippet, _rankingScore→score, doc_type from the doc, attrs = whole hit', async () => {
    const rawHit = {
      id: 'company:42',
      doc_id: 'company:42',
      doc_type: 'company',
      title: 'ACME SRL',
      subtitle: 'CUI 42 · Cluj',
      county_name: 'Cluj',
      url: 'https://example.test/acme',
      rank_boost: 12,
      identifiers: ['42', 99, 'J12/345/2001'],
      roles: ['company', 'pnrr_entity'],
      is_active: true,
      _rankingScore: 0.87,
      privacy_class: 'public',
      attrs: { kind: 'srl', status: 'active' },
    };
    fetchSpy.mockResolvedValue(
      jsonResponse({
        hits: [rawHit],
        facetDistribution: { doc_type: { company: 1 } },
        estimatedTotalHits: 1,
      })
    );

    const res = await client.searchEntities('acme', 'entities', { limit: 20 });
    const hit = res._unsafeUnwrap().hits[0]!;

    expect(hit.id).toBe('company:42');
    expect(hit.docType).toBe('company');
    expect(hit.title).toBe('ACME SRL');
    expect(hit.snippet).toBe('CUI 42 · Cluj'); // subtitle preferred over body
    expect(hit.subtitle).toBe('CUI 42 · Cluj');
    expect(hit.score).toBe(0.87);
    expect(hit.source).toBe('meili');
    expect(hit.countyName).toBe('Cluj');
    expect(hit.url).toBe('https://example.test/acme');
    expect(hit.rankBoost).toBe(12);
    // identifiers keeps every searchable form; cuis is the all-numeric subset so
    // a CUI-spine deep-link never receives an ONRC number. Non-strings dropped.
    expect(hit.identifiers).toEqual(['42', 'J12/345/2001']);
    expect(hit.cuis).toEqual(['42']);
    expect(hit.roles).toEqual(['company', 'pnrr_entity']);
    expect(hit.isActive).toBe(true);
    // `attrs` is the WHOLE raw hit (companies-repo + the MCP whitelist rely on it).
    expect(hit.attrs).toEqual(rawHit);
    expect(hit.attrs['privacy_class']).toBe('public');
    expect(hit.attrs['attrs']).toEqual({ kind: 'srl', status: 'active' });
  });

  it('passes the facet distribution + estimatedTotalHits through', async () => {
    fetchSpy.mockResolvedValue(
      jsonResponse({
        hits: [],
        facetDistribution: { doc_type: { company: 5, bill: 3 } },
        estimatedTotalHits: 8,
      })
    );
    const res = await client.searchEntities('acme', 'entities', { limit: 20 });
    const value = res._unsafeUnwrap();
    expect(value.facetDistribution).toEqual({ doc_type: { company: 5, bill: 3 } });
    expect(value.estimatedTotalHits).toBe(8);
  });

  it('defaults facetDistribution to {} and estimatedTotalHits to hit count when absent', async () => {
    fetchSpy.mockResolvedValue(
      jsonResponse({
        hits: [
          { privacy_class: 'public', id: 'a' },
          { privacy_class: 'public', id: 'b' },
        ],
      })
    );
    const res = await client.searchEntities('acme', 'entities', { limit: 20 });
    const value = res._unsafeUnwrap();
    expect(value.facetDistribution).toEqual({});
    expect(value.estimatedTotalHits).toBe(2);
  });

  it('tolerates a hit missing every optional field (falls back to the doc-type defaults)', async () => {
    fetchSpy.mockResolvedValue(jsonResponse({ hits: [{ privacy_class: 'public' }] }));
    const res = await client.searchEntities('acme', 'entities', { limit: 20 });
    const hit = res._unsafeUnwrap().hits[0]!;

    expect(hit.id).toBe('');
    expect(hit.docType).toBe('entities'); // falls back to the index uid
    expect(hit.title).toBe('');
    expect(hit.snippet).toBeNull();
    expect(hit.score).toBeNull();
    expect(hit.attrs).toEqual({ privacy_class: 'public' });
    expect(hit).not.toHaveProperty('subtitle');
    expect(hit).not.toHaveProperty('countyName');
    expect(hit).not.toHaveProperty('cuis');
  });

  it('coerces a numeric id to string and slices a long body into the snippet', async () => {
    const longBody = 'x'.repeat(500);
    fetchSpy.mockResolvedValue(
      jsonResponse({ hits: [{ privacy_class: 'public', id: 7, name: 'Fallback', body: longBody }] })
    );
    const res = await client.searchEntities('acme', 'entities', { limit: 20 });
    const hit = res._unsafeUnwrap().hits[0]!;

    expect(hit.id).toBe('7');
    expect(hit.title).toBe('Fallback'); // name → title fallback
    expect(hit.snippet).toBe('x'.repeat(200)); // body sliced to 200
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// Retired-shape tolerance — mapHit through searchEntities
// ─────────────────────────────────────────────────────────────────────────────

describe('searchEntities — retired per-source doc shape tolerance', () => {
  // multiSearch and its suite were removed 2026-08-26 (zero production
  // callers after the companies-repo re-point). mapHit deliberately still
  // tolerates the retired shape (body, no doc_type, cuis) so a mispointed
  // index degrades to partial hits rather than throwing — pinned here through
  // the live method.
  it('maps a retired-shape doc: attrs carries the raw hit, docType falls back to the index uid', async () => {
    fetchSpy.mockResolvedValue(
      jsonResponse({
        hits: [{ privacy_class: 'public', id: 'org:1', name: 'ACME', cui: '42', body: 'a body' }],
        estimatedTotalHits: 1,
      })
    );

    const res = await client.searchEntities('acme', 'organizations', { limit: 10 });
    const hit = res._unsafeUnwrap().hits[0]!;

    expect(hit.attrs['cui']).toBe('42');
    expect(hit.docType).toBe('organizations'); // no doc_type on the doc → index uid
    expect(hit.title).toBe('ACME'); // name fallback
    expect(hit.snippet).toBe('a body'); // body fallback when no subtitle
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// healthCheck
// ─────────────────────────────────────────────────────────────────────────────

describe('healthCheck', () => {
  it('returns ok when /health is 200', async () => {
    fetchSpy.mockResolvedValue(jsonResponse({}));
    const res = await client.healthCheck();
    expect(res.isOk()).toBe(true);
    expect(fetchSpy.mock.calls[0]?.[0]).toBe(`${HOST}/health`);
  });

  it('returns an err when /health is non-OK', async () => {
    fetchSpy.mockResolvedValue(errorResponse(503, 'down'));
    const res = await client.healthCheck();
    expect(res.isErr()).toBe(true);
    expect(res._unsafeUnwrapErr().type).toBe('Upstream');
  });

  it('returns an err when /health throws', async () => {
    fetchSpy.mockRejectedValue(new Error('unreachable'));
    const res = await client.healthCheck();
    expect(res.isErr()).toBe(true);
  });
});

it('preserves INS matrix keys and identifiers without inventing a CUI', async () => {
  fetchSpy.mockResolvedValue(
    jsonResponse({
      hits: [
        {
          privacy_class: 'public',
          id: 'ins_dataset_POP107D_digest',
          doc_type: 'ins_dataset',
          doc_key: 'POP107D',
          title: 'Populatia dupa domiciliu',
          subtitle: 'INS TEMPO · POP107D',
          identifiers: ['POP107D'],
          roles: [],
          entity_tags: [],
          is_uat: null,
          is_active: true,
          url: '/statistici/seturi/POP107D',
        },
      ],
    })
  );
  const result = await client.searchEntities('POP107D', 'entities', { limit: 8 });
  expect(result._unsafeUnwrap().hits[0]).toMatchObject({
    docType: 'ins_dataset',
    docKey: 'POP107D',
    identifiers: ['POP107D'],
    cuis: [],
    roles: [],
    entityTags: [],
    isUat: null,
    url: '/statistici/seturi/POP107D',
  });
});

// Regression: registry numbers can be numeric, but an explicit no-CUI identity must win.
it('preserves an explicit empty CUI list and registry metadata', async () => {
  fetchSpy.mockResolvedValueOnce(
    jsonResponse({
      hits: [
        {
          privacy_class: 'public',
          id: 'registry',
          doc_type: 'ngo',
          doc_key: 'registry:12345',
          title: 'Registry only',
          identifiers: ['12345'],
          cuis: [],
          entity_tags: ['source::rnong'],
          ngo_registry_number: '12345',
          ngo_registry_status: 'Radiat',
          ngo_source_snapshot_id: 'snapshot',
        },
      ],
      estimatedTotalHits: 1,
    })
  );
  const result = await client.searchEntities('12345', 'entities', { limit: 10 });
  expect(result._unsafeUnwrap().hits[0]).toMatchObject({
    cuis: [],
    ngoRegistryNumber: '12345',
    ngoRegistryStatus: 'Radiat',
    ngoSourceSnapshotId: 'snapshot',
  });
});

it('accepts the registry source scope through the actual search filter contract', () => {
  expect(validEntityTags(['source::rnong'])).toBe(true);
  expect(validEntityTags(['rnong'])).toBe(false);
  expect(buildEntitiesFilter({ entityTags: ['source::rnong'] })).toContain(
    'entity_tags IN ["source::rnong"]'
  );
});

it('maps a null activity to unknown (null), never to absent or inactive', async () => {
  fetchSpy.mockResolvedValue(
    jsonResponse({
      hits: [{ privacy_class: 'public', id: 'company_1', doc_type: 'company', is_active: null }],
    })
  );
  const hit = (await client.searchEntities('x', 'entities', { limit: 1 }))._unsafeUnwrap().hits[0];
  expect(hit?.isActive).toBeNull();
});

describe('readGenerationControl', () => {
  const { header, ...payload } = fixture;
  const { control } = payload;
  const read = async () => client.readGenerationControl?.('entities');

  it('uses only the fixed internal request and returns the complete writer control', async () => {
    expect(header.sha256).toBe('f8911e807abd2b48fd4869b1946f4d43cbe860086fcd1ba4dee7163ce13d7f5b');
    expect(createHash('sha256').update(JSON.stringify(payload)).digest('hex')).toBe(header.sha256);
    fetchSpy.mockResolvedValue(jsonResponse({ hits: [control] }));
    const configured = makeMeiliClient({ host: HOST, apiKey: KEY, policy: 'prefix-all' });
    const raw = (await configured.readGenerationControl?.('entities'))?._unsafeUnwrap();
    expect(raw).toBe(control);
    expect(parseGenerationControl(raw).state).toBe('valid');
    expect(fetchSpy).toHaveBeenCalledTimes(1);
    expect(fetchSpy).toHaveBeenCalledWith(
      `${HOST}/indexes/entities/search`,
      expect.objectContaining({
        method: 'POST',
        redirect: 'manual',
        headers: { Authorization: `Bearer ${KEY}`, 'Content-Type': 'application/json' },
        signal: expect.any(AbortSignal),
      })
    );
    expect(firstBody()).toStrictEqual({
      q: '',
      filter: 'doc_type = "palette_generation_control" AND privacy_class = "internal"',
      limit: 2,
      attributesToRetrieve: ['*'],
    });
  });

  it('preserves extra fields for the strict validator to reject', async () => {
    fetchSpy.mockResolvedValue(jsonResponse({ hits: [{ ...control, title: 'unexpected' }] }));
    expect(parseGenerationControl((await read())?._unsafeUnwrap()).state).toBe('malformed');
  });

  it('returns no control only for an empty hits array', async () => {
    fetchSpy.mockResolvedValue(jsonResponse({ hits: [] }));
    expect((await read())?._unsafeUnwrap()).toBeNull();
  });

  it.each([
    { hits: [control, control] },
    { hits: [{ ...control, id: 'wrong' }] },
    { hits: [{ ...control, doc_key: 'wrong' }] },
    { hits: [null] },
    { hits: 'invalid' },
    {},
    null,
  ])('rejects malformed or ambiguous results (case %#)', async (body) => {
    fetchSpy.mockResolvedValue(jsonResponse(body));
    expect((await read())?._unsafeUnwrapErr().type).toBe('Upstream');
  });

  it.each([302, 401, 403, 404, 503])('surfaces HTTP %i without the body', async (status) => {
    fetchSpy.mockResolvedValue(
      jsonResponse({ code: 'index_not_found', message: 'private detail' }, false, status)
    );
    const error = (await read())?._unsafeUnwrapErr();
    expect(error?.message).toBe(`meilisearch generation control ${String(status)}`);
    expect(JSON.stringify(error)).not.toContain('private detail');
  });

  it('does not expose malformed JSON or network errors', async () => {
    fetchSpy
      .mockResolvedValueOnce(new Response('private detail'))
      .mockRejectedValueOnce(new Error('private detail'));
    for (const result of [await read(), await read()]) {
      const error = result?._unsafeUnwrapErr();
      expect(error?.message).toBe('meilisearch generation control request failed');
      expect(JSON.stringify(error)).not.toContain('private detail');
    }
  });

  it('aborts the marker request at the same one-second deadline', async () => {
    const timeout = vi.spyOn(AbortSignal, 'timeout');
    try {
      vi.stubGlobal(
        'fetch',
        (_url: string, init: RequestInit) =>
          new Promise<Response>((_resolve, reject) => {
            init.signal?.addEventListener(
              'abort',
              () => {
                reject(new Error('timeout'));
              },
              { once: true }
            );
          })
      );
      expect((await read())?._unsafeUnwrapErr().type).toBe('Upstream');
      expect(timeout).toHaveBeenCalledWith(1000);
    } finally {
      timeout.mockRestore();
    }
  });
});
