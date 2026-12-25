/**
 * A kind of flow whose amounts the source does not allocate to its parties is left out of every read
 * of the flows repository, whatever the caller asks for. The list of calls holds every read of the
 * port: a new one does not compile until it stands here.
 */
import { describe, expect, it } from 'vitest';

import { UNALLOCATED_FLOW_TYPES } from '@/modules/shared/core/types.js';
import { makeFlowsRepo } from '@/modules/shared/shell/repo/flows-repo.js';

import { makeCapturingDb, type CapturedQuery } from '../../fixtures/capturing-db.js';

import type { FlowsRepo } from '@/modules/shared/core/ports.js';

const CUI = '9920001';
const LEFT_OUT = 'pnrr_subcontract';

type Calls = {
  readonly [Read in keyof FlowsRepo]: (
    flows: FlowsRepo,
    options: { readonly excludeFlowTypes?: readonly string[] }
  ) => Promise<unknown>;
};
const CALLS: Calls = {
  getFlowSummary: (flows, options) => flows.getFlowSummary(CUI, 'in', true, options),
  getTopCounterparties: (flows, options) => flows.getTopCounterparties(CUI, 'out', 10, options),
  getIncomingMoney: (flows, options) => flows.getIncomingMoney(CUI, 10, options),
  listFlows: (flows, options) => flows.listFlows(CUI, { direction: 'in', limit: 10, ...options }),
  getCounterpartyNetwork: (flows, options) => flows.getCounterpartyNetwork(CUI, 2, 10, options),
  aggregateFlows: (flows) => flows.aggregateFlows('year', { flowType: LEFT_OUT }),
};

/** The statements of a read over the flows, each FROM of the table on its own. */
const reads = async (
  read: keyof FlowsRepo,
  options: { readonly excludeFlowTypes?: readonly string[] } = {}
): Promise<{ readonly froms: number; readonly rules: number; readonly texts: string }> => {
  const captured: CapturedQuery[] = [];
  await CALLS[read](makeFlowsRepo(makeCapturingDb(captured)), options);
  const flows = captured.filter(({ sql }) => sql.includes('money_flows'));
  // The values stand where their parameters are.
  const texts = flows
    .map(({ sql, parameters }) =>
      sql.replace(/\$(\d+)/gu, (_, n: string) => `'${String(parameters[Number(n) - 1])}'`)
    )
    .join(';\n');
  const count = (pattern: RegExp): number => texts.match(pattern)?.length ?? 0;
  return {
    // A second look at the payment flows (`f`) asks for that kind alone.
    froms: count(/from "?flows"?\."?money_flows"?(?! f\s)/gu),
    rules: count(new RegExp(`"?flow_type"? not in \\([^)]*'${LEFT_OUT}'[^)]*\\)`, 'gu')),
    texts,
  };
};

describe('a kind of flow without allocated amounts', () => {
  it('is the one named here', () => {
    expect(UNALLOCATED_FLOW_TYPES).toEqual([LEFT_OUT]);
  });

  it.each(Object.keys(CALLS) as (keyof FlowsRepo)[])(
    'is left out of every statement of %s',
    async (read) => {
      const { froms, rules } = await reads(read);
      expect(froms).toBeGreaterThan(0);
      expect(rules).toBe(froms);
    }
  );

  it.each(Object.keys(CALLS) as (keyof FlowsRepo)[])(
    'stands with the direct purchases of the table, which %s never returns either',
    async (read) => {
      const { froms, texts } = await reads(read);
      expect(texts.match(/not in \([^)]*'direct_acquisition'[^)]*\)/gu)).toHaveLength(froms);
    }
  );

  it.each((Object.keys(CALLS) as (keyof FlowsRepo)[]).filter((read) => read !== 'aggregateFlows'))(
    'is left out of %s beside the kinds the caller leaves out',
    async (read) => {
      const { froms, rules, texts } = await reads(read, {
        excludeFlowTypes: ['pnrr_payment'],
      });
      expect(rules).toBe(froms);
      expect(texts.match(/not in \([^)]*'pnrr_payment'[^)]*\)/gu)).toHaveLength(froms);
    }
  );
});
