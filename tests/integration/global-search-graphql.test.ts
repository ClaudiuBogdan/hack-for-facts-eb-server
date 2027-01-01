/**
 * Integration — kernel `searchEntities` GraphQL resolver (foundation §6.2, T3).
 *
 * The kernel search deps (meiliClient / identityRepo / cache /
 * rateLimiter) are wired INSIDE `makeKernel` from config, not through the
 * `createApp` deps seam — so this drives the resolver via `makeKernelResolvers`
 * with fakes (the same seam the kernel uses), exercising the resolver-level
 * behaviors that the unit usecase test can't:
 *  - rate-limit (`rateLimiter.consume`) runs BEFORE `cache.wrap`;
 *  - exhaustion throws a GraphQLError with `extensions.code = 'RATE_LIMITED'`;
 *  - results are cached (a second identical call skips the usecase);
 *  - the cache key is a structured JSON signature (no `q="a|b"` collision).
 *
 * The SDL is asserted separately (it exposes facets/estimatedTotalHits/the new
 * SearchHit fields, and does NOT expose visibility/attrs on SearchHit).
 */

import { makeExecutableSchema } from '@graphql-tools/schema';
import {
  GraphQLError,
  buildSchema,
  graphql,
  type GraphQLObjectType,
  type GraphQLResolveInfo,
} from 'graphql';
import { err, ok } from 'neverthrow';
import { describe, expect, it, vi } from 'vitest';

import {
  finalizeOwningResults,
  makeRequestOwningResultGuard,
} from '@/app/companies-graphql-access.js';
import { serviceUnavailable, upstreamError } from '@/modules/shared/core/errors.js';
import {
  OWNING_RESULT_GUARD,
  makeKernelResolvers,
  type KernelResolverDeps,
} from '@/modules/shared/shell/graphql/resolvers.js';
import { baseTypeDefs } from '@/modules/shared/shell/graphql/typedefs.js';
import { createCache, type KernelCache } from '@/modules/shared/shell/middleware/cache.js';

import { noNaturalPersonForms } from '../fixtures/natural-person-forms.js';
import {
  CONTROL_A,
  ngoHit,
  recordingCompanies,
  staleCompanyHit,
  nonPublicAttrs,
  strayControl,
} from '../unit/global-search/search-fixtures.js';

import type {
  FlowSummary,
  Organization,
  SourcePresence,
  Territory,
  SearchHit,
} from '@/modules/shared/core/types.js';
import type { GlobalSearchDeps } from '@/modules/shared/core/usecases/global-search.js';
import type {
  RateLimiter,
  RateLimitResult,
} from '@/modules/shared/shell/middleware/rate-limiter.js';

// ─────────────────────────────────────────────────────────────────────────────
// Fakes
// ─────────────────────────────────────────────────────────────────────────────

/** A non-identity document (no company contribution to hydrate). */
const makeHit = (over: Partial<SearchHit> = {}): SearchHit => ({
  id: 'bill:1',
  docType: 'bill',
  title: 'Proiect de lege',
  snippet: null,
  score: 0.9,
  source: 'meili',
  attrs: { privacy_class: 'public' },
  ...over,
});

/** A cache that records calls and actually wraps (so we can assert call order + memoization). */
const makeRecordingCache = (): KernelCache & { wrapCalls: string[] } => {
  const store = new Map<string, unknown>();
  const wrapCalls: string[] = [];
  return {
    wrapCalls,
    get: (k) => store.get(k),
    set: (k, v) => store.set(k, v),
    invalidateByPrefix: () => undefined,
    async wrap<T>(
      key: string,
      compute: () => Promise<T>,
      shouldCache?: (value: T) => boolean
    ): Promise<T> {
      wrapCalls.push(key);
      if (store.has(key)) return store.get(key) as T;
      const v = await compute();
      // HONOUR the predicate. A fake that always stored would report a cache hit
      // for a degraded answer, letting "never cache a transient" pass here while
      // production violated it.
      if (shouldCache === undefined || shouldCache(v)) store.set(key, v);
      return v;
    },
  };
};

const allow: RateLimitResult = { allowed: true, retryAfterMs: 0, remaining: 29 };
const deny: RateLimitResult = { allowed: false, retryAfterMs: 5000, remaining: 0 };

const makeDeps = (opts: {
  hits?: readonly SearchHit[];
  rateLimiter?: RateLimiter;
  cache?: KernelCache;
  searchSpy?: ReturnType<typeof vi.fn>;
  companies?: ReturnType<typeof recordingCompanies>;
  naturalPersonForms?: GlobalSearchDeps['naturalPersonForms'];
  readSearchRefreshOverdue?: KernelResolverDeps['readSearchRefreshOverdue'];
}): { deps: KernelResolverDeps; cache: KernelCache } => {
  const searchEntities =
    opts.searchSpy ??
    vi.fn(async () =>
      ok({
        hits: opts.hits ?? [makeHit()],
        facetDistribution: {},
        estimatedTotalHits: (opts.hits ?? [makeHit()]).length,
      })
    );
  // Generation A is witnessed; the company port answers scope A.
  const globalSearchDeps: GlobalSearchDeps = {
    meiliClient: { searchEntities, readGenerationControl: async () => ok(CONTROL_A) } as never,
    meiliIndexes: ['entities'],
    naturalPersonForms: opts.naturalPersonForms ?? noNaturalPersonForms,
    companySearch: (opts.companies ?? recordingCompanies({})).port,
  };
  const cache = opts.cache ?? makeRecordingCache();
  const rateLimiter = opts.rateLimiter ?? { consume: () => allow };

  const deps = {
    entity360Deps: {} as never,
    globalSearchDeps,
    identityRepo: {} as never,
    flowsRepo: {} as never,
    registry: {} as never,
    health: async () => 'ok',
    cache,
    rateLimiter,
    readSearchRefreshOverdue: opts.readSearchRefreshOverdue ?? (async () => false),
  } as KernelResolverDeps;
  return { deps, cache };
};

interface SearchResolvers {
  Query: {
    searchEntities: (
      root: unknown,
      args: Record<string, unknown>,
      context: unknown,
      info?: GraphQLResolveInfo
    ) => Promise<{
      engine: string;
      degraded: boolean;
      hits: readonly SearchHit[];
      estimatedTotalHits: number;
      companyContribution: string;
    }>;
  };
}

const resolver = (deps: KernelResolverDeps): SearchResolvers['Query']['searchEntities'] =>
  (makeKernelResolvers(deps) as unknown as SearchResolvers).Query.searchEntities;

const ctx = (address = '1.2.3.4'): unknown => ({
  reply: { request: { headers: { 'cf-connecting-ip': address } } },
});

// ─────────────────────────────────────────────────────────────────────────────
// Happy path
// ─────────────────────────────────────────────────────────────────────────────

describe('searchEntities resolver — happy path', () => {
  it.each(['cold', 'cached'])(
    'degrades a %s unsafe page without counts or continuation',
    async (path) => {
      for (const unsafe of [
        strayControl,
        ...nonPublicAttrs.map((attrs) => makeHit({ attrs, id: 'hidden' })),
      ]) {
        const hits = [makeHit()];
        const page = {
          hits,
          facetDistribution: { doc_type: { mo_act: 98765 } },
          estimatedTotalHits: 98765,
        };
        const searchSpy = vi.fn(async () => ok(page));
        const { deps } = makeDeps({ searchSpy });
        const run = () => resolver(deps)(null, { q: 'demo', limit: 2 }, ctx());
        if (path === 'cached') {
          expect((await run()).degraded).toBe(false);
        }
        // Corrupt the candidate array held by the recording cache after admission.
        hits.push(unsafe);
        for (let attempt = 0; attempt < 2; attempt++) {
          const result = await run();
          expect(result).toMatchObject({
            degraded: true,
            hits: [],
            facets: [],
            estimatedTotalHits: 0,
            generation: null,
            continuation: { candidatesReturned: 0, nextOffset: null },
          });
          expect(JSON.stringify(result)).not.toMatch(
            /palette_generation_control|CONTROL_SENTINEL|98765/u
          );
        }
        // Bad cold responses are never cached. Warm reads exercised the cached object.
        expect(searchSpy).toHaveBeenCalledTimes(path === 'cached' ? 1 : 2);
      }
    }
  );

  it('returns the global-search result', async () => {
    const { deps } = makeDeps({ hits: [makeHit({ id: 'company:9' })] });
    const result = await resolver(deps)(null, { q: 'acme' }, ctx());

    expect(result.engine).toBe('meili');
    expect(result.hits).toHaveLength(1);
    expect(result.hits[0]!.id).toBe('company:9');
    expect(result.estimatedTotalHits).toBe(1);
  });

  it('serves a hit of a natural-person form with its masked name, on a cached page too', async () => {
    const document = staleCompanyHit();
    const soleTrader: SearchHit = {
      ...document,
      attrs: { ...document.attrs, company_name: 'TESTESCU FICTIV PFA', company_legal_form: 'PFA' },
    };
    const { deps } = makeDeps({
      hits: [soleTrader, ngoHit()],
      naturalPersonForms: { naturalPersonCodes: async () => ok(new Set(['123'])) },
    });
    for (const request of ['the first request', 'the request answered from the cache']) {
      const result = await resolver(deps)(null, { q: 'fictiv testescu' }, ctx());
      const masked = result.hits.find((hit) => hit.docKey === '123');
      expect(masked?.title, request).toBe('T*** F*** PFA');
      expect(masked?.company?.name).toBe('T*** F*** PFA');
      expect(JSON.stringify(result.hits)).not.toMatch(/TESTESCU|FICTIV|ACME OLD/u);
      // A hit of another form on the same page is served as before.
      expect(result.hits.some((hit) => hit.title === ngoHit().title)).toBe(true);
    }
  });
});

/**
 * The web client reads a search answer under a strict schema: a hit without the
 * fields below, or a company document without a whole company part, makes it
 * refuse the answer. A masked hit has to keep that shape.
 */
describe('searchEntities — a masked hit keeps the shape the web client reads', () => {
  /** What the client selects for a hit, and for its company part. */
  const HIT_FIELDS =
    'id docType title snippet score docId docKey subtitle countyName url cuis identifiers roles ' +
    'isActive isUat entityTags ngoRegistryNumber ngoRegistryStatus';
  const COMPANY_FIELDS =
    'registryState name nameSource legalForm countyCode countyName active identifiers';

  interface ClientHit {
    docType: string;
    title: string;
    docId: string | null;
    docKey: string | null;
    subtitle: string | null;
    url: string | null;
    cuis: string[] | null;
    company: {
      registryState: string;
      name: string;
      nameSource: string;
      identifiers: string[];
    } | null;
  }
  interface ClientAnswer {
    degraded: boolean;
    companyContribution: string;
    companyContributionReason: string | null;
    hits: ClientHit[];
  }

  const soleTraderNamed = (name: string): SearchHit => {
    const document = staleCompanyHit();
    return {
      ...document,
      attrs: { ...document.attrs, company_name: name, company_legal_form: 'PFA' },
    };
  };

  const ask = async (
    hits: readonly SearchHit[],
    naturalPersonForms: GlobalSearchDeps['naturalPersonForms'],
    q = 'testescu fictiv'
  ): Promise<ClientAnswer> => {
    const { deps } = makeDeps({ hits, naturalPersonForms });
    const schema = makeExecutableSchema({
      typeDefs: baseTypeDefs,
      resolvers: makeKernelResolvers(deps) as never,
      resolverValidationOptions: { requireResolversToMatchSchema: 'ignore' },
    });
    const response = await graphql({
      schema,
      source: `{ searchEntities(q: "${q}") { degraded companyContribution companyContributionReason
        hits { ${HIT_FIELDS} company { ${COMPANY_FIELDS} } } } }`,
      contextValue: ctx(),
    });
    expect(response.errors).toBeUndefined();
    return (response.data as { searchEntities: ClientAnswer }).searchEntities;
  };

  /** The client's rules for one company document. */
  const expectReadableCompanyDocument = (hit: ClientHit | undefined, cui: string): void => {
    expect(hit?.docType).toBe('company');
    expect(hit?.title.trim()).not.toBe('');
    // Its link is built from the code.
    expect(hit?.cuis).toEqual([cui]);
    expect(hit?.docKey).toBe(cui);
    expect(hit?.docId).toBe(`company:${cui}`);
    // A company document comes with its whole company part.
    expect(hit?.company).not.toBeNull();
    expect(['IN_EDITION', 'NOT_IN_EDITION']).toContain(hit?.company?.registryState);
    expect(['onrc_edition', 'core_organization']).toContain(hit?.company?.nameSource);
    expect(hit?.company?.name.trim()).not.toBe('');
    expect(Array.isArray(hit?.company?.identifiers)).toBe(true);
  };

  const persons = (...cuis: string[]): GlobalSearchDeps['naturalPersonForms'] => ({
    naturalPersonCodes: async () => ok(new Set(cuis)),
  });

  it('a masked company document: its code, its link fields and its whole company part', async () => {
    const answer = await ask([soleTraderNamed('TESTESCU FICTIV PFA')], persons('123'));
    expect(answer).toMatchObject({
      degraded: false,
      companyContribution: 'CURRENT',
      companyContributionReason: null,
    });
    const hit = answer.hits[0];
    expectReadableCompanyDocument(hit, '123');
    expect(hit?.title).toBe('T*** F*** PFA');
    expect(hit?.company?.name).toBe('T*** F*** PFA');
    // The subtitle of a company document is built by the API; the index address is not served.
    expect(hit?.subtitle).toMatch(/^PFA/u);
    expect(hit?.url).toBeNull();
    expect(JSON.stringify(answer)).not.toMatch(/TESTESCU|FICTIV/u);
  });

  it('a name the mask leaves nothing of: the code stands in, never a blank', async () => {
    // Such a name has no word to search by: the code finds it.
    const answer = await ask([soleTraderNamed('12345')], persons('123'), '123');
    const hit = answer.hits[0];
    expectReadableCompanyDocument(hit, '123');
    expect(hit?.title).toBe('123');
    expect(hit?.company?.name).toBe('123');
  });

  it('the same document unmasked reads the same way', async () => {
    const answer = await ask([soleTraderNamed('TESTESCU FICTIV PFA')], persons());
    expectReadableCompanyDocument(answer.hits[0], '123');
    expect(answer.hits[0]?.title).toBe('TESTESCU FICTIV PFA');
  });

  it('a failed forms read: no company document and no company part, reported as unavailable', async () => {
    const answer = await ask([soleTraderNamed('TESTESCU FICTIV PFA'), ngoHit()], {
      naturalPersonCodes: async () => err(serviceUnavailable('the forms could not be read')),
    });
    // The client refuses an UNAVAILABLE answer that still serves company values.
    expect(answer).toMatchObject({
      degraded: false,
      companyContribution: 'UNAVAILABLE',
      companyContributionReason: 'company_check_unavailable',
    });
    expect(answer.hits.filter((hit) => hit.docType === 'company' || hit.company !== null)).toEqual(
      []
    );
  });
});

describe('searchEntities resolver — nullable arguments', () => {
  /** What the Meili client was asked for: the query, the index and its options (filter, limit, offset). */
  const engineCall = async (args: Record<string, unknown>): Promise<unknown[]> => {
    const searchSpy = vi.fn(async () =>
      ok({ hits: [makeHit()], facetDistribution: {}, estimatedTotalHits: 1 })
    );
    const { deps } = makeDeps({ searchSpy });
    await resolver(deps)(null, args, ctx());
    expect(searchSpy).toHaveBeenCalledTimes(1);
    return searchSpy.mock.calls[0] as unknown[];
  };

  it('treats an explicit null like an omitted argument (an ordinary nullable variable)', async () => {
    const omitted = await engineCall({ q: '3151288' });
    const nulls = await engineCall({
      q: '3151288',
      docTypes: null,
      county: null,
      roles: null,
      isActive: null,
      isUat: null,
      entityTags: null,
      excludeEntityTags: null,
      limit: null,
      offset: null,
    });
    expect(nulls).toEqual(omitted);
  });

  it('answers the audited query with $county null through the real schema', async () => {
    const searchSpy = vi.fn(async () =>
      ok({ hits: [ngoHit()], facetDistribution: {}, estimatedTotalHits: 1 })
    );
    const { deps } = makeDeps({ searchSpy });
    const schema = makeExecutableSchema({
      typeDefs: baseTypeDefs,
      resolvers: makeKernelResolvers(deps) as never,
      resolverValidationOptions: { requireResolversToMatchSchema: 'ignore' },
    });
    const response = await graphql({
      schema,
      source:
        'query($county:String){searchEntities(q:"3151288",docTypes:["ngo"],county:$county,limit:5){engine degraded hits{id title}}}',
      variableValues: { county: null },
      contextValue: ctx(),
    });
    expect(response.errors).toBeUndefined();
    expect(response.data).toMatchObject({
      searchEntities: { engine: 'meili', degraded: false, hits: [{ id: ngoHit().id }] },
    });
  });

  it('matches every Bucharest spelling the index holds for a client\u2019s București, through the real schema', async () => {
    const searchSpy = vi.fn(async () =>
      ok({ hits: [ngoHit()], facetDistribution: {}, estimatedTotalHits: 1 })
    );
    const { deps } = makeDeps({ searchSpy });
    const schema = makeExecutableSchema({
      typeDefs: baseTypeDefs,
      resolvers: makeKernelResolvers(deps) as never,
      resolverValidationOptions: { requireResolversToMatchSchema: 'ignore' },
    });
    const response = await graphql({
      schema,
      source:
        'query($county:String){searchEntities(q:"salvati",docTypes:["ngo"],county:$county,limit:5){engine hits{id}}}',
      variableValues: { county: 'București' },
      contextValue: ctx(),
    });
    expect(response.errors).toBeUndefined();
    const options = (searchSpy.mock.calls[0] as unknown[])[2] as { filter: string[] };
    const clause = options.filter.find((c) => c.startsWith('county_name IN ')) ?? '';
    // The quoted values themselves, compared without case as Meili does: the short forms the NGO rows hold
    // are listed, not merely substrings of the MUNICIPIUL ones.
    const values = [...clause.matchAll(/"([^"]*)"/gu)].map((m) =>
      (m[1] ?? '').toLocaleUpperCase('ro-RO')
    );
    for (const spelling of ['MUNICIPIUL BUCUREȘTI', 'BUCUREȘTI', 'BUCURESTI'])
      expect(values).toContain(spelling);
  });

  it('still filters by a real county, and refuses an empty one as invalid input, not an internal error', async () => {
    const [, , options] = await engineCall({
      q: '3151288',
      docTypes: ['ngo'],
      county: 'București',
    });
    // Every Bucharest spelling of the index, the canonical one among them.
    expect(JSON.stringify(options)).toContain('MUNICIPIUL BUCUREȘTI');

    const { deps } = makeDeps({});
    const failure = await resolver(deps)(null, { q: '3151288', county: '' }, ctx()).catch(
      (error: unknown) => error
    );
    expect(failure).toBeInstanceOf(GraphQLError);
    expect((failure as GraphQLError).extensions['type']).toBe('InvalidInput');
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// Rate-limit BEFORE cache
// ─────────────────────────────────────────────────────────────────────────────

describe('searchEntities resolver — rate limiting', () => {
  it('consumes a token BEFORE wrapping the cache', async () => {
    const order: string[] = [];
    const cache = makeRecordingCache();
    const wrappedCache: KernelCache = {
      ...cache,
      async wrap(key, compute) {
        order.push('cache');
        return cache.wrap(key, compute);
      },
    };
    const rateLimiter: RateLimiter = {
      consume: () => {
        order.push('ratelimit');
        return allow;
      },
    };
    const { deps } = makeDeps({ rateLimiter, cache: wrappedCache });

    await resolver(deps)(null, { q: 'acme' }, ctx());
    expect(order).toEqual(['ratelimit', 'cache']);
  });

  it('throws RATE_LIMITED (and never touches the cache) when the bucket is empty', async () => {
    const cache = makeRecordingCache();
    const rateLimiter: RateLimiter = { consume: () => deny };
    const { deps } = makeDeps({ rateLimiter, cache });

    await expect(resolver(deps)(null, { q: 'acme' }, ctx())).rejects.toMatchObject({
      message: expect.stringContaining('Rate limit'),
    });
    try {
      await resolver(deps)(null, { q: 'acme' }, ctx());
    } catch (e) {
      expect(e).toBeInstanceOf(GraphQLError);
      const gqlErr = e as GraphQLError;
      expect(gqlErr.extensions['code']).toBe('RATE_LIMITED');
      expect(gqlErr.extensions['retryAfterMs']).toBe(5000);
    }
    expect(cache.wrapCalls).toEqual([]);
  });

  it('rate-limits per caller (distinct buckets per address)', async () => {
    const seen: string[] = [];
    const rateLimiter: RateLimiter = {
      consume: (key) => {
        seen.push(key);
        return allow;
      },
    };
    const { deps } = makeDeps({ rateLimiter });
    await resolver(deps)(null, { q: 'acme' }, ctx('10.0.0.1'));
    await resolver(deps)(null, { q: 'acme' }, ctx('10.0.0.2'));
    expect(seen).toEqual(['searchEntities:10.0.0.1', 'searchEntities:10.0.0.2']);
  });

  it('counts a request without the address header against nobody', async () => {
    const seen: string[] = [];
    const rateLimiter: RateLimiter = {
      consume: (key) => {
        seen.push(key);
        return allow;
      },
    };
    const { deps } = makeDeps({ rateLimiter });
    await resolver(deps)(null, { q: 'acme' }, {});
    await resolver(deps)(
      null,
      { q: 'acme' },
      { reply: { request: { ip: '10.0.0.1', headers: { 'x-forwarded-for': '10.0.0.1' } } } }
    );
    expect(seen).toEqual([]);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// Caching + key shape
// ─────────────────────────────────────────────────────────────────────────────

describe('searchEntities resolver — caching', () => {
  it('memoizes identical args (usecase runs once)', async () => {
    const searchSpy = vi.fn(async () =>
      ok({ hits: [makeHit()], facetDistribution: {}, estimatedTotalHits: 1 })
    );
    const { deps } = makeDeps({ searchSpy });

    await resolver(deps)(null, { q: 'acme' }, ctx());
    await resolver(deps)(null, { q: 'acme' }, ctx());
    expect(searchSpy).toHaveBeenCalledTimes(1);
  });

  it('uses a structured JSON cache key (q="a|b" no-types ≠ q="a", docTypes=["bill"])', async () => {
    const cache = makeRecordingCache();
    const { deps } = makeDeps({ cache });

    await resolver(deps)(null, { q: 'a|b' }, ctx());
    await resolver(deps)(null, { q: 'a', docTypes: ['bill'] }, ctx());

    const keys = cache.wrapCalls;
    expect(keys).toHaveLength(2);
    expect(keys[0]).not.toBe(keys[1]);
    expect(keys[0]).toContain('"q":"a|b"');
    expect(keys[1]).toContain('"q":"a"');
    // Candidates are keyed by the witnessed generation and its registry scope.
    expect(keys[0]).toContain('"generationId":"entities_build_1759600000000_ab12cd"');
    expect(keys[0]).toContain('"registryScopeKey":"onrc:published:42:3:17"');
  });

  it('produces the SAME cache key regardless of docTypes order (sorted)', async () => {
    const cache = makeRecordingCache();
    const { deps } = makeDeps({ cache });
    await resolver(deps)(null, { q: 'x', docTypes: ['bill', 'company'] }, ctx());
    await resolver(deps)(null, { q: 'x', docTypes: ['company', 'bill'] }, ctx());
    const keys = cache.wrapCalls;
    expect(keys[0]).toBe(keys[1]);
  });

  it('does NOT cache a degraded answer — it recomputes, and recovers', async () => {
    // The failure this prevents: a 60s TTL pinning "search unavailable" and
    // replaying it to every caller for a minute after the engine came back.
    const searchSpy = vi
      .fn()
      // First call: engine down → the reduced outage path, degraded.
      .mockResolvedValueOnce(err(upstreamError('meili down', 'meilisearch')))
      // Second call: engine healthy again.
      .mockResolvedValue(ok({ hits: [makeHit()], facetDistribution: {}, estimatedTotalHits: 1 }));
    const { deps } = makeDeps({ searchSpy, cache: makeRecordingCache() });

    const first = await resolver(deps)(null, { q: 'acme' }, ctx());
    expect(first.degraded).toBe(true);
    expect(first.hits).toEqual([]);

    const second = await resolver(deps)(null, { q: 'acme' }, ctx());
    // Recomputed rather than served from cache — the whole point.
    expect(searchSpy).toHaveBeenCalledTimes(2);
    expect(second.degraded).toBe(false);
    expect(second.hits).toHaveLength(1);
  });

  it('DOES cache a healthy answer (the predicate is not just "never cache")', async () => {
    // The other direction: a predicate that always refused would make the cache
    // useless while passing the test above.
    const searchSpy = vi.fn(async () =>
      ok({ hits: [makeHit()], facetDistribution: {}, estimatedTotalHits: 1 })
    );
    const { deps } = makeDeps({ searchSpy, cache: makeRecordingCache() });

    const first = await resolver(deps)(null, { q: 'acme' }, ctx());
    await resolver(deps)(null, { q: 'acme' }, ctx());

    expect(first.degraded).toBe(false);
    expect(searchSpy).toHaveBeenCalledTimes(1);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// SDL contract
// ─────────────────────────────────────────────────────────────────────────────

describe('kernel base SDL — search types', () => {
  it('exposes facets, estimatedTotalHits, and the deprecated organizations on GlobalSearchResult', () => {
    expect(baseTypeDefs).toMatch(/facets:\s*\[SearchFacet!\]!/u);
    expect(baseTypeDefs).toMatch(/estimatedTotalHits:\s*Int!/u);
    expect(baseTypeDefs).toMatch(/organizations:\s*\[OrgNameMatch!\]!/u);
  });

  it('exposes the new SearchHit projection fields', () => {
    for (const field of [
      'docId',
      'docKey',
      'subtitle',
      'countyName',
      'url',
      'rankBoost',
      'cuis',
      'year',
    ]) {
      expect(baseTypeDefs).toContain(field);
    }
  });

  it('does NOT expose visibility or the raw attrs on SearchHit', () => {
    // Isolate the `type SearchHit { … }` block and assert the forbidden fields
    // are absent from it (attrs/visibility live elsewhere — Document.attrs etc.).
    const block = /type SearchHit \{([\s\S]*?)\}/u.exec(baseTypeDefs)?.[1] ?? '';
    expect(block).not.toMatch(/\battrs\b/u);
    expect(block).not.toMatch(/\bvisibility\b/u);
  });

  it('exposes the company contribution metadata and a nullable (withholdable) root', () => {
    const schema = buildSchema(baseTypeDefs);
    expect(String(schema.getQueryType()?.getFields()['searchEntities']?.type)).toBe(
      'GlobalSearchResult'
    );
    const result = schema.getType('GlobalSearchResult') as GraphQLObjectType;
    expect(
      Object.fromEntries(
        Object.entries(result.getFields())
          .filter(([name]) =>
            [
              'searchedFor',
              'generation',
              'companyScope',
              'companyContribution',
              'companyContributionReason',
              'continuation',
            ].includes(name)
          )
          .map(([name, field]) => [name, String(field.type)])
      )
    ).toEqual({
      searchedFor: 'String',
      generation: 'SearchGeneration',
      companyScope: 'String',
      companyContribution: 'SearchCompanyContribution!',
      companyContributionReason: 'String',
      continuation: 'SearchContinuation!',
    });
    expect(
      String((schema.getType('SearchHit') as GraphQLObjectType).getFields()['company']?.type)
    ).toBe('SearchHitCompany');
  });
});

describe('searchEntities — an overdue rebuild of the index', () => {
  const ask = (deps: KernelResolverDeps, q: string, fields: string) =>
    graphql({
      schema: makeExecutableSchema({
        typeDefs: baseTypeDefs,
        resolvers: makeKernelResolvers(deps) as never,
        resolverValidationOptions: { requireResolversToMatchSchema: 'ignore' },
      }),
      source: `{ searchEntities(q: ${JSON.stringify(q)}) { ${fields} } }`,
      contextValue: ctx(),
    });

  it('is read only when it is selected, and then at most once a minute', async () => {
    const read = vi.fn(async (): Promise<boolean | null> => false);
    const { deps } = makeDeps({
      readSearchRefreshOverdue: read,
      cache: createCache({ ttlMs: 60_000, maxEntries: 20 }),
    });
    await ask(deps, 'testescu', 'degraded');
    expect(read).not.toHaveBeenCalled();
    for (const q of ['testescu', 'altceva', '']) {
      const { data, errors } = await ask(deps, q, 'refreshOverdue');
      expect(errors).toBeUndefined();
      expect(data).toEqual({ searchEntities: { refreshOverdue: false } });
    }
    expect(read).toHaveBeenCalledTimes(1);
  });

  it('answers while the engine is down, and asks again after an unreadable answer', async () => {
    const answers = [null, true, false];
    const { deps } = makeDeps({
      searchSpy: vi.fn(async () => err(upstreamError('down', 'meilisearch'))),
      readSearchRefreshOverdue: async () => answers.shift() ?? null,
      cache: createCache({ ttlMs: 60_000, maxEntries: 20 }),
    });
    const seen: unknown[] = [];
    for (let i = 0; i < 3; i += 1) {
      seen.push((await ask(deps, 'testescu', 'degraded refreshOverdue')).data?.['searchEntities']);
    }
    expect(seen).toEqual([
      { degraded: true, refreshOverdue: null },
      { degraded: true, refreshOverdue: true },
      { degraded: true, refreshOverdue: true },
    ]);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// The owning-result final decision (company scope / served identity access)
// ─────────────────────────────────────────────────────────────────────────────

const REFUSAL = serviceUnavailable('the search results could not be confirmed; retry');
const rootInfo = { path: { key: 'searchEntities', prev: undefined } } as GraphQLResolveInfo;

describe('searchEntities — final GraphQL composition', () => {
  const guarded = () => {
    const decision = { refuse: false };
    const companies = recordingCompanies({
      confirm: () => (decision.refuse ? err(REFUSAL) : ok(undefined)),
    });
    const context = { [OWNING_RESULT_GUARD]: makeRequestOwningResultGuard() };
    return { companies, context, decision };
  };

  it('registers the decision with the operation guard and withholds a stale answer (empty hits too)', async () => {
    const { companies, context, decision } = guarded();
    const { deps } = makeDeps({ hits: [], companies });
    const result = await resolver(deps)(null, { q: 'nimic' }, context, rootInfo);
    expect(result).toMatchObject({ hits: [], companyContribution: 'current' });
    // Not yet decided: a delayed sibling of the operation is still pending.
    expect(companies.confirmations).toEqual([]);
    expect(companies.accessReads).toBe(1);
    decision.refuse = true;
    const execution = {
      data: { searchEntities: result, sibling: 'late' } as Record<string, unknown>,
    };
    await finalizeOwningResults(execution, context);
    expect(companies.confirmations).toEqual([]);
    expect(companies.accessReads).toBeGreaterThan(1);
    expect(execution.data).toEqual({ searchEntities: null, sibling: 'late' });
    expect((execution as { errors?: unknown[] }).errors).toEqual([
      {
        message: REFUSAL.message,
        path: ['searchEntities'],
        extensions: { code: 'SERVICE_UNAVAILABLE', type: 'ServiceUnavailable' },
      },
    ]);
  });

  it('keeps a confirmed answer and rechecks its served identities', async () => {
    const { companies, context } = guarded();
    const { deps } = makeDeps({ hits: [ngoHit(), makeHit()], companies });
    const result = await resolver(deps)(null, { q: 'prieteni' }, context, rootInfo);
    const execution = { data: { searchEntities: result } as Record<string, unknown> };
    await finalizeOwningResults(execution, context);
    expect(execution.data['searchEntities']).toBe(result);
    expect(companies.confirmations).toEqual([]);
    expect(companies.accessReads).toBeGreaterThan(1);
  });

  it('decides at once on a bare executor (no transport guard)', async () => {
    const companies = recordingCompanies({ confirm: () => err(REFUSAL) });
    const { deps } = makeDeps({ hits: [], companies });
    await expect(resolver(deps)(null, { q: 'x' }, ctx(), rootInfo)).rejects.toMatchObject({
      message: REFUSAL.message,
      extensions: { code: 'SERVICE_UNAVAILABLE' },
    });
  });

  it('serializes the core vocabulary as the SDL enums', () => {
    const map = makeKernelResolvers(makeDeps({}).deps) as unknown as {
      GlobalSearchResult: { companyContribution: (r: { companyContribution: string }) => string };
      SearchHitCompany: { registryState: (c: { registryState: string }) => string };
    };
    expect(map.GlobalSearchResult.companyContribution({ companyContribution: 'partial' })).toBe(
      'PARTIAL'
    );
    expect(map.SearchHitCompany.registryState({ registryState: 'not_in_edition' })).toBe(
      'NOT_IN_EDITION'
    );
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// entity / Entity field resolvers / health — the rest of the kernel resolver map
// (these ship in the same file as searchEntities; covered here so the shared
// resolver surface stays under the coverage gate).
// ─────────────────────────────────────────────────────────────────────────────

const ORG: Organization = {
  orgId: '500',
  cui: '4305857',
  registrationNumber: null,
  kind: 'public_entity',
  name: 'Municipiul Cluj-Napoca',
  normalizedName: 'municipiul cluj napoca',
  countyName: 'Cluj',
  localityName: 'Cluj-Napoca',
  sirutaCode: '54975',
  firstSeenSource: 'mfin',
  attrs: {},
};

const TERRITORY: Territory = {
  level: 'uat',
  kind: 'municipality',
  territoryKey: 'siruta:54975',
  parentId: null,
  nutsCode: null,
  id: 1,
  territorialSirutaCode: '54975',
  sirutaCode: '54975',
  countySirutaCode: '54932',
  uatCode: null,
  name: 'Cluj-Napoca',
  countyCode: 'CJ',
  countyName: 'Cluj',
  region: 'Nord-Vest',
  population: 320000,
};

const flowSummary = (direction: 'in' | 'out'): FlowSummary => ({
  direction,
  count: direction === 'in' ? 3 : 1,
  knownAmountCount: direction === 'in' ? 3 : 1,
  totalAmountRon: '1000',
  minYear: 2020,
  maxYear: 2024,
  byFlowType: [],
  byYear: [],
});

const makeEntityDeps = (orgOrNull: Organization | null): KernelResolverDeps => {
  const identityRepo = {
    findByCui: vi.fn(async () => ok(orgOrNull)),
    getIdentifiers: vi.fn(async () => ok([])),
    territoryForCui: vi.fn(async () => ok(TERRITORY)),
  } as never;
  const flowsRepo = {
    getFlowSummary: vi.fn(async (_cui: string, dir: 'in' | 'out') => ok(flowSummary(dir))),
  } as never;
  const budgetPresence: SourcePresence = { source: 'budget', present: true, label: 'budget' };
  const registry = {
    list: () => [{ source: 'budget', presenceFor: async () => ok(budgetPresence) }],
  } as never;

  return {
    entity360Deps: { identityRepo, flowsRepo, registry },
    globalSearchDeps: {} as never,
    identityRepo,
    flowsRepo,
    registry,
    health: async () => ({ overall: 'healthy' }),
    cache: makeRecordingCache(),
    rateLimiter: { consume: () => allow },
    readSearchRefreshOverdue: async () => false,
  };
};

interface KernelMap {
  Query: {
    entity: (root: unknown, args: { cui: string }) => Promise<{ cui: string } | null>;
    health: () => Promise<unknown>;
  };
  Entity: {
    flowsIn: (p: { cui: string }) => Promise<FlowSummary>;
    flowsOut: (p: { cui: string }) => Promise<FlowSummary>;
    territory: (p: { cui: string }) => Promise<Territory | null>;
    presence: (p: { cui: string }) => Promise<readonly SourcePresence[]>;
  };
}

describe('entity resolver', () => {
  it('returns the entity core for a valid CUI', async () => {
    const map = makeKernelResolvers(makeEntityDeps(ORG)) as unknown as KernelMap;
    const e = await map.Query.entity(null, { cui: '4305857' });
    expect(e?.cui).toBe('4305857');
  });

  it('returns null (not an error) for an invalid CUI format', async () => {
    const map = makeKernelResolvers(makeEntityDeps(ORG)) as unknown as KernelMap;
    const e = await map.Query.entity(null, { cui: 'not-a-cui' });
    expect(e).toBeNull();
  });

  it('resolves health via deps.health', async () => {
    const map = makeKernelResolvers(makeEntityDeps(ORG)) as unknown as KernelMap;
    expect(await map.Query.health()).toEqual({ overall: 'healthy' });
  });
});

describe('Entity field resolvers', () => {
  it('lazily resolves flowsIn / flowsOut / territory / presence', async () => {
    const map = makeKernelResolvers(makeEntityDeps(ORG)) as unknown as KernelMap;
    const parent = { cui: '4305857' };

    expect((await map.Entity.flowsIn(parent)).direction).toBe('in');
    expect((await map.Entity.flowsOut(parent)).direction).toBe('out');
    expect(await map.Entity.territory(parent)).toMatchObject({ name: 'Cluj-Napoca' });
    expect(await map.Entity.presence(parent)).toEqual([
      { source: 'budget', present: true, label: 'budget' },
    ]);
  });
});

it('answers an entity with several kinds of money: no total, no error, the sum of each kind', async () => {
  const kinds = [
    { flowType: 'pnrr_commitment', count: 1, knownAmountCount: 1, totalAmountRon: '512.30' },
    { flowType: 'pnrr_payment', count: 2, knownAmountCount: 2, totalAmountRon: '305.70' },
  ];
  const deps = makeEntityDeps(ORG);
  const schema = makeExecutableSchema({
    typeDefs: baseTypeDefs,
    resolvers: makeKernelResolvers({
      ...deps,
      flowsRepo: {
        getFlowSummary: async (_cui: string, direction: 'in' | 'out') =>
          ok({ ...flowSummary(direction), count: 3, totalAmountRon: null, byFlowType: kinds }),
      } as never,
    }) as never,
    resolverValidationOptions: { requireResolversToMatchSchema: 'ignore' },
  });
  const flows = '{ count totalAmountRon byFlowType { flowType totalAmountRon } }';
  const response = await graphql({
    schema,
    source: `{ entity(cui: "${ORG.cui ?? ''}") { flowsIn ${flows} flowsOut ${flows} } }`,
    contextValue: ctx(),
  });
  expect(response.errors).toBeUndefined();
  const served = {
    ...{ count: 3, totalAmountRon: null },
    byFlowType: kinds.map(({ flowType, totalAmountRon }) => ({ flowType, totalAmountRon })),
  };
  expect(response.data).toEqual({
    entity: { flowsIn: served, flowsOut: served },
  });
});

it('passes the INS scope through GraphQL and isolates its cached result', async () => {
  const matrix = makeHit({
    docType: 'ins_dataset',
    docKey: 'POP107D',
    identifiers: ['POP107D'],
    cuis: [],
    roles: [],
    url: '/statistici/seturi/POP107D',
  });
  const searchSpy = vi.fn(async () =>
    ok({ hits: [matrix], facetDistribution: {}, estimatedTotalHits: 1 })
  );
  const { deps } = makeDeps({ searchSpy });
  const search = resolver(deps);
  const result = await search(null, { q: 'populatie', docTypes: ['ins_dataset'] }, ctx());
  expect(result.hits).toEqual([matrix]);
  expect(searchSpy).toHaveBeenLastCalledWith(
    'populatie',
    'entities',
    expect.objectContaining({
      filter: ['privacy_class = "public"', 'doc_type IN ["ins_dataset"]'],
    })
  );
  await search(null, { q: 'populatie', docTypes: ['ins_dataset'] }, ctx());
  expect(searchSpy).toHaveBeenCalledTimes(1);
  await search(null, { q: 'populatie', docTypes: ['organization'] }, ctx());
  expect(searchSpy).toHaveBeenCalledTimes(2);
});
