/**
 * One record's own content is public in full (owner clarification of the 1 Dec 2026 paging rule):
 * an anonymous reader follows one vote's ballots and one document's outline to their end, through
 * the real registry (`PAGED_SURFACES`) and the real GraphQL guard, over the real parliament and
 * legal resolvers and in-memory repositories. The lists around those records stay gated: an
 * anonymous later page of the vote list, a member's vote history or the act lists is refused.
 */
import { makeExecutableSchema } from '@graphql-tools/schema';
import fastifyLib, { type FastifyInstance } from 'fastify';
import mercuriusPlugin from 'mercurius';
import { ok, type Result } from 'neverthrow';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import {
  guardSchemaPaging,
  makePagingRegistry,
  registerPagingIdentity,
  withPagingDenialFormatter,
} from '@/app/paging-guard.js';
import { PAGED_SURFACES } from '@/app/paging-registry.js';
import { makeGraphQLErrorFormatter } from '@/infra/graphql/security.js';
import { createTestAuthProvider } from '@/modules/auth/index.js';
import {
  makeLegalResolvers,
  type LegalResolverDeps,
} from '@/modules/legal/shell/graphql/resolvers.js';
import { legalTypeDefs } from '@/modules/legal/shell/graphql/typedefs.js';
import { makeParliamentResolvers } from '@/modules/parliament/shell/graphql/resolvers.js';
import { parliamentTypeDefs } from '@/modules/parliament/shell/graphql/typedefs.js';
import {
  baseTypeDefs,
  mergeGraphqlSlices,
  scalarResolvers,
  type ApiError,
  type CursorPage,
  type CursorPageRequest,
} from '@/modules/shared/index.js';

import type { LegalOutlineOptions, LegalOutlineRepo } from '@/modules/legal/core/ports.js';
import type { LegalOutlineEntry } from '@/modules/legal/core/types.js';
import type { ParliamentRepo } from '@/modules/parliament/core/ports.js';
import type {
  ParliamentBallot,
  ParliamentMember,
  ParliamentVote,
} from '@/modules/parliament/core/types.js';

const { provider, tokens } = createTestAuthProvider();

/** A repository that answers only the reads it is given; any other read fails the test. */
const fake = <T extends object>(reads: Partial<T>): T =>
  new Proxy({} as T, {
    get(_target, property: string) {
      return (
        reads[property as keyof T] ??
        ((): never => {
          throw new Error(`unexpected read: ${property}`);
        })
      );
    },
  });

const okp = <T>(value: T): Promise<Result<T, ApiError>> => Promise.resolve(ok(value));

/** The live example: cdep:37540 has 268 public ballots. */
const VOTE_KEY = 'cdep:37540';
const BALLOT_COUNT = 268;
const OUTLINE_COUNT = 250;

const ballot = (rowIndex: number): ParliamentBallot => ({
  positionKey: `${VOTE_KEY}:${String(rowIndex)}`,
  rowIndex,
  memberName: `Deputat ${String(rowIndex)}`,
  groupName: 'PSD',
  choice: 'pentru',
  positionStatus: 'confirmed',
  observationCount: 1,
  observedChoices: ['pentru'],
  mandateKey: null,
  matchMethod: null,
  constituencyName: null,
});

const outlineEntry = (orderIndex: number): LegalOutlineEntry => ({
  documentId: '171282',
  path: `/art${String(orderIndex)}`,
  nodeKind: 'articol',
  label: `Articolul ${String(orderIndex)}`,
  numberKey: String(orderIndex),
  numberSystem: null,
  numberStatus: null,
  depth: 6,
  orderIndex,
  charStart: null,
  charEnd: null,
});

/** Rows served in pages of the size the read asks for, resumed from an opaque offset cursor. */
const pageOf = <T>(rows: readonly T[], page: CursorPageRequest, prefix: string): CursorPage<T> => {
  const start = page.after === undefined ? 0 : Number(page.after.slice(prefix.length));
  const end = Math.min(start + page.first, rows.length);
  return {
    items: rows.slice(start, end),
    next: end < rows.length ? `${prefix}${String(end)}` : null,
  };
};

const BALLOTS = Array.from({ length: BALLOT_COUNT }, (_, index) => ballot(index));
const OUTLINE = Array.from({ length: OUTLINE_COUNT }, (_, index) => outlineEntry(index));

/** What each read received: the page size the resolver asked the repository for, per call. */
const seen: { ballots: number[]; outline: number[]; memberVotes: number } = {
  ballots: [],
  outline: [],
  memberVotes: 0,
};

const parliamentRepo = fake<ParliamentRepo>({
  findVote: (voteKey: string) =>
    okp<ParliamentVote | null>(voteKey === VOTE_KEY ? ({ voteKey } as ParliamentVote) : null),
  listVotes: () =>
    okp({
      items: [{ voteKey: VOTE_KEY } as ParliamentVote],
      next: null,
      total: 1,
      totalEstimated: false,
    }),
  listVoteRecords: (_voteKey: string, page: CursorPageRequest) => {
    seen.ballots.push(page.first);
    return okp(pageOf(BALLOTS, page, 'ballot:'));
  },
  findMember: (mandateKey: string) =>
    okp<ParliamentMember | null>({ mandateKey } as ParliamentMember),
  listMemberVotes: () => {
    seen.memberVotes++;
    return okp({ items: [], next: null, total: 0 });
  },
});

const outlineRepo = fake<LegalOutlineRepo>({
  outline: (options: LegalOutlineOptions) => {
    seen.outline.push(options.page.first);
    return okp(pageOf(OUTLINE, options.page, 'outline:'));
  },
});

const legalDeps: LegalResolverDeps = {
  acts: fake<LegalResolverDeps['acts']>({}),
  graph: fake<LegalResolverDeps['graph']>({}),
  outline: outlineRepo,
  render: fake<LegalResolverDeps['render']>({}),
  searchDeps: fake<LegalResolverDeps['searchDeps']>({}),
  resolveDeps: fake<LegalResolverDeps['resolveDeps']>({}),
};

let app: FastifyInstance;

beforeAll(async () => {
  const { typeDefs } = mergeGraphqlSlices(baseTypeDefs, [
    { source: 'parliament', typeDefs: parliamentTypeDefs },
    { source: 'legal', typeDefs: legalTypeDefs },
  ]);
  app = fastifyLib({ logger: false });
  // As the composed app does: the identity hook, then the guarded schema.
  registerPagingIdentity(app, provider);
  const schema = guardSchemaPaging(
    makeExecutableSchema({
      typeDefs,
      resolvers: [
        scalarResolvers,
        makeParliamentResolvers({
          repo: parliamentRepo,
          meili: null,
          legalActLoader: undefined,
          searchEngineUp: false,
          isApiKeyAuthorized: (): boolean => false,
          transcriptSearch: null,
        }),
        makeLegalResolvers(legalDeps),
      ] as NonNullable<Parameters<typeof makeExecutableSchema>[0]['resolvers']>,
    }),
    makePagingRegistry(PAGED_SURFACES)
  );
  await app.register(mercuriusPlugin, {
    schema,
    path: '/graphql',
    errorFormatter: withPagingDenialFormatter(makeGraphQLErrorFormatter(true)),
  });
  await app.ready();
}, 60_000);

afterAll(async () => {
  await app.close();
});

beforeEach(() => {
  seen.ballots = [];
  seen.outline = [];
  seen.memberVotes = 0;
});

interface GqlBody<T> {
  readonly data: T | null;
  readonly errors?: readonly {
    readonly message: string;
    readonly extensions?: { code?: string };
  }[];
}

const gql = async <T>(
  query: string,
  variables: Record<string, unknown> = {},
  headers: Record<string, string> = {}
): Promise<GqlBody<T>> =>
  (
    await app.inject({
      method: 'POST',
      url: '/graphql',
      headers: { 'content-type': 'application/json', ...headers },
      payload: JSON.stringify({ query, variables }),
    })
  ).json<GqlBody<T>>();

const BALLOTS_QUERY = `query PublicVoteBallots($id: ID!, $first: Int, $after: String) {
  record: parliamentVote(voteKey: $id) { ...PublicBallots }
}
fragment PublicBallots on ParliamentVote {
  ballots(first: $first, after: $after) {
    edges { node { rowIndex } } pageInfo { endCursor hasNextPage }
  }
}`;

interface BallotsPage {
  readonly record: {
    readonly ballots: {
      readonly edges: readonly { readonly node: { readonly rowIndex: number } }[];
      readonly pageInfo: { readonly endCursor: string | null; readonly hasNextPage: boolean };
    };
  } | null;
}

const OUTLINE_QUERY = `query PublicLawOutline($id: String!, $first: Int, $after: String) {
  legalDocumentOutline(documentId: $id, maxDepth: 7, first: $first, after: $after) {
    entries { path } next
  }
}`;

interface OutlinePage {
  readonly legalDocumentOutline: {
    readonly entries: readonly { readonly path: string }[];
    readonly next: string | null;
  };
}

/** Follows a vote's ballots to the end, as the reader's page does; every page must answer. */
const walkBallots = async (first: number, headers: Record<string, string> = {}) => {
  const rows: number[] = [];
  let after: string | null = null;
  let requests = 0;
  for (;;) {
    const body: GqlBody<BallotsPage> = await gql<BallotsPage>(
      BALLOTS_QUERY,
      { id: VOTE_KEY, first, after },
      headers
    );
    requests++;
    expect(body.errors).toBeUndefined();
    const ballots = body.data?.record?.ballots;
    if (ballots === undefined) throw new Error('no ballots');
    rows.push(...ballots.edges.map((edge) => edge.node.rowIndex));
    if (!ballots.pageInfo.hasNextPage) return { rows, requests };
    after = ballots.pageInfo.endCursor;
    if (requests > 10) throw new Error('the cursor does not end');
  }
};

/** Follows a document's outline to the end, as the reader's TOC does; every page must answer. */
const walkOutline = async (first: number, headers: Record<string, string> = {}) => {
  const paths: string[] = [];
  let after: string | null = null;
  let requests = 0;
  for (;;) {
    const body: GqlBody<OutlinePage> = await gql<OutlinePage>(
      OUTLINE_QUERY,
      { id: '171282', first, after },
      headers
    );
    requests++;
    expect(body.errors).toBeUndefined();
    const outline = body.data?.legalDocumentOutline;
    if (outline === undefined) throw new Error('no outline');
    paths.push(...outline.entries.map((entry) => entry.path));
    if (outline.next === null) return { paths, requests };
    after = outline.next;
    if (requests > 10) throw new Error('the cursor does not end');
  }
};

describe("one record's own content is public in full", () => {
  it('an anonymous reader follows a 268-ballot vote to its end, 100 at a time', async () => {
    const { rows, requests } = await walkBallots(100);
    expect(requests).toBe(3);
    expect(new Set(rows).size).toBe(BALLOT_COUNT);
    expect(seen.ballots).toEqual([100, 100, 100]);
  });

  it("an anonymous ballot page keeps the resolver's own 500-row bound, not the list cap", async () => {
    const { rows, requests } = await walkBallots(999);
    expect(requests).toBe(1);
    expect(rows).toHaveLength(BALLOT_COUNT);
    expect(seen.ballots).toEqual([500]);
  });

  it("an anonymous reader follows a long document's outline to its end", async () => {
    const { paths, requests } = await walkOutline(100);
    expect(requests).toBe(3);
    expect(new Set(paths).size).toBe(OUTLINE_COUNT);
    expect(seen.outline).toEqual([100, 100, 100]);
  });

  it('a session the API no longer accepts reads them the same', async () => {
    const expired = { authorization: `Bearer ${tokens.expired}` };
    expect((await walkBallots(100, expired)).rows).toHaveLength(BALLOT_COUNT);
    expect((await walkOutline(100, expired)).paths).toHaveLength(OUTLINE_COUNT);
  });
});

describe('the lists around those records stay gated', () => {
  const refused = (body: GqlBody<unknown>) => {
    expect(body.data).toBeNull();
    expect(body.errors?.map((error) => error.extensions?.code)).toEqual(['AUTH_REQUIRED']);
  };

  it('an anonymous later page of the vote list, a member history or the act lists is refused', async () => {
    refused(await gql('{ parliamentVotes(after: "next") { __typename } }'));
    refused(
      await gql('{ parliamentMember(mandateKey: "m") { votes(after: "next") { __typename } } }')
    );
    refused(await gql('{ legalActs(after: "next") { __typename } }'));
    refused(await gql('{ legalRecentChanges(after: "next") { __typename } }'));
    expect(seen.memberVotes).toBe(0);
  });

  it('ballots nested in a browse list retain the first-page cap and continuation gate', async () => {
    const first = await gql(`{
      votes: parliamentVotes(first: 1, sort: voteKey) {
        edges { node { ... on ParliamentVote { ballots(first: 500) { edges { cursor } } } } }
      }
    }`);
    expect(first.errors).toBeUndefined();
    expect(seen.ballots).toEqual([100]);

    refused(
      await gql(`{
      parliamentVotes(first: 1, sort: voteKey) {
        edges { node { ballots(first: 100, after: "ballot:100") { edges { cursor } } } }
      }
    }`)
    );
    expect(seen.ballots).toEqual([100]);
  });

  it('a public ballot page asked beside a refused list page answers nothing', async () => {
    refused(
      await gql(
        `{ parliamentVote(voteKey: "${VOTE_KEY}") { ballots(first: 100) { edges { cursor } } }
           parliamentVotes(after: "next") { __typename } }`
      )
    );
  });

  it("a signed-in reader pages a member's vote history", async () => {
    const body = await gql(
      '{ parliamentMember(mandateKey: "m") { votes(after: "next") { pageInfo { hasNextPage } } } }',
      {},
      { authorization: `Bearer ${tokens.user1}` }
    );
    expect(body.errors).toBeUndefined();
    expect(seen.memberVotes).toBe(1);
  });
});
