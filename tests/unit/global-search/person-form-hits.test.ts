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
  const meili = scriptedMeili({ controls: [CONTROL_A], pages: [page(hits)] });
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
    const result = (await makeGlobalSearch(deps, { q: 'testescu' }))._unsafeUnwrap();
    const company = result.hits.find((hit) => hit.docKey === '123');
    expect(company).toMatchObject({
      docType: 'company',
      title: 'TE*****U FI***V PFA',
      company: { name: 'TE*****U FI***V PFA', legalForm: 'PFA' },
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
    const result = (await makeGlobalSearch(deps, { q: 'testescu' }))._unsafeUnwrap();
    const ngo = result.hits.find((hit) => hit.docKey === '789');
    expect(ngo).toMatchObject({
      docType: 'ngo',
      title: 'TE*****U FI***V',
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
      await makeGlobalSearch({ ...deps, meiliClient: meili.client }, { q: 'cabinet' })
    )._unsafeUnwrap();
    expect(result.hits.map(({ docType, title }) => ({ docType, title }))).toEqual([
      { docType: 'pnrr_entity', title: 'CABINET MEDICAL INDIVIDUAL TE*****U FI***V' },
    ]);
    expect(JSON.stringify(result)).not.toMatch(/TESTESCU|Testescu|FICTIV/u);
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
  });

  it('masks after the candidate cache: a cached page is masked by the forms read now', async () => {
    const persons: string[] = [];
    const f = forms(persons);
    const { deps, meili } = setup(f.repo, true);
    const first = (await makeGlobalSearch(deps, { q: 'testescu' }))._unsafeUnwrap();
    expect(first.hits.find((hit) => hit.docKey === '123')?.title).toBe('TESTESCU FICTIV PFA');
    // The registry now says the code is a natural-person form; the page comes from the cache.
    persons.push('123');
    const second = (await makeGlobalSearch(deps, { q: 'testescu' }))._unsafeUnwrap();
    expect(second.hits.find((hit) => hit.docKey === '123')?.title).toBe('TE*****U FI***V PFA');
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
    const asRead = (await makeGlobalSearch(setup(forms([]).repo).deps, { q: 'testescu' }))
      ._unsafeUnwrap()
      .hits.filter((hit) => hit.docKey === '123' || hit.docKey === '789');
    const masked = (
      await makeGlobalSearch(setup(forms(['123', '789']).repo).deps, { q: 'testescu' })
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
