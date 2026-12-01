/**
 * Budget — the names of entity analytics go through the name mask.
 *
 * An entity with no public-entity row is named by the directory, so a
 * natural-person form among them is served masked, as on every other surface.
 * One forms read per page, made after the page is read; when it fails, no
 * name is served. Names and codes are invented (the codes fail the check
 * digit); expected values are written by hand.
 */
import { readdirSync, readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

import { makeExecutableSchema } from '@graphql-tools/schema';
import { Decimal } from 'decimal.js';
import { err, ok } from 'neverthrow';
import { describe, expect, it } from 'vitest';

import { makeBudgetGroupedResolvers } from '@/modules/budget/shell/graphql/legacy/grouped-resolvers.js';
import { budgetGroupedTypeDefs } from '@/modules/budget/shell/graphql/legacy/grouped-typedefs.js';
import {
  budgetLegacyCollisionTypeDefs,
  budgetLegacyTypeDefs,
} from '@/modules/budget/shell/graphql/legacy/typedefs.js';
import { budgetTypeDefs } from '@/modules/budget/shell/graphql/typedefs.js';
import {
  baseTypeDefs,
  mergeGraphqlSlices,
  scalarResolvers,
  serviceUnavailable,
  type NaturalPersonFormRepo,
} from '@/modules/shared/index.js';

import type {
  GroupedEntity,
  GroupedPage,
} from '@/modules/budget/core/legacy-analytics/grouped-types.js';

// @graphql-tools/schema uses CommonJS graphql; execute with that same runtime instance.
const { graphql } = createRequire(import.meta.url)('graphql') as typeof import('graphql');

const PERSON = '9921001';
const BODY = '9921005';
const PERSON_NAME = 'TESTESCU FICTIV PFA';
const PERSON_MASKED = 'TE*****U FI***V PFA';
const BODY_NAME = 'PRIMARIA DE TEST';

const entity = (cui: string, name: string): GroupedEntity => ({
  entity_cui: cui,
  entity_name: name,
  entity_type: null,
  uat_id: null,
  county_code: null,
  county_name: null,
  population: null,
  amount: new Decimal('10'),
  total_amount: new Decimal('10'),
  per_capita_amount: null,
});

const pageOf = (nodes: readonly GroupedEntity[]): GroupedPage<GroupedEntity> => ({
  nodes,
  pageInfo: { totalCount: nodes.length, hasNextPage: false, hasPreviousPage: false },
});

/** A forms read that takes PERSON, and records what it was asked. */
const forms = (answer: 'ok' | 'fails' = 'ok') => {
  const asked: string[][] = [];
  const repo: NaturalPersonFormRepo = {
    naturalPersonCodes: async (cuis) => {
      const codes = [...cuis].filter((cui): cui is string => typeof cui === 'string');
      asked.push(codes);
      return answer === 'fails'
        ? err(serviceUnavailable('the registry forms of the served names could not be read'))
        : ok(new Set(codes.filter((cui) => cui === PERSON)));
    },
  };
  return { repo, asked };
};

type Deps = Parameters<typeof makeBudgetGroupedResolvers>[0];

const QUERY = `{
  entityAnalytics(
    filter: { account_category: ch, report_period: { type: YEAR, selection: { dates: ["2024"] } } }
  ) {
    nodes { entity_cui entity_name }
    pageInfo { totalCount }
  }
}`;

/** The query on the composed wire schema, over the given resolver dependencies. */
const serve = async (deps: Pick<Deps, 'naturalPersonForms'> & Partial<Deps>) => {
  const { typeDefs } = mergeGraphqlSlices(baseTypeDefs, [
    {
      source: 'budget',
      typeDefs: [
        budgetTypeDefs,
        budgetLegacyTypeDefs,
        budgetLegacyCollisionTypeDefs,
        budgetGroupedTypeDefs,
      ].join('\n'),
    },
  ]);
  const page = pageOf([]);
  const schema = makeExecutableSchema({
    typeDefs,
    resolvers: {
      ...scalarResolvers,
      ...makeBudgetGroupedResolvers({
        grouped: {
          entities: () => Promise.resolve(ok(page)),
          classifications: () => Promise.resolve(ok({ ...page, nodes: [] })),
        },
        factors: { yearly: () => Promise.resolve(ok(null)) },
        population: { scopedPopulation: () => Promise.resolve(ok(null)) },
        ...deps,
      }),
    },
  });
  return graphql({ schema, source: QUERY });
};

const BOTH = [entity(PERSON, PERSON_NAME), entity(BODY, BODY_NAME)];
const SERVED = {
  entityAnalytics: {
    nodes: [
      { entity_cui: PERSON, entity_name: PERSON_MASKED },
      { entity_cui: BODY, entity_name: BODY_NAME },
    ],
    pageInfo: { totalCount: 2 },
  },
};

describe('entityAnalytics — names through the mask', () => {
  it('masks a natural-person form read by the repository, with one forms read for the page', async () => {
    const f = forms();
    const result = await serve({
      naturalPersonForms: f.repo,
      grouped: {
        entities: () => Promise.resolve(ok(pageOf(BOTH))),
        classifications: () => Promise.resolve(ok(pageOf([]) as never)),
      },
    });
    expect(result.errors).toBeUndefined();
    expect(result.data).toEqual(SERVED);
    expect(f.asked).toEqual([[PERSON, BODY]]);
  });

  it('masks the same page when the native adapter reads it', async () => {
    const f = forms();
    const result = await serve({
      naturalPersonForms: f.repo,
      entityAnalytics: () => Promise.resolve(ok(pageOf(BOTH))),
    });
    expect(result.errors).toBeUndefined();
    expect(result.data).toEqual(SERVED);
    expect(f.asked).toEqual([[PERSON, BODY]]);
  });

  it('serves the code when the mask leaves nothing of the name', async () => {
    const result = await serve({
      naturalPersonForms: forms().repo,
      entityAnalytics: () => Promise.resolve(ok(pageOf([entity(PERSON, '2024')]))),
    });
    expect(result.data).toEqual({
      entityAnalytics: {
        nodes: [{ entity_cui: PERSON, entity_name: PERSON }],
        pageInfo: { totalCount: 1 },
      },
    });
  });

  it('serves no name when the forms cannot be read', async () => {
    const result = await serve({
      naturalPersonForms: forms('fails').repo,
      entityAnalytics: () => Promise.resolve(ok(pageOf(BOTH))),
    });
    expect(result.data).toBeNull();
    expect(result.errors?.map((error) => error.extensions['code'])).toEqual([
      'SERVICE_UNAVAILABLE',
    ]);
    expect(JSON.stringify(result)).not.toContain('TESTESCU');
    expect(JSON.stringify(result)).not.toContain(BODY_NAME);
  });

  it('reads no forms for an empty page', async () => {
    const f = forms();
    const result = await serve({
      naturalPersonForms: f.repo,
      entityAnalytics: () => Promise.resolve(ok(pageOf([]))),
    });
    expect(result.errors).toBeUndefined();
    expect(f.asked).toEqual([]);
  });

  it('is the only read of the application that serves an entity name of this repository', () => {
    // Over the whole source tree: one caller of the repository's entity read (the
    // use case); the use case is called by the resolver and by the native adapter,
    // whose read reaches a caller through the resolver alone; and the resolver masks.
    const root = fileURLToPath(new URL('../../../../src/', import.meta.url));
    const sources = readdirSync(root, { recursive: true, encoding: 'utf8' })
      .filter((path) => path.endsWith('.ts'))
      .map((path) => [path.replaceAll('\\', '/'), readFileSync(`${root}${path}`, 'utf8')] as const);
    const callers = (call: RegExp): string[] =>
      sources.flatMap(([path, text]) => (text.match(call) ?? []).map(() => path));
    expect(callers(/\.entities\(/gu)).toEqual([
      'modules/budget/core/legacy-analytics/grouped-usecase.ts',
    ]);
    expect(callers(/(?<!const )groupedEntityAnalytics\(/gu).sort()).toEqual([
      'modules/budget/shell/graphql/legacy/grouped-resolvers.ts',
      'modules/budget/shell/native/grouped-entities.ts',
    ]);
    // The native adapter's read is `deps.entityAnalytics`, called in the resolver and nowhere else.
    expect(callers(/\.entityAnalytics(?:\?\.)?\(/gu)).toEqual([
      'modules/budget/shell/graphql/legacy/grouped-resolvers.ts',
    ]);
    const resolver = sources.find(([path]) => path.endsWith('legacy/grouped-resolvers.ts'))?.[1];
    expect(resolver).toMatch(/maskedEntityNames\(\s*deps\.naturalPersonForms,/u);
  });
});
