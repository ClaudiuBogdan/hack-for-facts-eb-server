import { makeExecutableSchema } from '@graphql-tools/schema';
import { graphql } from 'graphql';
import { describe, expect, it } from 'vitest';

import { makePnrrResolvers } from '@/modules/pnrr/shell/graphql/resolvers.js';
import { pnrrTypeDefs } from '@/modules/pnrr/shell/graphql/typedefs.js';
import { makePnrrMcpTools } from '@/modules/pnrr/shell/mcp/tools.js';
import { makePnrrRepo } from '@/modules/pnrr/shell/repo/pnrr-repo.js';
import { createContributorRegistry, createMcpHttpDispatcher } from '@/modules/shared/index.js';
import { scalarResolvers } from '@/modules/shared/shell/graphql/scalars.js';
import { baseTypeDefs } from '@/modules/shared/shell/graphql/typedefs.js';
import { createKernelMcpServer } from '@/modules/shared/shell/mcp/server.js';

import { makeCapturingDb, type CapturedQuery } from '../../fixtures/capturing-db.js';

// The PostgreSQL suite verifies the counts. These invented rows exercise their transport.
const ranked = (cui: string) => ({
  contractor_cui: cui,
  contractor_name: null,
  roles: ['subcontractor'],
  relationship_count: '5',
  unknown_count: '0',
  acquisition_count: '3',
  contractor_count: '4',
  selected_count: '7',
  tied_count: '3',
});

function fixture(empty = false) {
  const calls: CapturedQuery[] = [];
  const db = makeCapturingDb(calls, {
    respond(sql) {
      if (sql.includes('to_regclass(')) return [{ available: false }];
      if (sql.includes('etl.pnrr_projection_v2_runs'))
        return [
          {
            run_id: 'sample',
            status: 'succeeded',
            source_snapshot_at: '2025-12-31T00:00:00Z',
            finished_at: '2026-03-01T00:00:00Z',
          },
        ];
      if (empty) return [];
      if (sql.includes('as captured_at'))
        return [{ total: '131', acquisition_count: '118', captured_at: '2026-03-01' }];
      if (sql.includes('as winner_count'))
        return [
          {
            contractor_key: 'row-1',
            acquisition_key: 'purchase-1',
            role: 'winning_bidder',
            beneficiary_name: 'Synthetic buyer',
            beneficiary_cui: '83012',
            full_contract_value: '9180.50',
            winner_count: '2',
            helper_count: '0',
            signed_at: '2024-12-22',
            project_name: null,
          },
        ];
      if (sql.includes('api_procurement_participants')) {
        if (sql.includes('as "cnt"'))
          return [{ cnt: '6', acquisition_count: '4', unknown_cnt: '0' }];
        return [ranked('83001'), ranked('83002')];
      }
      return [];
    },
  });
  const repo = makePnrrRepo(db);
  const tools = makePnrrMcpTools({ repo, clientBaseUrl: 'https://fixture.invalid' });
  const request = async (name: string, args: Record<string, unknown>) => {
    const dispatcher = createMcpHttpDispatcher(() => createKernelMcpServer(tools));
    try {
      const response = await dispatcher.dispatch({
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/call',
        params: { name, arguments: args },
      });
      expect(response?.error).toBeUndefined();
      const result = response?.result as {
        structuredContent: unknown;
        content: { text: string }[];
      };
      expect(result.content[0]?.text).toBe(JSON.stringify(result.structuredContent));
      return result.structuredContent;
    } finally {
      await dispatcher.close();
    }
  };
  return { request, repo, calls };
}

const ranking = 'rank_pnrr_contractors';
const capture = 'get_pnrr_firm_participation';
const selection = { contractorCount: 4, distinctAcquisitionCount: 7 };

describe('PNRR contractor participation', () => {
  it('counts hidden ties for the selected metric and sends the full selection only once', async () => {
    const { request } = fixture();
    const response = await request(ranking, { by: 'acquisitions', limit: 2 });
    const row = {
      participantRelationCount: 5,
      awardCount: 5,
      distinctAcquisitionCount: 3,
      tiedContractorCount: 3,
      totalValue: null,
    };
    expect(response).toMatchObject({
      ok: true,
      meta: { rankField: 'distinctAcquisitionCount', selection, omittedAtCutoff: 1 },
      items: [
        { ...row, contractorCui: '83001' },
        { ...row, contractorCui: '83002' },
      ],
    });
    expect(JSON.stringify(response).match(/"selection"/gu)).toHaveLength(1);
  });

  it('qualifies the roles of a filtered ranking without changing the open ranking', async () => {
    const { request } = fixture();
    const filtered = await request(ranking, { filter: { role: { eq: 'subcontractor' } } });
    expect(filtered).toMatchObject({
      ok: true,
      summary: expect.stringContaining('Firms can have other roles'),
    });
    const all = await request(ranking, {});
    expect(all).toMatchObject({
      ok: true,
      summary: expect.not.stringContaining('Only matching roles'),
    });
  });

  it('distinguishes no matches from an unavailable release', async () => {
    const { request } = fixture(true);
    expect(await request(ranking, { filter: { contractorCui: { in: [] } } })).toMatchObject({
      ok: true,
      items: [],
      meta: {
        rankField: 'participantRelationCount',
        selection: { contractorCount: 0, distinctAcquisitionCount: 0 },
        omittedAtCutoff: 0,
      },
    });
    expect(await request(ranking, { assertReleaseId: 'stale' })).toMatchObject({
      ok: false,
      errorCode: 'RELEASE_MISMATCH',
    });
    expect(await request(capture, { cui: '83001' })).toMatchObject({
      ok: true,
      item: { participantRelationCount: 0, distinctAcquisitionCount: 0, capturedAt: null },
    });
  });

  it('uses the existing first page and publishes no purchase fields or amount', async () => {
    const { request, calls } = fixture();
    const result = await request(capture, { cui: 'RO 83-001' });
    expect(result).toEqual({
      ok: true,
      kind: 'participation',
      query: { cui: '83001' },
      item: {
        participantRelationCount: 131,
        distinctAcquisitionCount: 118,
        capturedAt: '2026-03-01',
      },
      meta: { source: 'pnrrFirmContracts', excludesSelf: true },
      summary: expect.any(String),
    });
    expect(JSON.stringify(result)).not.toMatch(/Synthetic buyer|purchase-1|9180|83012/u);
    // The existing reader fetches one extra row to establish whether a next page exists.
    expect(calls.find((c) => c.sql.includes('as winner_count'))?.parameters.at(-1)).toBe(2);
  });

  it.each(['Firma 17 SRL', '9999999999912', ''])(
    'refuses a name or withheld identifier before reading',
    async (cui) => {
      const { request, calls } = fixture();
      expect(await request(capture, { cui })).toMatchObject({
        ok: false,
        errorCode: 'INVALID_INPUT',
      });
      expect(calls).toHaveLength(0);
    }
  );

  it('keeps GraphQL list shape, legacy counts and null values alongside the distinct count', async () => {
    const { repo } = fixture();
    const schema = makeExecutableSchema({
      typeDefs: [baseTypeDefs, pnrrTypeDefs],
      resolvers: {
        ...scalarResolvers,
        ...makePnrrResolvers({ repo, registry: createContributorRegistry() }),
      },
    });
    const result = await graphql({
      schema,
      source: `{
      pnrrContractorRank(by:acquisitions,limit:2) {
        awardCount distinctAcquisitionCount totalValue selection { contractorCount distinctAcquisitionCount }
      }
      pnrrFirmContracts(cui:"83001",first:1) { totalCount distinctAcquisitionCount }
    }`,
    });
    const row = { awardCount: 5, distinctAcquisitionCount: 3, totalValue: null, selection };
    expect(result.errors).toBeUndefined();
    expect(result.data).toEqual({
      pnrrContractorRank: [row, row],
      pnrrFirmContracts: { totalCount: 131, distinctAcquisitionCount: 118 },
    });
  });
});
