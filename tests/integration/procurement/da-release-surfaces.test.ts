/**
 * Direct acquisitions release 1 over the REAL GraphQL slice, REST plugin and
 * MCP dispatcher, all over one in-memory repository that hands the core every
 * supplier's real name (tests/fixtures/procurement/da-release.ts).
 *
 * The D6 test fails if ANY surface serves a name (or code) for a supplier that
 * is not a company with a valid fiscal code: every such name in the fixture
 * starts with SECRET, and every response body of every read on every surface is
 * searched for it. The same holds before `supplier_kind` exists, for the
 * suppliers the contract's fallback withholds. With the release disabled the
 * SDL still builds, `procurementDaRelease.enabled` is false, data reads answer
 * SERVICE_UNAVAILABLE / 503, and no MCP tool is registered.
 */
import fastifyLib, { type FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { makeGraphQLPlugin } from '@/infra/graphql/index.js';
import {
  makeDaTotalsCache,
  type DaReleaseDeps,
} from '@/modules/procurement/core/da-release-usecases.js';
import {
  daReleaseTypeDefs,
  makeDaReleaseResolvers,
} from '@/modules/procurement/shell/graphql/da-release-schema.js';
import { makeDaReleaseMcpTools } from '@/modules/procurement/shell/mcp/da-release-tools.js';
import { makeDaReleaseRestPlugin } from '@/modules/procurement/shell/rest/da-release-routes.js';
import {
  baseTypeDefs,
  createMcpHttpDispatcher,
  mergeGraphqlSlices,
  scalarResolvers,
} from '@/modules/shared/index.js';
import { createKernelMcpServer } from '@/modules/shared/shell/mcp/server.js';

import {
  BAD_CODE_SUPPLIER,
  COMPANY,
  DATA_AS_OF,
  ITEMS,
  NATURAL_PERSON,
  PURCHASES,
  SECRET,
  SOLE_TRADER,
  UNVERIFIED,
  makeFakeDaRepo,
  type FakeDaRepoOptions,
  type SnapshotLog,
} from '../../fixtures/procurement/da-release.js';
import { HIDDEN, SERVED, TEXT } from '../../fixtures/procurement/text-mask.js';

const PARTY = 'displayKind partyId name fiscalCode';
const PURCHASE = `purchaseId nativeId code sourceUrl outcome stateLabel publicationDay finalizationDay
  buyerDecisionAt supplierDecisionAt reportedValue counted countedValue
  notCountedReason { code labelEn labelRo } valueCorrected correctedValue
  reviewRule { rule effect descriptionEn descriptionRo } symbolicPrice listedNow title titleWithheld description descriptionWithheld
  categoryCode categoryLabel cpvDivision acquisitionTypeLabel buyer { ${PARTY} } supplier { ${PARTY} }`;
const ITEM =
  'itemIndex name nameWithheld unit unitWithheld quantity requestedQuantity unitPrice cataloguePrice reportedLineValue supplierRejected quantityCorrection';
const TOTALS = 'countedValue countedCount symbolicPriceCount purchaseCount';

interface Surfaces {
  readonly app: FastifyInstance;
  readonly deps: DaReleaseDeps;
}

const build = async (options: FakeDaRepoOptions): Promise<Surfaces> => {
  const deps: DaReleaseDeps = { repo: makeFakeDaRepo(options), totalsCache: makeDaTotalsCache() };
  const { typeDefs } = mergeGraphqlSlices(baseTypeDefs, [
    { source: 'procurement', typeDefs: daReleaseTypeDefs },
  ]);
  const app = fastifyLib({ logger: false });
  await app.register(
    makeGraphQLPlugin({
      schema: [typeDefs],
      resolvers: [{ ...scalarResolvers, ...makeDaReleaseResolvers(deps) }],
      isProduction: false,
      enableGraphiQL: false,
    })
  );
  await app.register(makeDaReleaseRestPlugin(deps), { prefix: '/api/v1/procurement/da' });
  await app.ready();
  return { app, deps };
};

interface GqlResponse {
  readonly data?: Record<string, unknown> | null;
  readonly errors?: readonly {
    readonly message: string;
    readonly extensions?: Record<string, unknown>;
  }[];
}

const gql = async (s: Surfaces, query: string, variables: Record<string, unknown> = {}) => {
  const res = await s.app.inject({
    method: 'POST',
    url: '/graphql',
    headers: { 'content-type': 'application/json' },
    payload: JSON.stringify({ query, variables }),
  });
  return {
    raw: res.body,
    body: res.json<GqlResponse>(),
    cacheControl: res.headers['cache-control'],
  };
};

const rest = async (s: Surfaces, url: string) => {
  const res = await s.app.inject({ method: 'GET', url: `/api/v1/procurement/da${url}` });
  return { status: res.statusCode, raw: res.body, body: res.json<Record<string, unknown>>() };
};

const callTool = async (deps: DaReleaseDeps, name: string, args: Record<string, unknown>) => {
  const dispatcher = createMcpHttpDispatcher(() =>
    createKernelMcpServer(makeDaReleaseMcpTools(deps))
  );
  const response = (await dispatcher.dispatch({
    jsonrpc: '2.0',
    id: 1,
    method: 'tools/call',
    params: { name, arguments: args },
  })) as { result?: { structuredContent?: Record<string, unknown>; content?: unknown } };
  await dispatcher.close();
  const content = response.result?.structuredContent;
  if (content === undefined) throw new Error(`no structured content from ${name}`);
  return { raw: JSON.stringify(response), content };
};

/** Every read on every surface, as raw response text. */
const everyResponse = async (s: Surfaces): Promise<readonly [string, string][]> => {
  const out: [string, string][] = [];
  const push = (label: string, raw: string) => out.push([label, raw]);
  const all = { page: 1, pageSize: 100 };
  push(
    'gql list',
    (await gql(s, `{ procurementDaPurchases(pageSize: 100) { items { ${PURCHASE} } total } }`)).raw
  );
  for (const purchase of PURCHASES) {
    push(
      `gql detail ${purchase.purchaseId}`,
      (
        await gql(
          s,
          `query($id: ID!) { procurementDaPurchase(purchaseId: $id) { purchase { ${PURCHASE} } items { ${ITEM} } } }`,
          { id: purchase.purchaseId }
        )
      ).raw
    );
    push(
      `rest detail ${purchase.purchaseId}`,
      (await rest(s, `/purchases/lookup?purchaseId=${purchase.purchaseId}`)).raw
    );
    push(
      `mcp detail ${purchase.purchaseId}`,
      (await callTool(s.deps, 'get_procurement_da_purchase', { purchaseId: purchase.purchaseId }))
        .raw
    );
  }
  for (const groupBy of ['buyer', 'supplier', 'cpvDivision', 'month', 'year', null]) {
    const arg = groupBy === null ? '' : `, groupBy: ${groupBy}`;
    push(
      `gql totals ${String(groupBy)}`,
      (
        await gql(
          s,
          `{ procurementDaTotals(pageSize: 100${arg}) { overall { ${TOTALS} } groups { key noSupplier party { ${PARTY} } ${TOTALS} } } }`
        )
      ).raw
    );
    push(
      `rest totals ${String(groupBy)}`,
      (await rest(s, `/totals?pageSize=100${groupBy === null ? '' : `&groupBy=${groupBy}`}`)).raw
    );
    push(
      `mcp totals ${String(groupBy)}`,
      (
        await callTool(s.deps, 'aggregate_procurement_da_totals', {
          ...all,
          ...(groupBy === null ? {} : { groupBy }),
        })
      ).raw
    );
  }
  push('rest list', (await rest(s, '/purchases?pageSize=100')).raw);
  push('mcp list', (await callTool(s.deps, 'list_procurement_da_purchases', all)).raw);
  // Probing withheld suppliers by code must not reveal anything either.
  for (const party of [SOLE_TRADER, NATURAL_PERSON, UNVERIFIED, BAD_CODE_SUPPLIER]) {
    const code = party.fiscalCode ?? '';
    if (!/^[0-9]{1,10}$/u.test(code)) continue;
    push(
      `gql probe ${code}`,
      (
        await gql(
          s,
          `query($c: String) { procurementDaPurchases(filter: { supplierFiscalCode: $c }) { items { ${PURCHASE} } total } }`,
          { c: code }
        )
      ).raw
    );
    push(`rest probe ${code}`, (await rest(s, `/purchases?supplierFiscalCode=${code}`)).raw);
    push(
      `mcp probe ${code}`,
      (await callTool(s.deps, 'list_procurement_da_purchases', { supplierFiscalCode: code })).raw
    );
  }
  return out;
};

describe('D6 on every surface', () => {
  let surfaces: Surfaces;
  beforeAll(async () => {
    surfaces = await build({ supplierPrivacyTable: true });
  });
  afterAll(async () => {
    await surfaces.app.close();
  });

  it('no surface serves a name or code for a supplier that is not a company with a valid code', async () => {
    const withheld = [SOLE_TRADER, NATURAL_PERSON, UNVERIFIED, BAD_CODE_SUPPLIER];
    const responses = await everyResponse(surfaces);
    expect(responses.length).toBeGreaterThan(40);
    for (const [label, raw] of responses) {
      expect(raw, label).not.toContain(SECRET);
      for (const party of withheld) {
        // Probes included: no surface echoes a supplier code back.
        expect(raw, label).not.toContain(`"${party.fiscalCode ?? ''}"`);
        expect(raw, label).not.toContain(`"${party.portalPartyId}"`);
      }
    }
    // ...while a company is named.
    expect(responses.some(([, raw]) => raw.includes(COMPANY.name ?? '~'))).toBe(true);
  });

  it('serves withheld suppliers as natural_person with every identifying field null', async () => {
    const { body } = await gql(
      surfaces,
      `{ procurementDaPurchases(pageSize: 100) { items { code supplier { ${PARTY} } } } }`
    );
    const items = (
      body.data?.['procurementDaPurchases'] as {
        items: { supplier: Record<string, unknown> | null }[];
      }
    ).items;
    const kinds = new Set(items.map((item) => item.supplier?.['displayKind'] ?? 'none'));
    expect(kinds).toEqual(new Set(['company', 'natural_person', 'none']));
    for (const item of items.filter((i) => i.supplier?.['displayKind'] === 'natural_person'))
      expect(item.supplier).toEqual({
        displayKind: 'natural_person',
        partyId: null,
        name: null,
        fiscalCode: null,
      });
  });
});

describe('free-text privacy gate', () => {
  let surfaces: Surfaces;
  beforeAll(async () => {
    surfaces = await build({});
  });
  afterAll(async () => {
    await surfaces.app.close();
  });

  it('serves title, description and line names only when marked public, else null with a marker', async () => {
    const { body, raw, cacheControl } = await gql(
      surfaces,
      `query($id: ID!) { procurementDaPurchase(purchaseId: $id) { purchase { title titleWithheld description descriptionWithheld categoryLabel } items { name nameWithheld unit unitWithheld } } }`,
      { id: PURCHASES[1]?.purchaseId ?? '' }
    );
    expect(raw).not.toContain(SECRET);
    expect(cacheControl).toBe('no-store');
    expect(body.data?.['procurementDaPurchase']).toEqual({
      purchase: {
        title: null,
        titleWithheld: 'privacy',
        description: null,
        descriptionWithheld: 'privacy',
        categoryLabel: 'Materiale de constructii',
      },
      items: [
        { name: 'Beton refractar', nameWithheld: null, unit: 'tona', unitWithheld: null },
        { name: null, nameWithheld: 'privacy', unit: null, unitWithheld: 'privacy' },
      ],
    });
    const open = await gql(
      surfaces,
      `query($id: ID!) { procurementDaPurchase(purchaseId: $id) { purchase { title titleWithheld } } }`,
      { id: PURCHASES[0]?.purchaseId ?? '' }
    );
    expect(open.body.data?.['procurementDaPurchase']).toEqual({
      purchase: { title: 'Public title 1', titleWithheld: null },
    });
  });
});

describe('the shared text mask on every surface', () => {
  const [first, ...others] = PURCHASES;
  const line = Object.values(ITEMS).flat()[0];
  if (first === undefined || line === undefined) throw new Error('fixture missing');
  const texts = { title: TEXT, titlePublic: true, description: TEXT, descriptionPublic: true };
  let s: Surfaces;
  beforeAll(async () => {
    s = await build({
      purchases: [{ ...first, ...texts }, ...others],
      items: {
        ...ITEMS,
        [first.purchaseId]: [
          { ...line, name: TEXT, namePublic: true, unit: TEXT, unitPublic: true },
        ],
      },
    });
  });
  afterAll(async () => {
    await s.app.close();
  });

  it('serves the title, the description and the lines masked on lists and details', async () => {
    const answers = await everyResponse(s);
    for (const [label, raw] of answers) expect(raw, label).not.toContain(HIDDEN);
    const holding = answers.filter(([, raw]) => raw.includes(SERVED)).map(([label]) => label);
    expect(holding).toEqual(
      expect.arrayContaining([
        'gql list',
        'rest list',
        'mcp list',
        `gql detail ${first.purchaseId}`,
        `rest detail ${first.purchaseId}`,
        `mcp detail ${first.purchaseId}`,
      ])
    );
    for (const surface of ['gql', 'rest', 'mcp']) {
      const raw = answers.find(([label]) => label === `${surface} detail ${first.purchaseId}`)?.[1];
      // The tools' answer holds each text twice: as text and as structured content.
      expect((raw ?? '').split(SERVED).length - 1, surface).toBeGreaterThanOrEqual(4);
    }
  });

  it('serves a private name that one text gives away in none of the texts of a detail', async () => {
    const named = await build({
      purchases: [
        {
          ...first,
          ...texts,
          title: 'Ochelari Popescu Hadasa',
          description:
            'Ochelari pentru beneficiara POPESCU HADASA, domiciliata in Exemplu, str. Lunga nr. 12',
        },
      ],
      items: { [first.purchaseId]: [{ ...line, name: 'Rame Hadasa Popescu', namePublic: true }] },
    });
    try {
      const details = (await everyResponse(named)).filter(([label]) =>
        label.endsWith(`detail ${first.purchaseId}`)
      );
      expect(details.map(([label]) => label.split(' ')[0])).toEqual(['gql', 'rest', 'mcp']);
      for (const [label, raw] of details) {
        expect(raw, label).not.toMatch(/popescu|lunga/iu);
        for (const served of [
          'Ochelari [nume]',
          'Rame [nume]',
          'beneficiara [nume], domiciliata in Exemplu, [adresa]',
        ])
          expect(raw, label).toContain(served);
      }
    } finally {
      await named.app.close();
    }
  });
});

describe('D6 without supplier_disclosure (fails closed)', () => {
  let surfaces: Surfaces;
  beforeAll(async () => {
    surfaces = await build({ supplierPrivacyTable: false });
  });
  afterAll(async () => {
    await surfaces.app.close();
  });

  it('withholds every supplier, companies included, on every surface', async () => {
    const responses = await everyResponse(surfaces);
    for (const [label, raw] of responses) {
      expect(raw, label).not.toContain(SECRET);
      expect(raw, label).not.toContain(COMPANY.name ?? '~');
      expect(raw, label).not.toContain(`"${COMPANY.fiscalCode ?? ''}"`);
    }
  });
});

describe('parity and envelope', () => {
  let surfaces: Surfaces;
  beforeAll(async () => {
    surfaces = await build({});
  });
  afterAll(async () => {
    await surfaces.app.close();
  });

  it('serves the same purchase on GraphQL, REST and MCP, with dataAsOf', async () => {
    const id = PURCHASES[1]?.purchaseId ?? '';
    const g = await gql(
      surfaces,
      `query($id: ID!) { procurementDaPurchase(purchaseId: $id) { purchase { ${PURCHASE} } items { ${ITEM} } dataAsOf countedValueBasis } }`,
      { id }
    );
    expect(g.body.errors, g.raw).toBeUndefined();
    const fromGql = g.body.data?.['procurementDaPurchase'] as Record<string, unknown>;
    const r = await rest(surfaces, `/purchases/lookup?purchaseId=${id}`);
    expect(r.status).toBe(200);
    const m = await callTool(surfaces.deps, 'get_procurement_da_purchase', { purchaseId: id });
    expect((r.body['data'] as Record<string, unknown>)['purchase']).toEqual(fromGql['purchase']);
    expect((m.content['item'] as Record<string, unknown>)['purchase']).toEqual(fromGql['purchase']);
    expect(fromGql['dataAsOf']).toBe(DATA_AS_OF);
    expect((r.body['meta'] as Record<string, unknown>)['dataAsOf']).toBe(DATA_AS_OF);
    expect(fromGql['purchase']).toMatchObject({
      reportedValue: '3150000.00',
      countedValue: '3150.00',
      valueCorrected: true,
      reviewRule: { rule: 'quantity_unit_mix', effect: 'correct' },
    });
  });

  it('reports no counted amount when matching purchases are uncounted', async () => {
    const m = await callTool(surfaces.deps, 'aggregate_procurement_da_totals', { counted: false });
    const restTotals = await rest(surfaces, '/totals?counted=false');
    const expected = { overall: { countedValue: null, countedCount: '0' } };
    expect(restTotals.body['data']).toMatchObject(expected);
    expect(m.content['item']).toMatchObject(expected);
    expect(m.content['summary']).toContain('No counted value');
  });

  it('serves the same totals on all three surfaces', async () => {
    const g = await gql(
      surfaces,
      `{ procurementDaTotals(groupBy: month, pageSize: 100) { overall { ${TOTALS} } groups { key ${TOTALS} } groupCount } }`
    );
    const r = await rest(surfaces, '/totals?groupBy=month&pageSize=100');
    const m = await callTool(surfaces.deps, 'aggregate_procurement_da_totals', {
      groupBy: 'month',
      pageSize: 100,
    });
    const fromGql = g.body.data?.['procurementDaTotals'] as Record<string, unknown>;
    expect((r.body['data'] as Record<string, unknown>)['overall']).toEqual(fromGql['overall']);
    expect((m.content['item'] as Record<string, unknown>)['overall']).toEqual(fromGql['overall']);
  });

  it('maps input errors to INVALID_INPUT / 400 and refuses unknown REST parameters', async () => {
    const g = await gql(
      surfaces,
      `{ procurementDaPurchases(filter: { cpvDivision: "4" }) { total } }`
    );
    expect(g.body.errors?.[0]?.extensions?.['code']).toBe('INVALID_INPUT');
    expect((await rest(surfaces, '/purchases?cpvDivision=4')).status).toBe(400);
    expect((await rest(surfaces, '/purchases?supplierName=x')).status).toBe(400);
    expect((await rest(surfaces, '/purchases?counted=yes')).status).toBe(400);
    expect((await rest(surfaces, `/purchases/lookup?purchaseId=${'f'.repeat(64)}`)).status).toBe(
      404
    );
  });
});

describe('disabled', () => {
  let surfaces: Surfaces;
  beforeAll(async () => {
    surfaces = await build({ enabled: false });
  });
  afterAll(async () => {
    await surfaces.app.close();
  });

  it('serves the SDL, reports enabled=false and refuses data reads', async () => {
    const status = await gql(surfaces, '{ procurementDaRelease { enabled dataAsOf } }');
    expect(status.body.data?.['procurementDaRelease']).toEqual({ enabled: false, dataAsOf: null });
    const list = await gql(surfaces, '{ procurementDaPurchases { total } }');
    expect(list.body.errors?.[0]?.extensions?.['code']).toBe('SERVICE_UNAVAILABLE');
    const r = await rest(surfaces, '/purchases');
    expect(r.status).toBe(503);
    expect(r.body['error']).toBe('ServiceUnavailable');
    expect((await rest(surfaces, '/status')).body['data']).toEqual({
      enabled: false,
      dataAsOf: null,
      privacyEnforced: false,
      privacyAsOf: null,
    });
  });
});

describe('release disclosure keys (docs 10, monotonic keys)', () => {
  const keysOn = async (s: Surfaces) => {
    const id = PURCHASES[1]?.purchaseId ?? '';
    const g = await gql(
      s,
      `query($id: ID!) {
        procurementDaPurchases(pageSize: 5) { meta { disclosureKey } }
        procurementDaPurchase(purchaseId: $id) { meta { disclosureKey } }
        procurementDaTotals(groupBy: supplier) { meta { disclosureKey } }
      }`,
      { id }
    );
    expect(g.body.errors, g.raw).toBeUndefined();
    const fromGql = ['procurementDaPurchases', 'procurementDaPurchase', 'procurementDaTotals'].map(
      (field) => (g.body.data?.[field] as { meta: { disclosureKey: string } }).meta.disclosureKey
    );
    const fromRest = await Promise.all(
      [
        '/purchases?pageSize=5',
        `/purchases/lookup?purchaseId=${id}`,
        '/totals?groupBy=supplier',
      ].map(
        async (url) =>
          ((await rest(s, url)).body['meta'] as { disclosureKey: string }).disclosureKey
      )
    );
    const fromMcp = await Promise.all(
      (
        [
          ['list_procurement_da_purchases', { pageSize: 5 }],
          ['get_procurement_da_purchase', { purchaseId: id }],
          ['aggregate_procurement_da_totals', { groupBy: 'supplier' }],
        ] as const
      ).map(
        async ([tool, args]) =>
          ((await callTool(s.deps, tool, args)).content['meta'] as { disclosureKey: string })
            .disclosureKey
      )
    );
    return { fromGql, fromRest, fromMcp };
  };

  it('a list page, a detail and totals carry the key they were served under, on every surface', async () => {
    const surfaces = await build({});
    try {
      const keys = await keysOn(surfaces);
      expect(keys.fromGql).toEqual([DATA_AS_OF, DATA_AS_OF, DATA_AS_OF]);
      expect(keys.fromRest).toEqual(keys.fromGql);
      expect(keys.fromMcp).toEqual(keys.fromGql);
    } finally {
      await surfaces.app.close();
    }
  });

  it('reads unavailable without supplier_disclosure (everyone withheld; never cache)', async () => {
    const surfaces = await build({ supplierPrivacyTable: false });
    try {
      const keys = await keysOn(surfaces);
      expect(keys.fromGql).toEqual(['unavailable', 'unavailable', 'unavailable']);
      expect(keys.fromRest).toEqual(keys.fromGql);
      expect(keys.fromMcp).toEqual(keys.fromGql);
    } finally {
      await surfaces.app.close();
    }
  });
});

describe('PROC-VDWQ: a GraphQL answer naming a DA supplier is never cacheable', () => {
  const request = async (s: Surfaces, method: 'GET' | 'POST', query: string) => {
    const res =
      method === 'POST'
        ? await s.app.inject({
            method: 'POST',
            url: '/graphql',
            headers: { 'content-type': 'application/json' },
            payload: JSON.stringify({ query }),
          })
        : await s.app.inject({ method: 'GET', url: `/graphql?query=${encodeURIComponent(query)}` });
    const body = res.json<GqlResponse>();
    expect(body.errors).toBeUndefined();
    return { raw: res.body, cacheControl: res.headers['cache-control'] };
  };
  const NAMED = `{ procurementDaPurchases(pageSize: 100) { items { supplier { displayKind name } } } }`;
  const GROUPS = `{ procurementDaTotals(groupBy: supplier, pageSize: 100) { groups { party { displayKind name } } } }`;
  const UNNAMED = `{ procurementDaPurchases(pageSize: 100) { items { buyer { name fiscalCode } supplier { displayKind } } } }`;
  const CODES = `{ procurementDaPurchases(pageSize: 100) { items { supplier { displayKind fiscalCode } } } }`;

  it('marks list pages and supplier groups that carry a company name no-store, GET and POST', async () => {
    const surfaces = await build({ supplierPrivacyTable: true });
    try {
      for (const method of ['GET', 'POST'] as const)
        for (const query of [NAMED, GROUPS]) {
          const answer = await request(surfaces, method, query);
          expect(answer.raw, `${method} ${query}`).toContain(COMPANY.name ?? '~');
          expect(answer.cacheControl, `${method} ${query}`).toBe('no-store');
        }
    } finally {
      await surfaces.app.close();
    }
  });

  it('PROC-DG0B: marks every supplier-filtered page and total no-store, named or not', async () => {
    const surfaces = await build({ supplierPrivacyTable: true });
    try {
      for (const method of ['GET', 'POST'] as const)
        for (const query of [
          `{ procurementDaPurchases(filter: { supplierFiscalCode: "29999999" }) { total } }`,
          `{ procurementDaTotals(filter: { supplierFiscalCode: "29999999" }) { overall { purchaseCount } } }`,
        ])
          expect((await request(surfaces, method, query)).cacheControl, `${method} ${query}`).toBe(
            'no-store'
          );
      // A supplier's portal party id, and supplier groups, identify suppliers too.
      for (const query of [
        `{ procurementDaPurchases(pageSize: 100) { items { supplier { partyId } } } }`,
        `{ procurementDaTotals(groupBy: supplier) { groupCount } }`,
      ])
        expect((await request(surfaces, 'POST', query)).cacheControl, query).toBe('no-store');
      // A buyer filter alone is not marked.
      const buyer = `{ procurementDaTotals(filter: { buyerFiscalCode: "4305857" }) { overall { purchaseCount } } }`;
      expect((await request(surfaces, 'POST', buyer)).cacheControl).toBeUndefined();
    } finally {
      await surfaces.app.close();
    }
  });

  it('leaves answers without a supplier name or code as they were (buyer names, withheld)', async () => {
    const surfaces = await build({ supplierPrivacyTable: true });
    const closed = await build({ supplierPrivacyTable: false });
    try {
      for (const method of ['GET', 'POST'] as const) {
        expect((await request(surfaces, method, UNNAMED)).cacheControl).toBeUndefined();
        // PROC-DG0B: a served supplier code marks the answer (the names view clears it per answer).
        expect((await request(surfaces, method, CODES)).cacheControl).toBe('no-store');
        // Without supplier_disclosure every supplier is withheld: no name, no mark.
        const withheld = await request(closed, method, NAMED);
        expect(withheld.raw).not.toContain(COMPANY.name ?? '~');
        expect(withheld.cacheControl).toBeUndefined();
      }
    } finally {
      await surfaces.app.close();
      await closed.app.close();
    }
  });
});

describe('a list of purchases is counted only for a reader that asks for the number', () => {
  const log: SnapshotLog = { opened: 0, reads: [] };
  let surfaces: Surfaces;
  beforeAll(async () => {
    surfaces = await build({ log });
  });
  afterAll(async () => {
    await surfaces.app.close();
  });

  const listReads = async (ask: () => Promise<unknown>): Promise<string[]> => {
    log.reads.length = 0;
    await ask();
    return log.reads.map((read) => read.method).filter((method) => method.startsWith('list'));
  };
  const PAGE_FIELDS = 'page pageSize dataAsOf countedValueBasis meta { disclosureKey }';

  it.each([
    ['the rows alone', `{ procurementDaPurchases { ${PAGE_FIELDS} items { code } } }`],
    [
      'the number left out by a directive',
      'query($n: Boolean = false) { procurementDaPurchases { items { code } total @include(if: $n) hasMore @skip(if: true) } }',
    ],
  ])('GraphQL, %s: not counted', async (_label, query) => {
    const answer = await gql(surfaces, query);
    expect(answer.body.errors).toBeUndefined();
    expect(await listReads(() => gql(surfaces, query))).toEqual(['listPurchases, uncounted']);
  });

  it.each([
    ['total', '{ procurementDaPurchases { items { code } total } }'],
    ['totalCapped alone', '{ procurementDaPurchases { totalCapped } }'],
    ['hasMore under another name', '{ list: procurementDaPurchases { more: hasMore } }'],
    [
      'total in a fragment',
      '{ procurementDaPurchases { ...Count } } fragment Count on ProcurementDaPurchasePage { ... { total } }',
    ],
    [
      'total by a directive',
      'query($n: Boolean = true) { procurementDaPurchases { items { code } total @include(if: $n) } }',
    ],
  ])('GraphQL, %s: counted', async (_label, query) => {
    const answer = await gql(surfaces, query);
    expect(answer.body.errors).toBeUndefined();
    expect(await listReads(() => gql(surfaces, query))).toEqual(['listPurchases']);
  });

  it('counts each list of one question by itself, with the same rows either way', async () => {
    const query =
      '{ plain: procurementDaPurchases { items { purchaseId } } counted: procurementDaPurchases { items { purchaseId } total } }';
    const { data } = (await gql(surfaces, query)).body;
    const [plain, counted] = [data?.['plain'], data?.['counted']] as { items: unknown[] }[];
    expect(counted?.items).toEqual(plain?.items);
    expect(plain?.items.length).toBeGreaterThan(0);
    expect((await listReads(() => gql(surfaces, query))).sort()).toEqual([
      'listPurchases',
      'listPurchases, uncounted',
    ]);
  });

  it("REST and the assistants' tool always count", async () => {
    expect(await listReads(() => rest(surfaces, '/purchases'))).toEqual(['listPurchases']);
    expect(
      await listReads(() => callTool(surfaces.deps, 'list_procurement_da_purchases', {}))
    ).toEqual(['listPurchases']);
  });
});
