/**
 * Shared Kernel — a text search in the entities index.
 *
 * An index with name keys holds no full name of an entry whose name is served
 * masked. Such an entry carries `name_key` (`personNameKey` of its full name, or
 * empty) and is asked for by that key alone; every other entry is searched by its
 * text. The answer is one list, those found by key first: its hits, total, facets
 * and pages. A number finds the others also by its beginning, and a keyed entry when
 * it is its whole tax code.
 */

import { err, ok, type Result } from 'neverthrow';

import { taxCodeOf } from './filters/second-try.js';
import { PERSON_NAME_KEY_VERSION, personNameKey } from './person-name-search.js';

import type { ApiError } from './errors.js';
import type { SearchPolicy } from './filters/search-policy.js';
import type { EntitiesSearchResult, MeiliClient } from './ports.js';
import type { GenerationControlReading } from './search-generation.js';

type FacetCounts = EntitiesSearchResult['facetDistribution'];

const NOTHING: EntitiesSearchResult = { hits: [], facetDistribution: {}, estimatedTotalHits: 0 };

const added = (a: FacetCounts, b: FacetCounts): FacetCounts => {
  const sum: Record<string, Record<string, number>> = {};
  for (const [facet, counts] of [...Object.entries(a), ...Object.entries(b)]) {
    const total = (sum[facet] ??= {});
    for (const [value, count] of Object.entries(counts)) total[value] = (total[value] ?? 0) + count;
  }
  return sum;
};

export const searchEntitiesByName = async (
  client: Pick<MeiliClient, 'searchEntities'>,
  control: GenerationControlReading,
  q: string,
  index: string,
  options: {
    readonly policy?: SearchPolicy;
    readonly filter: readonly string[];
    readonly facets?: readonly string[];
    readonly limit: number;
    readonly offset?: number;
    /** The whole name asked for, where `q` is only its first words. */
    readonly name?: string;
  }
): Promise<Result<EntitiesSearchResult, ApiError>> => {
  const hasKeys =
    control.state === 'valid' && control.control.nameKeyVersion === PERSON_NAME_KEY_VERSION;
  const { name = q, ...asked } = options;
  if (!hasKeys) return client.searchEntities(q, index, asked);

  const { filter, limit, offset = 0 } = asked;
  const code = taxCodeOf(q);
  if (code !== undefined) {
    const whole = `name_key NOT EXISTS OR identifiers = "${code}" OR identifier_exact = "${code}"`;
    return client.searchEntities(q, index, { ...asked, filter: [...filter, whole] });
  }
  const key = personNameKey(name);
  const byKey =
    key === null
      ? ok(NOTHING)
      : await client.searchEntities('', index, {
          ...asked,
          filter: [...filter, `name_key = "${key}"`],
        });
  if (byKey.isErr()) return err(byKey.error);
  const named = byKey.value;
  const byText = await client.searchEntities(q, index, {
    ...asked,
    filter: [...filter, 'name_key NOT EXISTS'],
    limit: limit - named.hits.length,
    offset: Math.max(0, offset - named.estimatedTotalHits),
  });
  return byText.map((rest) => ({
    hits: [...named.hits, ...rest.hits],
    facetDistribution: added(named.facetDistribution, rest.facetDistribution),
    estimatedTotalHits: named.estimatedTotalHits + rest.estimatedTotalHits,
  }));
};
