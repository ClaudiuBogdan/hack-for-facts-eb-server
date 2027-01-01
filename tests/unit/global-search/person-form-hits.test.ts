/**
 * Kernel global search — a hit whose code is a natural-person form is served
 * with its name masked: the answer is masked in the use case, after the
 * candidate cache, by the registry forms of the page's codes.
 *
 * Hand-written expectations over the literal fixtures of `search-fixtures.ts`
 * (invented names; the fixtures' short codes are not real ones).
 */
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

import { err, ok } from 'neverthrow';
import { describe, expect, it } from 'vitest';

import { serviceUnavailable } from '@/modules/shared/core/errors.js';
import { personNameKey } from '@/modules/shared/core/person-name-search.js';
import {
  makeGlobalSearch,
  type GlobalSearchDeps,
} from '@/modules/shared/core/usecases/global-search.js';
import { createCache } from '@/modules/shared/shell/middleware/cache.js';

import {
  CONTROL_A,
  billHit,
  ngoHit,
  page,
  recordingCompanies,
  scriptedMeili,
  staleCompanyHit,
} from './search-fixtures.js';

import type { NaturalPersonFormRepo } from '@/modules/shared/core/ports.js';
import type { SearchHit } from '@/modules/shared/core/types.js';

/** The palette's company document of CUI 123, written as a sole trader's. */
const soleTraderHit = (): SearchHit => {
  const hit = staleCompanyHit({ title: 'TESTESCU VECHI PFA' });
  return {
    ...hit,
    url: 'https://example.invalid/testescu-fictiv-pfa',
    // Text where an identifier belongs, here with a digit in it.
    identifiers: [...(hit.identifiers ?? []), 'QZELVAX7'],
    attrs: {
      ...hit.attrs,
      title: 'TESTESCU VECHI PFA',
      aliases: ['TESTESCU ALIAS PFA'],
      company_name: 'TESTESCU  FICTIV PFA',
      company_legal_form: 'PFA',
      // An index document that carries text where an identifier belongs.
      company_identifiers: [
        'J05/1/1999',
        'ROONRC.J05/1/1999',
        'F05/12/2001',
        'TESTESCU FICTIV PFA',
        'TESTESCU',
        'QZELVAX7',
        'QZEL7VAX',
        '7QZELVAX',
        'ROONRC.QZELVAX7',
      ],
    },
  };
};

/** Another identity of the page (CUI 789), with the index text a document carries beside its name. */
const otherIdentityHit = (): SearchHit => {
  const hit = ngoHit();
  return {
    ...hit,
    title: 'TESTESCU FICTIV',
    subtitle: 'Testescu, ONG',
    snippet: 'Testescu, ONG',
    url: 'https://example.invalid/testescu-fictiv',
    attrs: {
      ...hit.attrs,
      aliases: ['Testescu Alias'],
      attrs: { kind: 'ong', contact: 'Testescu Fictiv' },
    },
  };
};

const forms = (persons: readonly string[], answer: 'ok' | 'fails' = 'ok') => {
  const asked: string[][] = [];
  const repo: NaturalPersonFormRepo = {
    naturalPersonCodes: async (cuis) => {
      const codes = [...cuis].filter((cui): cui is string => typeof cui === 'string');
      asked.push(codes);
      return answer === 'fails'
        ? err(serviceUnavailable('the registry forms of the served names could not be read'))
        : ok(new Set(codes.filter((cui) => persons.includes(cui))));
    },
  };
  return { repo, asked };
};

const setup = (naturalPersonForms: NaturalPersonFormRepo, withCache = false) => {
  const hits = [soleTraderHit(), otherIdentityHit(), billHit()];
  const facetDistribution = {
    doc_type: Object.fromEntries(hits.map((hit) => [hit.docType, 1])),
  };
  const meili = scriptedMeili({
    controls: [CONTROL_A],
    pages: [page(hits, { facetDistribution })],
  });
  const companies = recordingCompanies({});
  const deps: GlobalSearchDeps = {
    meiliClient: meili.client,
    meiliIndexes: ['entities'],
    companySearch: companies.port,
    naturalPersonForms,
    ...(withCache && { candidateCache: createCache({ ttlMs: 60_000, maxEntries: 10 }) }),
  };
  return { deps, meili };
};

describe('global search: hits of a natural-person form', () => {
  it('serves a company hit with the masked name, in the title and in the company values', async () => {
    const f = forms(['123']);
    const { deps } = setup(f.repo);
    const result = (await makeGlobalSearch(deps, { q: 'testescu vechi' }))._unsafeUnwrap();
    const company = result.hits.find((hit) => hit.docKey === '123');
    expect(company).toMatchObject({
      docType: 'company',
      title: 'T*** F*** PFA',
      company: { name: 'T*** F*** PFA', legalForm: 'PFA' },
    });
    // Nothing of the index document travels with a masked hit.
    expect(company?.attrs).toEqual({});
    expect(company).not.toHaveProperty('url');
    // Among its identifiers only a code, a registration number or a European
    // identifier: a word is not one, with or without a digit in it.
    expect(company?.company?.identifiers).toEqual([
      'J05/1/1999',
      'ROONRC.J05/1/1999',
      'F05/12/2001',
    ]);
    // The hit's own list: the forms of its code, then the company's identifiers.
    expect(company?.identifiers).toEqual([
      '123',
      'RO123',
      'J05/1/1999',
      'ROONRC.J05/1/1999',
      'F05/12/2001',
    ]);
    // Built here from the legal form and the county, never read from the index.
    expect(company?.subtitle).toMatch(/^PFA/u);
    expect(company?.snippet).toBe(company?.subtitle);
    expect(JSON.stringify(company)).not.toMatch(/TESTESCU|FICTIV|VECHI|QZEL/u);
    // One read, for the codes of the page's identities.
    expect(f.asked).toEqual([['123', '789']]);
  });

  it('serves any other identity of the form masked too, without the index text beside it', async () => {
    const { deps } = setup(forms(['789']).repo);
    const result = (await makeGlobalSearch(deps, { q: 'testescu fictiv' }))._unsafeUnwrap();
    const ngo = result.hits.find((hit) => hit.docKey === '789');
    expect(ngo).toMatchObject({
      docType: 'ngo',
      title: 'T*** F***',
      snippet: null,
    });
    expect(ngo?.attrs).toEqual({});
    expect(ngo).not.toHaveProperty('subtitle');
    expect(ngo).not.toHaveProperty('url');
    expect(JSON.stringify(ngo)).not.toMatch(/TESTESCU|Testescu/u);
    // A hit of another form on the same page is as before.
    expect(result.hits.find((hit) => hit.docKey === '123')?.title).toBe('TESTESCU FICTIV PFA');
  });

  it('serves an individual practice of the investment programme masked, with the words that say what it is', async () => {
    const hit = {
      ...otherIdentityHit(),
      docType: 'pnrr_entity',
      title: 'CABINET MEDICAL INDIVIDUAL TESTESCU FICTIV',
    };
    const meili = scriptedMeili({ controls: [CONTROL_A], pages: [page([hit])] });
    const { deps } = setup(forms(['789']).repo);
    const result = (
      await makeGlobalSearch({ ...deps, meiliClient: meili.client }, { q: 'Fictiv Testescu' })
    )._unsafeUnwrap();
    expect(result.hits.map(({ docType, title }) => ({ docType, title }))).toEqual([
      { docType: 'pnrr_entity', title: 'CABINET MEDICAL INDIVIDUAL T*** F***' },
    ]);
    expect(JSON.stringify(result.hits)).not.toMatch(/TESTESCU|Testescu|FICTIV/u);
  });

  it('finds it in full or by its code, and is without it otherwise, in the counts too', async () => {
    const { deps } = setup(forms(['123']).repo);
    const search = async (q: string) => {
      // A page as long as the list: whether another one follows is told by the list without them.
      const answer = (await makeGlobalSearch(deps, { q, limit: 3 }))._unsafeUnwrap();
      return {
        found: answer.hits.map((hit) => hit.docType),
        total: answer.estimatedTotalHits,
        types: answer.facets.map((facet) => facet.value),
        ...answer.continuation,
      };
    };
    // The entry's title and its register name are both its full name.
    const whole = await search('Vechi Testescu');
    expect(await search('testescu fictiv')).toEqual(whole);
    expect(whole.found).toEqual(['company', 'ngo', billHit().docType]);
    expect(whole.types).toContain('company');
    expect(await search('RO123')).toEqual(whole);
    for (const q of ['testescu', 'testescu vech', 'testescu vechi ana', '12'])
      expect(await search(q), q).toEqual({
        found: whole.found.slice(1),
        total: whole.total - 1,
        types: whole.types.filter((type) => type !== 'company'),
        candidatesReturned: 2,
        nextOffset: null,
      });
  });

  it('finds an entry that the index holds masked by the name key or the whole code only', async () => {
    const hit = { ...soleTraderHit(), title: 'T*** V*** PFA' };
    const { deps } = setup(forms(['123']).repo);
    const found = async (q: string, control: Readonly<Record<string, unknown>>) => {
      const { client } = scriptedMeili({ controls: [control], pages: [page([hit]), page([])] });
      const result = await makeGlobalSearch({ ...deps, meiliClient: client }, { q });
      return result._unsafeUnwrap().hits.map((each) => each.docKey);
    };
    const withKeys = { ...CONTROL_A, name_key_version: 1 };
    // The engine is asked for the key first, and for the rest by text.
    expect(await found('testescu vechi', withKeys)).toEqual(['123']);
    expect(await found('123', withKeys)).toEqual(['123']);
    expect(await found('12', withKeys)).toEqual([]);
    // Without keys nothing says how it was found: a name that the source writes with stars.
    expect(await found('testescu', CONTROL_A)).toEqual([]);
    expect(await found('testescu vechi', CONTROL_A)).toEqual([]);
    expect(await found('123', CONTROL_A)).toEqual(['123']);
  });

  it('compares a long name as it was typed, also when only its first words are searched', async () => {
    const practice = 'CABINET MEDICAL INDIVIDUAL DE MEDICINA DE FAMILIE DR TESTESCU QARBIN';
    const named = (docKey: string, name: string): SearchHit => {
      const hit = soleTraderHit();
      const attrs = { ...hit.attrs, title: name, company_name: name };
      return { ...hit, docKey, docId: `company:${docKey}`, title: name, attrs };
    };
    const hits = [named('123', practice), named('124', `${practice} ANA MARIA`)];
    const { client, searchEntities } = scriptedMeili({
      controls: [CONTROL_A],
      pages: [page(hits)],
    });
    const { deps } = setup(forms(['123', '124']).repo, true);
    const found = async (q: string) => {
      const result = (
        await makeGlobalSearch({ ...deps, meiliClient: client, searchPolicy: 'prefix-all' }, { q })
      )._unsafeUnwrap();
      return [result.hits.map((hit) => hit.docKey), result.estimatedTotalHits];
    };
    expect(await found(`${practice} ANA MARIA`)).toEqual([['124'], 1]);
    expect(await found(`${practice} ANA`)).toEqual([[], 0]);
    expect(await found(`${practice} MARIA ANA`)).toEqual([['124'], 1]);
    // Each was asked for with the same first words, and none took the page of another.
    const asked = (searchEntities.mock.calls as unknown as string[][]).map(([q]) => q);
    expect(new Set(asked).size).toBe(1);
    expect(asked).toHaveLength(3);
  });

  it('asks an index with name keys for the key of the whole long name', async () => {
    const name = 'CABINET MEDICAL INDIVIDUAL DE MEDICINA DE FAMILIE DR TESTESCU QARBIN ANA MARIA';
    const { client, searchEntities } = scriptedMeili({
      controls: [{ ...CONTROL_A, name_key_version: 1 }],
      pages: [page([])],
    });
    const { deps } = setup(forms([]).repo);
    await makeGlobalSearch(
      { ...deps, meiliClient: client, searchPolicy: 'prefix-all' },
      { q: name }
    );
    const asked = JSON.stringify(searchEntities.mock.calls);
    expect(personNameKey(name)).not.toBeNull();
    expect(asked).toContain(personNameKey(name));
  });

  it('finds a name that somebody typed with a company form around it', async () => {
    const hit = soleTraderHit();
    const { client } = scriptedMeili({ controls: [CONTROL_A], pages: [page([]), page([hit])] });
    const { deps } = setup(forms(['123']).repo);
    const q = 'SC TESTESCU FICTIV,SRL';
    const result = (
      await makeGlobalSearch({ ...deps, meiliClient: client }, { q })
    )._unsafeUnwrap();
    expect(result.hits.map((found) => found.docKey)).toEqual(['123']);
    expect(result.searchedFor).toBe('TESTESCU FICTIV');
  });

  it('leaves every hit as before when no code of the page is such a form', async () => {
    const { deps } = setup(forms([]).repo);
    const result = (await makeGlobalSearch(deps, { q: 'testescu' }))._unsafeUnwrap();
    expect(result.hits.map((hit) => hit.title)).toEqual([
      'TESTESCU FICTIV PFA',
      'TESTESCU FICTIV',
      billHit().title,
    ]);
    const ngo = result.hits.find((hit) => hit.docKey === '789');
    expect(ngo?.subtitle).toBe('Testescu, ONG');
    expect(ngo?.url).toBe('https://example.invalid/testescu-fictiv');
    expect(ngo?.attrs).toMatchObject({ attrs: { kind: 'ong', contact: 'Testescu Fictiv' } });
  });

  it('withholds every identity, and serves the rest, when the registry forms cannot be read', async () => {
    const { deps } = setup(forms([], 'fails').repo);
    const result = (await makeGlobalSearch(deps, { q: 'testescu' }))._unsafeUnwrap();
    // Neither the company nor the other identity: no name is served on a missing answer.
    expect(result.hits.map((hit) => hit.docType)).toEqual([billHit().docType]);
    expect(result.companyContribution).toBe('unavailable');
    expect(result.companyContributionReason).toBe('company_check_unavailable');
    expect(JSON.stringify(result)).not.toMatch(/TESTESCU|Testescu/u);
    // Nor is either counted.
    expect(result.estimatedTotalHits).toBe(1);
    expect(result.facets).toMatchObject([{ value: billHit().docType, count: 1 }]);
    expect(result.continuation).toEqual({ candidatesReturned: 1, nextOffset: null });
  });

  it('masks after the candidate cache: a cached page is masked by the forms read now', async () => {
    const persons: string[] = [];
    const f = forms(persons);
    const { deps, meili } = setup(f.repo, true);
    const first = (await makeGlobalSearch(deps, { q: 'testescu vechi' }))._unsafeUnwrap();
    expect(first.hits.find((hit) => hit.docKey === '123')?.title).toBe('TESTESCU FICTIV PFA');
    // The registry now says the code is a natural-person form; the page comes from the cache.
    persons.push('123');
    const second = (await makeGlobalSearch(deps, { q: 'testescu vechi' }))._unsafeUnwrap();
    expect(second.hits.find((hit) => hit.docKey === '123')?.title).toBe('T*** F*** PFA');
    expect(meili.searchEntities).toHaveBeenCalledTimes(1);
    expect(f.asked).toHaveLength(2);
  });
});

/**
 * What a masked hit does with each field of a hit. A field added to the hit has
 * to be placed here first: a name, or text that can hold one, is never passed on.
 */
const HIT_FIELDS = {
  /** Served through the mask. */
  masked: ['title'],
  /** A company document's are built here from the legal form and the county; any other is removed. */
  builtHereOrRemoved: ['snippet', 'subtitle'],
  /** Index text or an index address: never served. */
  removed: ['attrs', 'url'],
  /** The company values: `COMPANY_FIELDS`. */
  companyValues: ['company'],
  /** Kept where it is a code, a registration number or a European identifier; any other string is dropped. */
  identifierShaped: ['identifiers'],
  /** A code, a number, a flag or a word of a fixed list: as served for any other hit. */
  notAName: [
    'id',
    'docType',
    'score',
    'source',
    'docId',
    'docKey',
    'countyName',
    'rankBoost',
    'cuis',
    'ngoRegistryNumber',
    'ngoRegistryStatus',
    'ngoIdentityMethod',
    'ngoSourceSnapshotId',
    'roles',
    'isActive',
    'isUat',
    'entityTags',
    'year',
  ],
} as const;

const COMPANY_FIELDS = {
  masked: ['name'],
  identifierShaped: ['identifiers'],
  notAName: ['registryState', 'nameSource', 'legalForm', 'countyCode', 'countyName', 'active'],
} as const;

/** The field names of one exported interface of the kernel's types, read from the source. */
const fieldsOf = (name: string): string[] => {
  const source = readFileSync(
    fileURLToPath(new URL('../../../src/modules/shared/core/types.ts', import.meta.url)),
    'utf8'
  );
  const start = source.indexOf(`export interface ${name} {`);
  expect(start).toBeGreaterThanOrEqual(0);
  const body = source.slice(start, source.indexOf('\n}\n', start));
  return [...body.matchAll(/^ {2}readonly (\w+)\??:/gmu)].map((match) => match[1] ?? '').sort();
};

describe('global search: every field of a masked hit', () => {
  it('is placed: masked, built here, removed, or not a name', () => {
    expect(fieldsOf('SearchHit')).toEqual(Object.values(HIT_FIELDS).flat().sort());
    expect(fieldsOf('SearchHitCompany')).toEqual(Object.values(COMPANY_FIELDS).flat().sort());
  });

  it('serves the fields that are not a name as it does for any other hit', async () => {
    const asRead = (await makeGlobalSearch(setup(forms([]).repo).deps, { q: 'testescu fictiv' }))
      ._unsafeUnwrap()
      .hits.filter((hit) => hit.docKey === '123' || hit.docKey === '789');
    const masked = (
      await makeGlobalSearch(setup(forms(['123', '789']).repo).deps, { q: 'testescu fictiv' })
    )
      ._unsafeUnwrap()
      .hits.filter((hit) => hit.docKey === '123' || hit.docKey === '789');
    expect(masked).toHaveLength(2);
    for (const [index, hit] of masked.entries()) {
      const before = asRead[index];
      for (const field of HIT_FIELDS.notAName) expect(hit[field], field).toEqual(before?.[field]);
      for (const field of COMPANY_FIELDS.notAName) {
        expect(hit.company?.[field], `company.${field}`).toEqual(before?.company?.[field]);
      }
    }
  });
});
