import {
  DummyDriver,
  Kysely,
  PostgresAdapter,
  PostgresIntrospector,
  PostgresQueryCompiler,
} from 'kysely';

import { buildRedesignApp } from '@/app/build-redesign-app.js';
import { loadRedesignConfig } from '@/infra/config/redesign-env.js';
import { createTestAuthProvider } from '@/modules/auth/index.js';

import type { UserDatabase } from '@/infra/database/user/types.js';
import type { FastifyInstance } from 'fastify';

/** Every flag on (Chronos dev's set plus the legacy procurement reads); dummy endpoints only. */
const DUMMY_DB = 'postgres://none:none@127.0.0.1:9/none';
const ENV: Record<string, string> = {
  PROD_DATABASE_URL: DUMMY_DB,
  PROCUREMENT_DATABASE_URL: DUMMY_DB,
  PROD_CLICKHOUSE_URL: 'http://127.0.0.1:9',
  PROD_CLICKHOUSE_DATABASE: 'none',
  PROD_CLICKHOUSE_USER: 'none',
  PROD_CLICKHOUSE_PASSWORD: 'none',
  COMPANIES_ANALYTICS_CLICKHOUSE_URL: 'http://127.0.0.1:9',
  COMPANIES_ANALYTICS_CLICKHOUSE_DATABASE: 'companies_analytics',
  COMPANIES_ANALYTICS_CLICKHOUSE_USER: 'none',
  COMPANIES_ANALYTICS_CLICKHOUSE_PASSWORD: 'none',
  PROD_MEILI_INDEXES: 'entities',
  NGO_REGISTRY_ENABLED: 'true',
  PUBLIC_ENTERPRISES_ENABLED: 'true',
  ANAF_SECONDARY_LINKS_ENABLED: 'true',
  ELECTIONS_ENABLED: 'true',
  EUROSTAT_ENABLED: 'true',
  JUDICIAL_CASES_BY_ACT_ENABLED: 'true',
  LEGAL_SOURCE: 'v2',
  LEGAL_SEARCH_OPENSEARCH_URL: 'http://127.0.0.1:9',
  LEGAL_SEARCH_OPENSEARCH_ACTS_INDEX: 'acts',
  LEGAL_SEARCH_OPENSEARCH_SECTIONS_INDEX: 'units',
  PROCUREMENT_TOTALS_V2: 'true',
  PROCUREMENT_SUPPLIER_DISCLOSURE_ENFORCED: 'true',
  PROCUREMENT_DA_V3_ENABLED: 'true',
  PROCUREMENT_LEGACY_DA_LIST_ENABLED: 'true',
  PROCUREMENT_LEGACY_ENABLED: 'true',
  PROCUREMENT_CA_RECORDS_ENABLED: 'true',
  PROCUREMENT_CA_ANALYSIS_ENABLED: 'true',
};

export const buildAllSourcesApp = async (
  enforced: boolean,
  beforeReady?: (app: FastifyInstance) => void,
  /** Settings that differ from `ENV`; undefined leaves one out. */
  settings: Readonly<Record<string, string | undefined>> = {}
): Promise<FastifyInstance> => {
  const config = loadRedesignConfig({ ...ENV, ...settings });
  const built = await buildRedesignApp({
    kernelConfig: { ...config.kernel, loadHiddenNames: () => Promise.resolve([]) },
    // Mirror both entrypoints, including the origin passed to source-owned MCP resources.
    ...(config.kernel.clientBaseUrl !== undefined && {
      clientBaseUrl: config.kernel.clientBaseUrl,
    }),
    logLevel: 'silent',
    corsAllowedOrigins: [],
    trustProxy: config.trustProxy,
    procurement: config.procurement,
    procurementWarmCache: false,
    ngoRegistryEnabled: true,
    ngoFinderEnabled: config.ngoFinderEnabled ?? false,
    publicEnterprisesEnabled: true,
    anafSecondaryLinksEnabled: config.anafSecondaryLinksEnabled ?? false,
    electionsEnabled: true,
    eurostatEnabled: config.eurostatEnabled ?? false,
    judicialCasesByActEnabled: config.judicialCasesByActEnabled ?? false,
    ...(config.legalSearch !== undefined && { legalSearch: config.legalSearch }),
    ...(config.legalSource !== undefined && { legalSource: config.legalSource }),
    ...(config.companiesAnalytics !== undefined && {
      companiesAnalytics: config.companiesAnalytics,
    }),
    authProvider: createTestAuthProvider().provider,
    pagingAuthEnforced: enforced,
    // The user features (saved maps, datasets, notifications, campaigns) compose their routes
    // too, over a driver that answers every query with no rows and connects nowhere.
    userData: {
      db: new Kysely<UserDatabase>({
        dialect: {
          createAdapter: () => new PostgresAdapter(),
          createDriver: () => new DummyDriver(),
          createIntrospector: (db) => new PostgresIntrospector(db),
          createQueryCompiler: () => new PostgresQueryCompiler(),
        },
      }),
      signingSecret: 'whsec_test',
      ...(settings['CLERK_SECRET_KEY'] !== undefined && {
        clerkSecretKey: settings['CLERK_SECRET_KEY'],
      }),
    },
  });
  beforeReady?.(built.app);
  await built.app.ready();
  return built.app;
};
