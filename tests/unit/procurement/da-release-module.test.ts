/**
 * Direct acquisitions release 1 — module wiring: the SDL and REST plugin are
 * always present beside the legacy surface; MCP tools only when enabled; the
 * legacy direct-acquisition query is still served.
 */
import fastifyLib from 'fastify';
import { err, ok } from 'neverthrow';
import { describe, expect, it } from 'vitest';

import { makeGraphQLPlugin } from '@/infra/graphql/index.js';
import { makeProcurementModule } from '@/modules/procurement/index.js';
import {
  baseTypeDefs,
  maskPersonName,
  mergeGraphqlSlices,
  scalarResolvers,
  serviceUnavailable,
  type NaturalPersonFormRepo,
} from '@/modules/shared/index.js';

import { makeCapturingDb } from '../../fixtures/capturing-db.js';
import { noNaturalPersonForms } from '../../fixtures/natural-person-forms.js';

const DA_TOOLS = [
  'list_procurement_da_purchases',
  'get_procurement_da_purchase',
  'aggregate_procurement_da_totals',
];

const build = (daV3Enabled?: boolean) =>
  makeProcurementModule({
    naturalPersonForms: noNaturalPersonForms,
    db: makeCapturingDb([]),
    warmCache: false,
    ...(daV3Enabled !== undefined && { daV3Enabled }),
  });

describe('procurement module with the DA release', () => {
  it('is off by default: SDL and resolvers present, no MCP tools', () => {
    const module = build();
    expect(module.graphqlSlice.typeDefs).toContain('procurementDaRelease: ProcurementDaRelease!');
    expect(module.graphqlSlice.typeDefs).toContain('procurementDirectAcquisition(id: ID!)');
    const query = module.graphqlResolvers['Query'] as Record<string, unknown>;
    for (const name of [
      'procurementDaRelease',
      'procurementDaPurchases',
      'procurementDaPurchase',
      'procurementDaTotals',
      'procurementDirectAcquisitions',
    ])
      expect(typeof query[name]).toBe('function');
    expect(module.mcpTools.map((tool) => tool.name)).not.toEqual(
      expect.arrayContaining([DA_TOOLS[0]])
    );
    expect(typeof module.daRestPlugin).toBe('function');
  });

  it('merges with the kernel base without a type-name collision against the legacy SDL', () => {
    expect(() => mergeGraphqlSlices(baseTypeDefs, [build().graphqlSlice])).not.toThrow();
  });

  it('registers the three MCP tools when enabled', () => {
    const names = build(true).mcpTools.map((tool) => tool.name);
    expect(names).toEqual(
      expect.arrayContaining([...DA_TOOLS, 'search_procurement_direct_acquisitions'])
    );
  });
});

describe('the module serves release meta over GraphQL (its own resolver wiring)', () => {
  it('a release page carries meta.disclosureKey through makeProcurementModule', async () => {
    const AS_OF = '2026-11-19T03:10:00.000000Z';
    const module = makeProcurementModule({
      naturalPersonForms: noNaturalPersonForms,
      db: makeCapturingDb([], {
        respond: (text) => {
          if (
            text.includes('as disclosed_column') &&
            !text.includes('as build_id') &&
            !text.includes('as as_of')
          )
            return [{ disclosed_column: 'absent', disclosure_readable: true }];
          if (text.includes('as privacy'))
            return [{ as_of: AS_OF, privacy: true, disclosed_column: 'absent' }];
          if (text.includes('has_table_privilege')) return [{ present: true }];
          if (text.includes('as data_as_of')) return [{ data_as_of: AS_OF }];
          if (text.includes('as as_of')) return [{ as_of: AS_OF }];
          if (text.includes('as total')) return [{ total: '0' }];
          return [];
        },
      }),
      warmCache: false,
      daV3Enabled: true,
    });
    const { typeDefs } = mergeGraphqlSlices(baseTypeDefs, [module.graphqlSlice]);
    const app = fastifyLib({ logger: false });
    try {
      await app.register(
        makeGraphQLPlugin({
          schema: [typeDefs],
          resolvers: [{ ...scalarResolvers, ...module.graphqlResolvers }],
          isProduction: false,
          enableGraphiQL: false,
        })
      );
      await app.ready();
      const res = await app.inject({
        method: 'POST',
        url: '/graphql',
        headers: { 'content-type': 'application/json' },
        payload: JSON.stringify({
          query: '{ procurementDaPurchases(pageSize: 1) { dataAsOf meta { disclosureKey } } }',
        }),
      });
      const body = res.json<{ data?: Record<string, unknown>; errors?: unknown }>();
      expect(body.errors, res.body).toBeUndefined();
      expect(body.data?.['procurementDaPurchases']).toEqual({
        dataAsOf: AS_OF,
        meta: { disclosureKey: AS_OF },
      });
    } finally {
      await app.close();
    }
  });
});

describe('PROC-DNZ3: the module serves DA party names through the kernel name mask', () => {
  const AS_OF = '2026-11-19T03:10:00.000000Z';
  const BUYER_CODE = '4305857';
  const PURCHASE_ID = 'a'.repeat(64);
  /** One purchase row as the detail read selects it, its buyer a sole trader. */
  const ROW = {
    purchase_id: PURCHASE_ID,
    native_id: '1',
    code: 'DA1',
    source_url: null,
    outcome: 'accepted',
    state_label: null,
    publication_day: null,
    finalization_day: '2025-01-02',
    ca_decision_at: null,
    supplier_decision_at: null,
    reported_value: '10.00',
    counted: true,
    counted_value: '10.00',
    not_counted_reason: null,
    value_corrected: false,
    value_review_rule: null,
    rule_rule: null,
    rule_effect: null,
    rule_description_en: null,
    rule_description_ro: null,
    symbolic_price: false,
    listed_now: null,
    title: null,
    title_public: false,
    description: null,
    description_public: false,
    category_code: null,
    category_as_written: null,
    acquisition_type_label: null,
    b_portal_party_id: '7302',
    b_name_as_written: 'POPESCU IOANA II',
    b_fiscal_code_clean: BUYER_CODE,
    b_fiscal_code_status: 'valid',
    b_supplier_public: false,
    s_portal_party_id: null,
  };
  const moduleWith = (forms: NaturalPersonFormRepo) =>
    makeProcurementModule({
      naturalPersonForms: forms,
      db: makeCapturingDb([], {
        respond: (text) => {
          if (
            text.includes('as disclosed_column') &&
            !text.includes('as build_id') &&
            !text.includes('as as_of')
          )
            return [{ disclosed_column: 'absent', disclosure_readable: true }];
          if (text.includes('as privacy'))
            return [{ as_of: AS_OF, privacy: true, disclosed_column: 'absent' }];
          if (text.includes('has_table_privilege')) return [{ present: true }];
          if (text.includes('as data_as_of')) return [{ data_as_of: AS_OF }];
          if (text.includes('as as_of')) return [{ as_of: AS_OF }];
          if (text.includes('b_portal_party_id')) return [ROW];
          return [];
        },
      }),
      warmCache: false,
      daV3Enabled: true,
    });
  const detail = async (forms: NaturalPersonFormRepo) => {
    const module = moduleWith(forms);
    const { typeDefs } = mergeGraphqlSlices(baseTypeDefs, [module.graphqlSlice]);
    const app = fastifyLib({ logger: false });
    try {
      await app.register(
        makeGraphQLPlugin({
          schema: [typeDefs],
          resolvers: [{ ...scalarResolvers, ...module.graphqlResolvers }],
          isProduction: false,
          enableGraphiQL: false,
        })
      );
      await app.ready();
      const res = await app.inject({
        method: 'POST',
        url: '/graphql',
        headers: { 'content-type': 'application/json' },
        payload: JSON.stringify({
          query: `{ procurementDaPurchase(purchaseId: "${PURCHASE_ID}") { purchase { buyer { name } } } }`,
        }),
      });
      return res.json<{ data?: Record<string, unknown> | null; errors?: unknown }>();
    } finally {
      await app.close();
    }
  };

  it('masks a buyer the registry names a natural-person form', async () => {
    const forms: NaturalPersonFormRepo = {
      naturalPersonCodes: (codes) =>
        Promise.resolve(
          ok(new Set([...codes].filter((code): code is string => code === BUYER_CODE)))
        ),
    };
    const body = await detail(forms);
    expect(body.errors).toBeUndefined();
    expect(body.data?.['procurementDaPurchase']).toEqual({
      purchase: { buyer: { name: maskPersonName('POPESCU IOANA II') } },
    });
  });

  it('answers the error, naming no one, when the forms cannot be read', async () => {
    const body = await detail({
      naturalPersonCodes: () => Promise.resolve(err(serviceUnavailable('forms unreadable'))),
    });
    expect(body.errors).toBeDefined();
    expect(JSON.stringify(body)).not.toContain('POPESCU');
  });
});
