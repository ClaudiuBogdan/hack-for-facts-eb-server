import createFastify, { type FastifyInstance } from 'fastify';
import { ok } from 'neverthrow';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { makePnrrResolvers } from '@/modules/pnrr/shell/graphql/resolvers.js';
import { makePnrrMcpTools } from '@/modules/pnrr/shell/mcp/tools.js';
import { makePnrrRestRoutes } from '@/modules/pnrr/shell/rest/routes.js';
import { createContributorRegistry } from '@/modules/shared/core/usecases/registry.js';

import type { PnrrRepository } from '@/modules/pnrr/core/ports.js';
import type { PnrrProject, PnrrProjectFacets, PnrrRelease } from '@/modules/pnrr/core/types.js';

const RELEASE: PnrrRelease = {
  releaseId: 'pnrr-v2:release-1',
  releaseKind: 'operational_snapshot',
  state: 'degraded',
  sourceSnapshotAt: '2026-06-10T00:00:00.000Z',
  completedAt: '2026-06-10T01:00:00.000Z',
  lanes: [],
  limitation: 'manifest incomplete',
};

const PROJECT: PnrrProject = {
  projectKey: 'mipe-dashboard-record:abc',
  projectKeyVersion: 'mipe_observation_v1',
  sourceObservationId: 'mipe-dashboard-record:abc',
  sourceRowCount: 1,
  snapshotId: 'snapshot-1',
  snapshotDate: '2026-06-09',
  endpointName: 'progres_tehnic_proiecte',
  itemKey: '1302412307',
  commitmentBusinessId: '1302412307',
  contractNumber: '2255DOT',
  contractTitle: 'Modernizare drum',
  contractTitleWithheld: null,
  beneficiaryCui: '4297649',
  beneficiaryName: 'Beneficiar',
  beneficiaryType: 'UAT',
  componentCode: 'C15',
  measureCode: 'I9',
  submeasureCode: null,
  responsibleInstitutionCode: null,
  responsibleInstitutionName: null,
  financingSource: null,
  commitmentDate: '2025-01-10',
  startDate: '2025-02-01',
  endDate: '2026-06-30',
  lastFundingDate: null,
  totalValueRon: '1313523.380000000000000001',
  euContributionRon: '1103801.16',
  nationalPublicValueRon: null,
  vatRon: null,
  ineligibleValueRon: null,
  receivedAmountRon: null,
  allocatedEur: null,
  paidEur: null,
  receivedEur: null,
  prefinancingEur: null,
  suspendedEur: null,
  revokedEur: null,
  projectCount: null,
  contractBeneficiaryCount: null,
  paymentBeneficiaryCount: null,
  nationalImpactProjectCount: null,
  paymentCount: null,
  beneficiaryCount: null,
  totalEur: null,
  totalRon: null,
  financialProgressRatio: 0.4288,
  physicalProgressRatio: 0.491,
  countyName: 'VRANCEA',
  countySiruta: '39',
  localityName: 'COMUNA VIDRA',
  impact: 'local',
  timelineMonth: null,
  timelineLabel: null,
  status: 'ÎN IMPLEMENTARE',
  sourceSystem: 'pnrr_mipe_dashboard',
  sourceUrl: 'https://mfe.gov.ro/pnrr-dashboard/generator/data/projects.json',
  retrievedAt: '2026-06-10T00:00:00.000Z',
  linkedCommitmentKey: 'commitment-1',
  commitmentRelationship: 'candidate_project',
  commitmentAggregationState: 'single_observation_additive',
};

const FACETS: PnrrProjectFacets = {
  totalCount: 17,
  components: [{ value: 'C15', label: 'Educație', count: 11 }],
  measures: [{ value: 'I9', label: null, count: 7 }],
  statuses: [{ value: 'ÎN IMPLEMENTARE', label: 'ÎN IMPLEMENTARE', count: 13 }],
  counties: [{ value: '39', label: 'VRANCEA', count: 5 }],
};

const repoStub = (): PnrrRepository =>
  ({
    getCurrentRelease: vi.fn(async () => ok(RELEASE)),
    listProjects: vi.fn(async () => ok({ items: [PROJECT], next: null })),
    getProject: vi.fn(async () => ok(PROJECT)),
    getProjectHistory: vi.fn(async () => ok([PROJECT])),
    getProjectFacets: vi.fn(async () => ok(FACETS)),
    contractorsForAcquisitions: vi.fn(async () => ok(new Map())),
  }) as unknown as PnrrRepository;

const apps: FastifyInstance[] = [];

afterEach(async () => {
  await Promise.all(apps.splice(0).map((app) => app.close()));
});

describe('PNRR project API surfaces', () => {
  it('serves the same exact MIPE project through GraphQL, REST, and MCP', async () => {
    const repo = repoStub();
    const resolvers = makePnrrResolvers({
      repo,
      registry: createContributorRegistry(),
    }) as {
      Query: {
        pnrrProject: (
          root: unknown,
          args: { key: string; assertReleaseId?: string }
        ) => Promise<PnrrProject | null>;
      };
    };
    const graphqlProject = await resolvers.Query.pnrrProject(null, {
      key: PROJECT.projectKey,
      assertReleaseId: RELEASE.releaseId,
    });

    const app = createFastify({ logger: false });
    apps.push(app);
    await app.register(makePnrrRestRoutes({ repo }), { prefix: '/api/v1/pnrr' });
    const restResponse = await app.inject({
      method: 'GET',
      url: `/api/v1/pnrr/projects/${encodeURIComponent(PROJECT.projectKey)}?assertReleaseId=${encodeURIComponent(RELEASE.releaseId)}`,
    });
    expect(restResponse.statusCode).toBe(200);
    const restProject = restResponse.json().data;

    const projectTool = makePnrrMcpTools({
      repo,
      clientBaseUrl: 'https://transparenta.eu',
    }).find((tool) => tool.name === 'get_pnrr_project');
    expect(projectTool).toBeDefined();
    const mcp = await projectTool!.handler({
      key: PROJECT.projectKey,
      assertReleaseId: RELEASE.releaseId,
    });

    expect(graphqlProject).toEqual(PROJECT);
    expect(restProject).toEqual(PROJECT);
    expect(mcp.item).toEqual(PROJECT);
    expect(mcp.link).toContain('/pnrr/proiecte/');
  });

  it('returns RELEASE_MISMATCH instead of serving a mixed release', async () => {
    const repo = repoStub();
    const resolvers = makePnrrResolvers({
      repo,
      registry: createContributorRegistry(),
    }) as {
      Query: {
        pnrrProject: (
          root: unknown,
          args: { key: string; assertReleaseId?: string }
        ) => Promise<PnrrProject | null>;
      };
    };

    await expect(
      resolvers.Query.pnrrProject(null, {
        key: PROJECT.projectKey,
        assertReleaseId: 'stale-release',
      })
    ).rejects.toMatchObject({
      extensions: expect.objectContaining({ code: 'RELEASE_MISMATCH' }),
    });
  });

  it('serves identical filtered facets through GraphQL, REST, and MCP', async () => {
    const repo = repoStub();
    const resolvers = makePnrrResolvers({
      repo,
      registry: createContributorRegistry(),
    }) as {
      Query: {
        pnrrProjectFacets: (
          root: unknown,
          args: {
            filter?: Record<string, unknown>;
            assertReleaseId?: string;
          }
        ) => Promise<PnrrProjectFacets>;
      };
    };
    const filter = { componentCode: { eq: 'C15' } };
    const graphqlFacets = await resolvers.Query.pnrrProjectFacets(null, {
      filter,
      assertReleaseId: RELEASE.releaseId,
    });

    const app = createFastify({ logger: false });
    apps.push(app);
    await app.register(makePnrrRestRoutes({ repo }), { prefix: '/api/v1/pnrr' });
    const restResponse = await app.inject({
      method: 'GET',
      url: `/api/v1/pnrr/projects/facets?componentCode=C15&assertReleaseId=${encodeURIComponent(RELEASE.releaseId)}`,
    });
    expect(restResponse.statusCode).toBe(200);
    const restFacets = restResponse.json().data;

    const facetTool = makePnrrMcpTools({
      repo,
      clientBaseUrl: 'https://transparenta.eu',
    }).find((tool) => tool.name === 'get_pnrr_project_facets');
    expect(facetTool).toBeDefined();
    const mcp = await facetTool!.handler({
      filter,
      assertReleaseId: RELEASE.releaseId,
    });

    expect(graphqlFacets).toEqual(FACETS);
    expect(restFacets).toEqual(FACETS);
    expect(mcp.item).toEqual(FACETS);
    const projects = new URL(mcp.link!);
    expect(projects.pathname).toBe('/pnrr');
    expect(projects.searchParams.get('view')).toBe('projects');
    expect(projects.searchParams.get('components')).toBe('["C15"]');
    // One call per surface: a call from GraphQL or MCP must not stand in for REST.
    expect(vi.mocked(repo.getProjectFacets).mock.calls).toEqual([[filter], [filter], [filter]]);
  });

  describe('REST project list and facets: the query reaches the read', () => {
    const QUERY = {
      componentCode: 'C15',
      beneficiaryCui: '4297649',
      countySiruta: '39',
      from: '2026-01-01',
      to: '2026-06-30',
      contractNumber: '2255DOT',
      measureCode: 'I9',
      status: 'FINALIZAT',
      assertReleaseId: RELEASE.releaseId,
    };
    const FILTER = {
      componentCode: { eq: 'C15' },
      beneficiaryCui: { eq: '4297649' },
      countySiruta: { eq: '39' },
      contractNumber: { eq: '2255DOT' },
      measureCode: { eq: 'I9' },
      status: { eq: 'FINALIZAT' },
      snapshotDate: { between: { from: '2026-01-01', to: '2026-06-30' } },
    };

    /** Answers one request and gives back the query as the route's schema decoded it. */
    const get = async (repo: PnrrRepository, path: string, query: Record<string, string>) => {
      const app = createFastify({ logger: false });
      apps.push(app);
      let decoded: unknown;
      app.addHook('preHandler', async (request) => {
        decoded = { ...(request.query as Record<string, unknown>) };
      });
      await app.register(makePnrrRestRoutes({ repo }), { prefix: '/api/v1/pnrr' });
      const response = await app.inject({ method: 'GET', url: `/api/v1/pnrr${path}`, query });
      return { response, decoded };
    };

    it('list: keeps every filter, the page size, the cursor and the release', async () => {
      const repo = repoStub();
      const { response, decoded } = await get(repo, '/projects', {
        ...QUERY,
        first: '3',
        after: 'next-page',
        unknown: 'dropped',
      });
      expect(response.statusCode).toBe(200);
      expect(decoded).toEqual({ ...QUERY, first: 3, after: 'next-page' });
      expect(vi.mocked(repo.listProjects).mock.calls).toEqual([
        [FILTER, { first: 3, after: 'next-page' }, RELEASE.releaseId],
      ]);
    });

    it('facets: keeps every filter and the release', async () => {
      const repo = repoStub();
      const { response, decoded } = await get(repo, '/projects/facets', QUERY);
      expect(response.statusCode).toBe(200);
      expect(decoded).toEqual({ ...QUERY, first: 20 });
      expect(vi.mocked(repo.getProjectFacets).mock.calls).toEqual([[FILTER]]);
    });

    it.each(['/projects/mipe-dashboard-record:abc', '/projects/mipe-dashboard-record:abc/history'])(
      '%s: refuses a scope, which one project does not have',
      async (path) => {
        const repo = repoStub();
        const plain = await get(repo, path, { assertReleaseId: RELEASE.releaseId });
        expect(plain.response.statusCode).toBe(200);
        for (const query of [{ from: '2030-01-01', to: '2030-12-31' }, { countySiruta: '39' }]) {
          const { response } = await get(repo, path, query);
          expect(response.statusCode).toBe(400);
          expect(response.json()).toMatchObject({ ok: false, error: 'InvalidInput' });
        }
      }
    );

    it.each(['/projects', '/projects/facets'])(
      '%s: refuses what it cannot apply instead of ignoring it',
      async (path) => {
        const repo = repoStub();
        const refused = async (query: Record<string, string>) => {
          const { response } = await get(repo, path, query);
          return [response.statusCode, response.json<{ error: string }>().error];
        };
        expect(await refused({ currency: 'EUR' })).toEqual([400, 'InvalidInput']);
        expect(await refused({ from: '2026-06-30', to: '2026-01-01' })).toEqual([
          400,
          'InvalidInput',
        ]);
        expect(await refused({ assertReleaseId: 'stale-release' })).toEqual([
          409,
          'RELEASE_MISMATCH',
        ]);
        expect(repo.listProjects).not.toHaveBeenCalled();
        expect(repo.getProjectFacets).not.toHaveBeenCalled();
      }
    );
  });

  it.each([
    ['/projects?first=101', 'querystring/first must be <= 100'],
    ['/projects?first=abc', 'querystring/first must be integer'],
    ['/projects/facets?from=abc', 'querystring/from must match format "date"'],
    ['/organizations?first=0', 'querystring/first must be >= 1'],
    ['/calls?first=101', 'querystring/first must be <= 100'],
    ['/overview?to=abc', 'querystring/to must match format "date"'],
  ])('REST %s: an invalid value is answered 400 with the reason', async (path, message) => {
    const app = createFastify({ logger: false });
    apps.push(app);
    await app.register(makePnrrRestRoutes({ repo: repoStub() }), { prefix: '/api/v1/pnrr' });
    const response = await app.inject({ method: 'GET', url: `/api/v1/pnrr${path}` });
    expect(response.statusCode).toBe(400);
    expect(response.json()).toEqual({ ok: false, error: 'InvalidInput', message });
  });

  it('links the geographic and anomaly tools to the current dashboard views', async () => {
    const repo = {
      ...repoStub(),
      listPlaces: async () => ok([]),
      getPlaceProfile: async () => ok(null),
      getVerification: async () => ok({}),
    } as unknown as PnrrRepository;
    const tools = makePnrrMcpTools({ repo, clientBaseUrl: 'https://transparenta.eu' });
    for (const [name, view, args] of [
      ['list_pnrr_counties', 'map', {}],
      ['get_pnrr_county', 'map', { countySiruta: '39' }],
      ['list_pnrr_verification_signals', 'anomalies', {}],
    ] as const) {
      expect((await tools.find((t) => t.name === name)!.handler(args)).link).toBe(
        `https://transparenta.eu/pnrr?view=${view}`
      );
    }
  });

  it('rejects an invalid scoped CUI instead of silently widening the query', async () => {
    const repo = repoStub();
    const resolvers = makePnrrResolvers({
      repo,
      registry: createContributorRegistry(),
    }) as {
      Query: {
        pnrrOverview: (
          root: unknown,
          args: { scope?: { beneficiaryCui?: string } }
        ) => Promise<unknown>;
      };
    };

    await expect(
      resolvers.Query.pnrrOverview(null, {
        scope: { beneficiaryCui: 'not-a-cui' },
      })
    ).rejects.toMatchObject({
      extensions: expect.objectContaining({ code: 'BAD_USER_INPUT' }),
    });
  });

  it('rejects unsupported analytical roles instead of echoing an unexecuted scope', async () => {
    const repo = repoStub();
    const resolvers = makePnrrResolvers({
      repo,
      registry: createContributorRegistry(),
    }) as {
      Query: {
        pnrrOverview: (
          root: unknown,
          args: { scope?: { grain?: string; currency?: string } }
        ) => Promise<unknown>;
        pnrrVerification: (
          root: unknown,
          args: { scope?: { componentCode?: string } }
        ) => Promise<unknown>;
      };
    };

    await expect(
      resolvers.Query.pnrrOverview(null, {
        scope: { grain: 'payment' },
      })
    ).rejects.toMatchObject({
      extensions: expect.objectContaining({ code: 'BAD_USER_INPUT', field: 'grain' }),
    });
    await expect(
      resolvers.Query.pnrrOverview(null, {
        scope: { currency: 'EUR' },
      })
    ).rejects.toMatchObject({
      extensions: expect.objectContaining({ code: 'BAD_USER_INPUT', field: 'currency' }),
    });
    await expect(
      resolvers.Query.pnrrVerification(null, {
        scope: { componentCode: 'C1' },
      })
    ).rejects.toMatchObject({
      extensions: expect.objectContaining({ code: 'BAD_USER_INPUT', field: 'scope' }),
    });

    const app = createFastify({ logger: false });
    apps.push(app);
    await app.register(makePnrrRestRoutes({ repo }), { prefix: '/api/v1/pnrr' });
    const response = await app.inject({
      method: 'GET',
      url: `/api/v1/pnrr/overview?currency=EUR&assertReleaseId=${encodeURIComponent(
        RELEASE.releaseId
      )}`,
    });
    expect(response.statusCode).toBe(400);
    expect(response.json()).toMatchObject({
      error: 'InvalidInput',
    });
  });
});

describe('PNRR history observations', () => {
  const opening: PnrrProject = {
    ...PROJECT,
    projectKeyVersion: 'project_key_v1',
    physicalProgressRatio: 0.175,
    financialProgressRatio: 0.1,
  };
  const latest: PnrrProject = {
    ...opening,
    snapshotDate: '2026-07-12',
    sourceObservationId: 'other',
    snapshotId: 'snapshot-2',
    physicalProgressRatio: 1,
    financialProgressRatio: 0.635,
  };
  const history = (items: PnrrProject[], rotate = false) => {
    let calls = 0;
    const repo: PnrrRepository = {
      ...repoStub(),
      getCurrentRelease: async () =>
        ok(rotate && calls++ > 0 ? { ...RELEASE, releaseId: 'later' } : RELEASE),
      getProjectHistory: async () => ok(items),
    };
    const tool = makePnrrMcpTools({ repo, clientBaseUrl: 'https://demo.invalid' }).find(
      (t) => t.name === 'get_pnrr_project_history'
    );
    if (tool === undefined) throw new Error('History tool missing');
    return (args: Record<string, unknown> = { view: 'progress' }) =>
      tool.handler({ key: opening.projectKey, ...args });
  };

  it('keeps observations as the default and computes only percentage point differences', async () => {
    const read = history([opening, latest]);
    expect(await read({})).toMatchObject({ ok: true, items: [opening, latest] });
    expect(await read({ view: 'records' })).toEqual(await read({}));
    const progress = await read();
    expect(progress).toMatchObject({
      ok: true,
      items: [
        {
          snapshotDate: opening.snapshotDate,
          physicalPercent: '17.5',
          financialPercent: '10',
          sourceUrl: opening.sourceUrl,
        },
        {
          snapshotDate: latest.snapshotDate,
          physicalPercent: '100',
          financialPercent: '63.5',
          sourceObservationId: 'other',
        },
      ],
      meta: {
        reason: null,
        physicalChangePoints: '82.5',
        financialChangePoints: '53.5',
        limitReached: false,
      },
    });
    expect(progress.items?.[0]).not.toHaveProperty('beneficiaryName');
    expect(progress.items?.[0]).not.toHaveProperty('contractTitle');
    expect(progress.summary).toContain('neither completion nor payment');
  });

  it('preserves one observed zero and its provenance without a delivery or payment inference', async () => {
    const row = {
      ...opening,
      contractNumber: 'CT-910',
      physicalProgressRatio: 0,
      financialProgressRatio: 0.8739,
      paidEur: null,
      paymentCount: null,
    };
    const out = await history([row])();
    expect(out).toMatchObject({
      items: [
        {
          snapshotDate: row.snapshotDate,
          retrievedAt: row.retrievedAt,
          sourceObservationId: row.sourceObservationId,
          sourceUrl: row.sourceUrl,
          contractNumber: 'CT-910',
          physicalPercent: '0',
          financialPercent: '87.39',
          paidEur: null,
          paymentCount: null,
        },
      ],
      meta: { reason: 'one_date', physicalChangePoints: null, financialChangePoints: null },
    });
    expect(out.summary).toContain('Only one observation date');
    expect(out.summary).toContain('cannot rule out delivery');
    const missing = await history([
      { ...row, contractNumber: null, physicalProgressRatio: null },
    ])();
    expect(missing.items?.[0]).toMatchObject({ contractNumber: null, physicalPercent: null });
    expect(missing.summary).not.toContain('0%');
  });
  it('keeps reported receipts, counts and missing amounts distinct from progress', async () => {
    const read = history([
      { ...opening, paidEur: null, receivedAmountRon: null, receivedEur: null, paymentCount: null },
      {
        ...latest,
        paidEur: '0',
        receivedAmountRon: '12000.00',
        receivedEur: null,
        paymentCount: 0,
      },
    ]);
    const result = await read();
    expect(result).toMatchObject({
      items: [
        { paidEur: null, receivedAmountRon: null, receivedEur: null, paymentCount: null },
        { paidEur: '0', receivedAmountRon: '12000.00', receivedEur: null, paymentCount: 0 },
      ],
      meta: { financialChangePoints: '53.5' },
    });
    expect(result.summary).toContain('separate from settlement');
    expect(result.summary).toContain('that figure is unknown');
  });

  it('does not clamp, coalesce missing observations or sum cumulative values', async () => {
    const read = history([
      { ...opening, physicalProgressRatio: 0, financialProgressRatio: 1.21 },
      { ...latest, physicalProgressRatio: null, financialProgressRatio: 0.915 },
    ]);
    expect(await read()).toMatchObject({
      items: [
        { physicalPercent: '0', financialPercent: '121' },
        { physicalPercent: null, financialPercent: '91.5' },
      ],
      meta: { physicalChangePoints: null, financialChangePoints: '-29.5' },
    });
  });

  it('does not claim a trend from dates alone and respects each measure independently', async () => {
    const absent = await history([
      { ...opening, physicalProgressRatio: null, financialProgressRatio: null },
      latest,
    ])();
    expect(absent.meta).toMatchObject({
      reason: null,
      physicalChangePoints: null,
      financialChangePoints: null,
    });
    expect(absent.summary).toContain('Both changes are unavailable');
    const financial = await history([{ ...opening, physicalProgressRatio: null }, latest])();
    expect(financial.meta).toMatchObject({
      physicalChangePoints: null,
      financialChangePoints: '53.5',
    });
    expect(financial.summary).toContain('Physical change is unavailable');
    const physical = await history([opening, { ...latest, financialProgressRatio: null }])();
    expect(physical.summary).toContain('Financial change is unavailable');
    const equal = await history([
      opening,
      {
        ...latest,
        physicalProgressRatio: opening.physicalProgressRatio,
        financialProgressRatio: opening.financialProgressRatio,
      },
    ])();
    expect(equal.meta).toMatchObject({ physicalChangePoints: '0', financialChangePoints: '0' });
    expect(equal.summary).toContain('percentage points');
  });
  it('does not select a winner for same-day observations, even at the sample limit', async () => {
    const read = history([
      ...Array.from({ length: 7 }, (_, i) => ({ ...opening, sourceObservationId: String(i) })),
      { ...latest, physicalProgressRatio: 0.67 },
      { ...latest, sourceObservationId: 'repeat', physicalProgressRatio: 0.71 },
    ]);
    const result = await read();
    expect(result).toMatchObject({
      meta: {
        shown: 6,
        endpointObservations: 9,
        reason: 'multiple_observations_on_boundary',
        physicalChangePoints: null,
        financialChangePoints: null,
      },
    });
    expect(result.summary).toContain('Retrieval order cannot resolve');
    expect(result.items?.slice(-2)).toMatchObject([
      { physicalPercent: '67' },
      { physicalPercent: '71' },
    ]);
  });

  it.each([
    { items: [], reason: 'no_observation' },
    { items: [opening], reason: 'one_date' },
    { items: [PROJECT, latest], reason: 'identity_unconfirmed' },
    { items: [opening, { ...latest, projectKey: 'other' }], reason: 'identity_unconfirmed' },
    { items: [opening, { ...latest, endpointName: 'other' }], reason: 'identity_unconfirmed' },
  ])('withholds changes for $reason', async ({ items, reason }) => {
    expect(await history(items)()).toMatchObject({
      meta: { reason, physicalChangePoints: null, financialChangePoints: null },
    });
  });

  it('reports the oldest-first bound without certifying a latest observation', async () => {
    const read = history([...Array.from({ length: 1999 }, () => opening), latest]);
    for (const args of [{}, { view: 'progress' }]) {
      const out = await read(args);
      expect(out).toMatchObject({ ok: true, meta: { limitReached: true } });
      expect(out.summary).toContain('latest observation is not established');
    }
    expect(await read()).toMatchObject({
      meta: { reason: 'history_limit', physicalChangePoints: null },
    });
  });

  it('retains the release check before and after the read', async () => {
    for (const out of [
      await history([opening, latest])({ view: 'progress', assertReleaseId: 'another' }),
      await history([opening, latest], true)(),
    ]) {
      expect(out).toMatchObject({ ok: false, errorCode: 'RELEASE_MISMATCH' });
      expect(out).not.toHaveProperty('items');
      expect(out).not.toHaveProperty('link');
    }
  });
});
