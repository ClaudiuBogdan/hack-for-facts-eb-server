import { err, ok, type Result } from 'neverthrow';
import { describe, expect, it, vi } from 'vitest';

import { HIDDEN_SEARCH_WORD } from '@/common/privacy/hidden-names.js';
import { upstreamError, type ApiError } from '@/modules/shared/core/errors.js';
import { secondTries } from '@/modules/shared/core/filters/second-try.js';
import {
  makeGlobalSearch,
  type GlobalSearchDeps,
  type GlobalSearchInput,
} from '@/modules/shared/core/usecases/global-search.js';

import { CONTROL_A, recordingCompanies } from './search-fixtures.js';
import { noNaturalPersonForms } from '../../fixtures/natural-person-forms.js';

import type { EntitiesSearchResult, MeiliClient } from '@/modules/shared/core/ports.js';
import type { SearchHit } from '@/modules/shared/core/types.js';

// Invented names and numbers only: no county 99 exists, and no register of the year 1000.
describe('secondTries', () => {
  it.each([
    ['SC Fictiv Prod SRL', ['Fictiv Prod']],
    ['S.C. FICTIV PROD S.R.L.', ['FICTIV PROD']],
    ['S.C.FICTIV PROD S.R.L', ['FICTIV PROD']],
    ['Fictiv Prod, SRL-D', ['Fictiv Prod']],
    ['fictiv prod s.a.', ['fictiv prod']],
    ['SC. Fictiv', ['Fictiv']],
    ['Fictiv Prod', []],
    ['Scoala Fictiva', []],
    ['Casa Fictiv', []],
  ])('leaves out SC and the legal form: %s', (typed, forms) => {
    expect(secondTries(typed)).toEqual(forms);
  });

  it.each([
    ['RO1234567890', ['1234567890']],
    ['ro 1234567890', ['1234567890']],
    ['CUI 1234567890', ['1234567890']],
    ['C.I.F.: RO 1234567890', ['1234567890']],
    ['1234567890', []],
    ['RO12345678901', []],
  ])('reads only the number of a tax code: %s', (typed, forms) => {
    expect(secondTries(typed)).toEqual(forms);
  });

  it.each([
    ['J99/123/1000', ['J100000012399']],
    ['J99 / 123 / 1000', ['J100000012399']],
    ['J5 / 123 / 1000', ['J100000012305', 'J05/123/1000']],
    ['J1000000123997', ['J99/123/1000']],
    // The register writes a county below ten both ways.
    ['J5/123/1000', ['J100000012305', 'J05/123/1000']],
    ['J05/123/1000', ['J100000012305', 'J5/123/1000']],
    ['J1000000123057', ['J05/123/1000', 'J5/123/1000']],
  ])('gives the other forms of a trade register number: %s', (typed, forms) => {
    expect(secondTries(typed)).toEqual(forms);
  });

  it('keeps the first ten words of a longer name, as typed', () => {
    expect(
      secondTries('Asociația unu, doi trei patru cinci șase șapte opt nouă zece unsprezece')
    ).toEqual(['Asociația unu, doi trei patru cinci șase șapte opt nouă']);
    expect(secondTries('SC unu doi trei patru cinci sase sapte opt noua zece SRL')).toEqual([
      'unu doi trei patru cinci sase sapte opt noua zece',
    ]);
  });

  it('leaves the quotes and dashes out of a longer name', () => {
    for (const typed of [
      'unu "doi trei-patru" -cinci sase sapte opt noua zece unsprezece',
      'unu "doi trei-patru - cinci sase sapte opt noua zece unsprezece',
    ])
      expect(secondTries(typed)).toEqual(['unu doi trei-patru cinci sase sapte opt noua zece']);
  });

  it('has nothing to try for a hidden name, wherever it stands', () => {
    const ten = 'unu doi trei patru cinci sase sapte opt noua zece';
    for (const typed of [`SC ${HIDDEN_SEARCH_WORD} SRL`, `${ten} ${HIDDEN_SEARCH_WORD}`])
      expect(secondTries(typed)).toEqual([]);
  });

  it('has nothing to try for a quoted phrase, a plain name or no words', () => {
    for (const typed of ['"SC Fictiv SRL"', 'SC', '...', 'Fictiv  Prod', ' ', ''])
      expect(secondTries(typed)).toEqual([]);
  });
});

const HIT: SearchHit = {
  id: 'legal_act:1',
  docType: 'legal_act',
  title: 'Fictiv',
  snippet: null,
  score: 0.9,
  source: 'meili',
  attrs: { privacy_class: 'public' },
};
const NOTHING: EntitiesSearchResult = { hits: [], facetDistribution: {}, estimatedTotalHits: 0 };
const FOUND: EntitiesSearchResult = { hits: [HIT], facetDistribution: {}, estimatedTotalHits: 1 };

/** An engine that finds `HIT` for the given texts alone. */
const search = async (
  finds: Readonly<Record<string, Result<EntitiesSearchResult, ApiError>>>,
  input: GlobalSearchInput
) => {
  const engine = vi.fn(
    async (q: string, _index: string, _opts: unknown) => finds[q] ?? ok(NOTHING)
  );
  const info = vi.fn((_line: unknown, _message?: string) => undefined);
  const deps: GlobalSearchDeps = {
    searchPolicy: 'prefix-all',
    meiliClient: {
      searchEntities: engine,
      readGenerationControl: async () => ok(CONTROL_A),
    } as unknown as MeiliClient,
    meiliIndexes: ['entities'],
    naturalPersonForms: noNaturalPersonForms,
    companySearch: recordingCompanies({}).port,
    logger: { info },
  };
  const answer = await makeGlobalSearch(deps, input);
  return { answer, engine, asked: engine.mock.calls.map(([q]) => q), info };
};
const LONG = 'unu doi trei patru cinci sase sapte opt noua zece unsprezece';
const TEN = 'unu doi trei patru cinci sase sapte opt noua zece';

describe('makeGlobalSearch — the second try', () => {
  it('leaves a search that finds something as it is', async () => {
    const { answer, asked } = await search({ 'SC Fictiv SRL': ok(FOUND) }, { q: 'SC Fictiv SRL' });
    expect(asked).toEqual(['SC Fictiv SRL']);
    expect(answer._unsafeUnwrap()).not.toHaveProperty('searchedFor');
  });

  it('counts a candidate that is withheld as found', async () => {
    const withheld = { ...NOTHING, estimatedTotalHits: 1 };
    const { asked } = await search({ 'SC Fictiv SRL': ok(withheld) }, { q: 'SC Fictiv SRL' });
    expect(asked).toEqual(['SC Fictiv SRL']);
  });

  it('searches the other form with the same filters and page, and says so', async () => {
    const { answer, asked, engine, info } = await search(
      { Fictiv: ok(FOUND) },
      { q: 'SC Fictiv SRL', docTypes: ['legal_act'], limit: 5, offset: 5 }
    );
    expect(asked).toEqual(['SC Fictiv SRL', 'Fictiv']);
    expect(engine.mock.calls[1]?.[2]).toEqual(engine.mock.calls[0]?.[2]);
    expect(answer._unsafeUnwrap()).toMatchObject({
      query: 'SC Fictiv SRL',
      searchedFor: 'Fictiv',
      hits: [HIT],
    });
    expect(info.mock.calls.map(([line]) => line)).toMatchObject([
      { secondTry: false, hitCount: 0 },
      { secondTry: true, hitCount: 1 },
    ]);
    expect(JSON.stringify(info.mock.calls)).not.toContain('Fictiv');
  });

  it('stops at the first form that finds something', async () => {
    const { answer, asked } = await search(
      { 'J05/123/1000': ok(FOUND), 'J5/123/1000': ok(FOUND) },
      { q: 'J1000000123057' }
    );
    expect(asked).toEqual(['J1000000123057', 'J05/123/1000']);
    expect(answer._unsafeUnwrap().searchedFor).toBe('J05/123/1000');
  });

  it('answers as today when no form finds anything', async () => {
    const { answer, asked } = await search({}, { q: 'SC Fictiv SRL' });
    expect(asked).toEqual(['SC Fictiv SRL', 'Fictiv']);
    expect(answer._unsafeUnwrap()).toMatchObject({ query: 'SC Fictiv SRL', hits: [] });
    expect(answer._unsafeUnwrap()).not.toHaveProperty('searchedFor');
  });

  it('searches the first ten words instead of refusing a longer name', async () => {
    for (const q of [LONG, `"${LONG}"`, `${LONG} "zece`, `${LONG} -zece`]) {
      const { answer, asked } = await search({ [TEN]: ok(FOUND) }, { q });
      expect(asked).toEqual([TEN]);
      expect(answer._unsafeUnwrap()).toMatchObject({ query: q, searchedFor: TEN });
    }
    const empty = await search({}, { q: LONG });
    expect(empty.answer._unsafeUnwrap()).toMatchObject({ searchedFor: TEN, hits: [] });
  });

  it('refuses every other malformed text as before', async () => {
    for (const q of ['"fictiv', 'fictiv -prod', `${LONG} \u0000`, `${LONG} ${'x'.repeat(2048)}`]) {
      const { answer, engine } = await search({}, { q });
      expect(answer.isErr()).toBe(true);
      expect(engine).not.toHaveBeenCalled();
    }
  });

  it('does not try again while the engine is down', async () => {
    const { answer, asked } = await search(
      { 'SC Fictiv SRL': err(upstreamError('down', 'meilisearch')) },
      { q: 'SC Fictiv SRL' }
    );
    expect(asked).toEqual(['SC Fictiv SRL']);
    expect(answer._unsafeUnwrap().degraded).toBe(true);
  });
});
