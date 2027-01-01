import { makeExecutableSchema } from '@graphql-tools/schema';
import { graphql } from 'graphql';
import { Kysely, PostgresDialect } from 'kysely';
import { err, ok, type Result } from 'neverthrow';
import pg from 'pg';
import { describe, expect, it } from 'vitest';

import { toUserId } from '@/modules/auth/index.js';
import { makeNgosModule } from '@/modules/ngos/index.js';
import {
  makeNgoFinderResolvers,
  ngoFinderTypeDefs,
} from '@/modules/ngos/shell/graphql/finder-schema.js';
import { ngoRegistryTypeDefs } from '@/modules/ngos/shell/graphql/schema.js';
import { serviceUnavailable, type ApiError, type ProdDatabase } from '@/modules/shared/index.js';

import type { NgoFinderPage, NgoFinderRequest } from '@/modules/ngos/core/finder.js';

const page: NgoFinderPage = {
  edges: [
    {
      cursor: 'cursor-7',
      node: {
        id: 'org-7',
        sortNumber: 7,
        registryNumber: '7/A/2001',
        registrationDate: null,
        name: 'ASOCIAȚIA EXEMPLU',
        nameWithheld: false,
        category: 'association',
        status: null,
        publicUtility: null,
        countyCode: 'CJ',
        county: 'CLUJ',
        locality: null,
        cui: '1000001',
        entryCount: 2,
        conflicts: ['status', 'locality'],
        statementState: 'filed',
        income: [
          { fiscalYear: 2025, amount: '0', suspected: null, sourceUrl: null, sourceRowNumber: 3 },
        ],
        incomeTrend: null,
        activity: 'unclear',
        activityReason: 'status_disagrees',
        signals: [
          {
            kind: 'registry_status',
            value: 'status_disagrees',
            fiscalYear: null,
            asOf: '2026-11-02',
            source: 'ngo_register',
            sourceUrl: null,
          },
        ],
        relation: 'group_2',
        outOfFocus: 'mutual_aid',
      },
    },
  ],
  hasNext: true,
  totalCount: 41,
  unclearCountyCount: 3,
  withoutCodeCount: 8,
  outOfFocusCount: 6,
  counts: {
    county: [{ value: null, count: 41 }],
    category: [],
    status: [],
    activity: [],
    relation: [{ value: 'none', count: 40 }],
  },
  loadedYears: [2025, 2024, 2023],
  snapshot: {
    id: 'edition-2',
    sourceDeclaredDate: null,
    importedAt: '2026-11-03T08:00:00Z',
    capturedAt: '2026-11-02T08:00:00Z',
    refreshOverdue: false,
    acceptedAt: null,
    recordCount: 5,
    isCurrent: true,
    sourceUrl: 'https://rnong.just.ro/registru-ong',
    coverageBasis: 'provided_artifact',
    nationalCompleteness: 'unverified',
  },
};

const contextValue = {
  auth: { userId: toUserId('user_1'), sessionId: 's', expiresAt: new Date(0) },
};
const ask = async (
  field: string,
  options: { allowed?: boolean; answer?: Result<NgoFinderPage, ApiError> } = {}
) => {
  const { allowed = true, answer = ok(page) } = options;
  const requests: NgoFinderRequest[] = [];
  const resolvers = makeNgoFinderResolvers(
    { hasPermission: () => Promise.resolve(allowed) },
    {
      all: () => Promise.reject(new Error('not the file')),
      approvedCodes: () => Promise.resolve(answer.map(() => new Set(['1000001']))),
      page: (request) => {
        requests.push(request);
        return Promise.resolve(answer);
      },
    }
  );
  const schema = makeExecutableSchema({
    typeDefs: `type Query { none: Int } scalar Date scalar DateTime scalar Money scalar CUI
      type PageInfo { hasNextPage: Boolean! endCursor: String }
      ${ngoRegistryTypeDefs} ${ngoFinderTypeDefs}`,
    resolvers,
  });
  const result = await graphql({
    schema,
    source: `{ ${field} }`,
    contextValue,
  });
  const errors = result.errors?.map(({ message, extensions }) => ({ message, extensions }));
  return { requests, result: { data: result.data, ...(errors !== undefined && { errors }) } };
};
const unavailable = () => err(serviceUnavailable('no data', 'no_data'));
const failure = (message: string, code: string) => ({
  data: null,
  errors: [{ message, extensions: { code } }],
});

describe('Query.ngoFinder', () => {
  it('answers a page with its total, counts and edition', async () => {
    const { requests, result } = await ask(`ngoFinder(
      filter: { countyCode: { eq: "CJ" }, name: { contains: "Șansă" }, cui: null, status: { eq: null } }
      includeNeighbours: true hideOutOfFocus: true ownList: [["1000001"], ["2000002"]] first: 5 after: "cursor-2") {
      totalCount withoutCodeCount outOfFocusCount unclearCountyCount loadedYears snapshot { id }
      counts { county { value count } activity { value count } relation { value count } }
      pageInfo { hasNextPage endCursor }
      edges { cursor node { id cui conflicts relation outOfFocus activity activityReason
        income { fiscalYear amount suspected } signals { kind value asOf source } } } }`);
    expect(requests).toEqual([
      {
        filter: { countyCode: { eq: 'CJ' }, name: { contains: 'sansa' } },
        includeNeighbours: true,
        ownList: [['1000001'], ['2000002']],
        hideOutOfFocus: true,
        first: 5,
        after: 'cursor-2',
      },
    ]);
    expect(result).toEqual({
      data: {
        ngoFinder: {
          totalCount: 41,
          withoutCodeCount: 8,
          outOfFocusCount: 6,
          unclearCountyCount: 3,
          loadedYears: [2025, 2024, 2023],
          snapshot: { id: 'edition-2' },
          counts: {
            county: [{ value: null, count: 41 }],
            activity: [],
            relation: [{ value: 'none', count: 40 }],
          },
          pageInfo: { hasNextPage: true, endCursor: 'cursor-7' },
          edges: [
            {
              cursor: 'cursor-7',
              node: {
                id: 'org-7',
                cui: '1000001',
                conflicts: ['status', 'locality'],
                relation: 'group_2',
                outOfFocus: 'mutual_aid',
                activity: 'unclear',
                activityReason: 'status_disagrees',
                income: [{ fiscalYear: 2025, amount: '0', suspected: null }],
                signals: [
                  {
                    kind: 'registry_status',
                    value: 'status_disagrees',
                    asOf: '2026-11-02',
                    source: 'ngo_register',
                  },
                ],
              },
            },
          ],
        },
      },
    });
  });

  it('takes no neighbours and hides nothing unless asked', async () => {
    for (const args of ['', '(includeNeighbours: null, hideOutOfFocus: null)'])
      expect((await ask(`ngoFinder${args} { totalCount }`)).requests).toEqual([
        { filter: {}, includeNeighbours: false, hideOutOfFocus: false, first: 20 },
      ]);
  });

  it('refuses before it looks at the request, and reads nothing', async () => {
    for (const args of ['', '(first: 0)', '(filter: { cui: { eq: "x" } })', '(after: "x")']) {
      const { requests, result } = await ask(`ngoFinder${args} { totalCount }`, { allowed: false });
      expect(requests).toEqual([]);
      expect(result).toEqual(failure('Requires a permission.', 'FORBIDDEN'));
    }
  });

  it('refuses a wrong request without reading', async () => {
    const wrong = {
      '(first: 101)': 'first must be an integer from 1 to 100',
      '(first: 0)': 'first must be an integer from 1 to 100',
      '(filter: { cui: { eq: "x" } })': 'cui must have 2 to 10 digits',
      '(includeNeighbours: true)': 'includeNeighbours needs countyCode',
      '(ownList: [["x"]])': 'ownList is not valid',
      '(filter: { relation: { eq: "none" } } ownList: null)': 'relation needs ownList',
    };
    for (const [args, message] of Object.entries(wrong)) {
      const { requests, result } = await ask(`ngoFinder${args} { totalCount }`);
      expect(requests).toEqual([]);
      expect(result).toEqual(failure(message, 'INVALID_INPUT'));
    }
  });

  it('says when the data is not there', async () => {
    const { result } = await ask('ngoFinder { totalCount }', { answer: unavailable() });
    expect(result).toEqual(failure('no data', 'SERVICE_UNAVAILABLE'));
  });
});

describe('Query.ngoFinderListCheck', () => {
  const field = (list: string) => `ngoFinderListCheck(codes: ${list}) { matched notFound }`;

  it('answers with a number and with places, not with codes', async () => {
    const { result } = await ask(field('["2000002", "1000001"]'));
    expect(result).toEqual({ data: { ngoFinderListCheck: { matched: 1, notFound: [0] } } });
  });

  it('refuses like the list', async () => {
    const forbidden = failure('Requires a permission.', 'FORBIDDEN');
    expect((await ask(field('["x"]'), { allowed: false })).result).toEqual(forbidden);
    const wrong = failure('codes is not valid', 'INVALID_INPUT');
    expect((await ask(field('["x"]'))).result).toEqual(wrong);
    const { result } = await ask(field('[]'), { answer: unavailable() });
    expect(result).toEqual(failure('no data', 'SERVICE_UNAVAILABLE'));
  });
});

it('is off where the register is off', async () => {
  const access = (enabled: boolean) =>
    makeNgosModule({
      db: new Kysely<ProdDatabase>({ dialect: new PostgresDialect({ pool: new pg.Pool() }) }),
      enabled,
      finder: {
        permissions: { hasPermission: () => Promise.resolve(true) },
        exports: { add: () => Promise.reject(new Error('no export here')) },
      },
    }).graphqlResolvers.Query.ngoFinderAccess(null, null, contextValue);
  expect([await access(true), await access(false)]).toEqual([true, false]);
});
