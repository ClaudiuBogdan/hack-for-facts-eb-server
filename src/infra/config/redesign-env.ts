/**
 * Redesign entrypoint config (foundation §10).
 *
 * Validates ONLY the kernel-owned env. The redesign server must NOT require the
 * legacy BUDGET/INS/USER envs, nor Clerk's when PAGING_AUTH_ENFORCED=false.
 * Throws on a missing required var so boot fails fast. Secrets are never logged.
 */

import { isIP } from 'node:net';

import { Type, type Static } from '@sinclair/typebox';
import { Value } from '@sinclair/typebox/value';

import { parseTrustProxy, type TrustProxySetting } from './trust-proxy.js';
import { isTrustedHttpsOrigin } from '../../common/utils/trusted-https-origin.js';

import type { EurostatQueueConfig } from '../database/eurostat-queue-client.js';
import type { QueueRedisHealthConfig } from '../queue/redis-health.js';

const RedesignEnvSchema = Type.Object({
  // Postgres is the only hard requirement of this loader — the server must boot and /health
  // must be able to report aux services down rather than crashing at boot.
  PROD_DATABASE_URL: Type.String({ minLength: 1 }),
  PROD_MEILI_HOST: Type.String({ default: '' }),
  PROD_MEILI_API_KEY: Type.String({ default: '' }),
  /** Search-only Meili key (preferred over the master key for read paths). */
  PROD_MEILI_SEARCH_API_KEY: Type.Optional(Type.String()),
  /** Comma-separated Meili index names the global search queries (default `entities`). */
  PROD_MEILI_INDEXES: Type.Optional(Type.String()),
  PROD_SEARCH_POLICY: Type.Union([Type.Literal('baseline'), Type.Literal('prefix-all')], {
    default: 'baseline',
  }),
  PROD_OPENSEARCH_URL: Type.String({ default: '' }),
  PROD_OPENSEARCH_USERNAME: Type.Optional(Type.String()),
  PROD_OPENSEARCH_PASSWORD: Type.Optional(Type.String()),
  /** Private CA PEM path for authenticated HTTPS OpenSearch. */
  PROD_OPENSEARCH_CA_FILE: Type.Optional(Type.String()),
  /** Certificate SAN used when the private endpoint hostname is not in the node certificate. */
  PROD_OPENSEARCH_TLS_SERVERNAME: Type.Optional(Type.String()),
  PORT: Type.Optional(Type.String()),
  HOST: Type.Optional(Type.String()),
  // Optional AI surface (ask/embeddings). Disabled when unset.
  PROD_SYNTHETIC_BASE_URL: Type.Optional(Type.String()),
  PROD_SYNTHETIC_API_KEY: Type.Optional(Type.String()),
  PROD_EMBEDDING_MODEL: Type.Optional(Type.String()),
  PROD_AI_MODEL: Type.Optional(Type.String()),
  PROD_CLIENT_BASE_URL: Type.Optional(Type.String()),
  /** Extra browser origins allowed cross-origin in prod (comma-separated). */
  PROD_ALLOWED_ORIGINS: Type.Optional(Type.String()),
  PROD_DB_POOL_MAX: Type.Optional(Type.String()),
  PROD_DB_SSL: Type.Optional(Type.String()),
  NGO_REGISTRY_ENABLED: Type.Optional(Type.String()),
  NGO_FINDER_ENABLED: Type.Optional(Type.String()),
  PUBLIC_ENTERPRISES_ENABLED: Type.Optional(Type.String()),
  ANAF_SECONDARY_LINKS_ENABLED: Type.Optional(Type.String()),
  ELECTIONS_ENABLED: Type.Optional(Type.String()),
  /** 'true' serves the Eurostat module; standalone server only. Off by default. */
  EUROSTAT_ENABLED: Type.Optional(Type.String()),
  /** The restricted login that queues datasets in the raw database. Unset: NOTIFY on the serving DB. */
  EUROSTAT_QUEUE_DATABASE_URL: Type.Optional(Type.String({ minLength: 1 })),
  /** Private CA PEM path. Unset: the public CAs. */
  EUROSTAT_QUEUE_DB_CA_FILE: Type.Optional(Type.String({ minLength: 1 })),
  /** The DNS name in the certificate; needed for TLS when the URL has an IP address. */
  EUROSTAT_QUEUE_DB_TLS_SERVERNAME: Type.Optional(Type.String({ minLength: 1 })),
  /** 'true' offers the case list by legal act (GraphQL, REST, MCP). Off by default. */
  JUDICIAL_CASES_BY_ACT_ENABLED: Type.Optional(Type.String()),
  /** Paging access (owner, 1 Dec 2026): later pages of index lists are gated unless 'false'. */
  PAGING_AUTH_ENFORCED: Type.Optional(Type.String()),
  TRANSPARENTA_MCP_OAUTH_RESOURCE: Type.Optional(Type.String({ minLength: 1 })),
  OPENAI_APPS_CHALLENGE: Type.Optional(Type.String({ pattern: '^[A-Za-z0-9_-]+$' })),
  LOG_LEVEL: Type.Optional(Type.String()),
  USER_DATA_DATABASE_URL: Type.Optional(Type.String({ minLength: 1 })),
  USER_DATA_DB_CA_FILE: Type.Optional(Type.String({ minLength: 1 })),
  USER_DATA_DB_TLS_SERVERNAME: Type.Optional(Type.String({ minLength: 1 })),
  CLERK_WEBHOOK_SIGNING_SECRET: Type.Optional(Type.String({ minLength: 1 })),
  CLERK_SECRET_KEY: Type.Optional(Type.String({ minLength: 1 })),
  CLERK_JWT_KEY: Type.Optional(Type.String({ minLength: 1 })),
  CLERK_ISSUER: Type.Optional(Type.String({ minLength: 1 })),
  CLERK_PUBLISHABLE_KEY: Type.Optional(Type.String({ minLength: 1 })),
  CLERK_AUTHORIZED_PARTIES: Type.Optional(Type.String({ minLength: 1 })),
  CLERK_DEV_PREVIEW_HOSTS: Type.Optional(Type.String({ minLength: 1 })),
  UNSUBSCRIBE_HMAC_SECRET: Type.Optional(Type.String({ minLength: 32 })),
  BULLMQ_REDIS_URL: Type.Optional(Type.String({ minLength: 1 })),
  BULLMQ_REDIS_USERNAME: Type.Optional(Type.String({ minLength: 1 })),
  BULLMQ_REDIS_PASSWORD: Type.Optional(Type.String({ minLength: 1 })),
  BULLMQ_REDIS_CA_FILE: Type.Optional(Type.String({ minLength: 1 })),
  // ── behind-proxy client identity (review X/F15) ─────────────────────────
  // Decides `request.ip`; trusting X-Forwarded-For is only correct behind a
  // gateway that sets it. The limits per caller count by `callerAddress`, not by
  // `request.ip`. Same contract as the legacy server (`trust-proxy.ts`):
  // true/false, hop count, or a proxy list; default on.
  TRUST_PROXY: Type.Optional(Type.String()),
  // ── procurement analytics + record-list search (review X/F13) ──────────
  PROD_CLICKHOUSE_URL: Type.Optional(Type.String()),
  PROD_CLICKHOUSE_DATABASE: Type.Optional(Type.String({ minLength: 1 })),
  PROD_CLICKHOUSE_USER: Type.Optional(Type.String({ minLength: 1 })),
  PROD_CLICKHOUSE_PASSWORD: Type.Optional(Type.String()),
  PROCUREMENT_DA_LIST_MAX_WINDOW_DAYS: Type.Optional(Type.String()),
  PROCUREMENT_DA_V3_ENABLED: Type.Optional(Type.String()),
  PROCUREMENT_CA_RECORDS_ENABLED: Type.Optional(Type.String()),
  PROCUREMENT_TOTALS_V2: Type.Optional(Type.String()),
  PROCUREMENT_CA_ANALYSIS_ENABLED: Type.Optional(Type.String()),
  PROCUREMENT_DATABASE_URL: Type.Optional(Type.String()),
  PROCUREMENT_LEGACY_ENABLED: Type.Optional(Type.String()),
  PROCUREMENT_LEGACY_DA_LIST_ENABLED: Type.Optional(Type.String()),
  PROCUREMENT_SUPPLIER_DISCLOSURE_ENFORCED: Type.Optional(Type.String()),
  PROCUREMENT_SEARCH_OPENSEARCH_URL: Type.Optional(Type.String()),
  PROCUREMENT_SEARCH_OPENSEARCH_INDEXES: Type.Optional(Type.String()),
  PROCUREMENT_SEARCH_OPENSEARCH_CA_FILE: Type.Optional(Type.String()),
  PROCUREMENT_SEARCH_OPENSEARCH_USERNAME: Type.Optional(Type.String()),
  PROCUREMENT_SEARCH_OPENSEARCH_PASSWORD: Type.Optional(Type.String()),
  PROCUREMENT_SEARCH_OPENSEARCH_TLS_SERVERNAME: Type.Optional(Type.String()),
  // ── companies analytics (own reader; never procurement's connection) ────
  COMPANIES_ANALYTICS_CLICKHOUSE_MAX_CONCURRENT: Type.Optional(Type.String({ pattern: '^[1-3]$' })),
  COMPANIES_ANALYTICS_CLICKHOUSE_URL: Type.Optional(Type.String()),
  COMPANIES_ANALYTICS_CLICKHOUSE_DATABASE: Type.Optional(Type.String()),
  COMPANIES_ANALYTICS_CLICKHOUSE_USER: Type.Optional(Type.String()),
  COMPANIES_ANALYTICS_CLICKHOUSE_PASSWORD: Type.Optional(Type.String()),
  // Parliament speech search
  PARLIAMENT_SEARCH_OPENSEARCH_INDEX: Type.Optional(Type.String()),
  PARLIAMENT_SEARCH_OPENSEARCH_URL: Type.Optional(Type.String()),
  PARLIAMENT_SEARCH_OPENSEARCH_CA_FILE: Type.Optional(Type.String()),
  PARLIAMENT_SEARCH_OPENSEARCH_USERNAME: Type.Optional(Type.String()),
  PARLIAMENT_SEARCH_OPENSEARCH_PASSWORD: Type.Optional(Type.String()),
  PARLIAMENT_SEARCH_OPENSEARCH_TLS_SERVERNAME: Type.Optional(Type.String()),
  PARLIAMENT_SEARCH_STALE_HOURS: Type.Optional(Type.String()),
  // ── legal search engine (review X/F13) ──────────────────────────────────
  LEGAL_SEARCH_OPENSEARCH_URL: Type.Optional(Type.String()),
  LEGAL_SEARCH_OPENSEARCH_ACTS_INDEX: Type.Optional(Type.String()),
  LEGAL_SEARCH_OPENSEARCH_SECTIONS_INDEX: Type.Optional(Type.String()),
  LEGAL_SEARCH_OPENSEARCH_CA_FILE: Type.Optional(Type.String()),
  LEGAL_SEARCH_OPENSEARCH_USERNAME: Type.Optional(Type.String()),
  LEGAL_SEARCH_OPENSEARCH_PASSWORD: Type.Optional(Type.String()),
  LEGAL_SEARCH_OPENSEARCH_TLS_SERVERNAME: Type.Optional(Type.String()),
  // ── legal source: 'legacy' (legal.*) or 'v2' (legal_v2 + bridge) ────────
  LEGAL_SOURCE: Type.Optional(Type.Union([Type.Literal('legacy'), Type.Literal('v2')])),
});

export type RedesignEnv = Static<typeof RedesignEnvSchema>;

/** An OpenSearch connection for a module's own search index(es); CA is a file path, read by the composer. */
export interface ModuleSearchConnection {
  readonly url: string;
  readonly username?: string;
  readonly password?: string;
  readonly caFile?: string;
  readonly tlsServername?: string;
}

export interface ParliamentSearchComposition extends ModuleSearchConnection {
  readonly index: string;
  readonly staleHours?: number;
}

/** Procurement composition settings (validated here, threaded through the app deps). */
export interface ProcurementComposition {
  readonly daListMaxWindowDays?: number;
  /** Direct acquisitions release 1 (`procurement_v3`) reader; off unless PROCUREMENT_DA_V3_ENABLED=true. */
  readonly daV3Enabled?: boolean;
  /**
   * Contract-award records (`procurement_v3.ca_*_public`, PROC-KB0Z); off unless
   * PROCUREMENT_CA_RECORDS_ENABLED=true, which needs site-wide D6 on as DA v3 does.
   */
  readonly caRecordsEnabled?: boolean;
  /** Totals v2 (`procurementTotals`) over the money-fact builds; off unless PROCUREMENT_TOTALS_V2=true. */
  readonly totalsV2Enabled?: boolean;
  /**
   * The analysis API's contract grain from the money build (PROC-KB0Z); off unless
   * PROCUREMENT_CA_ANALYSIS_ENABLED=true, which needs site-wide D6 on and ClickHouse.
   */
  readonly caAnalysisEnabled?: boolean;
  /**
   * The legacy procurement reads (records, legacy analysis, entity-360 presence);
   * off unless PROCUREMENT_LEGACY_ENABLED=true. Off, they answer ServiceUnavailable
   * without a query (SEC-GRANTS-PROC-2211: the public-only grant covers none of them).
   */
  readonly legacyEnabled?: boolean;
  /**
   * The legacy direct-acquisition list (GraphQL `procurementDirectAcquisitions`, MCP
   * `search_procurement_direct_acquisitions`); off unless PROCUREMENT_LEGACY_DA_LIST_ENABLED=true.
   * Off, the list answers ServiceUnavailable without a query and the MCP tool is not listed.
   */
  readonly legacyDaListEnabled?: boolean;
  /**
   * Site-wide D6 and the DA free-text gate, on every DA surface, legacy included
   * (PROCUREMENT_SUPPLIER_DISCLOSURE_ENFORCED=true). Independent of `daV3Enabled`
   * (root, 2026-11-18): it goes on once supplier_privacy is loaded and stays on
   * through any v3 rollback, so a rollback never re-exposes a name.
   */
  readonly supplierDisclosureEnforced?: boolean;
  readonly clickhouse?: {
    readonly url: string;
    readonly database: string;
    readonly user?: string;
    readonly password?: string;
  };
  /** Present only when the per-grain index map names at least one grain. */
  readonly search?: ModuleSearchConnection & { readonly indexes: Readonly<Record<string, string>> };
}

/** The only ClickHouse database the companies analytics reader may name. */
export const COMPANIES_ANALYTICS_DATABASE = 'companies_analytics';

/**
 * Companies analytics composition: the dedicated `companies_reader` connection.
 * Present only when the whole tuple is configured; absent means the analytics
 * surface answers a controlled "not configured" error.
 */
export interface CompaniesAnalyticsComposition {
  readonly clickhouse: {
    readonly url: string;
    readonly database: typeof COMPANIES_ANALYTICS_DATABASE;
    readonly maxConcurrent?: number;
    readonly user: string;
    readonly password: string;
  };
}

/** Legal search composition: present only when an acts or sections alias is named. */
export interface LegalSearchComposition extends ModuleSearchConnection {
  readonly actsIndex?: string;
  readonly sectionsIndex?: string;
}

export interface RedesignConfig {
  readonly port: number;
  readonly host: string;
  readonly logLevel: string;
  /** Fastify `trustProxy` (boolean, hop count, or proxy list); default true behind the gateway. */
  readonly trustProxy: TrustProxySetting;
  readonly procurement: ProcurementComposition;
  readonly ngoRegistryEnabled?: boolean;
  /** The NGO finder; standalone server only. */
  readonly ngoFinderEnabled?: boolean;
  readonly publicEnterprisesEnabled?: boolean;
  readonly anafSecondaryLinksEnabled?: boolean;
  readonly electionsEnabled?: boolean;
  /** The Eurostat module; standalone server only. */
  readonly eurostatEnabled?: boolean;
  /** Standalone server only, and used only with `eurostatEnabled`. */
  readonly eurostatQueue?: EurostatQueueConfig;
  readonly judicialCasesByActEnabled?: boolean;
  /** Anonymous callers read only the first page of gated lists; on unless PAGING_AUTH_ENFORCED=false. */
  readonly pagingAuthEnforced: boolean;
  readonly mcpOAuthResource?: string;
  readonly openaiAppsChallenge?: string;
  readonly legalSearch?: LegalSearchComposition;
  readonly parliamentSearch?: ParliamentSearchComposition;
  /** LEGAL_SOURCE: which schema serves acts, versions and text (default 'v2'). */
  readonly legalSource?: 'legacy' | 'v2';
  /** Standalone (Chronos) server only; the embedded loader never reads these keys. */
  readonly companiesAnalytics?: CompaniesAnalyticsComposition;
  /** Extra browser origins allowed cross-origin in prod (from PROD_ALLOWED_ORIGINS). */
  readonly corsAllowedOrigins: readonly string[];
  readonly queueRedis?: QueueRedisHealthConfig;
  readonly auth?: {
    readonly jwtKey: string;
    readonly issuer: string;
    readonly authorizedParties: readonly string[];
    readonly devPreviewHosts?: readonly string[];
    readonly publishableKey?: string;
  };
  readonly userData?: {
    readonly url: string;
    readonly caFile: string;
    readonly tlsServername?: string;
    readonly webhookSigningSecret: string;
    readonly clerkSecretKey?: string;
    readonly unsubscribeHmacSecret?: string;
  };
  readonly kernel: {
    readonly prodDatabaseUrl: string;
    /** PROCUREMENT_DATABASE_URL: procurement's own login (PRJ-54YB); unset shares the kernel pool. */
    readonly procurementDatabaseUrl?: string;
    readonly meiliHost: string;
    readonly meiliApiKey: string;
    /** Search-only Meili key; the kernel falls back to `meiliApiKey` when unset. */
    readonly meiliSearchApiKey?: string;
    /** Meili indexes the global search queries (from PROD_MEILI_INDEXES). */
    readonly meiliIndexes?: readonly string[];
    readonly searchPolicy: 'baseline' | 'prefix-all';
    readonly opensearchUrl: string;
    readonly opensearchUsername?: string;
    readonly opensearchPassword?: string;
    readonly opensearchCaFile?: string;
    readonly opensearchTlsServername?: string;
    readonly poolMax?: number;
    readonly dbSsl?: boolean;
    readonly syntheticBaseUrl?: string;
    readonly syntheticApiKey?: string;
    readonly embeddingModel?: string;
    readonly chatModel?: string;
    readonly clientBaseUrl?: string;
  };
}

const parseIntOr = (raw: string | undefined, fallback: number): number => {
  if (raw === undefined) return fallback;
  const n = Number.parseInt(raw, 10);
  return Number.isFinite(n) ? n : fallback;
};

/**
 * Keys that only the standalone server (`redesign-api.ts`) consumes: its own
 * Clerk auth, its user-data DB, listener and proxy settings, and the
 * Chronos-only companies analytics reader. The embedded
 * loader below never validates them, so e.g. an empty `CLERK_SECRET_KEY` that
 * the platform's `env.ts` accepts cannot fail the platform boot.
 */
const STANDALONE_ONLY_KEYS = [
  'EUROSTAT_ENABLED',
  'EUROSTAT_QUEUE_DATABASE_URL',
  'EUROSTAT_QUEUE_DB_CA_FILE',
  'EUROSTAT_QUEUE_DB_TLS_SERVERNAME',
  'PORT',
  'HOST',
  'LOG_LEVEL',
  'TRUST_PROXY',
  'PROD_ALLOWED_ORIGINS',
  'TRANSPARENTA_MCP_OAUTH_RESOURCE',
  'OPENAI_APPS_CHALLENGE',
  'USER_DATA_DATABASE_URL',
  'USER_DATA_DB_CA_FILE',
  'USER_DATA_DB_TLS_SERVERNAME',
  'CLERK_WEBHOOK_SIGNING_SECRET',
  'CLERK_SECRET_KEY',
  'CLERK_JWT_KEY',
  'CLERK_ISSUER',
  'CLERK_PUBLISHABLE_KEY',
  'CLERK_AUTHORIZED_PARTIES',
  'CLERK_DEV_PREVIEW_HOSTS',
  'UNSUBSCRIBE_HMAC_SECRET',
  'BULLMQ_REDIS_URL',
  'BULLMQ_REDIS_USERNAME',
  'BULLMQ_REDIS_PASSWORD',
  'BULLMQ_REDIS_CA_FILE',
  'COMPANIES_ANALYTICS_CLICKHOUSE_MAX_CONCURRENT',
  'COMPANIES_ANALYTICS_CLICKHOUSE_URL',
  'COMPANIES_ANALYTICS_CLICKHOUSE_DATABASE',
  'COMPANIES_ANALYTICS_CLICKHOUSE_USER',
  'COMPANIES_ANALYTICS_CLICKHOUSE_PASSWORD',
] as const;
export const EmbeddedKernelEnvSchema = Type.Omit(RedesignEnvSchema, [...STANDALONE_ONLY_KEYS]);
type EmbeddedKernelEnv = Static<typeof EmbeddedKernelEnvSchema>;

const parseEnvAgainst = <T extends typeof RedesignEnvSchema | typeof EmbeddedKernelEnvSchema>(
  schema: T,
  env: NodeJS.ProcessEnv
): Static<T> => {
  // Only the schema's own keys are considered, so a foreign key with a shape the
  // schema would reject (an empty standalone-only value, say) is invisible here.
  const own = Object.fromEntries(
    Object.keys(schema.properties).map((key) => [key, env[key]] as const)
  );
  const converted = Value.Convert(schema, own);
  const defaulted = Value.Default(schema, converted);
  const cleaned = Value.Clean(schema, defaulted);
  if (!Value.Check(schema, cleaned)) {
    const errors = [...Value.Errors(schema, cleaned)].map((e) => `${e.path}: ${e.message}`);
    throw new Error(`Invalid redesign env:\n${errors.join('\n')}`);
  }
  return cleaned;
};

const parseRedesignEnv = (env: NodeJS.ProcessEnv): RedesignEnv =>
  parseEnvAgainst(RedesignEnvSchema, env);

function composeQueueRedis(env: RedesignEnv): QueueRedisHealthConfig | undefined {
  const {
    BULLMQ_REDIS_URL: url,
    BULLMQ_REDIS_USERNAME: username,
    BULLMQ_REDIS_PASSWORD: password,
    BULLMQ_REDIS_CA_FILE: caFile,
  } = env;
  if (
    url === undefined &&
    username === undefined &&
    password === undefined &&
    caFile === undefined
  ) {
    return undefined;
  }
  if (url === undefined || password === undefined || caFile === undefined) {
    throw new Error('BullMQ Redis requires a TLS URL, password and CA file');
  }
  let endpoint: URL;
  try {
    endpoint = new URL(url);
  } catch {
    throw new Error('Invalid BullMQ Redis TLS URL');
  }
  if (
    endpoint.protocol !== 'rediss:' ||
    endpoint.hostname === '' ||
    endpoint.username !== '' ||
    endpoint.password !== '' ||
    endpoint.search !== '' ||
    endpoint.hash !== '' ||
    !['', '/', '/0'].includes(endpoint.pathname)
  ) {
    throw new Error('BullMQ Redis requires a rediss URL targeting database 0 without overrides');
  }
  return { url, password, caFile, ...(username === undefined ? {} : { username }) };
}

const splitCsv = (raw: string | undefined): readonly string[] =>
  raw === undefined
    ? []
    : raw
        .split(',')
        .map((s) => s.trim())
        .filter((s) => s !== '');

/**
 * A parseable postgres URL with a host, in the authority or, as pg also reads it, in a `host` query
 * parameter (a TCP host or a Unix socket directory). A bad port or form fails `new URL`.
 */
const isPostgresUrl = (value: string): boolean => {
  try {
    const url = new URL(value);
    const host = url.hostname !== '' || (url.searchParams.get('host') ?? '') !== '';
    return (url.protocol === 'postgres:' || url.protocol === 'postgresql:') && host;
  } catch {
    return false;
  }
};

const nonEmpty = (value: string | undefined): string | undefined =>
  value === undefined || value === '' ? undefined : value;

/**
 * The part of the redesign env the legacy composer (`api.ts`) embeds: the kernel
 * data sources plus the module compositions. Deliberately EXCLUDES the standalone
 * server's own Clerk auth / user-data settings — the legacy process keeps its own
 * auth provider and user DB (`env.ts`), so an incomplete standalone Clerk or
 * user-data block must not stop the platform API from booting.
 */
export type EmbeddedKernelConfig = Pick<
  RedesignConfig,
  | 'kernel'
  | 'procurement'
  | 'legalSearch'
  | 'parliamentSearch'
  | 'legalSource'
  | 'ngoRegistryEnabled'
  | 'publicEnterprisesEnabled'
  | 'anafSecondaryLinksEnabled'
  | 'electionsEnabled'
  | 'judicialCasesByActEnabled'
>;

const composeEmbeddedKernel = (e: EmbeddedKernelEnv): EmbeddedKernelConfig => {
  const meiliIndexes = splitCsv(e.PROD_MEILI_INDEXES);
  // Module search connections: a dedicated *_URL overrides the kernel-wide
  // PROD_OPENSEARCH_* connection; the path turns on only when its index map /
  // aliases are named explicitly. TLS: *_CA_FILE pins the private CA and
  // *_TLS_SERVERNAME must be a cert SAN.
  const searchConnection = (dedicated: {
    readonly url?: string;
    readonly caFile?: string;
    readonly username?: string;
    readonly password?: string;
    readonly tlsServername?: string;
  }): ModuleSearchConnection | undefined => {
    const url = nonEmpty(dedicated.url ?? e.PROD_OPENSEARCH_URL);
    if (url === undefined) return undefined;
    const caFile = nonEmpty(dedicated.caFile ?? e.PROD_OPENSEARCH_CA_FILE);
    const username = dedicated.username ?? e.PROD_OPENSEARCH_USERNAME;
    const password = dedicated.password ?? e.PROD_OPENSEARCH_PASSWORD;
    const tlsServername = dedicated.tlsServername ?? e.PROD_OPENSEARCH_TLS_SERVERNAME;
    return {
      url,
      ...(username !== undefined && { username }),
      ...(password !== undefined && { password }),
      ...(caFile !== undefined && { caFile }),
      ...(tlsServername !== undefined && { tlsServername }),
    };
  };
  const procurementIndexes = Object.fromEntries(
    splitCsv(e.PROCUREMENT_SEARCH_OPENSEARCH_INDEXES)
      .map((pair) => pair.split(':').map((s) => s.trim()))
      .filter((kv): kv is [string, string] => kv.length === 2 && kv[0] !== '' && kv[1] !== '')
  );
  const procurementSearch = searchConnection({
    ...(e.PROCUREMENT_SEARCH_OPENSEARCH_URL !== undefined && {
      url: e.PROCUREMENT_SEARCH_OPENSEARCH_URL,
    }),
    ...(e.PROCUREMENT_SEARCH_OPENSEARCH_CA_FILE !== undefined && {
      caFile: e.PROCUREMENT_SEARCH_OPENSEARCH_CA_FILE,
    }),
    ...(e.PROCUREMENT_SEARCH_OPENSEARCH_USERNAME !== undefined && {
      username: e.PROCUREMENT_SEARCH_OPENSEARCH_USERNAME,
    }),
    ...(e.PROCUREMENT_SEARCH_OPENSEARCH_PASSWORD !== undefined && {
      password: e.PROCUREMENT_SEARCH_OPENSEARCH_PASSWORD,
    }),
    ...(e.PROCUREMENT_SEARCH_OPENSEARCH_TLS_SERVERNAME !== undefined && {
      tlsServername: e.PROCUREMENT_SEARCH_OPENSEARCH_TLS_SERVERNAME,
    }),
  });
  const daWindow = parseIntOr(e.PROCUREMENT_DA_LIST_MAX_WINDOW_DAYS, 0);
  const clickhouseUrl = nonEmpty(e.PROD_CLICKHOUSE_URL);
  // Rollout order (root, 18 Nov): D6 on before v3. v3 without D6 would echo and
  // serve legacy surfaces unguarded beside a guarded v3, so it is refused at boot.
  if (
    e.PROCUREMENT_DA_V3_ENABLED === 'true' &&
    e.PROCUREMENT_SUPPLIER_DISCLOSURE_ENFORCED !== 'true'
  ) {
    throw new Error(
      'Invalid redesign env: PROCUREMENT_DA_V3_ENABLED=true requires PROCUREMENT_SUPPLIER_DISCLOSURE_ENFORCED=true (site-wide D6 goes on first)'
    );
  }
  const caRecords = e.PROCUREMENT_CA_RECORDS_ENABLED;
  if (caRecords !== undefined && caRecords !== 'true' && caRecords !== 'false') {
    throw new Error(
      "Invalid redesign env: PROCUREMENT_CA_RECORDS_ENABLED must be 'true' or 'false' when set"
    );
  }
  // Winner codes are shown only under site-wide D6, as on the DA v3 path.
  if (caRecords === 'true' && e.PROCUREMENT_SUPPLIER_DISCLOSURE_ENFORCED !== 'true') {
    throw new Error(
      'Invalid redesign env: PROCUREMENT_CA_RECORDS_ENABLED=true requires PROCUREMENT_SUPPLIER_DISCLOSURE_ENFORCED=true'
    );
  }
  // A privacy switch: anything but the two exact values is a boot error, never a guess.
  const procurementDatabaseUrl = nonEmpty(e.PROCUREMENT_DATABASE_URL);
  // Never echo the value: it carries a credential.
  if (procurementDatabaseUrl !== undefined && !isPostgresUrl(procurementDatabaseUrl)) {
    throw new Error(
      'Invalid redesign env: PROCUREMENT_DATABASE_URL must be a postgres:// or postgresql:// URL with a host when set'
    );
  }
  const legacy = e.PROCUREMENT_LEGACY_ENABLED;
  if (legacy !== undefined && legacy !== 'true' && legacy !== 'false') {
    throw new Error(
      "Invalid redesign env: PROCUREMENT_LEGACY_ENABLED must be 'true' or 'false' when set"
    );
  }
  const legacyDaList = e.PROCUREMENT_LEGACY_DA_LIST_ENABLED;
  if (legacyDaList !== undefined && legacyDaList !== 'true' && legacyDaList !== 'false') {
    throw new Error(
      "Invalid redesign env: PROCUREMENT_LEGACY_DA_LIST_ENABLED must be 'true' or 'false' when set"
    );
  }
  const caAnalysis = e.PROCUREMENT_CA_ANALYSIS_ENABLED;
  if (caAnalysis !== undefined && caAnalysis !== 'true' && caAnalysis !== 'false') {
    throw new Error(
      "Invalid redesign env: PROCUREMENT_CA_ANALYSIS_ENABLED must be 'true' or 'false' when set"
    );
  }
  if (caAnalysis === 'true' && e.PROCUREMENT_SUPPLIER_DISCLOSURE_ENFORCED !== 'true') {
    throw new Error(
      'Invalid redesign env: PROCUREMENT_CA_ANALYSIS_ENABLED=true requires PROCUREMENT_SUPPLIER_DISCLOSURE_ENFORCED=true'
    );
  }
  const procurement: ProcurementComposition = {
    ...(daWindow > 0 && { daListMaxWindowDays: daWindow }),
    ...(legacy !== 'true' && { legacyEnabled: false }),
    ...(legacyDaList !== 'true' && { legacyDaListEnabled: false }),
    ...(e.PROCUREMENT_DA_V3_ENABLED === 'true' && { daV3Enabled: true }),
    ...(caRecords === 'true' && { caRecordsEnabled: true }),
    ...(e.PROCUREMENT_TOTALS_V2 === 'true' && { totalsV2Enabled: true }),
    ...(caAnalysis === 'true' && { caAnalysisEnabled: true }),
    ...(e.PROCUREMENT_SUPPLIER_DISCLOSURE_ENFORCED === 'true' && {
      supplierDisclosureEnforced: true,
    }),
    ...(clickhouseUrl !== undefined && {
      clickhouse: {
        url: clickhouseUrl,
        database: e.PROD_CLICKHOUSE_DATABASE ?? 'proto',
        ...(e.PROD_CLICKHOUSE_USER !== undefined && { user: e.PROD_CLICKHOUSE_USER }),
        ...(e.PROD_CLICKHOUSE_PASSWORD !== undefined && { password: e.PROD_CLICKHOUSE_PASSWORD }),
      },
    }),
    ...(procurementSearch !== undefined &&
      Object.keys(procurementIndexes).length > 0 && {
        search: { ...procurementSearch, indexes: procurementIndexes },
      }),
  };
  const index = nonEmpty(e.PARLIAMENT_SEARCH_OPENSEARCH_INDEX);
  if (index !== undefined && !/^parliament-speeches-[0-9]{8}(?:-[0-9]+)?$/u.test(index)) {
    throw new Error('Invalid PARLIAMENT_SEARCH_OPENSEARCH_INDEX');
  }
  const age = nonEmpty(e.PARLIAMENT_SEARCH_STALE_HOURS);
  if (age !== undefined && (!/^[1-9][0-9]*$/u.test(age) || !Number.isSafeInteger(Number(age)))) {
    throw new Error('PARLIAMENT_SEARCH_STALE_HOURS must be a positive integer');
  }
  const parliamentConnection = searchConnection({
    ...(e.PARLIAMENT_SEARCH_OPENSEARCH_URL !== undefined && {
      url: e.PARLIAMENT_SEARCH_OPENSEARCH_URL,
    }),
    ...(e.PARLIAMENT_SEARCH_OPENSEARCH_CA_FILE !== undefined && {
      caFile: e.PARLIAMENT_SEARCH_OPENSEARCH_CA_FILE,
    }),
    ...(e.PARLIAMENT_SEARCH_OPENSEARCH_USERNAME !== undefined && {
      username: e.PARLIAMENT_SEARCH_OPENSEARCH_USERNAME,
    }),
    ...(e.PARLIAMENT_SEARCH_OPENSEARCH_PASSWORD !== undefined && {
      password: e.PARLIAMENT_SEARCH_OPENSEARCH_PASSWORD,
    }),
    ...(e.PARLIAMENT_SEARCH_OPENSEARCH_TLS_SERVERNAME !== undefined && {
      tlsServername: e.PARLIAMENT_SEARCH_OPENSEARCH_TLS_SERVERNAME,
    }),
  });
  const parliamentSearch =
    index !== undefined && parliamentConnection !== undefined
      ? { ...parliamentConnection, index, ...(age !== undefined && { staleHours: Number(age) }) }
      : undefined;
  const legalActsIndex = nonEmpty(e.LEGAL_SEARCH_OPENSEARCH_ACTS_INDEX);
  const legalSectionsIndex = nonEmpty(e.LEGAL_SEARCH_OPENSEARCH_SECTIONS_INDEX);
  const legalConnection = searchConnection({
    ...(e.LEGAL_SEARCH_OPENSEARCH_URL !== undefined && { url: e.LEGAL_SEARCH_OPENSEARCH_URL }),
    ...(e.LEGAL_SEARCH_OPENSEARCH_CA_FILE !== undefined && {
      caFile: e.LEGAL_SEARCH_OPENSEARCH_CA_FILE,
    }),
    ...(e.LEGAL_SEARCH_OPENSEARCH_USERNAME !== undefined && {
      username: e.LEGAL_SEARCH_OPENSEARCH_USERNAME,
    }),
    ...(e.LEGAL_SEARCH_OPENSEARCH_PASSWORD !== undefined && {
      password: e.LEGAL_SEARCH_OPENSEARCH_PASSWORD,
    }),
    ...(e.LEGAL_SEARCH_OPENSEARCH_TLS_SERVERNAME !== undefined && {
      tlsServername: e.LEGAL_SEARCH_OPENSEARCH_TLS_SERVERNAME,
    }),
  });
  const legalSearch: LegalSearchComposition | undefined =
    legalConnection !== undefined &&
    (legalActsIndex !== undefined || legalSectionsIndex !== undefined)
      ? {
          ...legalConnection,
          ...(legalActsIndex !== undefined && { actsIndex: legalActsIndex }),
          ...(legalSectionsIndex !== undefined && { sectionsIndex: legalSectionsIndex }),
        }
      : undefined;
  return {
    kernel: {
      prodDatabaseUrl: e.PROD_DATABASE_URL,
      ...(procurementDatabaseUrl !== undefined && { procurementDatabaseUrl }),
      searchPolicy: e.PROD_SEARCH_POLICY,
      meiliHost: e.PROD_MEILI_HOST,
      meiliApiKey: e.PROD_MEILI_API_KEY,
      ...(e.PROD_MEILI_SEARCH_API_KEY !== undefined && {
        meiliSearchApiKey: e.PROD_MEILI_SEARCH_API_KEY,
      }),
      ...(meiliIndexes.length > 0 && { meiliIndexes }),
      opensearchUrl: e.PROD_OPENSEARCH_URL,
      ...(e.PROD_OPENSEARCH_USERNAME !== undefined && {
        opensearchUsername: e.PROD_OPENSEARCH_USERNAME,
      }),
      ...(e.PROD_OPENSEARCH_PASSWORD !== undefined && {
        opensearchPassword: e.PROD_OPENSEARCH_PASSWORD,
      }),
      ...(e.PROD_OPENSEARCH_CA_FILE !== undefined && {
        opensearchCaFile: e.PROD_OPENSEARCH_CA_FILE,
      }),
      ...(e.PROD_OPENSEARCH_TLS_SERVERNAME !== undefined && {
        opensearchTlsServername: e.PROD_OPENSEARCH_TLS_SERVERNAME,
      }),
      ...(e.PROD_DB_POOL_MAX !== undefined && { poolMax: parseIntOr(e.PROD_DB_POOL_MAX, 15) }),
      ...(e.PROD_DB_SSL !== undefined && { dbSsl: e.PROD_DB_SSL === 'true' }),
      ...(e.PROD_SYNTHETIC_BASE_URL !== undefined && {
        syntheticBaseUrl: e.PROD_SYNTHETIC_BASE_URL,
      }),
      ...(e.PROD_SYNTHETIC_API_KEY !== undefined && { syntheticApiKey: e.PROD_SYNTHETIC_API_KEY }),
      ...(e.PROD_EMBEDDING_MODEL !== undefined && { embeddingModel: e.PROD_EMBEDDING_MODEL }),
      ...(e.PROD_AI_MODEL !== undefined && { chatModel: e.PROD_AI_MODEL }),
      ...(e.PROD_CLIENT_BASE_URL !== undefined && { clientBaseUrl: e.PROD_CLIENT_BASE_URL }),
    },
    procurement,
    ngoRegistryEnabled: e.NGO_REGISTRY_ENABLED === 'true',
    publicEnterprisesEnabled: e.PUBLIC_ENTERPRISES_ENABLED === 'true',
    anafSecondaryLinksEnabled: e.ANAF_SECONDARY_LINKS_ENABLED === 'true',
    electionsEnabled: e.ELECTIONS_ENABLED === 'true',
    judicialCasesByActEnabled: e.JUDICIAL_CASES_BY_ACT_ENABLED === 'true',
    ...(parliamentSearch !== undefined && { parliamentSearch }),
    ...(legalSearch !== undefined && { legalSearch }),
    legalSource: e.LEGAL_SOURCE ?? 'v2',
  };
};

export const loadEmbeddedKernelConfig = (env: NodeJS.ProcessEnv): EmbeddedKernelConfig =>
  composeEmbeddedKernel(parseEnvAgainst(EmbeddedKernelEnvSchema, env));

/**
 * The companies analytics reader: all four keys or none. A partial tuple is a
 * deployment error and fails the boot; the messages name keys, never values.
 * The URL must be a bare http(s) origin (credentials travel only in headers),
 * and the database is explicit and pinned to `companies_analytics`.
 */
const composeCompaniesAnalytics = (e: RedesignEnv): CompaniesAnalyticsComposition | undefined => {
  const url = nonEmpty(e.COMPANIES_ANALYTICS_CLICKHOUSE_URL);
  const database = nonEmpty(e.COMPANIES_ANALYTICS_CLICKHOUSE_DATABASE);
  const user = nonEmpty(e.COMPANIES_ANALYTICS_CLICKHOUSE_USER);
  const password = nonEmpty(e.COMPANIES_ANALYTICS_CLICKHOUSE_PASSWORD);
  if (url === undefined) {
    if (database !== undefined || user !== undefined || password !== undefined)
      throw new Error(
        'Companies analytics ClickHouse settings require COMPANIES_ANALYTICS_CLICKHOUSE_URL'
      );
    return undefined;
  }
  if (database === undefined || user === undefined || password === undefined)
    throw new Error(
      'COMPANIES_ANALYTICS_CLICKHOUSE_URL requires COMPANIES_ANALYTICS_CLICKHOUSE_DATABASE, _USER and _PASSWORD'
    );
  if (database !== COMPANIES_ANALYTICS_DATABASE)
    throw new Error(
      `COMPANIES_ANALYTICS_CLICKHOUSE_DATABASE must be ${COMPANIES_ANALYTICS_DATABASE}`
    );
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    throw new Error('COMPANIES_ANALYTICS_CLICKHOUSE_URL must be an absolute http(s) URL');
  }
  if (
    (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') ||
    parsed.username !== '' ||
    parsed.password !== '' ||
    parsed.search !== '' ||
    parsed.hash !== '' ||
    parsed.pathname !== '/'
  )
    throw new Error(
      'COMPANIES_ANALYTICS_CLICKHOUSE_URL must be a bare http(s) origin without credentials, path or query'
    );
  return {
    clickhouse: {
      url: parsed.origin,
      database: COMPANIES_ANALYTICS_DATABASE,
      user,
      password,
      ...(e.COMPANIES_ANALYTICS_CLICKHOUSE_MAX_CONCURRENT !== undefined && {
        maxConcurrent: Number(e.COMPANIES_ANALYTICS_CLICKHOUSE_MAX_CONCURRENT),
      }),
    },
  };
};

const LOOPBACK_HOSTS: ReadonlySet<string> = new Set(['localhost', '127.0.0.1', '[::1]']);
/** The last label starts with a letter, so no IP address in any spelling matches. */
const DNS_NAME = /^(?:[a-z0-9_-]+\.)*[a-z][a-z0-9_-]*$/iu;

/** Undefined when the percent-encoding is malformed; the thrown error is never passed on. */
const decodeUrlPart = (part: string): string | undefined => {
  try {
    return decodeURIComponent(part);
  } catch {
    return undefined;
  }
};

/**
 * The user pg signs in with: the last `user` parameter, else the one before the host. pg takes a
 * malformed encoding literally. Undefined when the URL does not show it.
 */
const servingUserOf = (serving: string): string | undefined => {
  const url = URL.parse(serving);
  if (url === null) return undefined;
  return (
    nonEmpty(url.searchParams.getAll('user').at(-1)) ??
    nonEmpty(decodeUrlPart(url.username) ?? url.username)
  );
};

/**
 * The Eurostat queue login. The URL must name everything itself, the port too: a part left out
 * would be taken from the PG* variables, which can be those of the serving database. TLS is
 * verified everywhere except on a loopback host without TLS settings, and always against a DNS
 * name. The messages name keys, never values, and carry no cause.
 */
const composeEurostatQueue = (e: RedesignEnv): EurostatQueueConfig | undefined => {
  const url = e.EUROSTAT_QUEUE_DATABASE_URL;
  const caFile = e.EUROSTAT_QUEUE_DB_CA_FILE;
  const tlsServername = e.EUROSTAT_QUEUE_DB_TLS_SERVERNAME;
  if (url === undefined) {
    if (caFile !== undefined || tlsServername !== undefined)
      throw new Error('Eurostat queue TLS settings require EUROSTAT_QUEUE_DATABASE_URL');
    return undefined;
  }
  const target = URL.parse(url);
  const user = target === null ? undefined : decodeUrlPart(target.username);
  if (
    target === null ||
    (target.protocol !== 'postgres:' && target.protocol !== 'postgresql:') ||
    target.hostname === '' ||
    target.port === '' ||
    target.port === '0' ||
    user === undefined ||
    user === '' ||
    target.password === '' ||
    decodeUrlPart(target.password) === undefined ||
    target.pathname.length < 2 ||
    decodeUrlPart(target.pathname) === undefined ||
    target.search !== '' ||
    target.hash !== ''
  )
    throw new Error(
      'EUROSTAT_QUEUE_DATABASE_URL must be a PostgreSQL URL with a user, password, host, port and database, without parameters'
    );
  for (const [key, serving] of [
    ['PROD_DATABASE_URL', e.PROD_DATABASE_URL],
    ['PROCUREMENT_DATABASE_URL', nonEmpty(e.PROCUREMENT_DATABASE_URL)],
  ] as const) {
    if (serving === undefined) continue;
    const servingUser = servingUserOf(serving);
    // An unknown login cannot be told apart from this one.
    if (servingUser === undefined)
      throw new Error(`EUROSTAT_QUEUE_DATABASE_URL requires ${key} to name its user`);
    if (servingUser === user)
      throw new Error(`EUROSTAT_QUEUE_DATABASE_URL must not use the user of ${key}`);
  }
  if (LOOPBACK_HOSTS.has(target.hostname) && caFile === undefined && tlsServername === undefined)
    return { url };
  const host = target.hostname.replace(/^\[|\]$/gu, '');
  // pg replaces the TLS name of a DNS host, so another name works only with an IP address.
  if (tlsServername !== undefined && tlsServername !== host && isIP(host) === 0)
    throw new Error(
      'EUROSTAT_QUEUE_DB_TLS_SERVERNAME must match the database host unless the host is an IP address'
    );
  const servername = tlsServername ?? host;
  if (!DNS_NAME.test(servername))
    throw new Error(
      'The Eurostat queue needs a DNS name for TLS: set EUROSTAT_QUEUE_DB_TLS_SERVERNAME when the host is an IP address'
    );
  return { url, tls: { servername, ...(caFile !== undefined && { caFile }) } };
};

export const loadRedesignConfig = (env: NodeJS.ProcessEnv): RedesignConfig => {
  const e = parseRedesignEnv(env);

  const authConfigured =
    e.CLERK_JWT_KEY !== undefined ||
    e.CLERK_ISSUER !== undefined ||
    e.CLERK_AUTHORIZED_PARTIES !== undefined ||
    e.CLERK_DEV_PREVIEW_HOSTS !== undefined;
  const authorizedParties = splitCsv(e.CLERK_AUTHORIZED_PARTIES);
  const devPreviewHosts = splitCsv(e.CLERK_DEV_PREVIEW_HOSTS);
  const isOrigin = (value: string): boolean => {
    try {
      const url = new URL(value);
      return (
        url.origin === value &&
        (url.protocol === 'https:' ||
          (url.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)))
      );
    } catch {
      return false;
    }
  };
  let auth: RedesignConfig['auth'];
  if (authConfigured) {
    const jwtKey = e.CLERK_JWT_KEY;
    const issuer = e.CLERK_ISSUER;
    if (jwtKey === undefined || issuer === undefined || authorizedParties.length === 0)
      throw new Error('Clerk auth requires a JWT public key, issuer and authorized parties');
    if (!isOrigin(issuer) || authorizedParties.some((origin) => !isOrigin(origin)))
      throw new Error(
        'Clerk issuer and authorized parties must be explicit HTTPS or loopback origins'
      );
    if (e.CLERK_DEV_PREVIEW_HOSTS !== undefined) {
      const devIssuer = new URL(issuer);
      if (devIssuer.protocol !== 'https:' || !devIssuer.hostname.endsWith('.clerk.accounts.dev')) {
        throw new Error('Clerk preview hosts require a development Clerk issuer');
      }
      if (
        devPreviewHosts.length === 0 ||
        devPreviewHosts.some(
          (host) => host.includes('*') || !isTrustedHttpsOrigin('https://' + host, [host])
        )
      ) {
        throw new Error('Clerk preview hosts must be explicit hostnames without ports or paths');
      }
    }
    auth = {
      jwtKey,
      issuer,
      authorizedParties,
      ...(devPreviewHosts.length > 0 && { devPreviewHosts }),
      ...(e.CLERK_PUBLISHABLE_KEY === undefined ? {} : { publishableKey: e.CLERK_PUBLISHABLE_KEY }),
    };
  }

  const mcpOAuthResource = e.TRANSPARENTA_MCP_OAUTH_RESOURCE;
  if (mcpOAuthResource !== undefined) {
    const resource = URL.parse(mcpOAuthResource);
    if (
      auth === undefined ||
      !new URL(auth.issuer).hostname.endsWith('.clerk.accounts.dev') ||
      resource?.protocol !== 'https:' ||
      mcpOAuthResource !== resource.origin + '/api/v1/mcp'
    ) {
      throw new Error(
        'MCP OAuth requires a development Clerk issuer and an exact HTTPS /api/v1/mcp URL'
      );
    }
  }

  let userData: RedesignConfig['userData'];
  if (
    [
      e.USER_DATA_DATABASE_URL,
      e.USER_DATA_DB_CA_FILE,
      e.USER_DATA_DB_TLS_SERVERNAME,
      e.CLERK_WEBHOOK_SIGNING_SECRET,
      e.UNSUBSCRIBE_HMAC_SECRET,
    ].some((value) => value !== undefined)
  ) {
    if (
      auth === undefined ||
      e.USER_DATA_DATABASE_URL === undefined ||
      e.USER_DATA_DB_CA_FILE === undefined ||
      e.CLERK_WEBHOOK_SIGNING_SECRET === undefined
    )
      throw new Error(
        'User data requires Clerk auth, a dedicated database URL, CA and webhook secret'
      );
    userData = {
      ...(e.CLERK_SECRET_KEY === undefined ? {} : { clerkSecretKey: e.CLERK_SECRET_KEY }),
      url: e.USER_DATA_DATABASE_URL,
      caFile: e.USER_DATA_DB_CA_FILE,
      webhookSigningSecret: e.CLERK_WEBHOOK_SIGNING_SECRET,
      ...(e.UNSUBSCRIBE_HMAC_SECRET === undefined
        ? {}
        : { unsubscribeHmacSecret: e.UNSUBSCRIBE_HMAC_SECRET }),
      ...(e.USER_DATA_DB_TLS_SERVERNAME !== undefined && {
        tlsServername: e.USER_DATA_DB_TLS_SERVERNAME,
      }),
    };
  }

  const companiesAnalytics = composeCompaniesAnalytics(e);
  const queueRedis = composeQueueRedis(e);
  const eurostatQueue = composeEurostatQueue(e);

  return {
    ...composeEmbeddedKernel(e),
    pagingAuthEnforced: e.PAGING_AUTH_ENFORCED !== 'false',
    ngoFinderEnabled: e.NGO_FINDER_ENABLED === 'true',
    eurostatEnabled: e.EUROSTAT_ENABLED === 'true',
    ...(eurostatQueue !== undefined && { eurostatQueue }),
    ...(mcpOAuthResource !== undefined && { mcpOAuthResource }),
    ...(e.OPENAI_APPS_CHALLENGE !== undefined && { openaiAppsChallenge: e.OPENAI_APPS_CHALLENGE }),
    ...(companiesAnalytics !== undefined && { companiesAnalytics }),
    ...(queueRedis !== undefined && { queueRedis }),
    ...(auth !== undefined && { auth }),
    ...(userData !== undefined && { userData }),
    // Keep it on behind the gateway: with `false` every request has the gateway's address. The
    // limits per caller do not read `request.ip`; they count by `callerAddress`.
    trustProxy: parseTrustProxy(e.TRUST_PROXY) ?? true,
    port: parseIntOr(e.PORT, 3010),
    host: e.HOST ?? '0.0.0.0',
    logLevel: e.LOG_LEVEL ?? 'info',
    corsAllowedOrigins:
      e.PROD_ALLOWED_ORIGINS === undefined
        ? []
        : e.PROD_ALLOWED_ORIGINS.split(',')
            .map((o) => o.trim())
            .filter((o) => o !== ''),
  };
};
