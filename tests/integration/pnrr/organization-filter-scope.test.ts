import { describe, expect, it } from 'vitest';

import { makePnrrMcpTools } from '@/modules/pnrr/shell/mcp/tools.js';
import { makePnrrRepo } from '@/modules/pnrr/shell/repo/pnrr-repo.js';

import { makeCapturingDb, type CapturedQuery } from '../../fixtures/capturing-db.js';

const fixture = () => {
  const statements: CapturedQuery[] = [];
  const db = makeCapturingDb(statements, {
    respond(query) {
      if (query.includes('to_regclass(')) return [{ available: false }];
      if (query.includes('etl.pnrr_projection_v2_runs'))
        return [
          {
            run_id: 'fixture-1',
            status: 'succeeded',
            source_snapshot_at: '2025-12-31T00:00:00Z',
            finished_at: '2026-03-01T00:00:00Z',
          },
        ];
      return [];
    },
  });
  const repo = makePnrrRepo(db);
  const tools = makePnrrMcpTools({ repo, clientBaseUrl: 'https://fixture.invalid' });
  return {
    call(name: string, filter: unknown) {
      const tool = tools.find((t) => t.name === name);
      if (tool === undefined) throw new Error('Missing tool');
      return tool.handler({
        filter,
        ...(name === 'aggregate_pnrr_payments' && { groupBy: 'year' }),
      });
    },
    facts: () =>
      statements.filter((s) => !s.sql.includes('to_regclass(') && !s.sql.includes('etl.')),
  };
};
describe('PNRR scope survives open MCP filters', () => {
  const year = { year: { eq: 2025 } },
    org = { beneficiaryCui: { eq: '82001' } },
    contractor = { contractorCui: { eq: '83001' } };
  const projects = ['get_pnrr_project_facets', 'list_pnrr_projects'];
  it.each([
    ...[...projects, 'rank_pnrr_contractors', 'aggregate_pnrr_payments'].flatMap((name) =>
      [null, [], '82001'].map((filter) => ({ name, filter }))
    ),
    ...projects.flatMap((name) => [
      { name, filter: { ...org, exclude: { beneficiaryCui: {} } } },
      { name, filter: { ...org, ...year } },
      { name, filter: { beneficiaryCui: {} } },
      { name, filter: { beneficiaryCui: { eq: '82001', in: null } } },
      { name, filter: { beneficiaryCui: { eq: '82001', in: '4321' } } },
      { name, filter: { beneficiaryCui: { eq: 'Puntea 42 SRL' } } },
      { name, filter: { beneficiaryCUI: { eq: '82001' } } },
      {
        name,
        filter: { ...org, snapshotDate: { between: { from: '2025-03-01', until: '2025-04-30' } } },
      },
      { name, filter: { ...org, snapshotDate: { between: { to: '2025-02-29' } } } },
    ]),
    { name: 'aggregate_pnrr_payments', filter: { ...org, exclude: { year: { eq: '25' } } } },
    { name: 'aggregate_pnrr_payments', filter: { ...year, ...contractor } },
    { name: 'rank_pnrr_contractors', filter: { ...contractor, exclude: { contractorCui: {} } } },
    { name: 'aggregate_pnrr_payments', filter: { ...year, beneficiaryCui: '82001' } },
    { name: 'rank_pnrr_contractors', filter: { ...contractor, ...year } },
    { name: 'rank_pnrr_contractors', filter: { contractorCui: { eq: '83001', in: '82001' } } },
    { name: 'rank_pnrr_contractors', filter: { ...contractor, exclude: { year: { eq: 2025 } } } },
    { name: 'rank_pnrr_contractors', filter: { ...contractor, role: 'subcontractor' } },
    { name: 'rank_pnrr_contractors', filter: { ...contractor, role: {} } },
    { name: 'rank_pnrr_contractors', filter: { acquisitionKey: {} } },
  ])('rejects an unsupported bound before $name reads facts: $filter', async ({ name, filter }) => {
    const { call, facts } = fixture();
    expect(await call(name, filter)).toMatchObject({ ok: false, errorCode: 'INVALID_INPUT' });
    expect(facts()).toHaveLength(0);
  });
  it.each([...projects, 'rank_pnrr_contractors'])(
    'keeps an omitted filter optional for %s',
    async (name) => {
      const { call } = fixture();
      expect(await call(name, undefined)).toMatchObject({ ok: true });
    }
  );
  it.each([
    ...projects.map((name) => ({
      name,
      filter: { ...org, snapshotDate: { between: { to: '2024-02-29' } } },
      key: '2024-02-29',
    })),
    { name: 'aggregate_pnrr_payments', filter: { ...year, ...org }, key: '82001' },
    {
      name: 'rank_pnrr_contractors',
      filter: { ...contractor, role: { eq: 'subcontractor' } },
      key: 'subcontractor',
    },
  ])('keeps the requested bound on every $name fact query', async ({ name, filter, key }) => {
    const { call, facts } = fixture();
    expect(await call(name, filter)).toMatchObject({ ok: true });
    expect(facts().length).toBeGreaterThan(0);
    for (const q of facts()) expect(q.parameters).toContain(key);
  });
});
