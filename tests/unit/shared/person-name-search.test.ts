/**
 * Kernel — a search for a name that is served masked: the words it has to name
 * (one list of invented names, the index builder's too), and the two questions
 * the entities index gets.
 */
import { err, ok } from 'neverthrow';
import { describe, expect, it } from 'vitest';

import { upstreamError } from '@/modules/shared/core/errors.js';
import { maskPersonName } from '@/modules/shared/core/person-name-mask.js';
import {
  asksForPerson,
  personNameKey,
  personNameWords,
} from '@/modules/shared/core/person-name-search.js';
import { searchEntitiesByName } from '@/modules/shared/core/search-entities-by-name.js';

import examples from '../../fixtures/person-name-search/name-key.json' with { type: 'json' };

import type { EntitiesSearchResult, MeiliClient } from '@/modules/shared/core/ports.js';
import type { GenerationControlReading } from '@/modules/shared/core/search-generation.js';

describe('the words of a full name', () => {
  it.each(examples)('$name', ({ name, masked, words }) => {
    expect(maskPersonName(name)).toBe(masked);
    expect(personNameWords(name)).toEqual(words ?? []);
    expect(personNameKey(name) === null).toBe(words === null);
  });

  it('give one key, whatever the way of writing', () => {
    expect(personNameKey('ȘUȚAN QARBIN PFA')).toBe('728176ccb4e288b8c246629f1bf2aff3');
    expect(personNameKey('qarbin sutan')).toBe('728176ccb4e288b8c246629f1bf2aff3');
    expect(personNameKey('qarbin suta')).not.toBe('728176ccb4e288b8c246629f1bf2aff3');
  });
});

describe('a search for a person', () => {
  it('has the whole name, or the tax code', () => {
    const asks = (q: string) => asksForPerson(q, '9921001', 'TESTESCU QARBIN PFA');
    expect(['testescu qarbin', 'Qarbin Testescu PFA', '9921001', 'RO9921001'].map(asks)).toEqual([
      true,
      true,
      true,
      true,
    ]);
    expect(
      ['testescu', 'testescu qarbi', 'testescu qarbin ana', '992100', 'pfa', ''].map(asks)
    ).toEqual([false, false, false, false, false, false]);
  });

  it('finds no name that has nothing hidden', () => {
    expect(asksForPerson('', null, 'PERSOANA FIZICA AUTORIZATA')).toBe(false);
    expect(asksForPerson('pfa', null, 'PFA')).toBe(false);
  });
});

describe('the entities index by name', () => {
  const control = (nameKeyVersion: number | null) =>
    ({ state: 'valid', control: { nameKeyVersion } }) as GenerationControlReading;
  const hit = (docId: string) => ({ docId }) as EntitiesSearchResult['hits'][number];
  /** Two entries with the name's key, thirty by text. */
  const index = () => {
    const asked: { q: string; filter: unknown; limit: number; offset: number }[] = [];
    const client: Pick<MeiliClient, 'searchEntities'> = {
      searchEntities: async (q, _index, { filter, limit, offset = 0 }) => {
        asked.push({ q, filter, limit, offset });
        const byKey = (filter as readonly string[]).some((clause) =>
          clause.startsWith('name_key =')
        );
        const all = Array.from(
          { length: byKey ? 2 : 30 },
          (_, n) => `${byKey ? 'k' : 't'}${String(n)}`
        );
        return ok({
          hits: all.slice(offset, offset + limit).map(hit),
          facetDistribution: {
            doc_type: byKey ? { company: 2 } : { company: 10, organization: 20 },
          },
          estimatedTotalHits: all.length,
        });
      },
    };
    return { client, asked };
  };
  const options = { filter: ['privacy_class = "public"'], limit: 5 };
  const ids = (result: Awaited<ReturnType<typeof searchEntitiesByName>>) =>
    result._unsafeUnwrap().hits.map((row) => row.docId);

  it('asks for the key beside the text, and gives one list', async () => {
    const { client, asked } = index();
    const result = await searchEntitiesByName(
      client,
      control(1),
      'sutan qarbin',
      'entities',
      options
    );
    expect(asked).toEqual([
      {
        q: '',
        filter: [...options.filter, 'name_key = "728176ccb4e288b8c246629f1bf2aff3"'],
        limit: 5,
        offset: 0,
      },
      {
        q: 'sutan qarbin',
        filter: [...options.filter, 'name_key NOT EXISTS'],
        limit: 3,
        offset: 0,
      },
    ]);
    expect(ids(result)).toEqual(['k0', 'k1', 't0', 't1', 't2']);
    expect(result._unsafeUnwrap()).toMatchObject({
      estimatedTotalHits: 32,
      facetDistribution: { doc_type: { company: 12, organization: 20 } },
    });
  });

  it('goes on with the next page where the last one ended', async () => {
    const { client } = index();
    const page = async (offset: number) =>
      ids(
        await searchEntitiesByName(client, control(1), 'sutan qarbin', 'e', { ...options, offset })
      );
    expect(await page(5)).toEqual(['t3', 't4', 't5', 't6', 't7']);
    expect(await page(1)).toEqual(['k1', 't0', 't1', 't2', 't3']);
  });

  it('asks once for a number: an entry with a key has to have the whole code', async () => {
    const { client, asked } = index();
    await searchEntitiesByName(client, control(1), 'RO9921001', 'entities', options);
    const whole = 'name_key NOT EXISTS OR identifiers = "9921001" OR identifier_exact = "9921001"';
    expect(asked).toEqual([
      { q: 'RO9921001', filter: [...options.filter, whole], limit: 5, offset: 0 },
    ]);
  });

  it('takes the key from the whole name when it asks for the first words of it', async () => {
    const { client, asked } = index();
    const name = 'sutan qarbin ana';
    await searchEntitiesByName(client, control(1), 'sutan qarbin', 'e', { ...options, name });
    expect(asked.map(({ q, filter }) => [q, (filter as readonly string[]).at(-1)])).toEqual([
      ['', `name_key = "${personNameKey(name) ?? ''}"`],
      ['sutan qarbin', 'name_key NOT EXISTS'],
    ]);
    expect(personNameKey(name)).not.toBe(personNameKey('sutan qarbin'));
  });

  it('asks as before in an index without the keys', async () => {
    for (const [reading, q] of [
      [control(null), 'RO9921001'],
      [control(null), 'sutan qarbin'],
      [control(2), 'sutan qarbin'],
      [{ state: 'missing' }, 'sutan qarbin'],
    ] as const) {
      const { client, asked } = index();
      await searchEntitiesByName(client, reading, q, 'entities', options);
      expect(asked).toEqual([{ q, filter: options.filter, limit: 5, offset: 0 }]);
    }
  });

  it('gives the error when one of the two is not answered', async () => {
    const failing = (failed: number) => {
      let call = 0;
      const { client } = index();
      return {
        searchEntities: ((...args) =>
          (call += 1) === failed
            ? Promise.resolve(err(upstreamError('no answer', 'meilisearch')))
            : client.searchEntities(...args)) as MeiliClient['searchEntities'],
      };
    };
    for (const failed of [1, 2]) {
      const result = await searchEntitiesByName(
        failing(failed),
        control(1),
        'sutan qarbin',
        'e',
        options
      );
      expect(result.isErr()).toBe(true);
    }
  });
});
