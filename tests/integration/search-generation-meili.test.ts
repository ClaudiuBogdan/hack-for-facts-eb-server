import {
  DummyDriver,
  Kysely,
  PostgresAdapter,
  PostgresIntrospector,
  PostgresQueryCompiler,
} from 'kysely';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { makeCompaniesRepo } from '@/modules/companies/shell/repo/companies-repo.js';
import { buildEntitiesFilter } from '@/modules/shared/core/filters/meili-array.js';
import { projectedCompanyValues } from '@/modules/shared/core/projected-company-values.js';
import { searchEntitiesByName } from '@/modules/shared/core/search-entities-by-name.js';
import { readGenerationControl } from '@/modules/shared/core/search-generation.js';
import { SEARCH_ENTITY_DOC_TYPES } from '@/modules/shared/core/types.js';
import { makeMeiliClient } from '@/modules/shared/shell/clients/meili-client.js';
import {
  makeKernelResolvers,
  type KernelResolverDeps,
} from '@/modules/shared/shell/graphql/resolvers.js';
import { makeKernelMcpTools } from '@/modules/shared/shell/mcp/tools.js';
import { createCache } from '@/modules/shared/shell/middleware/cache.js';
import { createRateLimiter } from '@/modules/shared/shell/middleware/rate-limiter.js';

import { noNaturalPersonForms } from '../fixtures/natural-person-forms.js';
import fixture from '../fixtures/palette-generation.json' with { type: 'json' };
import { PUBLISHED_SCOPE } from '../unit/companies/registry-fixtures.js';
import { recordingCompanies } from '../unit/global-search/search-fixtures.js';

import type { MeiliClient, ProdDatabase } from '@/modules/shared/index.js';

// Use the real resolvers and HTTP client. Only the database is a stand-in:
// the empty driver lets us observe the bounded company fallback without I/O.
const exerciseReaders = async (client: MeiliClient, q: string) => {
  const globalSearchDeps = {
    meiliClient: client,
    meiliIndexes: ['entities'],
    companySearch: recordingCompanies({
      scopes: [{ scopeKey: fixture.control.registry_scope_key, published: true }],
    }).port,
    naturalPersonForms: noNaturalPersonForms,
  };
  const resolvers = makeKernelResolvers({
    globalSearchDeps,
    cache: createCache({ ttlMs: 60000, maxEntries: 20 }),
    rateLimiter: createRateLimiter({ maxTokens: 100, windowMs: 60000 }),
  } as unknown as KernelResolverDeps) as {
    Query: {
      searchEntities: (root: unknown, args: { q: string }, context: unknown) => Promise<unknown>;
    };
  };
  const graphql = await resolvers.Query.searchEntities(null, { q }, {});
  const tool = makeKernelMcpTools({
    globalSearchDeps,
    identityRepo: {} as never,
    entity360Deps: {} as never,
    clientBaseUrl: 'https://example.test',
  }).find((t) => t.name === 'search_entities');
  if (tool === undefined) throw new Error('Missing search tool');
  const mcp = await tool.handler({ query: q });
  const statements: string[] = [];
  const db = new Kysely<ProdDatabase>({
    dialect: {
      createAdapter: () => new PostgresAdapter(),
      createDriver: () => new DummyDriver(),
      createIntrospector: (d) => new PostgresIntrospector(d),
      createQueryCompiler: () => new PostgresQueryCompiler(),
    },
    log: (event) => {
      if (event.level === 'query') statements.push(event.query.sql);
    },
  });
  const repo = makeCompaniesRepo(db, noNaturalPersonForms, { meiliEntitiesIndex: 'entities' });
  const companies = await repo.resolveByName(q, 8, client, {
    ...PUBLISHED_SCOPE,
    editionId: fixture.control.onrc_edition_id,
    publicationEpoch: fixture.control.onrc_publication_epoch,
    accessEpoch: fixture.control.company_access_epoch,
  });
  await db.destroy();
  expect(statements.some((sql) => sql.includes(' ilike '))).toBe(true);
  const health = await client.healthCheck();
  return { graphql, mcp, companies: companies._unsafeUnwrap(), healthy: health.isOk() };
};

describe('outbound Meili privacy', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });
  it.each(['success', 'search error', 'marker error', 'unsafe page'])(
    'pins every reader and policy probe on %s',
    async (scenario) => {
      const requests: { url: string; body: Record<string, unknown> }[] = [];
      const origin = 'http://meili.test';
      vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
        if (url === origin + '/health') return Response.json({ status: 'available' });
        const body = (await new Request(url, init).json()) as Record<string, unknown>;
        requests.push({ url, body });
        if (typeof body['filter'] === 'string')
          return Response.json(
            { hits: [fixture.control] },
            { status: scenario === 'marker error' ? 403 : 200 }
          );
        if (scenario === 'unsafe page' && body['limit'] !== 0)
          return Response.json({
            hits: [
              { id: 'safe', privacy_class: 'public' },
              { id: 'hidden', privacy_class: 'restricted' },
            ],
            facetDistribution: { doc_type: { mo_act: 98765 } },
            estimatedTotalHits: 98765,
          });
        return Response.json({ hits: [] }, { status: scenario === 'search error' ? 503 : 200 });
      });
      const result = await exerciseReaders(
        makeMeiliClient({ host: origin, apiKey: 'test', indexes: ['entities'] }),
        'demo'
      );
      const queries: string[] = [];
      let markers = 0;
      for (const { url, body } of requests) {
        expect(url).toBe(origin + '/indexes/entities/search');
        if (typeof body['filter'] === 'string') {
          expect(body).toStrictEqual({
            q: '',
            filter: 'doc_type = "palette_generation_control" AND privacy_class = "internal"',
            limit: 2,
            attributesToRetrieve: ['*'],
          });
          markers++;
        } else {
          expect(Array.isArray(body['filter'])).toBe(true);
          expect(body['filter']).toContain('privacy_class = "public"');
          // Beside each text, the same question by the name key.
          if (body['q'] !== '') queries.push(String(body['q']));
        }
      }
      // The key is asked first; without its answer the text is not asked.
      const refused = scenario === 'search error' || scenario === 'unsafe page';
      expect(queries).toEqual([...(refused ? [] : ['demo', 'demo', 'demo']), 'municipiul']);
      expect(markers).toBe(refused ? 3 : 6);
      if (scenario === 'unsafe page') {
        const safe = {
          degraded: true,
          facets: [],
          estimatedTotalHits: 0,
          continuation: { candidatesReturned: 0, nextOffset: null },
        };
        expect(result.graphql).toMatchObject({ hits: [], ...safe });
        expect(result.mcp).toMatchObject({ items: [], meta: safe });
        expect(JSON.stringify(result)).not.toContain('98765');
      }
      expect(result.healthy).toBe(scenario !== 'search error');
      expect(result.companies).toEqual({ hits: [], degraded: scenario !== 'success' });
    }
  );
});

// Run only on a fresh, disposable loopback instance. Refuse an existing index.
// The harness owns the instance and destroys it (including its keys) on exit.
const host = process.env['TEST_PALETTE_MEILI_URL'];
const master = process.env['TEST_PALETTE_MEILI_MASTER'];
describe.skipIf(host === undefined || host === '')(
  'generation search with only search permission on entities',
  () => {
    it('witnesses October and current generations without exposing the marker', async () => {
      if (
        host === undefined ||
        !/^http:\/\/127\.0\.0\.1:[0-9]+$/u.test(host) ||
        master === undefined ||
        master === ''
      ) {
        throw new Error('Expected a disposable loopback Meilisearch and test master');
      }
      const admin = async (path: string, method: string, body?: unknown) => {
        const response = await fetch(host + path, {
          method,
          redirect: 'error',
          headers: { Authorization: `Bearer ${master}`, 'Content-Type': 'application/json' },
          ...(body !== undefined && { body: JSON.stringify(body) }),
        });
        expect(response.ok).toBe(true);
        return (await response.json()) as Record<string, unknown>;
      };
      const write = async (path: string, method: string, body: unknown) => {
        const task = await admin(path, method, body);
        for (let attempt = 0; attempt < 100; attempt++) {
          const state = await admin('/tasks/' + String(task['taskUid']), 'GET');
          if (state['status'] === 'succeeded') return;
          if (state['status'] === 'failed') throw new Error('Fixture task failed');
          await new Promise((resolve) => setTimeout(resolve, 50));
        }
        throw new Error('Fixture task timed out');
      };

      await write('/indexes', 'POST', { uid: 'entities', primaryKey: 'id' });
      await write('/indexes/entities/settings', 'PATCH', fixture.settings);
      const scope = { actions: ['search'], indexes: ['entities'], expiresAt: null };
      const created = await admin('/keys', 'POST', scope);
      expect(created['actions']).toEqual(scope.actions);
      expect(created['indexes']).toEqual(scope.indexes);
      const apiKey = created['key'];
      if (typeof apiKey !== 'string') throw new Error('Missing test credential');
      const client = makeMeiliClient({ host, apiKey, indexes: ['entities'] });
      // Projection of the same synthetic rows with the October writer
      // (8eb6ef9cdb8c101bfe228da3e1e6d656a21c4a7f) yielded identical
      // settings and documents. Only the generated index name differs.
      for (const control of [
        { ...fixture.control, generation_id: 'entities_build_test_oct' },
        fixture.control,
      ]) {
        await write('/indexes/entities/documents', 'POST', [...fixture.documents, control]);
        const denied = await fetch(`${host}/indexes/entities/documents/${control.id}`, {
          headers: { Authorization: `Bearer ${apiKey}` },
        });
        expect(denied.status).toBe(403);
        expect((await client.readGenerationControl?.('entities'))?._unsafeUnwrap()).toStrictEqual(
          control
        );
        expect(await readGenerationControl(client, 'entities')).toMatchObject({
          state: 'valid',
          control: { generationId: control.generation_id },
        });
        // The same key can see restricted acts when used without the guard.
        const raw = await fetch(host + '/indexes/entities/search', {
          method: 'POST',
          redirect: 'error',
          headers: { Authorization: `Bearer ${apiKey}`, 'Content-Type': 'application/json' },
          body: JSON.stringify({ q: 'Demo MO', limit: 50 }),
        });
        expect(raw.ok).toBe(true);
        expect(await raw.json()).toMatchObject({
          hits: expect.arrayContaining([
            expect.objectContaining({
              doc_type: 'mo_act',
              privacy_class: 'restricted',
              title: 'Demo MO 2',
            }),
          ]),
        });
        const readers = await exerciseReaders(client, 'Demo MO');
        expect(readers.healthy).toBe(true);
        expect(readers.companies).toEqual({ hits: [], degraded: false });
        for (const output of [readers.graphql, readers.mcp]) {
          expect(JSON.stringify(output)).toContain('Demo MO 1');
          expect(JSON.stringify(output)).not.toMatch(
            /Demo MO 2|mo_act_test_2|palette_generation_control/u
          );
        }
        const page = (
          await client.searchEntities('', 'entities', {
            filter: buildEntitiesFilter({ docTypes: SEARCH_ENTITY_DOC_TYPES }),
            facets: ['doc_type'],
            limit: 50,
          })
        )._unsafeUnwrap();
        expect(page.facetDistribution['doc_type']?.['mo_act']).toBe(1);
        expect(page.hits.map((hit) => hit.id).sort()).toEqual(
          fixture.documents
            .filter((doc) => doc.privacy_class === 'public')
            .map((doc) => doc.id)
            .sort()
        );
        expect(JSON.stringify(page)).not.toContain(control.id);
        expect(page.hits.find((hit) => hit.docKey === 'registry:102/A/2026')).toMatchObject({
          cuis: [],
          ngoRegistryNumber: '102/A/2026',
          ngoRegistryStatus: 'Radiat',
          ngoSourceSnapshotId: 'test-ngo',
        });
        expect(page.hits.find((hit) => hit.docKey === '46')).toMatchObject({
          cuis: ['46'],
          ngoIdentityMethod: 'registry_cui',
          ngoRegistryNumber: '101/A/2026',
        });
        expect(page.hits.find((hit) => hit.docKey === '53')).toMatchObject({
          docType: 'ngo',
          roles: ['company', 'ngo'],
          cuis: ['53'],
          ngoRegistryNumber: '103/A/2026',
        });
        expect(page.hits.find((hit) => hit.docKey === 'observation:demo-4')).toMatchObject({
          docType: 'ngo',
          cuis: [],
        });
        expect(page.hits.some((hit) => hit.docKey === '54')).toBe(false);
        // The mapper preserves the identity key but admits only 2–10 digits in cuis.
        expect(page.hits.find((hit) => hit.docKey === '7')).toMatchObject({
          docType: 'organization',
          cuis: [],
          attrs: { cuis: ['7'] },
        });
        // An entry whose name is served masked: by the whole name or by the code, by nothing else.
        const reading = await readGenerationControl(client, 'entities');
        const byName = async (q: string) =>
          (
            await searchEntitiesByName(client, reading, q, 'entities', {
              filter: buildEntitiesFilter({}),
              facets: ['doc_type'],
              limit: 50,
            })
          )._unsafeUnwrap();
        for (const q of ['Qarbin Testescu', 'testescu qarbin pfa', '55'])
          expect(
            (await byName(q)).hits.map((hit) => hit.docKey),
            q
          ).toEqual(['55']);
        for (const q of ['testescu', 'testescu qarbi', 'testescu qarbin ana', 'pfa', 'q'])
          expect(await byName(q), q).toMatchObject({ hits: [], estimatedTotalHits: 0 });
        const companies = page.hits.filter((hit) => hit.roles?.includes('company') === true);
        expect(companies).toHaveLength(control.company_count);
        for (const hit of companies) {
          expect(projectedCompanyValues(hit)).toMatchObject({
            registryState:
              hit.docKey === '42' || hit.docKey === '53' ? 'in_edition' : 'not_in_edition',
          });
        }
        expect(page.hits.find((hit) => hit.docKey === '42')).toMatchObject({
          cuis: ['42'],
          roles: ['company'],
          attrs: { identifier_exact: '42' },
        });
      }
    }, 30000);
  }
);
