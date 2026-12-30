import { describe, expect, it } from 'vitest';

import { makeBudgetMcpTools } from '@/modules/budget/shell/mcp/tools.js';
import { makeBudgetRepo } from '@/modules/budget/shell/repo/budget-repo.js';
import { makeBudgetDiscoveryRepo } from '@/modules/budget/shell/repo/discovery-repo.js';

import { everyCodeIsPublic } from '../../fixtures/budget-codes.js';
import { makeCapturingDb, type CapturedQuery } from '../../fixtures/capturing-db.js';

function setup() {
  const calls: CapturedQuery[] = [];
  const db = makeCapturingDb(calls, { respond: everyCodeIsPublic });
  const tools = makeBudgetMcpTools({
    repo: makeBudgetRepo(db),
    discovery: makeBudgetDiscoveryRepo(db),
    clientBaseUrl: 'https://fixture.invalid',
  });
  return {
    calls,
    run: (name: string, args: Record<string, unknown>) =>
      tools.find((tool) => tool.name === name)!.handler({ year: 2024, ...args }),
  };
}
const name = 'Școala nr. 111';
describe('Budget money belongs to the requested tax identifier', () => {
  it.each([
    ['get_budget_entity_snapshot', { cui: name }],
    ['get_budget_timeseries', { cui: name }],
    ['get_budget_timeseries', { cui: '111', mainCreditorCui: 'Unitatea 444' }],
    ['aggregate_budget_by_classification', { entityCui: name }],
    ['rank_budget_entities', { entityCuis: ['111', name] }],
    ['rank_budget_entities', { excludeEntityCuis: ['222', name] }],
    ['rank_budget_entities', { mainCreditorCui: name }],
    ['rank_budget_entities', { entityCuis: ['111', ''] }],
    ['get_budget_entity_snapshot', { cui: '99999999999' }],
    ['rank_budget_entities', { excludeEntityCuis: ['99999999999'] }],
  ] as const)('rejects mixed or withheld identity in %s before reading', async (tool, args) => {
    const { calls, run } = setup();
    expect(await run(tool, args)).toMatchObject({ ok: false, errorCode: 'INVALID_INPUT' });
    expect(calls).toHaveLength(0);
  });
  it.each(['111', 'RO 111', 'C.I.F.: RO 111', '1-11', ' 111 '])(
    'normalizes %s in the query and link',
    async (raw) => {
      const { calls, run } = setup();
      const a = await run('aggregate_budget_by_classification', {
        entityCui: raw,
        groupBy: 'total',
      });
      expect(a).toMatchObject({ ok: true, query: { entityCui: '111' } });
      expect(calls.at(-1)?.parameters).toContain('111');
      expect(new URL(a.link!).searchParams.get('filter')).toContain('"entity_cuis":["111"]');
      const b = await run('rank_budget_entities', {
        entityCuis: ['222', raw],
        excludeEntityCuis: [raw],
        mainCreditorCui: raw,
      });
      expect(b).toMatchObject({
        ok: true,
        query: { entityCuis: ['222', '111'], excludeEntityCuis: ['111'], mainCreditorCui: '111' },
      });
    }
  );
  it('keeps an explicit empty inclusion list different from an omitted filter', async () => {
    const { run } = setup();
    expect(await run('rank_budget_entities', { entityCuis: [] })).toMatchObject({
      ok: true,
      query: { entityCuis: [] },
    });
    expect((await run('rank_budget_entities', {})).query).not.toHaveProperty('entityCuis');
  });
});
