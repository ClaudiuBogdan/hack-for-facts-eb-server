import { expect, it } from 'vitest';

import { buildRedesignApp } from '@/app/build-redesign-app.js';
import { makeParliamentResolvers } from '@/modules/parliament/shell/graphql/resolvers.js';
import { parliamentTypeDefs } from '@/modules/parliament/shell/graphql/typedefs.js';
import { makeParliamentMcpTools } from '@/modules/parliament/shell/mcp/tools.js';
import { makeParliamentRepo } from '@/modules/parliament/shell/repo/parliament-repo.js';

import { makeCapturingDb } from '../../fixtures/capturing-db.js';

const key = 'cdep:721';
const group = (vote: string, groupName: string | null, yes: number, no: number) => ({
  vote_key: vote,
  group_name: groupName,
  pentru: String(yes),
  impotriva: String(no),
  abtinere: '0',
  nu_a_votat: '0',
  conflicting: '0',
  unknown: '0',
  total: String(yes + no),
});
const ballotRows = [
  group(key, 'Alfa', 1, 0),
  group(key, 'Delta', 10, 0),
  group(key, null, 0, 10),
  group('cdep:722', 'Alfa', 1, 3),
  group('cdep:722', 'Delta', 4, 0),
];

it('compares by vote key, keeps public divisions separate from bill access and withholds an uncertain direction', async () => {
  const db = makeCapturingDb([], {
    respond: (s, params) => {
      if (s.includes('vote_positions'))
        return ballotRows.filter(
          (b) =>
            params.some((p) => Array.isArray(p) && p.includes(b.vote_key)) &&
            (b.group_name !== null || s.includes('btrim'))
        );
      if (s.includes('as "bill_served"'))
        return [
          {
            vote_key: key,
            chamber: 'camera_deputatilor',
            bill_served: false,
            bill_key: 'hidden',
            resolved_display_bill_key: 'hidden',
          },
        ];
      return [key, 'cdep:722'].map((voteKey) => ({
        vote_key: voteKey,
        day: '2025-11-03',
        mismatch: false,
      }));
    },
  });
  const repo = makeParliamentRepo(db);
  const deps = { repo, meili: null, clientBaseUrl: 'https://fixture.invalid' };
  const { app } = await buildRedesignApp({
    kernelConfig: {
      loadHiddenNames: () => Promise.resolve([]),
      prodDatabaseUrl: 'postgres://unused:unused@127.0.0.1:1/unused',
      meiliHost: '',
      meiliApiKey: '',
      opensearchUrl: '',
    },
    modules: [],
    logLevel: 'silent',
    clientBaseUrl: deps.clientBaseUrl,
    graphqlSlices: [{ source: 'parliament', typeDefs: parliamentTypeDefs }],
    graphqlResolvers: makeParliamentResolvers({
      ...deps,
      legalActLoader: undefined,
      searchEngineUp: false,
      isApiKeyAuthorized: () => false,
    }),
    mcpTools: makeParliamentMcpTools(deps),
  });
  try {
    expect(await repo.findVote(key)).toMatchObject({
      value: { voteKey: key, billKey: null, resolvedDisplayBillKey: null },
    });
    expect(await repo.voteGroupBreakdown(key)).toMatchObject({
      value: [
        { groupName: 'Alfa', pentru: 1 },
        { groupName: 'Delta', pentru: 10 },
      ],
    });
    const args = {
      groups: ['Alfa', 'Delta'],
      chamber: 'camera_deputatilor',
      from: '2025-11-03',
      to: '2025-11-03',
    };
    const expected = {
      publicDivisions: 2,
      comparable: 1,
      same: 0,
      opposite: 1,
      samePercent: '0.00',
      excluded: { uncertainAttribution: 1 },
    };
    const graph = await app.inject({
      method: 'POST',
      url: '/api/v1/graphql',
      payload: {
        query: `query {
      parliamentGroupComparison(groups:["Alfa","Delta"],chamber:camera_deputatilor,from:"2025-11-03",to:"2025-11-03"){
        publicDivisions comparable same opposite samePercent excluded { uncertainAttribution } examples {voteKey same}
      }
    }`,
      },
    });
    expect(graph.json<unknown>()).toEqual({
      data: {
        parliamentGroupComparison: {
          ...expected,
          examples: [{ voteKey: 'cdep:722', same: false }],
        },
      },
    });
    const rpc = await app.inject({
      method: 'POST',
      url: '/api/v1/mcp',
      headers: { accept: 'application/json, text/event-stream' },
      payload: {
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/call',
        params: { name: 'compare_parliament_groups', arguments: args },
      },
    });
    expect(rpc.json<unknown>()).toMatchObject({
      result: {
        structuredContent: {
          ok: true,
          item: expected,
          items: [{ voteKey: 'cdep:722', same: false }],
        },
      },
    });
    expect(rpc.body).not.toContain('hidden');
  } finally {
    await app.close();
    await db.destroy();
  }
}, 60000);
