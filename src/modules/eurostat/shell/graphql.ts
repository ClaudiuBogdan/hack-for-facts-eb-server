/**
 * Eurostat GraphQL: the REST reads under the same names of arguments. The catalog page is typed;
 * the other answers carry the REST object as `payload`, so the two never differ.
 */
import { GraphQLError } from 'graphql';

import {
  callerAddress,
  GRAPHQL_ERROR_CODE,
  invalidInput,
  retryAfterSecondsOf,
  type RateLimiter,
} from '@/modules/shared/index.js';

import { HTTP_MAX_BYTES, type EurostatFailure, type EurostatReader } from './reader.js';

import type { Operation } from '../core/types.js';

export const eurostatTypeDefs = /* GraphQL */ `
  type EurostatRomanianTranslation {
    title: String!
    paths: [String!]!
    description: String
    digest: String!
  }
  type EurostatDatasetMetadata {
    "Unofficial Romanian translation by Transparenta.eu. Description only on a dataset read."
    unofficialRo: EurostatRomanianTranslation
    paths: [String!]!
    "Whether the dataset covers Romania. Null means not known, never no."
    hasRomania: Boolean
    "Whether the dataset covers a European Union aggregate. Null means not known, never no."
    hasUnion: Boolean
    start: String
    end: String
  }
  type EurostatDatasetHit {
    code: ID!
    title: String!
    "The official Eurostat page."
    sourceUrl: String
    updated: String
    "True when this release holds the dataset's values. False: only its catalog entry is here."
    available: Boolean!
    metadata: EurostatDatasetMetadata!
  }
  type EurostatDatasetPage {
    "Pin with publication so the search index does not change between pages."
    searchVersion: String!
    "The release this page was read from. Send it back with a later page."
    publication: ID!
    "The latest release with values, to send as publication when this one has none. The items are not read from it. Null when none is published."
    fullPublication: ID
    "The number of datasets in this release. Only on the first page without q; otherwise null, which means not counted."
    total: Int
    items: [EurostatDatasetHit!]!
    "The next page's after; null on the last page."
    next: Int
  }
  type EurostatAnswer {
    "The release this answer was read from."
    publication: ID!
    "The same object as the REST route of this read. When it has a snapshot, send that with publication in later reads of the dataset, and always on a later page."
    payload: JSON!
  }
  "One axis pinned to one member code, e.g. geo and RO."
  input EurostatAxisFilter {
    axis: String!
    member: String!
  }
  extend type Query {
    "The published Eurostat catalog. Without publication, the latest catalog, which can be newer than the latest release with values. Without q, every dataset, by page."
    eurostatDatasets(
      searchVersion: String
      q: String
      publication: ID
      limit: Int = 20
      after: Int = 0
    ): EurostatDatasetPage!
    "One dataset: axes, periods, counts, source and whether its values are available. With snapshot, exactly that cached version. When available is false the values may still be on their way: retry later."
    eurostatDataset(code: ID!, publication: ID, snapshot: ID): EurostatAnswer!
    "The member codes of one axis, or the periods for axis time. With filters, only members of series that match them, or periods where such a series has a value or a flag."
    eurostatDimensionValues(
      code: ID!
      axis: String!
      filters: [EurostatAxisFilter!]
      publication: ID
      snapshot: ID
      limit: Int = 20
      after: Int = 0
    ): EurostatAnswer!
    "The series matching the filters, by ordinal, with their source flags. Give one period, or a range: every period, of any frequency, wholly between the start of fromPeriod and the end of toPeriod. Either end can be omitted. LTAA has no dates: ask for it with period."
    eurostatSeries(
      code: ID!
      filters: [EurostatAxisFilter!]
      period: String
      fromPeriod: String
      toPeriod: String
      publication: ID
      snapshot: ID
      limit: Int = 20
      after: Int = 0
    ): EurostatAnswer!
    "One exactly filtered series beside the same series of a peer geography."
    eurostatComparison(
      code: ID!
      filters: [EurostatAxisFilter!]!
      peer: String!
      period: String
      publication: ID
      snapshot: ID
    ): EurostatAnswer!
    "The prepared series of the explorer page. Without publication, the latest release with values. Error code CATALOGUE_ONLY: only a catalog is published."
    eurostatExplorer(publication: ID): EurostatAnswer!
  }
`;

export interface Context {
  readonly reply?: { readonly request?: { readonly headers?: Readonly<Record<string, unknown>> } };
}
type Args = Readonly<Record<string, unknown>>;

const fail = (error: EurostatFailure): never => {
  const retryAfterSeconds = retryAfterSecondsOf(error);
  throw new GraphQLError(error.message, {
    extensions: {
      code: error.code ?? GRAPHQL_ERROR_CODE[error.type],
      ...(error.type === 'InvalidInput' && error.field !== undefined && { field: error.field }),
      ...(retryAfterSeconds !== undefined && { retryAfterSeconds }),
    },
  });
};

/** The filter list as the shared axis-to-member object; an axis given twice is refused. */
const withFilters = (args: Args): Args => {
  const list = args['filters'] as readonly { axis: string; member: string }[] | null | undefined;
  if (list === undefined || list === null) return args;
  const pairs = new Map(list.map(({ axis, member }) => [axis, member]));
  if (pairs.size !== list.length)
    return fail(invalidInput('An axis may be filtered only once.', 'filters'));
  return { ...args, filters: Object.fromEntries(pairs) };
};

export const makeEurostatResolvers = (deps: {
  readonly reader: EurostatReader;
  readonly limiter: RateLimiter;
}) => {
  const read = async (operation: Operation, args: Args, context?: Context): Promise<object> => {
    // Per field, not per request: an aliased field is a read of its own.
    const address = callerAddress(context?.reply?.request ?? {});
    const limit = address === undefined ? undefined : deps.limiter.consume(`eurostat:${address}`);
    if (limit?.allowed === false)
      throw new GraphQLError('Too many Eurostat requests; retry later.', {
        extensions: { code: 'RATE_LIMITED', retryAfterMs: limit.retryAfterMs },
      });
    const answer = await deps.reader.read(operation, withFilters(args), HTTP_MAX_BYTES);
    return answer.isOk() ? answer.value.value : fail(answer.error);
  };
  const payload =
    (operation: Operation) => async (_root: unknown, args: Args, context?: Context) => {
      const value = await read(operation, args, context);
      return { publication: (value as { publication: string }).publication, payload: value };
    };
  return {
    Query: {
      eurostatDatasets: (_root: unknown, args: Args, context?: Context) =>
        read('search', args, context),
      eurostatDataset: payload('describe'),
      eurostatDimensionValues: payload('members'),
      eurostatSeries: payload('series'),
      eurostatComparison: payload('compare'),
      eurostatExplorer: payload('explorer'),
    },
  };
};
