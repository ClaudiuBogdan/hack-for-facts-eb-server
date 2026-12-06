/**
 * The static chart datasets' list on the kernel endpoint (restored 6 Dec 2026): the chart editor's „Serie statică"
 * searches it, and it went with the legacy /graphql in d10d6e39 while `staticChartAnalytics` was kept. The client's own
 * documents (golden-master corpus `datasets-list-ro`, `datasets-list-en`, `datasets-by-ids` without `data`) run over the
 * bundled YAML datasets.
 */
import { makeExecutableSchema } from '@graphql-tools/schema';
import { graphql } from 'graphql';
import { describe, expect, it } from 'vitest';

import {
  DATASETS_LIST_TYPEDEFS,
  createDatasetRepo,
  makeDatasetsListResolvers,
} from '@/modules/datasets/index.js';

const schema = makeExecutableSchema({
  typeDefs: ['type Query { _empty: Boolean }', DATASETS_LIST_TYPEDEFS],
  resolvers: makeDatasetsListResolvers({
    datasetRepo: createDatasetRepo({ rootDir: './datasets/yaml' }),
  }),
});

const LIST = /* GraphQL */ `
  query Datasets($search: String!, $limit: Int!, $offset: Int!, $lang: String) {
    datasets(filter: { search: $search }, limit: $limit, offset: $offset, lang: $lang) {
      nodes {
        id
        name
        description
        sourceName
        sourceUrl
        xAxis {
          name
          type
          unit
        }
        yAxis {
          name
          type
          unit
        }
      }
      pageInfo {
        totalCount
        hasNextPage
      }
    }
  }
`;

const BY_IDS = /* GraphQL */ `
  query GetDatasets($ids: [ID!]!, $lang: String) {
    datasets(filter: { ids: $ids }, lang: $lang) {
      nodes {
        id
        name
        description
        sourceName
        sourceUrl
        xAxis {
          name
          type
          unit
        }
        yAxis {
          name
          type
          unit
        }
      }
    }
  }
`;

interface ListAnswer {
  datasets: {
    nodes: { id: string; name: string; xAxis: { unit: string } }[];
    pageInfo: { totalCount: number; hasNextPage: boolean };
  };
}

const run = async <T>(source: string, variableValues: Record<string, unknown>) => {
  const result = await graphql({ schema, source, variableValues });
  expect(result.errors).toBeUndefined();
  return result.data as T;
};

describe('datasets (static chart datasets list)', () => {
  it('lists every bundled dataset for the editor’s empty search, as the client asks (limit 100)', async () => {
    const data = await run<ListAnswer>(LIST, { search: '', limit: 100, offset: 0 });
    expect(data.datasets.nodes.length).toBeGreaterThan(0);
    expect(data.datasets.pageInfo.totalCount).toBe(data.datasets.nodes.length);
    expect(data.datasets.nodes.map((node) => node.id)).toContain('ro.economics.gdp.yearly');
  });

  it('answers the English list too', async () => {
    const data = await run<ListAnswer>(LIST, { search: '', limit: 100, offset: 0, lang: 'en' });
    expect(data.datasets.nodes.length).toBeGreaterThan(0);
  });

  it('narrows by search and pages', async () => {
    const all = await run<ListAnswer>(LIST, { search: '', limit: 100, offset: 0 });
    const first = await run<ListAnswer>(LIST, { search: '', limit: 1, offset: 0 });
    expect(first.datasets.nodes).toHaveLength(1);
    expect(first.datasets.pageInfo.hasNextPage).toBe(all.datasets.pageInfo.totalCount > 1);
    const gdp = all.datasets.nodes.find((node) => node.id === 'ro.economics.gdp.yearly');
    const searched = await run<ListAnswer>(LIST, { search: gdp!.name, limit: 100, offset: 0 });
    expect(searched.datasets.nodes.map((node) => node.id)).toContain('ro.economics.gdp.yearly');
  });

  it('reads the series a chart already holds by id (the client’s labels)', async () => {
    const data = await run<ListAnswer>(BY_IDS, { ids: ['ro.economics.gdp.yearly'], lang: 'RO' });
    expect(data.datasets.nodes.map((node) => node.id)).toEqual(['ro.economics.gdp.yearly']);
  });

  it('reads a null filter member as no filter, never an internal error', async () => {
    const all = await run<ListAnswer>(LIST, { search: '', limit: 100, offset: 0 });
    for (const filter of ['{ ids: null }', '{ search: null }']) {
      const data = await run<ListAnswer>(
        `query { datasets(filter: ${filter}, limit: 100) { nodes { id name xAxis { unit } } pageInfo { totalCount hasNextPage } } }`,
        {}
      );
      expect(data.datasets.pageInfo.totalCount).toBe(all.datasets.pageInfo.totalCount);
    }
  });
});
