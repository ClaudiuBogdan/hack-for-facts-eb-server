/**
 * Elections results over the REAL GraphQL slice (Mercurius, inject) and the
 * REAL MCP dispatcher, both over one in-memory repository: identical answers
 * for identical inputs, typed errors on both, the merged slice builds next to
 * the kernel base, and no surface exposes candidate rows, attrs, decision ids
 * or source pointers.
 */
import fastifyLib, { type FastifyInstance } from 'fastify';
import { ok } from 'neverthrow';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

import { guardSchemaPaging, makePagingRegistry } from '@/app/paging-guard.js';
import { PAGED_SURFACES } from '@/app/paging-registry.js';
import { makeGraphQLPlugin } from '@/infra/graphql/index.js';
import { ELECTION_ISSUE_CODES } from '@/modules/elections/core/types.js';
import {
  electionsTypeDefs,
  makeElectionsResolvers,
} from '@/modules/elections/shell/graphql/schema.js';
import { makeElectionsMcpTools } from '@/modules/elections/shell/mcp/tools.js';
import {
  baseTypeDefs,
  createMcpHttpDispatcher,
  mergeGraphqlSlices,
  scalarResolvers,
} from '@/modules/shared/index.js';
import { createKernelMcpServer } from '@/modules/shared/shell/mcp/server.js';

import {
  COUNCIL,
  EVENT_RECORD,
  EVENT,
  MAYOR,
  OCCURRENCE,
  PRIOR_COUNCIL,
  PRIOR_COUNCIL_OCCURRENCE,
  REFERENDUM_2019,
  makeFakeElectionsRepo,
} from '../../fixtures/elections/results.js';

const repo = makeFakeElectionsRepo();
const tools = makeElectionsMcpTools({ repo });
let app: FastifyInstance;

beforeAll(async () => {
  const { typeDefs } = mergeGraphqlSlices(baseTypeDefs, [
    { source: 'elections', typeDefs: electionsTypeDefs },
  ]);
  app = fastifyLib({ logger: false });
  await makeGraphQLPlugin({
    schema: [typeDefs],
    resolvers: [{ ...scalarResolvers, ...makeElectionsResolvers({ repo }) }],
    isProduction: false,
    enableGraphiQL: false,
  })(app, {});
  await app.ready();
  guardSchemaPaging(app.graphql.schema, makePagingRegistry(PAGED_SURFACES));
});

afterAll(async () => {
  await app.close();
});

interface GqlResponse {
  readonly data?: Record<string, unknown> | null;
  readonly errors?: readonly {
    readonly message: string;
    readonly extensions?: Record<string, unknown>;
  }[];
}

const gql = async (
  query: string,
  variables: Record<string, unknown> = {},
  operationName?: string
) => {
  const res = await app.inject({
    method: 'POST',
    url: '/graphql',
    headers: { 'content-type': 'application/json' },
    payload: JSON.stringify({ query, variables, operationName }),
  });
  return { status: res.statusCode, raw: res.body, body: res.json<GqlResponse>() };
};

const callTool = async (name: string, args: Record<string, unknown>) => {
  const dispatcher = createMcpHttpDispatcher(() => createKernelMcpServer(tools));
  const response = (await dispatcher.dispatch({
    jsonrpc: '2.0',
    id: 1,
    method: 'tools/call',
    params: { name, arguments: args },
  })) as { result?: { structuredContent?: Record<string, unknown>; isError?: boolean } };
  await dispatcher.close();
  const content = response.result?.structuredContent;
  if (content === undefined) throw new Error(`no structured content from ${name}`);
  return content;
};

const SHARE = 'percent numerator denominator basis';
const COMPETITOR = 'competitorKey kind actorKey label reportedLabels';
const PLACE = 'placeKey placeType sirutaCode countyCode name countyName';
const QUALITY =
  'value construction sourceLevel finality geographicCompleteness includesDiaspora status issues';
const TALLY = `candidate { label } competitor { ${COMPETITOR} } reportedLabel measure allocationPhase countedPopulation share { ${SHARE} } ${QUALITY}`;
const RACE_ENTRY = `competitor { ${COMPETITOR} } votes share { ${SHARE} }`;
const RACE = `competitorCount status geographicCompleteness finality issues leader { ${RACE_ENTRY} } runnerUp { ${RACE_ENTRY} } marginVotes marginPoints tied`;
const CONTEST = `contestKey occurrenceKey eventKey office jurisdiction { ${PLACE} } status replacedBy race { ${RACE} }`;
const FIGURES = `place { ${PLACE} } tallies { ${TALLY} } turnout { measure ${QUALITY} } participation { ${SHARE} } race { ${RACE} }`;
const RESULT = `occurrenceKey eventKey office contest { ${CONTEST} } ${FIGURES} coverage { measure allocationPhase placeSpecific state issues }`;
const EVENT_FIELDS = `eventKey family year publication { publicationId activatedAt } occurrences { occurrenceKey eventKey ballotDate round kind status offices { office contests } }`;

describe('elections GraphQL and MCP parity', () => {
  it('returns a consolidated referendum period and leaves old occurrence metadata empty', async () => {
    const key = 'ro:referendum:2018';
    const period = {
      occurrenceKey: key + ':2018-10-06',
      eventKey: key,
      ballotDate: '2018-10-06',
      ballotEndDate: '2018-10-07',
      referendumValidity: 'quorum_not_met' as const,
      round: 'r1',
      kind: 'general',
      status: 'held',
      offices: [{ office: 'referendum:q1', contests: 1 }],
    };
    const read = (eventKey: string) =>
      gql(
        'query($k: ID!) { electionEvent(eventKey: $k) { occurrences { ballotDate ballotEndDate referendumValidity } } }',
        { k: eventKey }
      );
    const spy = vi.spyOn(repo, 'eventByKey');
    try {
      spy.mockResolvedValueOnce(ok({ ...EVENT_RECORD, eventKey: key, occurrences: [period] }));
      const recent = await read(key);
      expect(recent.body.errors).toBeUndefined();
      expect(recent.body.data?.['electionEvent']).toMatchObject({
        occurrences: [
          {
            ballotDate: '2018-10-06',
            ballotEndDate: '2018-10-07',
            referendumValidity: 'quorum_not_met',
          },
        ],
      });
      const previous = await read(EVENT);
      expect(previous.body.errors).toBeUndefined();
      expect(previous.body.data?.['electionEvent']).toMatchObject({
        occurrences: [{ ballotEndDate: null, referendumValidity: null }],
      });
    } finally {
      spy.mockRestore();
    }
  });

  it('points both referendum answers to the outcome and voting period', async () => {
    const eventKey = 'ro:referendum:2018';
    const args = { occurrenceKey: eventKey + ':2018-10-06', office: 'referendum:q1' };
    const row = {
      place: { placeKey: 'county:AB', name: 'Alba', countyCode: 'AB', countyName: 'Alba' },
      tallies: [],
      turnout: [
        {
          measure: 'valid',
          value: '10',
          construction: 'published',
          sourceLevel: 'published_total',
          finality: 'final',
          geographicCompleteness: 'complete',
          includesDiaspora: null,
          status: 'VERIFIED',
          issues: [],
        },
      ],
    };
    const detail = vi
      .spyOn(repo, 'result')
      .mockResolvedValue(ok({ ...args, ...row, eventKey, contest: null, coverage: [] }));
    const list = vi
      .spyOn(repo, 'listResultScopes')
      .mockResolvedValue(ok({ items: [row], total: 1 }));
    try {
      const one = await callTool('get_election_result', { ...args, scopeKey: 'county:AB' });
      const many = await callTool('list_election_result_scopes', { ...args, scopeType: 'county' });
      for (const read of [one, many]) {
        expect(read['summary']).toContain('get_election_event');
        expect(read['summary']).toContain('referendumValidity');
        expect(read['summary']).toContain('ballotEndDate');
      }
    } finally {
      detail.mockRestore();
      list.mockRestore();
    }
  });

  it('returns the same events and event detail on both surfaces', async () => {
    const page = await gql(`{ electionEvents { items { ${EVENT_FIELDS} } total hasMore } }`);
    expect(page.body.errors, page.raw).toBeUndefined();
    const tool = await callTool('list_election_events', {});
    expect((page.body.data?.['electionEvents'] as { items: unknown }).items).toEqual(tool['items']);
    const detail = await gql(`query($k: ID!) { electionEvent(eventKey: $k) { ${EVENT_FIELDS} } }`, {
      k: EVENT,
    });
    expect(detail.body.data?.['electionEvent']).toEqual(
      (await callTool('get_election_event', { eventKey: EVENT }))['item']
    );
  });

  it('returns the same contests, result and breakdown on both surfaces', async () => {
    const contests = await gql(
      `query($o: ID!) { electionContests(occurrenceKey: $o, filter: { offices: { in: ["mayor"] } }) { items { ${CONTEST} } total } }`,
      { o: OCCURRENCE }
    );
    expect(contests.body.errors, contests.raw).toBeUndefined();
    expect((contests.body.data?.['electionContests'] as { items: unknown }).items).toEqual(
      (
        await callTool('list_election_contests', {
          occurrenceKey: OCCURRENCE,
          filter: { offices: { in: ['mayor'] } },
        })
      )['items']
    );
    const result = await gql(
      `query($o: ID!, $c: ID) { electionResult(occurrenceKey: $o, office: "mayor", scopeKey: "uat:1017", contestKey: $c) { ${RESULT} } }`,
      { o: OCCURRENCE, c: MAYOR }
    );
    expect(result.body.errors, result.raw).toBeUndefined();
    const resultItem = result.body.data?.['electionResult'] as {
      tallies: { candidate: unknown }[];
    };
    expect(resultItem.tallies.map((row) => row.candidate)).toEqual([
      { label: 'Ion Exemplu' },
      null,
    ]);
    expect({
      ...resultItem,
      tallies: resultItem.tallies.map((t) => ({ ...t, candidate: null })),
    }).toEqual(
      (
        await callTool('get_election_result', {
          occurrenceKey: OCCURRENCE,
          office: 'mayor',
          scopeKey: 'uat:1017',
          contestKey: MAYOR,
        })
      )['item']
    );
    const scopes = await gql(
      `query($o: ID!, $c: ID) { electionResultScopes(occurrenceKey: $o, office: "county_council", scopeType: uat, contestKey: $c) { items { ${FIGURES} } total } }`,
      { o: OCCURRENCE, c: COUNCIL }
    );
    expect(scopes.body.errors, scopes.raw).toBeUndefined();
    expect((scopes.body.data?.['electionResultScopes'] as { items: unknown }).items).toEqual(
      (
        await callTool('list_election_result_scopes', {
          occurrenceKey: OCCURRENCE,
          office: 'county_council',
          scopeType: 'uat',
          contestKey: COUNCIL,
        })
      )['items']
    );
  });

  it('keeps the count and race on an annulled contest page', async () => {
    const args = {
      occurrenceKey: OCCURRENCE,
      office: 'county_council',
      contestKey: COUNCIL,
      scopeType: 'uat' as const,
    };
    const page = (await repo.listResultScopes({ ...args, page: 1, pageSize: 20 }))._unsafeUnwrap();
    if (page === null) throw new Error('Missing breakdown');
    const status = { occurrenceStatus: 'held', contestStatus: 'annulled' };
    const spy = vi.spyOn(repo, 'listResultScopes').mockResolvedValue(ok({ ...page, ...status }));
    try {
      const read = await gql(
        `query($o:ID!, $c:ID!) {
          electionResultScopes(occurrenceKey:$o, office:"county_council", contestKey:$c, scopeType:uat) {
            occurrenceStatus contestStatus items { race { leader { votes } } }
          }
        }`,
        { o: OCCURRENCE, c: COUNCIL }
      );
      const items = [{ race: { leader: { votes: '1200' } } }, {}];
      expect(read.body.data?.['electionResultScopes']).toMatchObject({ ...status, items });
      const result = await callTool('list_election_result_scopes', args);
      expect(result).toMatchObject({ meta: status, items });
      expect(result['summary']).toContain('The contest was annulled.');
      spy.mockResolvedValue(ok({ items: [], total: 0, occurrenceStatus: 'annulled' }));
      const empty = await callTool('list_election_result_scopes', {
        occurrenceKey: 'ro:presidential:2024:2024-11-24',
        office: 'president',
        scopeType: 'county',
      });
      expect(empty['summary']).toContain('The vote on this day was annulled.');
    } finally {
      spy.mockRestore();
    }
  });

  it('answers an unpublished occurrence as NOT_FOUND on GraphQL and as a failure on MCP', async () => {
    const res = await gql(
      `{ electionContests(occurrenceKey: "ro:local:2016:2016-06-05") { total } }`
    );
    expect(res.body.errors?.[0]?.extensions?.['code']).toBe('NOT_FOUND');
    const tool = await callTool('list_election_contests', {
      occurrenceKey: 'ro:local:2016:2016-06-05',
    });
    expect(tool).toMatchObject({ ok: false, errorType: 'NotFound', errorCode: 'NOT_FOUND' });
  });

  it('advertises allowed filter fields and operators on the MCP wire', async () => {
    const dispatcher = createMcpHttpDispatcher(() => createKernelMcpServer(tools));
    try {
      const listed = (await dispatcher.dispatch({
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/list',
      })) as {
        result: { tools: { name: string; inputSchema: unknown }[] };
      };
      expect(
        listed.result.tools.find((tool) => tool.name === 'list_election_contests')?.inputSchema
      ).toMatchObject({
        properties: {
          filter: {
            additionalProperties: false,
            properties: {
              countyCodes: {
                additionalProperties: false,
                properties: { in: { type: 'array', items: { type: 'string' } } },
              },
            },
          },
        },
      });
      const invalid = await dispatcher.dispatch({
        jsonrpc: '2.0',
        id: 2,
        method: 'tools/call',
        params: {
          name: 'list_election_contests',
          arguments: { occurrenceKey: OCCURRENCE, filter: { countyCodes: { eq: 'AB' } } },
        },
      });
      expect(invalid).toMatchObject({ result: { isError: true } });
    } finally {
      await dispatcher.close();
    }
  });

  it('distinguishes postal flags and the list total from a UAT boundary warning', async () => {
    const read = async (issues: Partial<Record<string, string[]>>) => {
      const inner = makeFakeElectionsRepo();
      const tools = makeElectionsMcpTools({
        repo: {
          ...inner,
          result: async (request) =>
            (await inner.result(request)).map((row) =>
              row === null
                ? null
                : {
                    ...row,
                    turnout: row.turnout.map((figure) => ({
                      ...figure,
                      issues: issues[figure.measure] ?? figure.issues,
                    })),
                  }
            ),
        },
      });
      return tools
        .find((entry) => entry.name === 'get_election_result')!
        .handler({
          occurrenceKey: OCCURRENCE,
          office: 'mayor',
          scopeKey: 'uat:1017',
          contestKey: MAYOR,
        });
    };
    const history = 'HISTORICAL_UAT_BOUNDARIES';

    const blocked = await read({
      voted: [history, 'POSTAL_VOTED_ENVELOPES'],
      registered: [history, 'POSTAL_REGISTRATIONS_NOT_IN_SOURCE'],
    });
    expect(blocked.item).toMatchObject({
      participation: null,
      race: { leader: { votes: '600', share: { percent: '63.16' } } },
    });
    expect(blocked.meta).toMatchObject({
      turnoutBlockers: [
        { reason: 'FIGURE_ISSUE', measure: 'voted', issue: 'POSTAL_VOTED_ENVELOPES' },
        {
          reason: 'FIGURE_ISSUE',
          measure: 'registered',
          issue: 'POSTAL_REGISTRATIONS_NOT_IN_SOURCE',
        },
        { reason: 'FIGURE_ISSUE', measure: 'registered', issue: 'PROTOCOL_LIST_TOTAL' },
      ],
    });
    expect(blocked.summary).toContain('outer postal envelopes');
    expect(blocked.summary).toContain('omits postal registrations');

    const local = await read({ voted: [history], registered: [history] });
    expect(local.meta?.['turnoutBlockers']).toEqual([
      { reason: 'FIGURE_ISSUE', measure: 'registered', issue: 'PROTOCOL_LIST_TOTAL' },
    ]);
  });

  it('qualifies local and combined turnout while keeping valid vote shares', async () => {
    const inner = makeFakeElectionsRepo();
    const tools = makeElectionsMcpTools({
      repo: {
        ...inner,
        result: async (request) =>
          (await inner.result(request)).map((row) =>
            row === null
              ? null
              : {
                  ...row,
                  turnout: row.turnout.map((figure) =>
                    figure.measure === 'registered' ? { ...figure, status: 'SUSPECT' } : figure
                  ),
                }
          ),
      },
    });
    const output = await tools
      .find((entry) => entry.name === 'get_election_result')!
      .handler({
        occurrenceKey: OCCURRENCE,
        office: 'mayor',
        scopeKey: 'uat:1017',
        contestKey: MAYOR,
      });
    expect(output.summary).toContain('combined rate');
    expect(output.item).toMatchObject({
      participation: null,
      race: { leader: { votes: '600', share: { percent: '63.16' } } },
    });
  });

  it('distinguishes a withheld rate from missing turnout counts', async () => {
    const result = await callTool('list_election_result_scopes', {
      occurrenceKey: OCCURRENCE,
      office: 'county_council',
      contestKey: COUNCIL,
      scopeType: 'uat',
    });
    expect(result['items']).toContainEqual(
      expect.objectContaining({
        participation: null,
        turnout: expect.arrayContaining([
          expect.objectContaining({ measure: 'registered', issues: ['PROTOCOL_LIST_TOTAL'] }),
          expect.objectContaining({ measure: 'voted' }),
        ]),
      })
    );
    expect(result['summary']).toContain('no percentage is given');
    expect(result['summary']).toContain('The turnout field still lists available counts.');
  });

  it('limits the missing contest hint to a genuinely empty unkeyed selection', async () => {
    const args = { occurrenceKey: OCCURRENCE, office: 'mayor', scopeType: 'uat' };
    const empty = await callTool('list_election_result_scopes', args);
    expect(empty).toMatchObject({ ok: true, items: [], meta: { total: 0 } });
    expect(empty['summary']).toContain('list_election_contests');
    const present = await callTool('list_election_result_scopes', { ...args, scopeType: 'county' });
    expect(present['summary']).not.toContain('omitted contestKey');
    const keyed = await callTool('list_election_result_scopes', {
      ...args,
      office: 'county_council',
      scopeType: 'county',
      contestKey: COUNCIL,
    });
    expect(keyed).toMatchObject({ ok: true, items: [] });
    expect(keyed['summary']).not.toContain('omitted contestKey');
  });

  it('identifies a place within a contest separately from its full jurisdiction and an office aggregate', async () => {
    const input = { occurrenceKey: OCCURRENCE, office: 'county_council', contestKey: COUNCIL };
    const local = await callTool('get_election_result', { ...input, scopeKey: 'uat:1017' });
    const turnoutBlockers = [
      { reason: 'FIGURE_ISSUE', measure: 'registered', issue: 'PROTOCOL_LIST_TOTAL' },
    ];
    expect(local['meta']).toEqual({
      turnoutBlockers,
      resultScope: 'contest breakdown',
      jurisdictionKey: 'county:AB',
    });
    expect(local['item']).toMatchObject({
      contest: { race: null },
      race: { leader: { votes: '1200' } },
    });
    const county = await callTool('get_election_result', { ...input, scopeKey: 'county:AB' });
    expect(county['meta']).toEqual({
      turnoutBlockers,
      resultScope: 'contest jurisdiction',
      jurisdictionKey: 'county:AB',
    });
    const aggregate = await callTool('get_election_result', {
      occurrenceKey: OCCURRENCE,
      office: 'mayor',
      scopeKey: 'county:AB',
    });
    expect(aggregate['meta']).toEqual({
      resultScope: 'office aggregate',
      jurisdictionKey: null,
      turnoutBlockers,
    });
    const missing = await callTool('get_election_result', { ...input, scopeKey: 'uat:1026' });
    expect(missing['summary']).toContain('Turnout rate unavailable');
  });

  it('labels filtered competitor totals separately from the page size', async () => {
    const args = { eventKey: EVENT, pageSize: 1 };
    const filtered = await callTool('list_election_competitors', {
      ...args,
      filter: { kinds: { in: ['party'] } },
    });
    expect(filtered['summary']).toBe(
      `2 competitor(s) in ${EVENT} match the filter; page 1 shows 1.`
    );
    const empty = await callTool('list_election_competitors', {
      ...args,
      filter: { kinds: { in: [] } },
    });
    expect(empty['summary']).toContain('0 competitor(s) in ' + EVENT + ' match the filter');
    const all = await callTool('list_election_competitors', args);
    expect(all['summary']).not.toContain('match the filter');
  });

  it('distinguishes an omitted field, an empty operation and an explicit empty set', async () => {
    const contests = { occurrenceKey: OCCURRENCE };
    expect(
      await callTool('list_election_contests', { ...contests, filter: { offices: {} } })
    ).toMatchObject({ ok: false, errorCode: 'INVALID_INPUT' });
    expect(
      await callTool('list_election_competitors', { eventKey: EVENT, filter: { kinds: {} } })
    ).toMatchObject({ ok: false, errorCode: 'INVALID_INPUT' });
    expect(
      await callTool('list_election_contests', { ...contests, filter: { offices: { in: [] } } })
    ).toMatchObject({ ok: true, items: [] });
    expect(await callTool('list_election_contests', contests)).toMatchObject({
      ok: true,
      meta: { total: 2 },
    });
  });

  it('reports a key mismatch when a council contest is used for mayor', async () => {
    const read = await callTool('get_election_result', {
      occurrenceKey: OCCURRENCE,
      office: 'mayor',
      contestKey: COUNCIL,
      scopeKey: 'uat:1017',
    });
    expect(read).toMatchObject({
      ok: true,
      item: null,
      summary: 'No result matches this combination of occurrence, office, contest and place keys.',
    });
  });

  it('guides an absent office aggregate to the available contest at the same place', async () => {
    const args = { occurrenceKey: OCCURRENCE, office: 'mayor', scopeKey: 'uat:1017' };
    const aggregate = await callTool('get_election_result', args);
    expect(aggregate['item']).toBeNull();
    expect(aggregate['summary']).toContain('No office aggregate');
    expect(aggregate['summary']).toContain('list_election_contests');
    const contest = await callTool('get_election_result', { ...args, contestKey: MAYOR });
    expect(contest['item']).toMatchObject({ contest: { contestKey: MAYOR } });
  });

  it('maps validation errors to INVALID_INPUT on both surfaces', async () => {
    const res = await gql(
      `{ electionResult(occurrenceKey: "x", office: "mayor", scopeKey: "sector:1") { office } }`
    );
    expect(res.body.errors?.[0]?.extensions?.['code']).toBe('INVALID_INPUT');
    const tool = await callTool('get_election_result', {
      occurrenceKey: 'x',
      office: 'mayor',
      scopeKey: 'sector:1',
    });
    expect(tool).toMatchObject({ ok: false, errorType: 'InvalidInput' });
  });
});

describe('elections GraphQL contract', () => {
  it('explains UNCHECKED the same way for published and summed figures', async () => {
    const meaning = 'UNCHECKED means the figure has not been independently confirmed.';
    const read = await gql('{ __type(name: "ElectionFigureStatus") { description } }');
    expect(read.body.data?.['__type']).toMatchObject({
      description: expect.stringContaining(meaning),
    });
    for (const name of [
      'list_election_contests',
      'get_election_result',
      'list_election_result_scopes',
    ])
      expect(tools.find((tool) => tool.name === name)?.description).toContain(meaning);
  });

  it('serves the complete issue glossary anonymously', async () => {
    const read = await gql('{ electionIssueDescriptions { code description } }');
    expect(read.body.errors, read.raw).toBeUndefined();
    const entries = read.body.data?.['electionIssueDescriptions'] as {
      code: string;
      description: string;
    }[];
    expect(entries.map((entry) => entry.code)).toEqual([...ELECTION_ISSUE_CODES]);
    expect(entries.every((entry) => entry.description.trim().length > 0)).toBe(true);
  });

  interface TypeRef {
    readonly kind: string;
    readonly name: string | null;
    readonly ofType: TypeRef | null;
  }
  const typeOf = async (name: string) => {
    const { body } = await gql(
      `query($n: String!) { __type(name: $n) { kind fields { name type { kind name ofType { kind name ofType { kind name ofType { kind name } } } } } } }`,
      { n: name }
    );
    return body.data?.['__type'] as {
      kind: string;
      fields: { name: string; type: TypeRef }[] | null;
    } | null;
  };
  const named = (type: TypeRef | null): string | null =>
    type === null ? null : (type.name ?? named(type.ofType));

  it('allows only the ballot label on a candidate and excludes internal fields at every depth', async () => {
    const forbidden =
      /candida|attrs|decision|pointer|printed|person|source(?!Level)|sha256|manifest|path/iu;
    const seen = new Set<string>();
    const queue = ['Query'];
    const offending: string[] = [];
    while (queue.length > 0) {
      const name = queue.shift() ?? '';
      if (seen.has(name)) continue;
      seen.add(name);
      const type = await typeOf(name);
      for (const field of type?.fields ?? []) {
        if (name === 'Query' && !field.name.startsWith('election')) continue;
        if (name === 'ElectionTally' && field.name === 'candidate') {
          expect(field.type.name).toBe('ElectionCandidate');
          expect(
            (await typeOf('ElectionCandidate'))?.fields?.map((f) => [
              f.name,
              f.type.kind,
              named(f.type),
            ])
          ).toEqual([['label', 'NON_NULL', 'String']]);
          continue;
        }
        if (forbidden.test(field.name)) offending.push(`${name}.${field.name}`);
        const target = named(field.type);
        if (target?.startsWith('Election') === true) queue.push(target);
      }
    }
    expect((await typeOf('ElectionTally'))?.fields?.map((f) => f.name)).toContain('candidate');
    expect(offending).toEqual([]);
    expect(seen.size).toBeGreaterThan(10);
    const query = (await typeOf('Query'))?.fields
      ?.map((field) => field.name)
      .filter((field) => field.startsWith('election'))
      .sort();
    expect(query).toEqual([
      'electionCompetitors',
      'electionContest',
      'electionContests',
      'electionEvent',
      'electionEvents',
      'electionIssueDescriptions',
      'electionResult',
      'electionResultScopes',
      'electionUatTable',
    ]);
  });
});

describe('public UAT table and tallies selections', () => {
  it('serves 2019 question one in ballot order with independently selectable vote columns', async () => {
    const result = await gql(
      `query($q:ID!, $m:ID!) {
      referendum: electionUatTable(occurrenceKey:$q,office:"referendum:q1") {
        siruta optionVotes {label votes share}
      }
      mayor: electionUatTable(occurrenceKey:$m,office:"mayor",countyCode:"AB",actorKeys:["partidul-a"]) {
        reportedVotes actorVotes {share} optionVotes {label}
      }
    }`,
      { q: REFERENDUM_2019, m: OCCURRENCE }
    );
    expect(result.body.errors, result.raw).toBeUndefined();
    expect(result.body.data).toEqual({
      referendum: {
        siruta: ['1017', '1026'],
        optionVotes: [
          { label: 'Da', votes: ['2', '0'], share: ['10.00', null] },
          { label: 'Nu', votes: ['18', null], share: ['90.00', null] },
        ],
      },
      mayor: {
        reportedVotes: ['950', null],
        actorVotes: [{ share: ['63.16', null] }],
        optionVotes: [],
      },
    });
  });

  it('serves the unpaged analysis anonymously while scopes page two requires identity', async () => {
    const read = await gql(
      `query($o:ID!) { electionUatTable(occurrenceKey:$o,office:"mayor",countyCode:"AB") {
      requestedCountyCode countyCode siruta leaderVotes participationPercent unmatched { count placeKeys }
      qualityDefaults {column status completeness finality issues}
    } }`,
      { o: OCCURRENCE }
    );
    expect(read.body.errors, read.raw).toBeUndefined();
    expect(read.body.data?.['electionUatTable']).toMatchObject({
      requestedCountyCode: 'AB',
      unmatched: { count: 1, placeKeys: ['uat:9010'] },
      countyCode: ['AB', 'AB'],
      siruta: ['1017', '1026'],
      leaderVotes: ['600', null],
      participationPercent: [null, null],
    });
    const denied = await gql(
      `query($o:ID!) { electionResultScopes(occurrenceKey:$o,office:"mayor",scopeType:uat,page:2) {total} }`,
      { o: OCCURRENCE }
    );
    expect(denied.body.errors?.[0]?.extensions?.['code']).toBe('AUTH_REQUIRED');
  });

  const tableField = (alias: string) =>
    `${alias}: electionUatTable(occurrenceKey:"${OCCURRENCE}", office:"mayor") { siruta }`;

  it('accepts two table aliases and counts each operation separately', async () => {
    const pair = `${tableField('first')} ${tableField('second')}`;
    const result = await gql(`{ ${pair} }`);
    expect(result.body.errors, result.raw).toBeUndefined();
    expect(Object.keys(result.body.data ?? {})).toEqual(['first', 'second']);
    const document = `query Selected { ...Pair ${tableField('third')} ${tableField('fourth')} }
      query Other { ...Pair ${tableField('fifth')} } fragment Pair on Query { ${pair} }`;
    const multiple = await gql(document, {}, 'Selected');
    expect(multiple.body.errors, multiple.raw).toBeUndefined();
    expect(Object.keys(multiple.body.data ?? {})).toHaveLength(4);
  });

  it('refuses a fifth table alias before executing any table read, including fragment selections', async () => {
    const before = repo.calls.length;
    const result = await gql(`{ ${tableField('one')} ${tableField('two')} ...Extra }
      fragment Extra on Query { ${tableField('three')} ... on Query { ${tableField('four')} ${tableField('five')} } }`);
    expect(result.body.errors?.[0]?.message).toMatch(/electionUatTable.*4/u);
    expect(repo.calls.slice(before)).toEqual([]);
  });

  it.each(['detail', 'scope'])(
    'filters %s tallies independently per alias after deriving figures',
    async (owner) => {
      const fields = `race { ${RACE} } turnout { measure ${QUALITY} } participation { ${SHARE} }`;
      const vote = `measure value share { ${SHARE} }`;
      const selection = `a:tallies(measures:["mandates"],allocationPhases:[final]) { measure }
      b:tallies(allocationPhases:[none]) { ${vote} } empty:tallies(measures:[]) { measure }
      phases:tallies(allocationPhases:[]) { measure } mismatch:tallies(measures:["votes"],allocationPhases:[final]) { measure }
      unknown:tallies(measures:["unknown"]) { measure } tallies { ${vote} } ${fields}`;
      const query = (select: string) =>
        owner === 'detail'
          ? `query($o:ID!, $c:ID!) { r:electionResult(occurrenceKey:$o, office:"county_council",contestKey:$c,scopeKey:"uat:1017"){ ${select} } }`
          : `query($o:ID!, $c:ID!) { r:electionResultScopes(occurrenceKey:$o, office:"county_council",contestKey:$c,scopeType:uat){ items { ${select} } } }`;
      const first = async (select: string) => {
        const result = await gql(query(select), { o: PRIOR_COUNCIL_OCCURRENCE, c: PRIOR_COUNCIL });
        expect(result.body.errors, result.raw).toBeUndefined();
        const answer = result.body.data?.['r'] as Record<string, unknown> & {
          items?: Record<string, unknown>[];
        };
        return answer.items?.[0] ?? answer;
      };
      const original = await first(`tallies { ${vote} } ${fields}`);
      expect(original).toMatchObject({
        participation: { percent: '50.00' },
        race: { marginVotes: '600' },
        turnout: expect.arrayContaining([
          expect.objectContaining({ measure: 'valid', value: '1800' }),
        ]) as unknown,
      });
      const filtered = await first(selection);
      expect(filtered).toMatchObject({
        ...original,
        a: [{ measure: 'mandates' }],
        b: [
          {
            measure: 'votes',
            value: '1200',
            share: {
              percent: '66.67',
              numerator: '1200',
              denominator: '1800',
              basis: 'valid_votes_same_scope',
            },
          },
          {
            measure: 'votes',
            value: '600',
            share: {
              percent: '33.33',
              numerator: '600',
              denominator: '1800',
              basis: 'valid_votes_same_scope',
            },
          },
        ],
        empty: [],
        phases: [],
        mismatch: [],
        unknown: [],
      });
    }
  );
});
