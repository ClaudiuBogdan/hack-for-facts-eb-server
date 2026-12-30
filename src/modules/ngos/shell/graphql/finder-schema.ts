import { GraphQLError } from 'graphql';

import { isAuthenticated, type AuthContext } from '@/modules/auth/index.js';
import {
  GRAPHQL_ERROR_CODE,
  toGraphQLInput,
  withoutNulls,
  type ApiError,
  type FilterInput,
} from '@/modules/shared/index.js';

import { mayUseNgoFinder, type PermissionCheck } from '../../core/finder-access.js';
import {
  checkNgoFinderList,
  getNgoFinderPage,
  NGO_FINDER_WORDS,
  ngoFinderFilterSpec,
  type NgoFinderRepository,
} from '../../core/finder.js';

import type { FastifyReply } from 'fastify';
import type { Result } from 'neverthrow';

const enums = Object.entries(NGO_FINDER_WORDS)
  .map(([name, words]) => `enum ${name} { ${words.join(' ')} }`)
  .join('\n  ');

export const ngoFinderTypeDefs =
  toGraphQLInput(ngoFinderFilterSpec) +
  `
  ${enums}
  type NgoFinderIncome {
    fiscalYear: Int!
    "Total income in lei. Null: blank in the source; 0: a filed zero."
    amount: Money
    "Flagged for review by our rule. False: no rule matched. Null: not assessed."
    suspected: Boolean
    "The published file of the whole year, the same for every organization."
    sourceUrl: String
    sourceRowNumber: Int!
  }
  type NgoFinderSignal {
    kind: NgoFinderSignalKind!
    value: NgoFinderSignalValue!
    "Only for a statement."
    fiscalYear: Int
    asOf: Date
    source: NgoFinderSource!
    "Null: the source has no page to open."
    sourceUrl: String
  }
  """
  One organization of the register edition. A field on which its register entries disagree is null
  and named in conflicts.
  """
  type NgoFinderRow {
    id: ID!
    registryNumber: String!
    registrationDate: Date
    name: String
    nameWithheld: Boolean!
    category: String
    status: String
    publicUtility: Boolean
    "Null: unclear."
    countyCode: String
    county: String
    locality: String
    "Approved fiscal code."
    cui: CUI
    entryCount: Int!
    conflicts: [NgoFinderConflict!]!
    "none_served does not mean that nothing was filed."
    statementState: NgoFinderStatementState!
    "The newest served years, at most three, newest first. Empty: unknown, not zero."
    income: [NgoFinderIncome!]!
    "Over the three loadedYears, in lei, not adjusted for prices. Null unless all three are usable."
    incomeTrend: NgoFinderTrend
    "Computed from signals."
    activity: NgoFinderActivity!
    "Set when activity is unclear."
    activityReason: NgoFinderReason
    "Always four: the register's status, the statements of the two newest loaded years, the tax registration."
    signals: [NgoFinderSignal!]!
    "The row's group in ownList, by place, or none; none for every row without a cui. Null without ownList."
    relation: NgoFinderRelation
    "The group by which the organization is out of the finder's focus. Null: in focus."
    outOfFocus: NgoFinderOutOfFocus
  }
  type NgoFinderCount { "Null: unclear." value: String count: Int! }
  type NgoFinderCounts {
    county: [NgoFinderCount!]!
    category: [NgoFinderCount!]!
    status: [NgoFinderCount!]!
    activity: [NgoFinderCount!]!
    "Null without ownList."
    relation: [NgoFinderCount!]
  }
  type NgoFinderEdge { cursor: String! node: NgoFinderRow! }
  type NgoFinderConnection {
    edges: [NgoFinderEdge!]!
    pageInfo: PageInfo!
    totalCount: Int!
    "Rows that match all but the county, because theirs is unclear. Null without a county filter."
    unclearCountyCount: Int
    "Matching rows without an approved fiscal code."
    withoutCodeCount: Int!
    "Matching rows that are out of focus, shown or not. All other numbers are of the rows shown."
    outOfFocusCount: Int!
    "Counts of the matching rows. Null: not available."
    counts: NgoFinderCounts
    "The newest three years whose statements are loaded, newest first."
    loadedYears: [Int!]!
    snapshot: NgoRegistrySnapshot!
  }
  type NgoFinderListCheck {
    matched: Int!
    "The places in codes, from 0, of those that no organization of the finder has."
    notFound: [Int!]!
  }
  extend type Query {
    "Whether the signed-in user may use the NGO finder. False for everybody else."
    ngoFinderAccess: Boolean!
    "Organizations of the NGO register. Requires a permission."
    ngoFinder(
      filter: NgoFinderFilter
      "Only with a countyCode."
      includeNeighbours: Boolean = false
      """
      The user's own list: fiscal codes of 2 to 10 digits, each once, in at most 5 groups and
      20,000 in all. Used for this answer only. Send it as a variable.
      """
      ownList: [[String!]!]
      "Hides the organizations out of focus."
      hideOutOfFocus: Boolean = false
      first: Int = 20
      after: String
    ): NgoFinderConnection!
    "Which fiscal codes stand in the finder; nothing is kept. Send them as a variable. Requires a permission."
    ngoFinderListCheck(codes: [String!]!): NgoFinderListCheck!
  }
`;

/** What the resolvers read of the request; `auth` is absent where no sign-in is configured. */
export interface FinderContext {
  readonly auth?: AuthContext;
  readonly reply?: FastifyReply;
}
export interface NgoFinderArgs {
  readonly filter?: FilterInput | null;
  readonly includeNeighbours?: boolean | null;
  readonly ownList?: readonly (readonly string[])[] | null;
  readonly hideOutOfFocus?: boolean | null;
  readonly first?: number | null;
  readonly after?: string | null;
}

export const makeNgoFinderResolvers = (
  permissions: PermissionCheck | undefined,
  repo: NgoFinderRepository
) => {
  /** Every answer of the finder is private, the refusals too. */
  const allowed = (context: FinderContext): Promise<boolean> => {
    context.reply?.header('cache-control', 'private, no-store');
    const { auth } = context;
    const userId = auth !== undefined && isAuthenticated(auth) ? auth.userId : null;
    return mayUseNgoFinder(permissions, userId);
  };
  const admit = async (context: FinderContext): Promise<void> => {
    // One refusal for everybody, before the request is looked at.
    if (!(await allowed(context)))
      throw new GraphQLError('Requires a permission.', { extensions: { code: 'FORBIDDEN' } });
    // A GET would carry the filter in its address, and so into request logs.
    if (context.reply !== undefined && context.reply.request.method !== 'POST')
      throw new GraphQLError('Use POST.', { extensions: { code: 'INVALID_INPUT' } });
  };
  const valueOf = <T>(result: Result<T, ApiError>): T => {
    if (result.isErr())
      throw new GraphQLError(result.error.message, {
        extensions: { code: GRAPHQL_ERROR_CODE[result.error.type] },
      });
    return result.value;
  };
  return {
    Query: {
      ngoFinderAccess: (_root: unknown, _args: unknown, context: FinderContext) => allowed(context),
      ngoFinderListCheck: async (
        _root: unknown,
        { codes }: { readonly codes: readonly string[] },
        context: FinderContext
      ) => {
        await admit(context);
        return valueOf(await checkNgoFinderList(repo, codes));
      },
      ngoFinder: async (_root: unknown, args: NgoFinderArgs, context: FinderContext) => {
        await admit(context);
        const result = await getNgoFinderPage(repo, {
          filter: withoutNulls(args.filter),
          includeNeighbours: args.includeNeighbours ?? false,
          ...(args.ownList == null ? {} : { ownList: args.ownList }),
          hideOutOfFocus: args.hideOutOfFocus ?? false,
          first: args.first ?? 20,
          ...(args.after == null ? {} : { after: args.after }),
        });
        const { hasNext, ...page } = valueOf(result);
        return {
          ...page,
          pageInfo: { hasNextPage: hasNext, endCursor: page.edges.at(-1)?.cursor ?? null },
        };
      },
    },
  };
};
