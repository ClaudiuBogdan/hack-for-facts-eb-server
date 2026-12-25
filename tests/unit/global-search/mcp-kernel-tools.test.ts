/**
 * Kernel MCP — `resolve_entity` + `get_entity_snapshot` handlers (foundation
 * §6.3, §7.4). These ship alongside `search_entities` (covered separately) and
 * must remain present + unchanged; this exercises their handler bodies so the
 * shared MCP tool surface stays under the coverage gate.
 */

import { ok, err } from 'neverthrow';
import { describe, expect, it, vi } from 'vitest';

import { databaseError } from '@/modules/shared/core/errors.js';
import { makeKernelMcpTools, type KernelMcpDeps } from '@/modules/shared/shell/mcp/tools.js';
import { makeFlowsRepo } from '@/modules/shared/shell/repo/flows-repo.js';

import { makeCapturingDb, type CapturedQuery } from '../../fixtures/capturing-db.js';

import type {
  FlowSummary,
  Organization,
  SourcePresence,
  Territory,
} from '@/modules/shared/core/types.js';
import type { Entity360Deps } from '@/modules/shared/core/usecases/entity-360.js';
import type { KernelMcpTool } from '@/modules/shared/shell/mcp/types.js';

const ORG: Organization = {
  orgId: '500',
  cui: '4305857',
  registrationNumber: null,
  kind: 'public_entity',
  name: 'Municipiul Cluj-Napoca',
  normalizedName: 'municipiul cluj napoca',
  countyName: 'Cluj',
  localityName: 'Cluj-Napoca',
  sirutaCode: '54975',
  firstSeenSource: 'mfin',
  attrs: {},
};

const TERRITORY: Territory = {
  level: 'uat',
  kind: 'municipality',
  territoryKey: 'siruta:54975',
  parentId: null,
  nutsCode: null,
  id: 1,
  territorialSirutaCode: '54975',
  sirutaCode: '54975',
  countySirutaCode: '54932',
  uatCode: null,
  name: 'Cluj-Napoca',
  countyCode: 'CJ',
  countyName: 'Cluj',
  region: 'Nord-Vest',
  population: 320000,
};

const flow = (direction: 'in' | 'out', count: number): FlowSummary => ({
  direction,
  count,
  knownAmountCount: count,
  totalAmountRon: '1000',
  minYear: 2020,
  maxYear: 2024,
  byFlowType: [],
  byYear: [],
});

const presence = (source: string): SourcePresence => ({ source, present: true, label: source });

const tool = (tools: readonly KernelMcpTool[], name: string): KernelMcpTool => {
  const t = tools.find((x) => x.name === name);
  expect(t).toBeDefined();
  return t!;
};

/** Build kernel MCP tools with controllable identity + entity-360 fakes. */
const build = (opts: {
  resolve?: Parameters<typeof ok>[0] | 'err' | 'null';
  territory?: Territory | null;
  entityOrg?: Organization | null;
  flowsRepo?: Entity360Deps['flowsRepo'];
  presenceUnavailable?: boolean;
}): readonly KernelMcpTool[] => {
  const resolve = vi.fn(async () => {
    if (opts.resolve === 'err') return err(databaseError('identity down'));
    if (opts.resolve === 'null') return ok(null);
    return ok({ org: ORG, confidence: 0.92 });
  });
  const territoryForCui = vi.fn(async () => ok(opts.territory ?? TERRITORY));
  const findByCui = vi.fn(async () => ok(opts.entityOrg === undefined ? ORG : opts.entityOrg));
  const getIdentifiers = vi.fn(async () => ok([]));
  const getFlowSummary = vi.fn(async (_cui: string, dir: 'in' | 'out') =>
    ok(flow(dir, dir === 'in' ? 3 : 1))
  );
  const registry = {
    list: () => [
      {
        source: 'budget',
        presenceFor: async () =>
          opts.presenceUnavailable === true
            ? err(databaseError('unavailable'))
            : ok(presence('budget')),
      },
    ],
  };

  const identityRepo = { resolve, territoryForCui, findByCui, getIdentifiers } as never;
  const entity360Deps = {
    identityRepo,
    flowsRepo: opts.flowsRepo ?? { getFlowSummary },
    registry,
  } as unknown as Entity360Deps;

  const deps: KernelMcpDeps = {
    identityRepo,
    entity360Deps,
    globalSearchDeps: {} as never,
    clientBaseUrl: 'https://transparenta.eu',
  };
  return makeKernelMcpTools(deps);
};

describe('resolve_entity', () => {
  it('resolves a name to org + territory with a client deep-link', async () => {
    const res = await tool(build({}), 'resolve_entity').handler({ query: 'Cluj-Napoca' });

    expect(res.ok).toBe(true);
    expect(res.kind).toBe('entity_resolution');
    expect(res.link).toBe('https://transparenta.eu/entities/4305857');
    const item = res.item as Record<string, unknown>;
    expect(item['cui']).toBe('4305857');
    expect(item['name']).toBe('Municipiul Cluj-Napoca');
    expect(item['territory']).toMatchObject({ name: 'Cluj-Napoca' });
    expect(res.summary).toContain('Municipiul Cluj-Napoca');
  });

  it('returns a friendly no-match (ok, no item) when nothing resolves', async () => {
    const res = await tool(build({ resolve: 'null' }), 'resolve_entity').handler({ query: 'zzz' });
    expect(res.ok).toBe(true);
    expect(res.item).toBeUndefined();
    expect(res.summary).toContain('No entity matched');
  });

  it('reports an identity-repo error as { ok:false }', async () => {
    const res = await tool(build({ resolve: 'err' }), 'resolve_entity').handler({ query: 'x' });
    expect(res.ok).toBe(false);
    expect(res.error).toBeDefined();
  });
});

describe('get_entity_snapshot', () => {
  it('returns a cross-source snapshot with flow + presence summary', async () => {
    const res = await tool(build({}), 'get_entity_snapshot').handler({ cui: '4305857' });

    expect(res.ok).toBe(true);
    expect(res.kind).toBe('entity_snapshot');
    expect(res.link).toBe('https://transparenta.eu/entities/4305857');
    const item = res.item as Record<string, unknown>;
    expect(item['cui']).toBe('4305857');
    // Pinned whole: a field of the snapshot is part of the tool's contract.
    expect(Object.keys(item)).toEqual([
      ...['cui', 'organization', 'territory', 'flowsIn', 'flowsOut', 'presence'],
    ]);
    expect(res.meta).toEqual({ unavailableSources: [] });
    expect(res.summary).toContain('Municipiul Cluj-Napoca');
    expect(res.summary).toContain('inbound');
  });

  it('names a source that could not be read instead of reporting it absent', async () => {
    const res = await tool(build({ presenceUnavailable: true }), 'get_entity_snapshot').handler({
      cui: '4305857',
    });
    expect(res.item).toMatchObject({ presence: [] });
    expect(res.meta).toEqual({ unavailableSources: ['budget'] });
  });

  /** A party's flows of one year and kind, as the repository reads them. */
  const row = (year: number, flowType: string, count: string, known: string, total: string) => ({
    flow_year: year,
    flow_type: flowType,
    count,
    known,
    total,
  });

  it('reports known subtotals and unavailable totals for each direction and flow type', async () => {
    const captured: CapturedQuery[] = [];
    const flowsRepo = makeFlowsRepo(
      makeCapturingDb(captured, {
        respond: (sql) =>
          sql.includes('"payee_cui" =')
            ? [
                row(2024, 'mixed', '3', '2', '10.25'),
                row(2025, 'unknown', '2', '0', '0'),
                row(2025, 'known_zero', '1', '1', '0.00'),
              ]
            : [row(2024, 'unknown', '2', '0', '0')],
      })
    );
    const res = await tool(build({ flowsRepo }), 'get_entity_snapshot').handler({ cui: ORG.cui });
    expect(captured).toHaveLength(2);
    for (const query of captured) expect(query.sql).toContain('count(amount_ron)');
    expect(res.item).toMatchObject({
      flowsIn: {
        count: 6,
        knownAmountCount: 3,
        // Three kinds: neither a total nor a subtotal over them.
        knownAmountRon: null,
        totalAmountRon: null,
        totalNullReason: 'different_kinds',
        byYear: null,
        byFlowType: [
          { flowType: 'mixed', knownAmountCount: 2, knownAmountRon: '10.25', totalAmountRon: null },
          {
            flowType: 'known_zero',
            knownAmountCount: 1,
            knownAmountRon: '0.00',
            totalAmountRon: '0.00',
          },
          { flowType: 'unknown', knownAmountCount: 0, knownAmountRon: null, totalAmountRon: null },
        ],
      },
      flowsOut: {
        count: 2,
        knownAmountCount: 0,
        knownAmountRon: null,
        totalAmountRon: null,
        totalNullReason: 'missing_amounts',
      },
    });
    expect(res.summary).toContain(
      '6 inbound records of 3 kinds, not added together: mixed: known subtotal 10.25 RON for 2 of 3, known_zero: 0.00 RON, unknown: RON amounts unavailable; 2 outbound records'
    );
    expect(res.summary).toContain('2 outbound records (RON amounts unavailable)');
  });

  it('reports zero RON when the aggregate finds no flows', async () => {
    const flowsRepo = makeFlowsRepo(makeCapturingDb([]));
    const res = await tool(build({ flowsRepo }), 'get_entity_snapshot').handler({ cui: ORG.cui });
    expect(res.item).toMatchObject({
      flowsIn: {
        count: 0,
        knownAmountCount: 0,
        knownAmountRon: '0',
        totalAmountRon: '0',
        totalNullReason: null,
        byFlowType: [],
        byYear: null,
      },
    });
    expect(res.summary).toContain('0 inbound records (0 RON)');
  });

  it('never adds a commitment to its payments, inbound or outbound, and names three kinds at most', async () => {
    const kinds = [
      row(2022, 'procurement_contract', '2', '2', '4.25'),
      row(2026, 'pnrr_payment', '5', '5', '305.70'),
      row(2024, 'direct_acquisition', '1', '1', '1.15'),
      row(2024, 'pnrr_commitment', '3', '3', '512.30'),
    ];
    const flowsRepo = makeFlowsRepo(makeCapturingDb([], { respond: () => kinds }));
    const res = await tool(build({ flowsRepo }), 'get_entity_snapshot').handler({ cui: ORG.cui });
    const text = JSON.stringify(res);
    for (const mixed of ['823.40', '818.00', '5.40', '309.95']) expect(text).not.toContain(mixed);
    for (const direction of ['inbound', 'outbound']) {
      expect(res.summary).toContain(
        `11 ${direction} records of 4 kinds, not added together: pnrr_commitment: 512.30 RON, pnrr_payment: 305.70 RON, procurement_contract: 4.25 RON and 1 more kind`
      );
    }
    const item = res.item as Record<'flowsIn' | 'flowsOut', Record<string, unknown>>;
    for (const flows of [item.flowsIn, item.flowsOut]) {
      expect(flows).toMatchObject({
        ...{ count: 11, totalAmountRon: null, knownAmountRon: null },
        totalNullReason: 'different_kinds',
      });
      expect(flows['byFlowType']).toHaveLength(4);
    }
  });

  it('keeps the total of flows that are all of one kind, also with missing amounts', async () => {
    const flowsRepo = makeFlowsRepo(
      makeCapturingDb([], { respond: () => [row(2024, 'pnrr_payment', '6', '3', '10.25')] })
    );
    const res = await tool(build({ flowsRepo }), 'get_entity_snapshot').handler({ cui: ORG.cui });
    expect(res.item).toMatchObject({
      flowsIn: {
        ...{ totalAmountRon: null, knownAmountRon: '10.25' },
        totalNullReason: 'missing_amounts',
      },
    });
    expect(res.summary).toContain('known subtotal 10.25 RON for 3 of 6');
  });

  it('summarizes a CUI with no organization record', async () => {
    const res = await tool(build({ entityOrg: null }), 'get_entity_snapshot').handler({
      cui: '9999999',
    });
    expect(res.ok).toBe(true);
    expect(res.item).toHaveProperty('organization', null);
    expect(res.summary).toContain('no organization record');
  });

  it('publishes only the public organization identity fields', async () => {
    const entityOrg = {
      ...ORG,
      attrs: { source_name: 'private fixture value', build: { id: 17 } },
    };
    const res = await tool(build({ entityOrg }), 'get_entity_snapshot').handler({ cui: ORG.cui });

    expect(res.item).toHaveProperty('organization', {
      cui: ORG.cui,
      name: ORG.name,
      kind: ORG.kind,
      registrationNumber: ORG.registrationNumber,
      orgId: ORG.orgId,
      firstSeenSource: ORG.firstSeenSource,
      countyName: ORG.countyName,
      localityName: ORG.localityName,
      sirutaCode: ORG.sirutaCode,
    });
    expect(JSON.stringify(res)).not.toContain('private fixture value');
  });
});
