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
  count?: number | 'err';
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
  const countByCui = vi.fn(async () =>
    opts.count === 'err' ? err(databaseError('unavailable')) : ok(opts.count ?? 7)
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
    searchRepo: { countByCui } as never,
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
    expect(item['documentCount']).toBe(7);
    expect(res.summary).toContain('Municipiul Cluj-Napoca');
    expect(res.summary).toContain('inbound');
  });

  it('distinguishes missing source and count reads from an observed zero', async () => {
    const snapshot = (count: number | 'err') =>
      tool(build({ count, presenceUnavailable: true }), 'get_entity_snapshot').handler({
        cui: '4305857',
      });
    const unavailable = await snapshot('err');
    expect(unavailable.item).toMatchObject({ documentCount: null, presence: [] });
    expect(unavailable.meta).toMatchObject({ unavailableSources: ['budget'] });
    expect((await snapshot(0)).item).toMatchObject({ documentCount: 0 });
  });

  it('reports known subtotals and unavailable totals for each direction and flow type', async () => {
    const captured: CapturedQuery[] = [];
    const flowsRepo = makeFlowsRepo(
      makeCapturingDb(captured, {
        respond(sql) {
          const inbound = sql.includes('"payee_cui" =');
          if (sql.includes('group by')) {
            return inbound
              ? [
                  { flow_type: 'mixed', count: '3', known_amount_count: '2', total: '10.25' },
                  { flow_type: 'unknown', count: '2', known_amount_count: '0', total: '0' },
                  { flow_type: 'known_zero', count: '1', known_amount_count: '1', total: '0.00' },
                ]
              : [{ flow_type: 'unknown', count: '2', known_amount_count: '0', total: '0' }];
          }
          return [
            inbound
              ? {
                  count: '6',
                  known_amount_count: '3',
                  total: '10.25',
                  min_year: 2024,
                  max_year: 2025,
                }
              : { count: '2', known_amount_count: '0', total: '0', min_year: 2024, max_year: 2024 },
          ];
        },
      })
    );
    const res = await tool(build({ flowsRepo }), 'get_entity_snapshot').handler({ cui: ORG.cui });
    expect(captured).toHaveLength(4);
    for (const query of captured) expect(query.sql).toContain('count(amount_ron)');
    expect(res.item).toMatchObject({
      flowsIn: {
        count: 6,
        knownAmountCount: 3,
        knownAmountRon: '10.25',
        totalAmountRon: null,
        byYear: null,
        byFlowType: [
          { flowType: 'mixed', knownAmountCount: 2, knownAmountRon: '10.25', totalAmountRon: null },
          { flowType: 'unknown', knownAmountCount: 0, knownAmountRon: null, totalAmountRon: null },
          {
            flowType: 'known_zero',
            knownAmountCount: 1,
            knownAmountRon: '0.00',
            totalAmountRon: '0.00',
          },
        ],
      },
      flowsOut: { count: 2, knownAmountCount: 0, knownAmountRon: null, totalAmountRon: null },
    });
    expect(res.summary).toContain('known subtotal 10.25 RON for 3 of 6');
    expect(res.summary).toContain('2 outbound flows (RON amounts unavailable)');
  });

  it('reports zero RON when the aggregate finds no flows', async () => {
    const flowsRepo = makeFlowsRepo(
      makeCapturingDb([], {
        respond: (sql) =>
          sql.includes('group by')
            ? []
            : [{ count: '0', known_amount_count: '0', total: '0', min_year: null, max_year: null }],
      })
    );
    const res = await tool(build({ flowsRepo }), 'get_entity_snapshot').handler({ cui: ORG.cui });
    expect(res.item).toMatchObject({
      flowsIn: {
        count: 0,
        knownAmountCount: 0,
        knownAmountRon: '0',
        totalAmountRon: '0',
        byFlowType: [],
        byYear: null,
      },
    });
    expect(res.summary).toContain('0 inbound flows (0 RON)');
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
