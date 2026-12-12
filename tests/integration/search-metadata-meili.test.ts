import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { makeGlobalSearch } from '@/modules/shared/core/usecases/global-search.js';
import { makeMeiliClient } from '@/modules/shared/shell/clients/meili-client.js';

import { noNaturalPersonForms } from '../fixtures/natural-person-forms.js';
import { CONTROL_A, SCOPE_B, recordingCompanies } from '../unit/global-search/search-fixtures.js';

// Explicit disposable-service URL only; no application credentials or live index.
const host = process.env['TEST_PALETTE_MEILI_URL'];
const master = process.env['TEST_PALETTE_MEILI_MASTER'] ?? '';
const index = `search_metadata_fixture_${String(process.pid)}`;
async function mutation(path: string, method: string, body?: unknown): Promise<void> {
  if (host === undefined || !/^http:\/\/127\.0\.0\.1:[0-9]+$/u.test(host) || master === '') {
    throw new Error('Expected a disposable loopback Meilisearch and test master');
  }
  const response = await fetch(`${host}${path}`, {
    method,
    redirect: 'error',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${master}`,
    },
    ...(body !== undefined && { body: JSON.stringify(body) }),
  });
  expect(response.ok).toBe(true);
  const task = (await response.json()) as { taskUid: number };
  for (let attempt = 0; attempt < 100; attempt++) {
    const state = (await (
      await fetch(`${host}/tasks/${String(task.taskUid)}`, {
        redirect: 'error',
        headers: { Authorization: `Bearer ${master}` },
      })
    ).json()) as { status: string };
    if (state.status === 'succeeded') return;
    if (state.status === 'failed') throw new Error('Fixture Meili task failed');
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  throw new Error('Fixture Meili task timed out');
}

/** The company contribution keys a `palette-company-v1` document carries. */
const COMPANY_FIELDS = [
  'company_registry_state',
  'company_name',
  'company_name_source',
  'company_legal_form',
  'company_county_code',
  'company_active',
  'company_identifiers',
];

/** Global search serves witnessed index values under a separate access snapshot. */
const indexedCompany = (name: string) => ({
  company_registry_state: 'in_edition',
  company_name: name,
  company_name_source: 'onrc_edition',
  company_legal_form: 'SRL',
  company_county_code: 'SB',
  company_active: false,
  company_identifiers: ['J32/1/1999'],
});

describe.skipIf(host === undefined || host === '')(
  'search metadata against a disposable Meilisearch',
  () => {
    beforeAll(async () => {
      await mutation('/indexes', 'POST', { uid: index, primaryKey: 'id' });
      await mutation('/indexes', 'POST', { uid: index + '_legacy', primaryKey: 'id' });
      await mutation(`/indexes/${index}_legacy/settings`, 'PATCH', {
        searchableAttributes: ['identifier_exact', 'identifiers', 'title', 'aliases'],
        filterableAttributes: ['privacy_class'],
      });
      await mutation(`/indexes/${index}/settings`, 'PATCH', {
        searchableAttributes: [
          'identifier_exact',
          'identifiers',
          'title',
          'aliases',
          'name_prefixes',
        ],
        // Palette contract §6.8: the company fields and the control keys are displayed
        // (the internal search needs all displayed control fields).
        displayedAttributes: [
          'id',
          'title',
          'doc_type',
          'doc_key',
          'roles',
          'privacy_class',
          'is_uat',
          'entity_tags',
          ...COMPANY_FIELDS,
          ...Object.keys(CONTROL_A),
        ],
        synonyms: { cj: ['consiliul judetean'] },
        filterableAttributes: ['privacy_class', 'doc_type', 'roles', 'is_uat', 'entity_tags'],
      });
      // Institutions are CUI identities: each carries its canonical CUI `doc_key`.
      const base = {
        title: 'Sibiu',
        doc_type: 'organization',
        roles: ['organization'],
        privacy_class: 'public',
      };
      await mutation(`/indexes/${index}/documents`, 'POST', [
        // The generation's reserved control (internal: never a hit or a facet).
        CONTROL_A,
        {
          ...base,
          id: 'boundary',
          doc_key: '1001',
          title: 'iPhone XMLParser unu doi trei patru cinci sase',
          is_uat: false,
          entity_tags: [],
        },
        {
          ...base,
          id: 'city',
          doc_key: '1002',
          title: 'MUNICIPIUL SIBIU',
          name_prefixes: [
            'mun',
            'muni',
            'munic',
            'munici',
            'municip',
            'municipi',
            'municipiu',
            'sib',
            'sibi',
          ],
          is_uat: true,
          entity_tags: ['kind::uat', 'uat::municipality'],
        },
        {
          ...base,
          id: 'county',
          doc_key: '1003',
          title: 'CONSILIUL JUDETEAN SIBIU',
          is_uat: false,
          entity_tags: ['kind::uat', 'uat::county'],
        },
        {
          ...base,
          id: 'school',
          doc_key: '1004',
          is_uat: false,
          entity_tags: ['kind::school', 'sector::education'],
        },
        {
          ...base,
          id: 'hidden',
          doc_key: '1005',
          privacy_class: 'restricted',
          is_uat: true,
          entity_tags: ['kind::uat'],
        },
        // A public company with indexed values.
        {
          ...base,
          id: 'company',
          doc_key: '2816464',
          title: 'MUN CONSULTING SRL SIBIU',
          doc_type: 'company',
          roles: ['company'],
          is_uat: null,
          entity_tags: [],
          ...indexedCompany('MUN CONSULTING SRL SIBIU'),
        },
        // The index says public, but the current core organization is private: withheld.
        {
          ...base,
          id: 'company-private',
          doc_key: '2816465',
          title: 'SIBIU PRIVATE SRL',
          doc_type: 'company',
          roles: ['company'],
          is_uat: null,
          entity_tags: [],
          ...indexedCompany('SIBIU PRIVATE SRL'),
        },
        // A company document without a CUI identity cannot be hydrated: withheld.
        {
          ...base,
          id: 'company-keyless',
          title: 'SIBIU KEYLESS SRL',
          doc_type: 'company',
          roles: ['company'],
          is_uat: null,
          entity_tags: [],
          ...indexedCompany('SIBIU KEYLESS SRL'),
        },
      ]);
      // Separate completed tasks reproduce the Meili 1.41–1.42 dictionary bug:
      // modifying shared terms must not remove them from fuzzy matching.
      await mutation(`/indexes/${index}/documents`, 'POST', [
        {
          ...base,
          id: 'other-city',
          doc_key: '1006',
          title: 'MUNICIPIUL CLUJ',
          name_prefixes: ['mun', 'muni', 'munic', 'munici', 'municip', 'municipi', 'municipiu'],
          is_uat: true,
          entity_tags: ['kind::uat', 'uat::municipality'],
        },
      ]);
    });
    afterAll(async () => {
      if (host !== undefined && host !== '') {
        await mutation(`/indexes/${index}`, 'DELETE');
        await mutation(`/indexes/${index}_legacy`, 'DELETE');
      }
    });
    /** The company port answers the fixture's scope A: 2816464 a company, 2816465 private. */
    const companies = recordingCompanies({
      parents: {
        '2816465': { kind: 'private' },
      },
    });
    const search = async (
      filters: Parameters<typeof makeGlobalSearch>[1],
      policy: 'baseline' | 'prefix-all' = 'baseline',
      companySearch = companies.port
    ) =>
      (
        await makeGlobalSearch(
          {
            meiliClient: makeMeiliClient({
              host: host ?? '',
              apiKey: master,
            }),
            meiliIndexes: [index],
            naturalPersonForms: noNaturalPersonForms,
            searchPolicy: policy,
            companySearch,
          },
          filters
        )
      )._unsafeUnwrap();
    it('requires all terms, expands earlier prefixes, and keeps quoted phrases on original names', async () => {
      for (const q of ['mun sibiu', 'munip sibiu', 'munip sib', 'sib mun']) {
        const result = await search({ q, isUat: true }, 'prefix-all');
        expect(result.degraded).toBe(false);
        expect(result.hits.map((hit) => hit.id)).toEqual(['city']);
        expect(result.hits[0]?.attrs).not.toHaveProperty('name_prefixes');
      }
      expect((await search({ q: 'mun nonexistentzz' }, 'prefix-all')).hits).toEqual([]);
      expect((await search({ q: '"mun sibiu"' }, 'prefix-all')).hits).toEqual([]);
      expect(
        (await search({ q: '"municipiul sibiu"' }, 'prefix-all')).hits.map((hit) => hit.id)
      ).toEqual(['city']);
      expect((await search({ q: 'cj sibiu' }, 'prefix-all')).hits.map((hit) => hit.id)).toEqual([
        'county',
      ]);
    });
    it('probes policy compatibility with the actual search-only request shape', async () => {
      const client = makeMeiliClient({
        host: host ?? '',
        apiKey: master,
        indexes: [index],
        policy: 'prefix-all',
      });
      expect((await client.healthCheck()).isOk()).toBe(true);
      expect(
        (
          await search({ q: 'iPhone XMLParser unu doi trei patru cinci sase' }, 'prefix-all')
        ).hits.map((hit) => hit.id)
      ).toEqual(['boundary']);
      const missing = makeMeiliClient({
        host: host ?? '',
        apiKey: master,
        indexes: [index + '_legacy'],
        policy: 'prefix-all',
      });
      expect((await missing.healthCheck()).isErr()).toBe(true);
    });
    it('filters before pagination, maps metadata, and excludes county councils/private data', async () => {
      const result = await search({ q: 'sibiu', isUat: true, limit: 1 });
      expect(result.degraded).toBe(false);
      expect(result.hits.map((hit) => hit.id)).toEqual(['city']);
      expect(result.hits[0]).toMatchObject({
        isUat: true,
        entityTags: ['kind::uat', 'uat::municipality'],
      });
    });
    it('uses OR within a facet, AND across facets and flat exclusions', async () => {
      const result = await search({
        q: 'sibiu',
        entityTags: ['kind::uat', 'kind::school', 'sector::education'],
      });
      expect(result.hits.map((hit) => hit.id)).toEqual(['school']);
      const excluded = await search({
        q: 'sibiu',
        entityTags: ['kind::uat'],
        excludeEntityTags: ['uat::county'],
      });
      expect(excluded.hits.map((hit) => hit.id)).toEqual(['city']);
    });
    it('keeps untagged identities when excluding a tag', async () => {
      const result = await search({ q: 'sibiu', excludeEntityTags: ['uat::county'] });
      expect(result.degraded).toBe(false);
      // The qualified company is served; the private-parent and keyless company documents
      // the engine also returned are withheld.
      expect(result.hits.map((hit) => hit.id).sort()).toEqual(['city', 'company', 'school']);
    });
    it('serves the same public company and flags a stale generation after a scope change', async () => {
      const result = await search({ q: 'sibiu', docTypes: ['company'] });
      expect(result).toMatchObject({
        companyContribution: 'current',
        companyContributionReason: null,
        generation: {
          generationId: 'entities_build_1759600000000_ab12cd',
          registryScopeKey: 'onrc:published:42:3:17',
        },
      });
      // No database hydration. The private parent and keyless company are withheld.
      expect(companies.hydrations).toEqual([]);
      expect(result.hits.map((hit) => [hit.id, hit.title, hit.company])).toEqual([
        [
          'company',
          'MUN CONSULTING SRL SIBIU',
          {
            registryState: 'in_edition',
            name: 'MUN CONSULTING SRL SIBIU',
            nameSource: 'onrc_edition',
            legalForm: 'SRL',
            countyCode: 'SB',
            countyName: null,
            active: false,
            identifiers: ['J32/1/1999'],
          },
        ],
      ]);
      const moved = recordingCompanies({
        scopes: [{ scopeKey: SCOPE_B, published: true }],
        parents: companies.state.parents,
      });
      const stale = await search({ q: 'sibiu', docTypes: ['company'] }, 'baseline', moved.port);
      expect(stale).toMatchObject({
        companyContribution: 'partial',
        companyContributionReason: 'generation_scope_stale',
        companyScope: SCOPE_B,
      });
      expect(stale.hits).toEqual(result.hits);
      // The internal control is never a hit or a facet.
      expect(result.facets.map((facet) => facet.value)).not.toContain('palette_generation_control');
    });
    it('distinguishes false from null, and never widens unknown tags', async () => {
      expect((await search({ q: 'sibiu', isUat: false })).hits.map((hit) => hit.id).sort()).toEqual(
        ['county', 'school']
      );
      const unknown = await search({ q: 'sibiu', entityTags: ['future::unknown'] });
      expect(unknown.degraded).toBe(false);
      expect(unknown.hits).toEqual([]);
    });
  }
);
