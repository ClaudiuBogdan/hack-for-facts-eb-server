import { err, ok } from 'neverthrow';
import { describe, expect, it } from 'vitest';

import { makePopulationTool } from '@/modules/ins-native/shell/mcp/population.js';
import { createMcpHttpDispatcher } from '@/modules/shared/shell/mcp/http-dispatch.js';
import { createKernelMcpServer } from '@/modules/shared/shell/mcp/server.js';

import { CJ, CLUJ_NAPOCA, makeFakeRepo } from '../../fixtures/ins-native/fake-repo.js';

import type { InsRepo } from '@/modules/ins-native/core/ports.js';

const selection = { fromYear: 2019, toYear: 2021 };
const admission = {
  datasetCode: 'POPTEST',
  revisionId: '1',
  custodySha256: 'a'.repeat(64),
  transformContractSha256: 'b'.repeat(64),
  ageDimension: 0,
  allAgesMember: 1,
  sexDimension: 1,
  allSexesMember: 105,
  personsUnit: 9685,
};
function fixture(overrides: Partial<InsRepo> = {}) {
  const fake = makeFakeRepo();
  const repo: InsRepo = {
    ...fake,
    withSnapshot: (fn) => fn(repo),
    readDefaultSeries: async (...args) => {
      const rows = await fake.readDefaultSeries(...args);
      return rows.map((results) =>
        results.map((r) =>
          r.status !== 'SERIES'
            ? r
            : {
                ...r,
                observations: r.observations.map((o) => ({
                  ...o,
                  value: o.period.periodStart.startsWith('2019')
                    ? r.seriesKey === 'AB'
                      ? '0.00'
                      : r.seriesKey === 'RO'
                        ? '9007199254740993'
                        : '4'
                    : '8',
                })),
              }
        )
      );
    },
    ...overrides,
  };
  return {
    repo,
    reads: fake.seriesReads,
    tool: makePopulationTool(repo, admission, 'https://example.test'),
  };
}

describe('compare_ins_population', () => {
  it('keeps an ambiguous source as a gap without substituting a witness or the parent value', async () => {
    const base = fixture().repo;
    const { tool } = fixture({
      readDefaultSeries: async (...args) =>
        (await base.readDefaultSeries(...args)).map((rows) =>
          rows.map((row) =>
            row.seriesKey !== 'CJ'
              ? row
              : {
                  seriesKey: 'CJ',
                  status: 'AMBIGUOUS_GEOGRAPHY' as const,
                  observations: [] as const,
                  witnesses: [[[2, 3075]], [[2, 3076]]] as const,
                }
          )
        ),
    });
    const out = await tool.handler(selection);
    expect(out).toMatchObject({
      ok: true,
      items: [
        { code: 'CJ', before: null, after: null, changePct: null },
        { code: 'AB', before: '0', after: '8', changePct: null },
      ],
      meta: { paired: 1, zeroBase: 1, returned: 2 },
    });
    expect(JSON.stringify(out)).not.toContain('witnesses');
  });
  it('keeps a small decrease and a real zero in the reported unit', async () => {
    const base = fixture().repo;
    const { tool } = fixture({
      readDefaultSeries: async (...args) =>
        (await base.readDefaultSeries(...args)).map((rows) =>
          rows.map((row) =>
            row.status !== 'SERIES'
              ? row
              : {
                  ...row,
                  observations: row.observations.map((o) => ({
                    ...o,
                    value: o.period.periodStart.startsWith('2019')
                      ? '20000000'
                      : row.seriesKey === 'AB'
                        ? '0'
                        : '19999999',
                  })),
                }
          )
        ),
    });
    expect(await tool.handler(selection)).toMatchObject({
      ok: true,
      items: [
        { code: 'CJ', changePct: '-0.000005' },
        { code: 'AB', after: '0', changePct: '-100' },
      ],
      meta: { paired: 2, zeroBase: 0 },
    });
  });
  it('uses one bounded read and a separate published parent, including an exact zero', async () => {
    const { reads, tool } = fixture();
    expect(await tool.handler(selection)).toMatchObject({
      kind: 'ins_population_change',
      ok: true,
      link: 'https://example.test/ins/seturi/POPTEST',
      items: [
        { code: 'CJ', before: '4', after: '8', changePct: '100' },
        { code: 'AB', before: '0', after: '8', changePct: null },
      ],
      meta: {
        parent: { code: 'RO', before: '9007199254740993', after: '8' },
        scope: 'county',
        revisionId: '1',
        paired: 2,
        zeroBase: 1,
        returned: 2,
        basis: 'domicile_january_1',
        unit: 'persons',
      },
    });
    expect(reads).toEqual([['RO', 'CJ', 'AB']]);
  });
  it('follows exactly one county and holds the two dates and revision', async () => {
    const { reads, tool } = fixture();
    expect(
      await tool.handler({ ...selection, countyCode: ' cj ', expectedRevision: '1' })
    ).toMatchObject({
      ok: true,
      query: { ...selection, countyCode: 'CJ' },
      items: [{ code: '54975', before: '4', after: '8' }],
      meta: { scope: 'locality', parent: { code: 'CJ', before: '4', after: '8' }, returned: 1 },
    });
    expect(reads).toEqual([['CJ', '54975']]);
  });
  it('retains the gap when a selected observation is absent', async () => {
    const { tool } = fixture();
    expect(await tool.handler({ ...selection, fromYear: 2018 })).toMatchObject({
      ok: true,
      items: [
        { before: null, after: '8', changePct: null },
        { before: null, after: '8', changePct: null },
      ],
      meta: { paired: 0, zeroBase: 0 },
    });
  });
  it('does not substitute a release, a different level or a partial geography', async () => {
    const { tool, repo, reads } = fixture();
    for (const args of [
      { countyCode: 'XX' },
      { countyCode: 'RO' },
      { countyCode: '54975' },
      { countyCode: null },
      { countyCode: '' },
      { expectedRevision: '2' },
      { fromYear: 2021 },
      { fromYear: 2022 },
      { toYear: 2021.1 },
      { unit: 'percent' },
      { limit: 1 },
    ]) {
      expect(await tool.handler({ ...selection, ...args })).toMatchObject({ ok: false });
    }
    expect(
      await makePopulationTool(
        repo,
        { ...admission, revisionId: '2' },
        'https://example.test'
      ).handler(selection)
    ).toMatchObject({ ok: false });
    expect(reads).toEqual([]);
  });
  it('rejects duplicate, wrong-parent, wrong-level, sector and overflow nodes before reading observations', async () => {
    for (const nodes of [
      [],
      [CLUJ_NAPOCA, CLUJ_NAPOCA],
      [CJ],
      [{ ...CLUJ_NAPOCA, parentCode: 'AB' }],
      [{ ...CLUJ_NAPOCA, parentId: 99 }],
      [{ ...CLUJ_NAPOCA, sirutaCode: '1017' }],
      [{ ...CLUJ_NAPOCA, code: '179141', sirutaCode: '179141' }],
      Array.from({ length: 129 }, (_, index) => ({
        ...CLUJ_NAPOCA,
        code: String(index + 1),
        sirutaCode: String(index + 1),
        territoryId: index + 2000,
      })),
    ]) {
      const { tool, reads } = fixture({
        listTerritories: async () =>
          ok({ nodes, totalCount: nodes.length, hasPreviousPage: false, hasNextPage: false }),
      });
      expect(await tool.handler({ ...selection, countyCode: 'CJ' })).toMatchObject({ ok: false });
      expect(reads).toEqual([]);
    }
  });
  it('fails closed on a next page, a bad count or a service error', async () => {
    const base = { nodes: [CJ], totalCount: 1, hasPreviousPage: false, hasNextPage: false };
    for (const patch of [{ hasPreviousPage: true }, { hasNextPage: true }, { totalCount: 2 }]) {
      const { tool } = fixture({ listTerritories: async () => ok({ ...base, ...patch }) });
      expect(await tool.handler(selection)).toMatchObject({ ok: false });
    }
    const { tool } = fixture({
      readDefaultSeries: async () => err({ type: 'ServiceUnavailable', message: 'offline' }),
    });
    expect(await tool.handler(selection)).toMatchObject({ ok: false });
  });
  it('keeps strict inputs and the same exact evidence for tool-only HTTP clients', async () => {
    const { tool, reads } = fixture();
    const dispatcher = createMcpHttpDispatcher(() => createKernelMcpServer([tool]));
    const call = (args: Record<string, unknown>) =>
      dispatcher.dispatch({
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/call',
        params: { name: tool.name, arguments: args },
      });
    try {
      const good = await call(selection);
      expect(good?.result).toMatchObject({
        structuredContent: { ok: true, meta: { paired: 2 } },
        content: [{ type: 'text', text: expect.stringContaining('9007199254740993') }],
      });
      expect(JSON.stringify(good?.result)).not.toContain('<svg');
      const invalid = await call({ ...selection, county: 'CJ' });
      expect(invalid?.result).toMatchObject({ isError: true });
      expect(reads).toHaveLength(1);
    } finally {
      await dispatcher.close();
    }
  });
});
