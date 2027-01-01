/**
 * E2E — the legacy `executionAnalytics` root on the kernel over the REAL
 * scrapper DDL (PostgreSQL 18), docs/server-redesign/13 §4 row 1.
 *
 * Schema: the scrapper's own prod migrations are imported by absolute path and
 * applied in order — `core_reference` (core.territories / core.public_entities),
 * `budget_facts` (the partitioned facts + dimensions), `budget_summary_mvs`
 * (WITH NO DATA), `budget_funding_source_compat` (the phoenix-ordinal view).
 * `entity_geography` is NOT applied (it also alters companies_v2.* which is not
 * part of this slice); it only adds audit columns this slice never reads.
 *
 * Connection: `E2E_BUDGET_PG_URL` (an external throwaway Postgres — e.g. a
 * `pgvector/pgvector:pg18` container on a Docker host reached through an SSH
 * tunnel), else a local testcontainer. Scrapper checkout: `SCRAPPER_REPO_ROOT`,
 * else the sibling checkout (`../hack-for-facts-eb-scrapper` from the repo or
 * its worktree), whose four imported prod migrations MUST match the content
 * hashes in `MIGRATION_SHA256` (a drift fails the suite: the schema this
 * suite proves against is pinned, not whatever the sibling happens to hold).
 *
 * Skip vs fail (codex 2026-09-02 finding 7): with neither a database nor a
 * checkout the suite SKIPS locally — but under `CI` or `TEST_E2E_REQUIRED=1`
 * every missing prerequisite is a FAILURE, so a gate can never stay green
 * without having run.
 *
 * Gates that reach OUTSIDE the implementation: every filter family is asserted
 * against an INDEPENDENT hand-written SQL over the same seed (computed by this
 * test, not by the repo), the normalized numbers against a decimal.js hand
 * computation, and EXPLAIN proves partition pruning to the expected leaves.
 */

import { execSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

import { PostgreSqlContainer, type StartedPostgreSqlContainer } from '@testcontainers/postgresql';
import { Decimal } from 'decimal.js';
import fastifyLib from 'fastify';
import { Kysely, PostgresDialect, sql } from 'kysely';
import { ok } from 'neverthrow';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it as vitestIt } from 'vitest';

import { registerNativeMapRoutes } from '@/app/native-map-routes.js';
import { makeNativeMapTerritoryLookup } from '@/modules/advanced-map-analytics/index.js';
import { toUserId } from '@/modules/auth/index.js';
import { cleanFilter } from '@/modules/budget/core/legacy-analytics/clean.js';
import { legacyDecimal } from '@/modules/budget/core/legacy-analytics/decimal.js';
import {
  groupedEntityAnalytics,
  groupedClassificationAnalytics,
} from '@/modules/budget/core/legacy-analytics/grouped-usecase.js';
import {
  resolvePopulationScope,
  resolveGroupedPopulationScope,
} from '@/modules/budget/core/legacy-analytics/population.js';
import { legacyExecutionSeries } from '@/modules/budget/core/legacy-analytics/usecase.js';
import { chainLinkCpiLevels } from '@/modules/budget/shell/factors/cpi-level.js';
import { makeBudgetRepo } from '@/modules/budget/shell/repo/budget-repo.js';
import { commitmentsMapSql } from '@/modules/budget/shell/repo/commitments-map-repo.js';
import { countyExecutiveCuiSql } from '@/modules/budget/shell/repo/county-executive.js';
import { makeBudgetDiscoveryRepo } from '@/modules/budget/shell/repo/discovery-repo.js';
import { makeFundingSourceMap } from '@/modules/budget/shell/repo/funding-source-map.js';
import {
  makeGroupedAnalyticsRepo,
  groupedAnalyticsSql,
} from '@/modules/budget/shell/repo/grouped-analytics-repo.js';
import {
  makeLegacyAnalyticsRepo,
  legacyAggregateSql,
} from '@/modules/budget/shell/repo/legacy-analytics-repo.js';
import { makeLegacyPopulationRepo } from '@/modules/budget/shell/repo/legacy-population-repo.js';
import {
  mapAnalyticsSql,
  decodeBudgetMapRows,
  makeBudgetMapRepo,
} from '@/modules/budget/shell/repo/map-analytics-repo.js';
import {
  entityPopulationUnionSql,
  geographicPopulationUnionSql,
  selectedPopulationAnchorIdsSql,
} from '@/modules/budget/shell/repo/population-union.js';
import { makeTerritoryQueryRepo } from '@/modules/reference/shell/repo/territory-query-repo.js';
import { makeIdentityRepo } from '@/modules/shared/shell/repo/identity-repo.js';
import { makeTerritoryRepo } from '@/modules/shared/shell/repo/territory-repo.js';

import { registerBudgetAnnualTableCases } from './budget-annual-table-cases.js';
import { registerBudgetEvolutionCases } from './budget-evolution-cases.js';
import { registerBudgetMapTotalsCases } from './budget-map-totals-cases.js';
import { registerBudgetMcpCases } from './budget-mcp-cases.js';
import { registerBudgetMoneyCases } from './budget-money-cases.js';
import { registerBudgetObservedZeroCases } from './budget-observed-zero-cases.js';
import { registerBudgetOrganisationClassCases } from './budget-organisation-class-cases.js';
import { registerBudgetPeriodEligibilityCases } from './budget-period-eligibility-cases.js';
import { registerBudgetRankingPopulationCases } from './budget-ranking-population-cases.js';
import { registerBudgetSharedFilterClassCases } from './budget-shared-filter-class-cases.js';
import { registerBudgetSingleInstitutionClassCases } from './budget-single-institution-class-cases.js';
import { registerBudgetSummaryChartCases } from './budget-summary-chart-cases.js';
import { teardownDisposablePostgres } from './disposable-postgres.js';
import { registerMapAnnualPopulationCases } from './map-annual-population-cases.js';

import type { UserDatabase } from '@/infra/database/user/types.js';
import type { GroupedQuery } from '@/modules/budget/core/legacy-analytics/grouped-types.js';
import type { FactorKind, FactorSource } from '@/modules/budget/core/legacy-analytics/ports.js';
import type {
  LegacyAggregateQuery,
  LegacyAnalyticsFilter,
} from '@/modules/budget/core/legacy-analytics/types.js';
import type { ProdDatabase } from '@/modules/shared/index.js';

// ── environment ───────────────────────────────────────────────────────────────

const dockerCliUp = (): boolean => {
  try {
    execSync('docker info', { stdio: 'ignore', timeout: 5000 });
    return true;
  } catch {
    return false;
  }
};

const resolveScrapperRoot = (): string | undefined => {
  const explicit = process.env['SCRAPPER_REPO_ROOT'];
  const candidates = [
    ...(explicit !== undefined && explicit !== '' ? [explicit] : []),
    path.resolve(process.cwd(), '..', 'hack-for-facts-eb-scrapper'),
    path.resolve(process.cwd(), '..', '..', '..', '..', 'hack-for-facts-eb-scrapper'),
  ];
  return candidates.find((c) => fs.existsSync(path.join(c, 'src', 'db', 'prod-migrations')));
};

/**
 * The nine scrapper prod migrations this suite imports, pinned by the sha256 of
 * their CONTENT (sibling `main` @ 82b88cd7, 2026-09-02). A content pin detects a
 * changed migration under the same filename and is indifferent to unrelated
 * later migrations (the lexically-latest "head" pin did the opposite). Bump a
 * hash deliberately — after re-reading the changed migration for anything
 * touching `core.territories`, `core.public_entities`,
 * `budget.execution_line_items` or the compat view — never because the
 * assertion went red.
 */
const MIGRATION_SHA256: Readonly<Record<string, string>> = {
  '20260914T110000__core_population_annual.ts':
    '022825d5b629df5bff3a417660b8454fa83ac095361738d9e4c462f4a3af05c4',
  '20260611T220000__companies_domain.ts':
    '0c84c277726d05d3ed8f0b959cd0c023e86f01b3d7bd3dbcf278223098022f97',
  '20260630T140000__companies_v2_core_privacy.ts':
    '150c579c9fd8cbd0cb4bafad4351c0383772710a36e1d2ef8b453ceacdfa2b40',
  // S1 reads the additive native anchor and level fields; verified 2026-09-05.

  '20260612T110000__core_reference.ts':
    'fe5b584b1f98d2eeb7e549b854b9b5268e7a90f16c914cb090cb8dab5976aef4',
  '20260612T110200__budget_facts.ts':
    '05cefa428b161119b41723205ed877fd6d03b85ea3fd57c3c0913da3adde5406',
  '20260612T110400__budget_summary_mvs.ts':
    'cbfecd2b626597cc65c83a8bbcf0f1bdf233551cd4ab20f4fc5da511b6ad1373',
  '20260707T120000__etl_sync_policy.ts':
    '28a2f2f4c0e7d0365bd8a79cf7cbcc5f5f55702739d6f49fe20876f65e4be5e9',
  '20260709T170000__budget_funding_source_compat.ts':
    '0a8f6c0c85543f4ac4651b18a8951615ffdaea02e960472fc3b1d6f717e7602d',
  '20260902T100000__core_territory_hierarchy.ts':
    '504717852207bab89c352ce9326c900c25263eed8d823aafb53e3200d2c062a7',
  '20260902T100100__core_territory_l2_shape.ts':
    'c7df922a6645a71b47dba955947e3d91a0919cb0a369cc7a4ee232e1a4311385',
  '20260908T180000__commitment_candidates.ts':
    '3bf1dd2be4bb7da73a4f319a32c4b1bff6444c32d20910bb17eddadd423c6e2d',
  '20260909T011000__budget_source_periods.ts':
    'fb22c282eeea8e4e406176cb8e8a73d98c33f8f3cc7cbae26468d395a84c8038',
  // Report periods, the parsed reports and their admissions: the execution aggregate reads them to
  // keep a declared zero (0b854764). The reports table goes into the schema the candidates create.
  '20260909T012000__execution_source_status.ts':
    'a9e8b49cf77f8329723caffafd17499461d76c703ba4787ca741a8c1c75cdbd3',
  '20260910T010000__budget_period_predecessors.ts':
    '1cfcad527da6aaa58151420c245119e74ccc1552c40cdc4ff5a49a75ea613597',
  '20260612T120000__budget_staging_reports.ts':
    'fa7d50e0532e8f5390dec230d780f32972ef090ddf98ddfff524b82cb8f7aa1c',
  '20260910T013000__report_admissions.ts':
    '7140837101e6e9ae031409ee89f716d5697f4ee80cc16680b0e74bc841a5d930',
  // The reported execution summaries, transfers included: the budget reads' only path since
  // 2 Dec 2026 (BUD-1WE7). It reads budget.execution_line_items only.
  '20261113T214000__budget_reported_execution_summaries.ts':
    '74b5214a90a184bc2799c687ca89ce49c228c75c1f36511f5b0eeafb4edf008c',
};
const MIGRATIONS = Object.keys(MIGRATION_SHA256)
  .filter((name) => !name.includes('core_population_annual'))
  .concat('20260914T110000__core_population_annual.ts');

/** Under CI / TEST_E2E_REQUIRED=1 a missing prerequisite FAILS instead of skipping. */
const REQUIRED =
  (process.env['CI'] !== undefined && process.env['CI'] !== '' && process.env['CI'] !== 'false') ||
  process.env['TEST_E2E_REQUIRED'] === '1';

let container: StartedPostgreSqlContainer | undefined;
let pgClient: pg.Client | undefined;
let db: Kysely<ProdDatabase> | undefined;
let mainPool: pg.Pool | undefined;
let ready = false;
let unavailableReason: string | undefined;

const unavailable = (reason: string): void => {
  unavailableReason = reason;
  if (REQUIRED) {
    throw new Error(
      `legacy analytics e2e is REQUIRED (CI / TEST_E2E_REQUIRED=1) but cannot run: ${reason}`
    );
  }
  console.warn(`${reason} — legacy analytics e2e SKIPPED.`);
};

const it = (name: string, test: () => unknown): void => {
  vitestIt(name, async ({ skip }) => {
    if (!ready) {
      if (REQUIRED) {
        throw new Error(
          `legacy analytics e2e did not run (${unavailableReason ?? 'setup failed'}) and is REQUIRED`
        );
      }
      skip();
    }
    await test();
  });
};

// An external URL is guarded below (loopback only, never the production name);
// a container the suite starts is disposable by construction, so only the
// production-name refusal applies to it.
let externalUrl = false;
const resolveConnection = async (): Promise<string | undefined> => {
  const external = process.env['E2E_BUDGET_PG_URL'];
  if (external !== undefined && external !== '') {
    externalUrl = true;
    return external;
  }
  if (!dockerCliUp()) {
    unavailable('Docker CLI unavailable and no E2E_BUDGET_PG_URL');
    return undefined;
  }
  try {
    container = await new PostgreSqlContainer('pgvector/pgvector:pg18').start();
    return container.getConnectionUri();
  } catch (error) {
    unavailable(
      `Testcontainers runtime unavailable: ${error instanceof Error ? error.message : String(error)}`
    );
    return undefined;
  }
};

/** Every imported migration must match its pinned content hash (fail on drift). */
const assertScrapperMigrations = (scrapperRoot: string): void => {
  const dir = path.join(scrapperRoot, 'src', 'db', 'prod-migrations');
  for (const [file, expected] of Object.entries(MIGRATION_SHA256)) {
    const actual = createHash('sha256')
      .update(fs.readFileSync(path.join(dir, file)))
      .digest('hex');
    if (actual !== expected) {
      throw new Error(
        `scrapper migration content drift: ${file} sha256 ${actual} != pinned ${expected} in ${dir} — re-validate this suite against the changed migration and bump the pin`
      );
    }
  }
};

// ── the seed world ────────────────────────────────────────────────────────────
//
// 2 counties (CJ, IS) each with a county-level territory row + one UAT, plus
// Bucharest: the municipality row 179132 and its six sectors (the Chronos
// populations — the sectors sum to exactly the municipality);
// fact entities: E1 (UAT hall in CJ), E2 (school in IS), E3 (no territory);
// denominator-only entities (no facts): the CJ county council on the county
// row, a UAT hall for the municipality and for every sector;
// years 2023 + 2024; vn + ch; two report types (rt1 detailed, rt2 principal)
// plus ONE row of an unexpected report type (lands in the year's `_default`
// leaf); monthly rows m1..m3 (Q1) + m12 (Q4, yearly); a program code; a 51.01
// transfer.

const RT1 = 'Executie bugetara detaliata';
const RT2 = 'Executie bugetara agregata la nivel de ordonator principal';
const RT_UNEXPECTED = 'Executie bugetara de tip nou';

/** Chronos 2026-09-02: Bucharest municipality + sectors (`core.territories`). */
const BUCHAREST_ROWS = [
  ['179132', 'MUNICIPIUL BUCUREȘTI', 1716983],
  ['179141', 'SECTORUL 1', 224764],
  ['179150', 'SECTORUL 2', 290507],
  ['179169', 'SECTORUL 3', 373566],
  ['179178', 'SECTORUL 4', 262780],
  ['179187', 'SECTORUL 5', 239607],
  ['179196', 'SECTORUL 6', 325759],
] as const;
const SECTORS_POPULATION = BUCHAREST_ROWS.slice(1).reduce((acc, r) => acc + r[2], 0);

interface SeedRow {
  entity: string;
  creditor: string | null;
  year: number;
  month: number;
  rt: string;
  cat: 'vn' | 'ch';
  functional: string;
  economic: string | null;
  program: string | null;
  fundingCode: 'A' | 'B' | 'D';
  sector: number;
  expense: 'dezvoltare' | 'functionare' | null;
  amount: number; // monthly amount, integer RON
}

const seedRows: SeedRow[] = [];
let nextAmount = 3;
const primes = [
  3, 5, 7, 11, 13, 17, 19, 23, 29, 31, 37, 41, 43, 47, 53, 59, 61, 67, 71, 73, 79, 83, 89, 97,
];
let primeIx = 0;
const amount = (): number => {
  nextAmount = primes[primeIx % primes.length]! * 1000 + primeIx;
  primeIx += 1;
  return nextAmount;
};

for (const [entity, creditor, functional, economic, program, fundingCode, sector, expense] of [
  ['111', '111', '65.02.04', '10.01.01', 'P1', 'A', 2, 'functionare'],
  ['111', '111', '51.01.03', '51.01.01', null, 'B', 2, 'functionare'], // the 51.01 transfer row
  ['222', '111', '65.02.04', '20.01.30', 'P1', 'D', 5, 'dezvoltare'],
  ['333', null, '68.02.05', null, null, 'A', 2, null],
] as const) {
  for (const year of [2023, 2024]) {
    for (const rt of [RT1, RT2]) {
      for (const cat of ['vn', 'ch'] as const) {
        for (const month of [1, 2, 3, 12]) {
          seedRows.push({
            entity,
            creditor,
            year,
            month,
            rt,
            cat,
            functional,
            economic: cat === 'vn' ? null : economic,
            program,
            fundingCode,
            sector,
            expense: cat === 'vn' ? null : expense,
            amount: amount(),
          });
        }
      }
    }
  }
}

/** Row-level flags/columns the loader would write for a monthly row. */
const flagsFor = (
  r: SeedRow,
  sameGroup: SeedRow[]
): {
  monthly: number;
  quarterly: number | null;
  ytd: number;
  isMonthly: boolean;
  isQuarterly: boolean;
  isYearly: boolean;
  quarter: number | null;
} => {
  const upTo = (m: number): number =>
    sameGroup.filter((s) => s.month <= m).reduce((acc, s) => acc + s.amount, 0);
  const quarter = Math.ceil(r.month / 3);
  const isQuarterEnd = r.month % 3 === 0;
  const quarterly = isQuarterEnd
    ? sameGroup
        .filter((s) => s.month > (quarter - 1) * 3 && s.month <= r.month)
        .reduce((a, s) => a + s.amount, 0)
    : null;
  return {
    monthly: r.amount,
    quarterly,
    ytd: upTo(r.month),
    isMonthly: true,
    isQuarterly: isQuarterEnd,
    isYearly: r.month === 12,
    quarter: isQuarterEnd ? quarter : null,
  };
};

const seed = async (client: pg.Client): Promise<void> => {
  // Funding sources inserted NON-alphabetically so stored id ≠ phoenix ordinal:
  // D → stored 1, A → stored 2, B → stored 3; compat: A=1(2), B=2(3), D=3(1).
  await client.query(
    `insert into budget.funding_sources (source_code, source_description) values ('D','Fonduri externe nerambursabile'),('A','Buget local'),('B','Credite externe')`
  );
  await client.query(
    `insert into budget.budget_sectors (sector_id, sector_description) values (2,'Bugetul local'),(5,'Bugetul institutiilor finantate din venituri proprii')`
  );
  await client.query(`
    insert into core.territories (territorial_siruta_code, siruta_code, county_siruta_code, uat_code, name, county_code, county_name, region, population) values
      ('12','CJ','12','CJ0','Cluj','CJ','Cluj','Nord-Vest',700000),
      ('22','IS','22','IS0','Iasi','IS','Iasi','Nord-Est',760000),
      ('54975','54975','12','54975','Cluj-Napoca','CJ','Cluj','Nord-Vest',290000),
      ('95060','95060','22','95060','Iasi (municipiu)','IS','Iasi','Nord-Est',270000)
  `);
  for (const [siruta, name, population] of BUCHAREST_ROWS) {
    await client.query(
      `insert into core.territories (territorial_siruta_code, siruta_code, county_siruta_code, uat_code, name, county_code, county_name, region, population)
       values ($1, $1, '403', 'B' || $1, $2, 'B', 'Bucuresti', 'Bucuresti-Ilfov', $3)`,
      [siruta, name, population]
    );
  }
  await client.query(`
    insert into core.public_entities (cui, name, entity_type, is_uat, territorial_siruta_code, tags) values
      ('111','Municipiul Cluj-Napoca','uat',true,'54975','[{"tag":"kind::uat","ruleId":"R","confidence":9},{"tag":"coverage::local","ruleId":"R","confidence":9}]'),
      ('222','Scoala Gimnaziala Iasi','education',false,'95060','[{"tag":"kind::school","ruleId":"R","confidence":9},{"tag":"kind::school::gymnasium","ruleId":"R","confidence":9},{"tag":"coverage::local","ruleId":"R","confidence":8}]'),
      ('333','Agentia Fara Teritoriu','health',false,null,'[{"tag":"kind::hospital","ruleId":"R","confidence":9},{"tag":"coverage::national","ruleId":"R","confidence":9}]'),
      ('444','Consiliul Judetean Cluj','admin_county_council',true,'12','[{"tag":"kind::county_council","ruleId":"R","confidence":9}]')
  `);
  // Denominator-only UAT halls: the municipality and every sector (as on Chronos).
  for (const [siruta, name] of BUCHAREST_ROWS) {
    await client.query(
      `insert into core.public_entities (cui, name, entity_type, is_uat, territorial_siruta_code, tags)
       values ($1, $2, 'uat', true, $3, '[{"tag":"kind::uat","ruleId":"R","confidence":9}]')`,
      [`4${siruta}`, `Primaria ${name}`, siruta]
    );
  }
  const storedFunding = new Map<string, number>();
  const fs = await client.query<{ source_id: number; source_code: string }>(
    `select source_id, source_code from budget.funding_sources`
  );
  for (const r of fs.rows) storedFunding.set(r.source_code, r.source_id);

  let lineOrder = 0;
  for (const r of seedRows) {
    const group = seedRows.filter(
      (s) =>
        s.entity === r.entity &&
        s.year === r.year &&
        s.rt === r.rt &&
        s.cat === r.cat &&
        s.functional === r.functional
    );
    const f = flagsFor(r, group);
    lineOrder += 1;
    await client.query(
      `insert into budget.execution_line_items
         (report_id, line_key, line_order, reporting_year, reporting_month, entity_cui, report_type, main_creditor_cui,
          budget_sector_id, account_category, expense_type, functional_code, functional_name, economic_code, economic_name,
          funding_source, funding_source_id, program_code, ytd_amount, monthly_amount, quarterly_amount,
          is_monthly, is_quarterly, is_yearly, quarter)
       values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21,$22,$23,$24,$25)`,
      [
        `rep-${r.entity}-${String(r.year)}-${String(r.month)}-${r.rt === RT1 ? 'rt1' : 'rt2'}`,
        `${r.cat}|${r.functional}|${r.economic ?? ''}|${r.program ?? ''}`,
        lineOrder,
        r.year,
        r.month,
        r.entity,
        r.rt,
        r.creditor,
        r.sector,
        r.cat,
        r.expense,
        r.functional,
        null,
        r.economic,
        null,
        r.fundingCode,
        storedFunding.get(r.fundingCode),
        r.program,
        f.ytd,
        f.monthly,
        f.quarterly,
        f.isMonthly,
        f.isQuarterly,
        f.isYearly,
        f.quarter,
      ]
    );
  }
  // ONE row of an unexpected report type: routed to `_y2024_default` by the
  // DDL. It must never be summed into an omitted-report_type series.
  await client.query(
    `insert into budget.execution_line_items
       (report_id, line_key, line_order, reporting_year, reporting_month, entity_cui, report_type, main_creditor_cui,
        budget_sector_id, account_category, expense_type, functional_code, economic_code, funding_source, funding_source_id,
        ytd_amount, monthly_amount, quarterly_amount, is_monthly, is_quarterly, is_yearly, quarter)
     values ('rep-111-2024-12-rtx', 'ch|65.02.04|10.01.01|', 1, 2024, 12, '111', $1, '111',
             2, 'ch', 'functionare', '65.02.04', '10.01.01', 'A', $2,
             1000000, 1000000, 1000000, true, true, true, 4)`,
    [RT_UNEXPECTED, storedFunding.get('A')]
  );
};

const UNEXPECTED_AMOUNT = legacyDecimal('1000000');

// ── independent oracle SQL (hand-written; never through the repo) ─────────────

interface OracleRow {
  year: number;
  period_value: number;
  amount: string;
}

/**
 * Hand-written aggregate over the seed for a filter family. The world it
 * describes is the SUPPORTED execution report types (the two the seed uses,
 * spelled out here, not taken from the repo's constant): an omitted
 * `report_type` means those, never the unexpected literal parked in the
 * `_default` leaf. `allReportTypes: true` lifts that for the one assertion
 * that proves the unexpected row is in the table.
 */
const oracle = async (
  where: string,
  params: unknown[],
  freq: 'MONTH' | 'QUARTER' | 'YEAR',
  options: { readonly allReportTypes?: boolean } = {}
): Promise<OracleRow[]> => {
  const col =
    freq === 'MONTH' ? 'monthly_amount' : freq === 'QUARTER' ? 'quarterly_amount' : 'ytd_amount';
  const flag = freq === 'MONTH' ? 'is_monthly' : freq === 'QUARTER' ? 'is_quarterly' : 'is_yearly';
  const period =
    freq === 'MONTH' ? 'reporting_month' : freq === 'QUARTER' ? 'quarter' : 'reporting_year';
  const supported =
    options.allReportTypes === true
      ? ''
      : `and x.report_type in ('Executie bugetara detaliata', 'Executie bugetara agregata la nivel de ordonator principal')`;
  const res = await pgClient!.query<OracleRow>(
    `select x.reporting_year as year, x.${period} as period_value, sum(x.${col})::text as amount
       from budget.execution_line_items x
       left join core.public_entities pe on pe.cui = x.entity_cui
       left join core.territories tt on tt.territorial_siruta_code = pe.territorial_siruta_code
      where x.${flag} ${supported} and ${where}
      group by 1, 2 order by 1, 2`,
    params
  );
  return res.rows.map((r) => ({ year: r.year, period_value: r.period_value, amount: r.amount }));
};

const noFactors: FactorSource = { yearly: () => Promise.resolve(ok(null)) };

const baseFilter = (over: Partial<LegacyAnalyticsFilter> = {}): LegacyAnalyticsFilter => ({
  account_category: 'ch',
  report_period: { type: 'YEAR', selection: { interval: { start: '2023', end: '2024' } } },
  ...over,
});

const runSeries = async (
  filter: LegacyAnalyticsFilter,
  factors: FactorSource = noFactors
): Promise<{ x: string; y: Decimal }[]> => {
  const repo = makeLegacyAnalyticsRepo(db!);
  const res = await legacyExecutionSeries(
    { aggregate: repo, factors, population: makeLegacyPopulationRepo(db!) },
    [{ filter }]
  );
  const series = res._unsafeUnwrap()[0]!;
  return series.data.map((p) => ({ x: p.x, y: p.y }));
};

const aggregate = async (filter: LegacyAnalyticsFilter): Promise<OracleRow[]> => {
  const repo = makeLegacyAnalyticsRepo(db!);
  const res = await repo.legacyExecutionAggregate(cleanFilter(filter)._unsafeUnwrap());
  return res
    ._unsafeUnwrap()
    .rows.map((r) => ({ year: r.year, period_value: r.periodValue, amount: r.amount }));
};

/** Compare repo rows with oracle rows (numeric equality, same order). */
const expectSameRows = (actual: OracleRow[], expected: OracleRow[]): void => {
  expect(actual.length, 'row count').toBe(expected.length);
  for (let i = 0; i < expected.length; i += 1) {
    expect(actual[i]?.year).toBe(expected[i]?.year);
    expect(actual[i]?.period_value).toBe(expected[i]?.period_value);
    expect(
      legacyDecimal(actual[i]!.amount).eq(legacyDecimal(expected[i]!.amount)),
      `row ${String(i)} amount`
    ).toBe(true);
  }
  expect(
    expected.length,
    'the oracle must select something (a vacuous gate proves nothing)'
  ).toBeGreaterThan(0);
};

// ── lifecycle ─────────────────────────────────────────────────────────────────

beforeAll(async () => {
  const scrapperRoot = resolveScrapperRoot();
  if (scrapperRoot === undefined) {
    unavailable('scrapper checkout not found (SCRAPPER_REPO_ROOT)');
    return;
  }
  assertScrapperMigrations(scrapperRoot);
  const connectionString = await resolveConnection();
  if (connectionString === undefined) return;

  // DESTRUCTIVE-STATEMENT GUARD: this suite drops schemas. An external URL must
  // name a loopback host, and neither path may name the production database —
  // a typo'd E2E_BUDGET_PG_URL must not reach prod.
  const target = new URL(connectionString);
  const loopback = new Set(['localhost', '127.0.0.1', '::1', '[::1]']);
  if (
    (externalUrl && !loopback.has(target.hostname)) ||
    target.pathname.replace(/^\//u, '') === 'transparenta_prod'
  ) {
    throw new Error(
      `refusing to run destructive e2e DDL against ${target.hostname}${target.pathname} — loopback hosts only, never transparenta_prod`
    );
  }

  pgClient = new pg.Client({ connectionString });
  await pgClient.connect();
  await pgClient.query(
    'drop schema if exists companies cascade; drop schema if exists budget cascade; drop schema if exists budget_staging cascade; drop schema if exists core cascade; drop schema if exists etl cascade;'
  );

  const pool = new pg.Pool({ connectionString });
  mainPool = pool;
  db = new Kysely<ProdDatabase>({ dialect: new PostgresDialect({ pool }) });

  for (const file of MIGRATIONS) {
    const mod = (await import(
      pathToFileURL(path.join(scrapperRoot, 'src', 'db', 'prod-migrations', file)).href
    )) as { up: (db: Kysely<unknown>) => Promise<void> };
    await db.transaction().execute((trx) => mod.up(trx as unknown as Kysely<unknown>));
  }
  await seed(pgClient);
  // Explicit test-world L1 projection over the real additive migration DDL.
  await pgClient.query(`
    update core.territories set
      level = case when siruta_code in ('CJ','IS') then 'county'
                   when county_code='B' and siruta_code<>'179132' then 'locality'
                   else 'uat' end,
      kind = case when siruta_code in ('CJ','IS') then 'county'
                  when county_code='B' and siruta_code<>'179132' then 'sector'
                  else 'municipality' end,
      territory_key = 'siruta:' || territorial_siruta_code;
    update core.territories child set parent_id=parent.id
    from core.territories parent
    where (child.level='uat' and child.county_code<>'B' and parent.level='county' and child.county_code=parent.county_code)
       or (child.level='locality' and child.kind='sector' and parent.territorial_siruta_code='179132');
    update core.public_entities e set territory_id=t.id,territorial_level=t.level,
      is_territorial_executive=e.is_uat
    from core.territories t where t.territorial_siruta_code=e.territorial_siruta_code;
  `);
  await pgClient.query(`
    insert into etl.load_runs (source_id,target_table,status) values
      ('core_reference_population_annual','core.population_annual','succeeded');
    insert into core.population_annual (territory_id,applied_year,population,calculation,
      source_year_min,source_year_max,carried_count,provisional_count,constituent_count,input_sha256,load_run_id)
    select t.id,y.year,t.population,'TERRITORY_SUM',y.year,y.year,0,0,1,repeat('a',64),r.run_id
    from core.territories t cross join (values (2023),(2024)) y(year) cross join etl.load_runs r
    where t.population is not null and r.source_id='core_reference_population_annual';
  `);
  ready = true;
}, 240_000);

afterAll(async () => {
  await teardownDisposablePostgres(
    container,
    () => db?.destroy(),
    () => pgClient?.end()
  );
});

// ── the gates ─────────────────────────────────────────────────────────────────

describe('legacy executionAnalytics over the real scrapper DDL (e2e)', () => {
  it('seeds consistently: flags satisfy the DDL checks and the compat view reproduces the phoenix ordinals', async () => {
    const compat = await pgClient!.query<{
      source_id: number;
      source_code: string | null;
      internal_source_id: number;
    }>(
      'select source_id, source_code, internal_source_id from budget.v_funding_sources_compat order by source_id'
    );
    expect(compat.rows).toEqual([
      { source_id: 0, source_code: null, internal_source_id: 0 },
      { source_id: 1, source_code: 'A', internal_source_id: 2 },
      { source_id: 2, source_code: 'B', internal_source_id: 3 },
      { source_id: 3, source_code: 'D', internal_source_id: 1 },
    ]);
    const map = await makeFundingSourceMap(db!).load();
    expect(map.toStoredId(2)).toBe(3);
    const n = await pgClient!.query<{ n: string }>(
      'select count(*)::text as n from budget.execution_line_items'
    );
    expect(Number(n.rows[0]?.n)).toBe(seedRows.length + 1);
    // The unexpected report type landed in the year's `_default` leaf.
    const leaf = await pgClient!.query<{ n: string }>(
      'select count(*)::text as n from budget.execution_line_items_y2024_default'
    );
    expect(Number(leaf.rows[0]?.n)).toBe(1);
    // The Bucharest fixture: the six sectors sum to exactly the municipality.
    expect(SECTORS_POPULATION).toBe(1716983);
  });

  it('YEAR / omitted report_type sums ALL SUPPORTED report types (kept legacy semantic), never the `_default` leaf', async () => {
    const actual = await aggregate(baseFilter());
    const expected = await oracle(
      `x.account_category = 'ch' and x.reporting_year between 2023 and 2024 and x.report_type in ($1, $2)`,
      [RT1, RT2],
      'YEAR',
      { allReportTypes: true }
    );
    expectSameRows(actual, expected);
    // And it is strictly more than one report type alone.
    const rt1 = await oracle(
      `x.account_category = 'ch' and x.report_type = $1 and x.reporting_year between 2023 and 2024`,
      [RT1],
      'YEAR'
    );
    expect(legacyDecimal(actual[0]!.amount).gt(legacyDecimal(rt1[0]!.amount))).toBe(true);
    // The unexpected report type IS in the table (an unfiltered oracle sees it)
    // but NOT in the series (the IN over the supported literals excludes it).
    const unfiltered = await oracle(
      `x.account_category = 'ch' and x.reporting_year = 2024`,
      [],
      'YEAR',
      { allReportTypes: true }
    );
    const y2024 = actual.find((r) => r.year === 2024)!;
    expect(legacyDecimal(unfiltered[0]!.amount).minus(y2024.amount).eq(UNEXPECTED_AMOUNT)).toBe(
      true
    );
  });

  it('report_type literal + account_category vn prune and select the right rows', async () => {
    const actual = await aggregate(baseFilter({ account_category: 'vn', report_type: RT2 }));
    const expected = await oracle(
      `x.account_category = 'vn' and x.report_type = $1 and x.reporting_year between 2023 and 2024`,
      [RT2],
      'YEAR'
    );
    expectSameRows(actual, expected);
  });

  it('MONTH interval → (year, month) tuple bounds; sparse output, no zero-fill', async () => {
    const actual = await aggregate(
      baseFilter({
        report_period: {
          type: 'MONTH',
          selection: { interval: { start: '2023-12', end: '2024-02' } },
        },
      })
    );
    const expected = await oracle(
      `x.account_category = 'ch' and (x.reporting_year, x.reporting_month) >= (2023, 12) and (x.reporting_year, x.reporting_month) <= (2024, 2)`,
      [],
      'MONTH'
    );
    expectSameRows(actual, expected);
    expect(actual.map((r) => `${String(r.year)}-${String(r.period_value)}`)).toEqual([
      '2023-12',
      '2024-1',
      '2024-2',
    ]);
  });

  it('QUARTER dates → quarterly_amount over is_quarterly rows for the listed (year, quarter)s', async () => {
    const actual = await aggregate(
      baseFilter({
        report_period: { type: 'QUARTER', selection: { dates: ['2023-Q4', '2024-Q1'] } },
      })
    );
    const expected = await oracle(
      `x.account_category = 'ch' and ((x.reporting_year = 2023 and x.quarter = 4) or (x.reporting_year = 2024 and x.quarter = 1))`,
      [],
      'QUARTER'
    );
    expectSameRows(actual, expected);
  });

  it('dimension filters: main_creditor_cui, entity_cuis, budget_sector_ids, expense_types, program_codes', async () => {
    const actual = await aggregate(
      baseFilter({
        main_creditor_cui: '111',
        entity_cuis: ['111', '222'],
        budget_sector_ids: ['5'],
        expense_types: ['dezvoltare'],
        program_codes: ['P1'],
      })
    );
    const expected = await oracle(
      `x.account_category = 'ch' and x.reporting_year between 2023 and 2024 and x.main_creditor_cui = '111'
       and x.entity_cui in ('111','222') and x.budget_sector_id = 5 and x.expense_type = 'dezvoltare' and x.program_code = 'P1'`,
      [],
      'YEAR'
    );
    expectSameRows(actual, expected);
  });

  it('funding_source_ids: phoenix ordinal 2 (B) selects the STORED id 3 rows', async () => {
    const actual = await aggregate(baseFilter({ funding_source_ids: ['2'] }));
    const expected = await oracle(
      `x.account_category = 'ch' and x.reporting_year between 2023 and 2024 and x.funding_source_id = 3`,
      [],
      'YEAR'
    );
    expectSameRows(actual, expected);
    // An unknown public id selects nothing (empty-set semantics, not an error).
    expect(await aggregate(baseFilter({ funding_source_ids: ['9'] }))).toEqual([]);
  });

  it('classification codes and prefixes', async () => {
    const actual = await aggregate(
      baseFilter({
        functional_prefixes: ['65'],
        economic_codes: ['10.01.01', '20.01.30'],
        economic_prefixes: ['10'],
      })
    );
    const expected = await oracle(
      `x.account_category = 'ch' and x.reporting_year between 2023 and 2024 and x.functional_code like '65%'
       and x.economic_code in ('10.01.01','20.01.30') and x.economic_code like '10%'`,
      [],
      'YEAR'
    );
    expectSameRows(actual, expected);
  });

  it('entity scope: entity_types, is_uat, search (ILIKE), faceted tags (OR within, AND across)', async () => {
    const actual = await aggregate(
      baseFilter({
        tags: ['kind::school', 'kind::uat', 'coverage::local'],
        search: 'iasi',
        is_uat: false,
        entity_types: ['education'],
      })
    );
    const expected = await oracle(
      `x.account_category = 'ch' and x.reporting_year between 2023 and 2024
       and (pe.tags @> '[{"tag":"kind::school"}]' or pe.tags @> '[{"tag":"kind::uat"}]') and pe.tags @> '[{"tag":"coverage::local"}]'
       and pe.name ilike '%iasi%' and pe.is_uat = false and pe.entity_type = 'education'`,
      [],
      'YEAR'
    );
    expectSameRows(actual, expected);
  });

  it('territory scope: uat_ids (= core.territories.id), county_codes, regions, min/max_population', async () => {
    const cluj = await pgClient!.query<{ id: number }>(
      `select id from core.territories where territorial_siruta_code = '54975'`
    );
    const clujId = cluj.rows[0]!.id;
    const actual = await aggregate(
      baseFilter({
        uat_ids: [String(clujId)],
        county_codes: ['CJ'],
        regions: ['Nord-Vest'],
        min_population: 100000,
        max_population: 300000,
      })
    );
    const expected = await oracle(
      `x.account_category = 'ch' and x.reporting_year between 2023 and 2024 and tt.id = $1 and tt.county_code = 'CJ'
       and tt.region = 'Nord-Vest' and tt.population >= 100000 and tt.population <= 300000`,
      [clujId],
      'YEAR'
    );
    expectSameRows(actual, expected);
  });

  it('row thresholds (item_min/max) and HAVING thresholds (aggregate_min/max — legacy ignored these)', async () => {
    const rows = await oracle(
      `x.account_category = 'ch' and x.reporting_year between 2023 and 2024`,
      [],
      'YEAR'
    );
    const y2023 = legacyDecimal(rows.find((r) => r.year === 2023)!.amount);
    const y2024 = legacyDecimal(rows.find((r) => r.year === 2024)!.amount);
    const lo = Decimal.min(y2023, y2024);
    const hi = Decimal.max(y2023, y2024);
    const onlyHigh = await aggregate(baseFilter({ aggregate_min_amount: lo.plus(1).toNumber() }));
    expect(onlyHigh).toHaveLength(1);
    expect(legacyDecimal(onlyHigh[0]!.amount).eq(hi)).toBe(true);
    const onlyLow = await aggregate(baseFilter({ aggregate_max_amount: hi.minus(1).toNumber() }));
    expect(onlyLow).toHaveLength(1);
    expect(legacyDecimal(onlyLow[0]!.amount).eq(lo)).toBe(true);

    // Row thresholds strictly inside the seeded ytd range, so they remove rows
    // on both ends (a vacuous threshold would prove nothing).
    const bounds = await pgClient!.query<{ lo: string; hi: string }>(
      `select min(ytd_amount)::text as lo, max(ytd_amount)::text as hi
         from budget.execution_line_items where is_yearly and account_category = 'ch'`
    );
    const itemMin = legacyDecimal(bounds.rows[0]!.lo).plus(1).toNumber();
    const itemMax = legacyDecimal(bounds.rows[0]!.hi).minus(1).toNumber();
    const thresholded = await aggregate(
      baseFilter({ item_min_amount: itemMin, item_max_amount: itemMax })
    );
    const expected = await oracle(
      `x.account_category = 'ch' and x.reporting_year between 2023 and 2024 and x.ytd_amount >= $1 and x.ytd_amount <= $2`,
      [String(itemMin), String(itemMax)],
      'YEAR'
    );
    expectSameRows(thresholded, expected);
    expect(legacyDecimal(thresholded[0]!.amount).lt(y2023)).toBe(true);
  });

  it('exclusions: all 16 fields, NULL-safe — a territory-less entity survives entity/territory exclusions', async () => {
    const isi = await pgClient!.query<{ id: number }>(
      `select id from core.territories where territorial_siruta_code = '95060'`
    );
    const iasiId = isi.rows[0]!.id;
    const actual = await aggregate(
      baseFilter({
        exclude: {
          report_ids: ['rep-111-2023-12-rt1'],
          entity_cuis: ['999'],
          main_creditor_cui: '999',
          functional_codes: ['00.00.00'],
          functional_prefixes: ['51.01'], // removes the transfer row
          economic_codes: ['00.00.00'],
          economic_prefixes: ['51'],
          funding_source_ids: ['3', '9'], // phoenix 3 = D = stored 1; 9 unknown → ignored
          budget_sector_ids: ['9'],
          expense_types: ['dezvoltare'],
          program_codes: ['P9'],
          county_codes: ['IS'],
          regions: ['Sud'],
          uat_ids: [String(iasiId)],
          entity_types: ['education'],
          tags: ['kind::school'],
        },
      })
    );
    const expected = await oracle(
      `x.account_category = 'ch' and x.reporting_year between 2023 and 2024
       and x.report_id <> 'rep-111-2023-12-rt1' and x.entity_cui <> '999'
       and (x.main_creditor_cui is null or x.main_creditor_cui <> '999')
       and x.functional_code <> '00.00.00' and x.functional_code not like '51.01%'
       and (x.economic_code is null or x.economic_code <> '00.00.00')
       and (x.economic_code is null or x.economic_code not like '51%')
       and x.funding_source_id <> 1 and x.budget_sector_id <> 9
       and (x.expense_type is null or x.expense_type <> 'dezvoltare')
       and (x.program_code is null or x.program_code <> 'P9')
       and (tt.county_code is null or tt.county_code <> 'IS') and (tt.region is null or tt.region <> 'Sud')
       and (tt.id is null or tt.id <> $1) and (pe.entity_type is null or pe.entity_type <> 'education')
       and (pe.tags is null or not (pe.tags @> '[{"tag":"kind::school"}]'))`,
      [iasiId],
      'YEAR'
    );
    expectSameRows(actual, expected);
    // Entity 333 (no territory, type health, funding A) must still be counted.
    const only333 = await oracle(
      `x.account_category = 'ch' and x.reporting_year between 2023 and 2024 and x.entity_cui = '333'`,
      [],
      'YEAR'
    );
    expect(legacyDecimal(actual[0]!.amount).gte(legacyDecimal(only333[0]!.amount))).toBe(true);
  });

  it('economic exclusions do not apply on the income side (legacy)', async () => {
    const actual = await aggregate(
      baseFilter({ account_category: 'vn', exclude: { economic_prefixes: ['1', '2', '5', '9'] } })
    );
    const expected = await oracle(
      `x.account_category = 'vn' and x.reporting_year between 2023 and 2024`,
      [],
      'YEAR'
    );
    expectSameRows(actual, expected);
  });

  it('`[]` is a no-op filter (never false)', async () => {
    const withEmpties = await aggregate(
      baseFilter({ entity_cuis: [], uat_ids: [], tags: [], exclude: { regions: [], tags: [] } })
    );
    const plain = await aggregate(baseFilter());
    expect(withEmpties).toEqual(plain);
  });

  it('normalization on real rows: total_euro, inflation (base = latest CPI year), per_capita by territory population, growth', async () => {
    // The port carries the D2 CPI LEVEL: chain-link the YoY tail as the adapter does.
    const cpiLevels = Object.fromEntries(
      chainLinkCpiLevels(
        new Map([
          [2022, legacyDecimal('113.80')],
          [2023, legacyDecimal('110.40')],
          [2024, legacyDecimal('105.59')],
        ])
      )
    );
    const factors: FactorSource = {
      yearly: (kind: FactorKind) => {
        const series: Partial<Record<FactorKind, Record<number, string>>> = {
          cpi_index: cpiLevels,
          ron_per_eur: { 2023: '4.9465', 2024: '4.9746' },
          population_ro: { 2022: '19050000', 2023: '19000000' },
        };
        const s = series[kind];
        return Promise.resolve(
          ok(
            s === undefined
              ? null
              : new Map(Object.entries(s).map(([y, v]) => [Number(y), legacyDecimal(v)]))
          )
        );
      },
    };
    const nominal = await oracle(
      `x.account_category = 'ch' and x.reporting_year between 2023 and 2024`,
      [],
      'YEAR'
    );
    const n2023 = legacyDecimal(nominal.find((r) => r.year === 2023)!.amount);
    const n2024 = legacyDecimal(nominal.find((r) => r.year === 2024)!.amount);

    // total_euro: divide by the year's rate.
    const euro = await runSeries(baseFilter({ normalization: 'total_euro' }), factors);
    expect(euro[0]!.y.eq(n2023.div('4.9465'))).toBe(true);
    expect(euro[1]!.y.eq(n2024.div('4.9746'))).toBe(true);

    // inflation_adjusted: base 2024 (latest) → 2024 factor 1; 2023 factor = 1.0559.
    const real = await runSeries(baseFilter({ inflation_adjusted: true }), factors);
    expect(real[0]!.y.eq(n2023.mul(legacyDecimal('1.0559')))).toBe(true);
    expect(real[1]!.y.eq(n2024)).toBe(true);

    // per_capita with county_codes CJ → the county-level row population (700000).
    const perCapita = await runSeries(
      baseFilter({ normalization: 'per_capita', county_codes: ['CJ'] }),
      factors
    );
    const cj = await oracle(
      `x.account_category = 'ch' and x.reporting_year between 2023 and 2024 and tt.county_code = 'CJ'`,
      [],
      'YEAR'
    );
    expect(perCapita[0]!.y.eq(legacyDecimal(cj[0]!.amount).div(700000))).toBe(true);

    // per_capita with entity_cuis 111 + 222 → distinct territories 290000 + 270000.
    const perCapitaEntities = await runSeries(
      baseFilter({ normalization: 'per_capita', entity_cuis: ['111', '222'] }),
      factors
    );
    const both = await oracle(
      `x.account_category = 'ch' and x.reporting_year between 2023 and 2024 and x.entity_cui in ('111','222')`,
      [],
      'YEAR'
    );
    expect(perCapitaEntities[0]!.y.eq(legacyDecimal(both[0]!.amount).div(560000))).toBe(true);

    // per_capita with uat_ids → the territories scope (Iasi municipiu 270000).
    const iasi = await pgClient!.query<{ id: number }>(
      `select id from core.territories where territorial_siruta_code = '95060'`
    );
    const perCapitaUat = await runSeries(
      baseFilter({ normalization: 'per_capita', uat_ids: [String(iasi.rows[0]!.id)] }),
      factors
    );
    const uat = await oracle(
      `x.account_category = 'ch' and x.reporting_year between 2023 and 2024 and tt.id = $1`,
      [iasi.rows[0]!.id],
      'YEAR'
    );
    expect(perCapitaUat[0]!.y.eq(legacyDecimal(uat[0]!.amount).div(270000))).toBe(true);

    // per_capita with entity_types → those entities' distinct territories (education → 270000).
    const perCapitaTypes = await runSeries(
      baseFilter({ normalization: 'per_capita', entity_types: ['education'] }),
      factors
    );
    const edu = await oracle(
      `x.account_category = 'ch' and x.reporting_year between 2023 and 2024 and pe.entity_type = 'education'`,
      [],
      'YEAR'
    );
    expect(perCapitaTypes[0]!.y.eq(legacyDecimal(edu[0]!.amount).div(270000))).toBe(true);

    // per_capita with is_uat: true alone → the UAT-LEVEL universe of every UAT
    // entity's territory: Cluj-Napoca 290000 + the six sectors; the CJ county
    // row (county council, 700000) and Bucharest municipality 179132 (1716983,
    // its sectors are in the set) are EXCLUDED. Legacy would have summed
    // DISTINCT values over all nine rows.
    const perCapitaAllUats = await runSeries(
      baseFilter({ normalization: 'per_capita', is_uat: true }),
      factors
    );
    const uats = await oracle(
      `x.account_category = 'ch' and x.reporting_year between 2023 and 2024 and pe.is_uat`,
      [],
      'YEAR'
    );
    const uatLevel = 290000 + SECTORS_POPULATION;
    expect(perCapitaAllUats[0]!.y.eq(legacyDecimal(uats[0]!.amount).div(uatLevel))).toBe(true);
    // The legacy rule on the same seed, for the record (both wrong):
    const legacyDistinctValue = await pgClient!.query<{ total: string }>(
      `select sum(distinct t.population)::text as total from core.public_entities e
        join core.territories t on t.territorial_siruta_code = e.territorial_siruta_code where e.is_uat`
    );
    expect(Number(legacyDistinctValue.rows[0]!.total)).toBe(uatLevel + 700000 + 1716983);

    // per_capita with entity_types ['uat'] → the same UAT-level universe.
    const perCapitaUatType = await runSeries(
      baseFilter({ normalization: 'per_capita', entity_types: ['uat'] }),
      factors
    );
    const uatType = await oracle(
      `x.account_category = 'ch' and x.reporting_year between 2023 and 2024 and pe.entity_type = 'uat'`,
      [],
      'YEAR'
    );
    expect(perCapitaUatType[0]!.y.eq(legacyDecimal(uatType[0]!.amount).div(uatLevel))).toBe(true);

    // per_capita with entity_types ['admin_county_council'] → the county path
    // (kept): the counties those councils sit in → CJ county row 700000.
    // (There are no facts for 444, so the series is the CJ-council numerator = 0 rows.)
    const councilRepo = makeLegacyPopulationRepo(db!);
    const council = await councilRepo.scopedPopulation({
      kind: 'entityTypes',
      types: ['admin_county_council'],
    });
    expect(council._unsafeUnwrap()?.toString()).toBe('700000');

    // The municipality alone (no sector in the set) is NOT excluded: the
    // level-safe rule removes 179132 only when its sectors are present.
    const pmbOnly = await councilRepo.scopedPopulation({
      kind: 'entityTypes',
      types: ['uat'],
      isUat: true,
    });
    expect(pmbOnly._unsafeUnwrap()?.toString()).toBe(String(uatLevel));
    await pgClient!.query(
      `delete from core.public_entities where cui like '4179%' and cui <> '4179132'`
    );
    try {
      const withoutSectors = await councilRepo.scopedPopulation({ kind: 'allUats' });
      expect(withoutSectors._unsafeUnwrap()?.toString()).toBe(String(290000 + 1716983));
    } finally {
      for (const [siruta, name] of BUCHAREST_ROWS.slice(1)) {
        await pgClient!.query(
          `insert into core.public_entities (cui, name, entity_type, is_uat, territorial_siruta_code, territory_id, territorial_level, is_territorial_executive, tags)
           select $1, $2, 'uat', true, $3, t.id, t.level, true, '[{"tag":"kind::uat","ruleId":"R","confidence":9}]'
           from core.territories t where t.territorial_siruta_code=$3`,
          [`4${siruta}`, `Primaria ${name}`, siruta]
        );
      }
    }

    // entity_cuis naming a container AND its parts is NOT level-restricted
    // (the caller named them; documented double-count risk).
    const mixed = await councilRepo.scopedPopulation({
      kind: 'entities',
      cuis: ['4179132', '4179141', '444'],
    });
    expect(mixed._unsafeUnwrap()?.toString()).toBe(String(1716983 + 224764 + 700000));

    // per_capita with no entity filter → the LATEST country population (2023: 19,000,000).
    const perCapitaCountry = await runSeries(baseFilter({ normalization: 'per_capita' }), factors);
    expect(perCapitaCountry[0]!.y.eq(n2023.div(19000000))).toBe(true);

    // growth after normalization (EUR): 2023 → 0 (first), 2024 = (b-a)/a*100.
    const growth = await runSeries(
      baseFilter({ normalization: 'total_euro', show_period_growth: true }),
      factors
    );
    const a = n2023.div('4.9465');
    const b = n2024.div('4.9746');
    expect(growth[0]!.y.isZero()).toBe(true);
    expect(growth[1]!.y.eq(b.minus(a).div(a).mul(100))).toBe(true);
  });

  it('EXPLAIN: the aggregate prunes to the expected leaves', async () => {
    const compiled = legacyAggregateSql(
      cleanFilter(
        baseFilter({
          report_type: RT1,
          report_period: { type: 'YEAR', selection: { dates: ['2024'] } },
        })
      )._unsafeUnwrap(),
      () => undefined
    ).compile(db!);
    const plan = await pgClient!.query<Record<string, unknown>>(
      `explain (format json) ${compiled.sql}`,
      [...compiled.parameters]
    );
    const json = JSON.stringify(plan.rows[0]?.['QUERY PLAN']);
    const relations = [...json.matchAll(/"Relation Name":"([^"]+)"/gu)].map((m) => m[1]);
    console.log('[e2e] EXPLAIN relations (single-year, rt1, ch):', relations.join(', '));
    expect(relations).toEqual(['execution_line_items_y2024_rt1_ch']);

    const multi = legacyAggregateSql(
      cleanFilter(baseFilter())._unsafeUnwrap(),
      () => undefined
    ).compile(db!);
    const plan2 = await pgClient!.query<Record<string, unknown>>(
      `explain (format json) ${multi.sql}`,
      [...multi.parameters]
    );
    const rel2 = [
      ...JSON.stringify(plan2.rows[0]?.['QUERY PLAN']).matchAll(/"Relation Name":"([^"]+)"/gu),
    ].map((m) => m[1]);
    console.log('[e2e] EXPLAIN relations (2023..2024, omitted report_type, ch):', rel2.join(', '));
    // Omitted report_type = the parameterized IN over the three supported
    // literals: exactly the three `_rtN_ch` leaves per year. The year `_default`
    // leaves (where an unexpected report type lands), the `_rtN_vn` and the
    // `_rtN_default` leaves are all pruned.
    expect(new Set(rel2)).toEqual(
      new Set([
        'execution_line_items_y2023_rt1_ch',
        'execution_line_items_y2023_rt2_ch',
        'execution_line_items_y2023_rt3_ch',
        'execution_line_items_y2024_rt1_ch',
        'execution_line_items_y2024_rt2_ch',
        'execution_line_items_y2024_rt3_ch',
      ])
    );
    expect(rel2.some((r) => r?.endsWith('_default') === true)).toBe(false);
  });
});

describe('S1 native territory anchors and county presentation', () => {
  it('uses the canonical FK even when legacy SIRUTA is absent or disagrees', async () => {
    await db!.transaction().execute(async (trx) => {
      const repo = makeIdentityRepo(trx);
      const expected = await repo.territoryForCui('111');
      expect(expected.isOk() && expected.value?.name).toBe('Cluj-Napoca');
      await sql`update core.public_entities set territorial_siruta_code=null where cui='111'`.execute(
        trx
      );
      const missingLegacy = await repo.territoryForCui('111');
      expect(missingLegacy).toEqual(expected);
      await sql`update core.public_entities set territorial_siruta_code='12' where cui='111'`.execute(
        trx
      );
      const conflictingLegacy = await repo.territoryForCui('111');
      expect(conflictingLegacy).toEqual(expected);
      await sql`update core.public_entities set territorial_siruta_code='54975' where cui='111'`.execute(
        trx
      );
    });
  });

  it('selects the Bucharest county node once and preserves its missing population', async () => {
    await db!.transaction().execute(async (trx) => {
      const repo = makeTerritoryQueryRepo(trx);
      const before = await repo.listCountyRollups();
      const presentationBefore = await makeTerritoryRepo(trx).byCounty('B');
      expect(presentationBefore.isOk() && presentationBefore.value.length).toBe(7);
      expect(before.isOk() && before.value.find((r) => r.countyCode === 'B')).toMatchObject({
        population: 1716983,
        uatCount: 1,
      });
      const inserted = await sql<{ id: number }>`
        insert into core.territories (territorial_siruta_code,siruta_code,county_siruta_code,name,county_code,county_name,region,population,level,kind,territory_key)
        values ('403','403','403','Bucuresti county','B','Bucuresti','Bucuresti-Ilfov',2000000,'county','county','siruta:403') returning id
      `.execute(trx);
      const after = await repo.listCountyRollups();
      expect(await makeTerritoryRepo(trx).byCounty('B')).toEqual(presentationBefore);
      const population = await makeLegacyPopulationRepo(trx).scopedPopulation({
        kind: 'counties',
        codes: ['B', 'CJ'],
      });
      expect(population.isOk() && population.value?.toString()).toBe('2700000');
      expect(after.isOk() && after.value.find((r) => r.countyCode === 'B')).toMatchObject({
        population: 2000000,
        uatCount: 1,
      });
      await sql`update core.territories set population=null where id=${inserted.rows[0]!.id}`.execute(
        trx
      );
      const missing = await repo.listCountyRollups();
      expect(
        missing.isOk() && missing.value.find((r) => r.countyCode === 'B')?.population
      ).toBeNull();
      const unavailable = await legacyExecutionSeries(
        {
          aggregate: makeLegacyAnalyticsRepo(db!),
          factors: noFactors,
          population: makeLegacyPopulationRepo(trx),
        },
        [{ filter: baseFilter({ normalization: 'per_capita', county_codes: ['B', 'CJ'] }) }]
      );
      expect(unavailable._unsafeUnwrapErr().type).toBe('ServiceUnavailable');
      await sql`delete from core.territories where id=${inserted.rows[0]!.id}`.execute(trx);
    });
  });

  it('rejects a partial county scope instead of serving nominal values per capita', async () => {
    const result = await legacyExecutionSeries(
      {
        aggregate: makeLegacyAnalyticsRepo(db!),
        factors: noFactors,
        population: makeLegacyPopulationRepo(db!),
      },
      [{ filter: baseFilter({ normalization: 'per_capita', county_codes: ['CJ', 'XX'] }) }]
    );
    expect(result._unsafeUnwrapErr()).toMatchObject({ type: 'ServiceUnavailable' });
  });

  it('duplicate county nodes cannot mask a missing requested county', async () => {
    await db!.transaction().execute(async (trx) => {
      const inserted = await sql<{ id: number }>`
        insert into core.territories (territorial_siruta_code,siruta_code,county_siruta_code,name,county_code,county_name,region,population,level,kind,territory_key)
        values ('111111','CJ','12','Duplicate Cluj','CJ','Cluj','Nord-Vest',700000,'county','county','siruta:111111') returning id
      `.execute(trx);
      const result = await makeLegacyPopulationRepo(trx).scopedPopulation({
        kind: 'counties',
        codes: ['CJ', 'AB'],
      });
      expect(result.isOk() && result.value).toBeNull();
      await sql`delete from core.territories where id=${inserted.rows[0]!.id}`.execute(trx);
    });
  });

  it('virtual territory categories partition unknown and native rows consistently', async () => {
    await db!.transaction().execute(async (trx) => {
      const inserted = await sql<{ id: number }>`
        insert into core.territories (territorial_siruta_code,siruta_code,county_siruta_code,county_code,county_name,region,name,level,kind)
        values ('999001','999001','12','CJ','Cluj','Nord-Vest','Unknown level',null,null),
          ('999002','999002','12','CJ','Cluj','Nord-Vest','Unknown locality kind','locality',null),
          ('999003','999003','12','CJ','Cluj','Nord-Vest','Other locality','locality','commune') returning id
      `.execute(trx);
      const repo = makeTerritoryQueryRepo(trx);
      const all = (await repo.list({}, { first: 100 }))._unsafeUnwrap();
      for (const field of ['isUat', 'isCounty']) {
        const yes = (await repo.list({ [field]: { eq: true } }, { first: 100 }))._unsafeUnwrap();
        const no = (await repo.list({ [field]: { eq: false } }, { first: 100 }))._unsafeUnwrap();
        expect(yes.totalCount).toBe(field === 'isUat' ? 9 : 3);
        expect(yes.totalCount + no.totalCount).toBe(all.totalCount);
        const ids = [...yes.items, ...no.items].map((r) => r.id);
        expect(new Set(ids).size).toBe(all.totalCount);
        expect(no.items.map((r) => r.id)).toEqual(
          expect.arrayContaining(inserted.rows.map((r) => r.id))
        );
      }
      await sql`delete from core.territories where id in (${sql.join(inserted.rows.map((r) => r.id))})`.execute(
        trx
      );
    });
  });

  it('UAT search excludes the county before limiting and includes sector presentation', async () => {
    const repo = makeTerritoryRepo(db!);
    const clujCounty = await repo.byCounty('CJ');
    expect(clujCounty.isOk() && clujCounty.value.map((r) => r.name)).toEqual(['Cluj-Napoca']);
    const cluj = await repo.searchUat('Cluj', 100);
    expect(cluj.isOk() && cluj.value.map((r) => r.name)).toEqual(['Cluj-Napoca']);
    const sectors = await repo.searchUat('SECTORUL', 100);
    expect(sectors.isOk() && sectors.value.length).toBe(6);
  });
});

const rollbackTerritoryFixture = async (
  action: (trx: Kysely<ProdDatabase>) => Promise<void>
): Promise<void> => {
  const rollback = new Error('rollback isolated territory fixture');
  try {
    await db!.transaction().execute(async (trx) => {
      await action(trx);
      throw rollback;
    });
  } catch (error) {
    if (error !== rollback) throw error;
  }
};
const unionPopulation = async (
  trx: Kysely<ProdDatabase>,
  filter: Partial<LegacyAnalyticsFilter>
): Promise<string | null> => {
  const result = await entityPopulationUnionSql(
    cleanFilter(baseFilter(filter))._unsafeUnwrap()
  ).execute(trx);
  return result.rows[0]!.total;
};

describe('S1b administrative anchor population union', () => {
  it('retains canonical anchors without depending on snapshot population', async () => {
    await rollbackTerritoryFixture(async (trx) => {
      await sql`update core.territories set population=null`.execute(trx);
      const select = (codes: readonly string[]) =>
        selectedPopulationAnchorIdsSql(sql`
        select t.id, t.parent_id, t.level, t.territorial_siruta_code, t.population
        from unnest(${codes}::text[]) requested(code)
        left join core.territories t on t.territorial_siruta_code=requested.code
      `).execute(trx);
      const ids = await sql<{
        id: number;
        code: string;
      }>`select id, territorial_siruta_code as code from core.territories where territorial_siruta_code in ('12','54975','179132','179141','179150')`.execute(
        trx
      );
      const byCode = new Map(ids.rows.map((row) => [row.code, row.id]));
      expect((await select(['12', '54975', '12'])).rows[0]?.ids).toEqual([byCode.get('12')]);
      expect((await select(['179132', '179141', '179150'])).rows[0]?.ids).toEqual([
        byCode.get('179132'),
      ]);
      expect((await select(['179141', '179150'])).rows[0]?.ids).toEqual(
        [byCode.get('179141'), byCode.get('179150')].sort((a, b) => a! - b!)
      );
      expect((await select(['54975', 'missing'])).rows[0]?.ids).toBeNull();
      expect((await select([])).rows[0]?.ids).toBeNull();
      await sql`update core.territories set parent_id=id where territorial_siruta_code='54975'`.execute(
        trx
      );
      expect((await select(['54975'])).rows[0]?.ids).toBeNull();
    });
  });

  it('native ranking and aggregate timeseries honor an executive-only request after is_uat flips', async () => {
    await rollbackTerritoryFixture(async (trx) => {
      await sql`refresh materialized view budget.mv_execution_reported_annual`.execute(trx);
      await sql`update core.public_entities set is_uat=false, entity_type='admin_county_council',
        territory_id=(select id from core.territories where territorial_siruta_code='12') where cui='111'`.execute(
        trx
      );
      const repo = makeBudgetRepo(trx);
      const ranking = (
        await repo.rankEntities({
          year: 2024,
          frequency: 'YEAR',
          reportType: 'EXECUTION_DETAILED',
          metric: 'EXPENSE',
          normalization: 'PER_CAPITA',
          limit: 50,
          entityCuis: ['111'],
          isTerritorialExecutive: true,
        })
      )._unsafeUnwrap();
      expect(ranking).toHaveLength(1);
      expect(ranking[0]!.population).toBe(700000);
      expect(ranking[0]!.perCapita).not.toBeNull();
      const series = (
        await repo.aggregateTimeseries({
          yearFrom: 2024,
          yearTo: 2024,
          frequency: 'YEAR',
          reportType: 'EXECUTION_DETAILED',
          metric: 'EXPENSE',
          normalization: 'TOTAL',
          isTerritorialExecutive: true,
        })
      )._unsafeUnwrap();
      expect(series).toHaveLength(1);
      const noExecutives = (
        await repo.rankEntities({
          year: 2024,
          frequency: 'YEAR',
          reportType: 'EXECUTION_DETAILED',
          metric: 'EXPENSE',
          normalization: 'TOTAL',
          limit: 50,
          entityCuis: ['111'],
          isTerritorialExecutive: false,
        })
      )._unsafeUnwrap();
      expect(noExecutives).toEqual([]);
    });
  });

  it('retains selected ancestors and equal-valued distinct siblings, not population DISTINCT', async () => {
    await rollbackTerritoryFixture(async (trx) => {
      expect(await unionPopulation(trx, { is_territorial_executive: true })).toBe('2416983');
      expect(
        await unionPopulation(trx, { is_territorial_executive: true, entity_cuis: ['111', '444'] })
      ).toBe('700000');
      expect(
        await unionPopulation(trx, {
          is_territorial_executive: true,
          entity_cuis: ['4179132', '4179141', '4179150'],
        })
      ).toBe('1716983');
      expect(
        await unionPopulation(trx, {
          is_territorial_executive: true,
          entity_cuis: ['4179141', '4179150'],
        })
      ).toBe('515271');
      await sql`update core.territories set population=224764 where territorial_siruta_code='179150'`.execute(
        trx
      );
      expect(
        await unionPopulation(trx, {
          is_territorial_executive: true,
          entity_cuis: ['4179141', '4179150'],
        })
      ).toBe('449528');
    });
  });

  it('preserves old-field-only overlap while the new field intersects types and both booleans', async () => {
    await rollbackTerritoryFixture(async (trx) => {
      const repo = makeLegacyPopulationRepo(trx);
      const oldFilter = cleanFilter(
        baseFilter({ entity_types: ['uat', 'admin_county_council'], is_uat: true })
      )._unsafeUnwrap();
      // Legacy's mixed county-council type shortcut selects its counties only.
      expect(
        (await repo.scopedPopulation(resolvePopulationScope(oldFilter)))._unsafeUnwrap()?.toString()
      ).toBe('700000');
      const newFilter = { ...oldFilter, isTerritorialExecutive: true };
      expect(
        (await repo.scopedPopulation(resolvePopulationScope(newFilter)))._unsafeUnwrap()?.toString()
      ).toBe('2416983');
      expect(
        await unionPopulation(trx, { is_territorial_executive: true, is_uat: false })
      ).toBeNull();
      await sql`update core.public_entities set is_uat=false where cui='444'`.execute(trx);
      expect(await unionPopulation(trx, { is_territorial_executive: true, is_uat: false })).toBe(
        '700000'
      );
      expect(
        await unionPopulation(trx, {
          is_territorial_executive: false,
          entity_types: ['admin_county_council'],
        })
      ).toBeNull();
      expect(
        await unionPopulation(trx, { is_territorial_executive: true, entity_types: ['education'] })
      ).toBeNull();
      expect(
        await unionPopulation(trx, { is_territorial_executive: false, entity_types: ['education'] })
      ).toBe('270000');
      expect(
        await unionPopulation(trx, {
          is_territorial_executive: false,
          is_uat: true,
          entity_cuis: ['222'],
        })
      ).toBeNull();
    });
  });

  it('applies regions, exclusions, search, tags and population bounds with the numerator predicates', async () => {
    await rollbackTerritoryFixture(async (trx) => {
      expect(
        await unionPopulation(trx, { is_territorial_executive: true, regions: ['Nord-Vest'] })
      ).toBe('700000');
      expect(
        await unionPopulation(trx, {
          is_territorial_executive: true,
          exclude: { entity_cuis: ['444'], county_codes: ['B'] },
        })
      ).toBe('290000');
      expect(
        await unionPopulation(trx, { is_territorial_executive: true, search: 'Cluj-Napoca' })
      ).toBe('290000');
      expect(
        await unionPopulation(trx, {
          is_territorial_executive: true,
          tags: ['kind::uat'],
          regions: ['Nord-Vest'],
        })
      ).toBe('290000');
      expect(
        await unionPopulation(trx, {
          is_territorial_executive: true,
          max_population: 300000,
          regions: ['Nord-Vest'],
        })
      ).toBe('290000');
      expect(
        await unionPopulation(trx, {
          is_territorial_executive: false,
          exclude: { entity_cuis: ['333'] },
        })
      ).toBe('270000');
    });
  });

  it('fails on missing anchors, broken roots and cycles, without requiring covered-child population', async () => {
    await rollbackTerritoryFixture(async (trx) => {
      expect(
        await unionPopulation(trx, { is_territorial_executive: false, entity_cuis: ['333'] })
      ).toBeNull();
      await sql`update core.territories set population=null where territorial_siruta_code='54975'`.execute(
        trx
      );
      expect(
        await unionPopulation(trx, { is_territorial_executive: true, entity_cuis: ['111', '444'] })
      ).toBe('700000');
      expect(
        await unionPopulation(trx, { is_territorial_executive: true, entity_cuis: ['111'] })
      ).toBeNull();
      await sql`update core.territories set population=0 where territorial_siruta_code='12'`.execute(
        trx
      );
      expect(
        await unionPopulation(trx, { is_territorial_executive: true, entity_cuis: ['111', '444'] })
      ).toBeNull();
      await sql`update core.territories set population=null where territorial_siruta_code='12'`.execute(
        trx
      );
      expect(
        await unionPopulation(trx, { is_territorial_executive: true, entity_cuis: ['111', '444'] })
      ).toBeNull();
    });
    await rollbackTerritoryFixture(async (trx) => {
      await sql`update core.territories set parent_id=null where territorial_siruta_code='54975'`.execute(
        trx
      );
      expect(
        await unionPopulation(trx, { is_territorial_executive: true, entity_cuis: ['111', '444'] })
      ).toBeNull();
    });
    await rollbackTerritoryFixture(async (trx) => {
      await sql`update core.territories set parent_id=(select id from core.territories where territorial_siruta_code='54975') where territorial_siruta_code='12'`.execute(
        trx
      );
      expect(
        await unionPopulation(trx, { is_territorial_executive: true, entity_cuis: ['111', '444'] })
      ).toBeNull();
    });
  });

  it('applies territory discovery guards before direct-name matches and limits', async () => {
    await rollbackTerritoryFixture(async (trx) => {
      await sql`insert into core.territories (name,level,kind,territory_key) values ('Buc','region','development_region','nuts:RO11')`.execute(
        trx
      );
      await sql`insert into core.territories (territorial_siruta_code,name,level,kind,territory_key,county_code) values ('403','Bucu','county','county','siruta:403','B')`.execute(
        trx
      );
      const result = await makeBudgetDiscoveryRepo(trx).resolve('territory', 'Buc', 1);
      expect(result.isOk()).toBe(true);
      if (result.isErr()) throw new Error(result.error.message);
      expect(result.value).toHaveLength(1);
      expect(BUCHAREST_ROWS.map(([siruta]) => siruta)).toContain(result.value[0]?.value);
    });
  });

  it('keeps PMB fiscal representation and executive union stable across the real L2 shape', async () => {
    await rollbackTerritoryFixture(async (trx) => {
      const representative = async (county: string) =>
        (
          await sql<{
            cui: string | null;
          }>`select ${countyExecutiveCuiSql(sql`${county}`)} as cui`.execute(trx)
        ).rows[0]!.cui;
      expect(await representative('B')).toBe('4179132');
      expect(await representative('CJ')).toBe('444');
      await sql`insert into core.territories (name,level,kind,territory_key) values ('Romania','country','country','nuts:RO')`.execute(
        trx
      );
      expect(
        await unionPopulation(trx, { is_territorial_executive: true, entity_cuis: ['4179132'] })
      ).toBeNull();
      await sql`insert into core.territories (name,level,kind,territory_key,parent_id) select 'Test region','region','development_region','nuts:RO11',id from core.territories where territory_key='nuts:RO'`.execute(
        trx
      );
      await sql`update core.territories set parent_id=(select id from core.territories where territory_key='nuts:RO11') where level='county'`.execute(
        trx
      );
      await sql`insert into core.territories (territorial_siruta_code,siruta_code,name,county_code,level,kind,territory_key,parent_id,population)
        select '403','B','B county','B','county','county','siruta:403',id,2000000 from core.territories where territory_key='nuts:RO11'`.execute(
        trx
      );
      expect(
        await unionPopulation(trx, { is_territorial_executive: true, entity_cuis: ['4179132'] })
      ).toBeNull();
      await sql`update core.territories set parent_id=(select id from core.territories where territorial_siruta_code='403') where territorial_siruta_code='179132'`.execute(
        trx
      );
      await sql`update core.public_entities set is_uat=false where cui='444'`.execute(trx);
      // Even rewritten legacy code cannot change the stable PMB executive lookup.
      await sql`update core.territories set siruta_code='changed' where territorial_siruta_code='179132'`.execute(
        trx
      );
      expect(await representative('B')).toBe('4179132');
      expect(await unionPopulation(trx, { is_territorial_executive: true })).toBe('2416983');
      expect(await unionPopulation(trx, { is_territorial_executive: true, is_uat: false })).toBe(
        '700000'
      );
      await sql`insert into core.public_entities (cui,name,is_uat,is_territorial_executive,territory_id) select '9999','Duplicate executive',true,true,id from core.territories where territorial_siruta_code='179132'`.execute(
        trx
      );
      expect(await representative('B')).toBeNull();
    });
  });
});

const groupedQuery = (
  filter: Partial<LegacyAnalyticsFilter> = {},
  overrides: Partial<GroupedQuery> = {}
): GroupedQuery => ({
  filter: cleanFilter(baseFilter(filter))._unsafeUnwrap(),
  moneyMultipliers: new Map([
    [2023, legacyDecimal(1)],
    [2024, legacyDecimal(1)],
  ]),
  mode: 'total',
  requirePopulation: false,
  limit: 50,
  offset: 0,
  sort: { by: 'AMOUNT', order: 'DESC' },
  ...overrides,
});

describe('native grouped analytics over the real scrapper DDL', () => {
  it('retains nominal entity money and classification counts against independent SQL', async () => {
    const deps = {
      grouped: makeGroupedAnalyticsRepo(db!),
      factors: noFactors,
      population: makeLegacyPopulationRepo(db!),
    };
    const entities = (await groupedEntityAnalytics(deps, { filter: baseFilter() }))._unsafeUnwrap();
    const classified = (
      await groupedClassificationAnalytics(deps, { filter: baseFilter() })
    )._unsafeUnwrap();
    const independent = await pgClient!.query<{ cui: string; amount: string; count: string }>(
      `
      select entity_cui as cui, sum(ytd_amount)::text as amount, count(*)::text as count
      from budget.execution_line_items where reporting_year between 2023 and 2024 and is_yearly
        and account_category='ch' and report_type in ($1,$2) group by entity_cui order by sum(ytd_amount) desc, entity_cui`,
      [RT1, RT2]
    );
    expect(entities.nodes.map((r) => [r.entity_cui, r.total_amount.toString()])).toEqual(
      independent.rows.map((r) => [r.cui, legacyDecimal(r.amount).toString()])
    );
    expect(
      classified.nodes.reduce((sum, r) => sum.plus(r.amount), legacyDecimal(0)).toFixed(2)
    ).toBe(independent.rows.reduce((sum, r) => sum.plus(r.amount), legacyDecimal(0)).toFixed(2));
    expect(classified.nodes.reduce((sum, r) => sum + r.count, 0)).toBe(
      independent.rows.reduce((sum, r) => sum + Number(r.count), 0)
    );
    expect(entities.nodes.find((r) => r.entity_cui === '222')?.per_capita_amount).toBeNull();
  });

  it('counts independently on zero-limit and out-of-range pages', async () => {
    const repo = makeGroupedAnalyticsRepo(db!);
    for (const pagination of [{ limit: 0 }, { offset: 999 }]) {
      const result = (await repo.entities(groupedQuery({}, pagination)))._unsafeUnwrap();
      expect(result.nodes).toEqual([]);
      expect(result.pageInfo.totalCount).toBe(3);
    }
  });

  it('keeps unknown classification codes without catalog joins', async () => {
    await rollbackTerritoryFixture(async (trx) => {
      await sql`update budget.execution_line_items set functional_code='99.99.99', functional_name='Uncatalogued observation', economic_code=null, economic_name=null where entity_cui='333'`.execute(
        trx
      );
      const result = await groupedAnalyticsSql(
        'classification',
        groupedQuery(),
        () => undefined
      ).execute(trx);
      expect(
        result.rows.some(
          (r) =>
            r.functional_code === '99.99.99' &&
            r.functional_name === 'Uncatalogued observation' &&
            r.economic_code === null
        )
      ).toBe(true);
    });
  });

  it('retains an orphan identity, supports fallback CUI search, and checks coverage before paging', async () => {
    await rollbackTerritoryFixture(async (trx) => {
      await sql`update budget.execution_line_items set entity_cui='777' where entity_cui='333'`.execute(
        trx
      );
      await sql`insert into core.organizations(cui,name,first_seen_source,privacy_class) values('777','777','budget','public')`.execute(
        trx
      );
      const nominal = await groupedAnalyticsSql(
        'entity',
        groupedQuery({ search: '777' }),
        () => undefined
      ).execute(trx);
      expect(nominal.rows[0]?.entity_cui).toBe('777');
      expect(nominal.rows[0]?.entity_name).toBe('777');
      expect(nominal.rows[0]?.population).toBeNull();
      for (const pagination of [{ limit: 0 }, { offset: 999 }]) {
        const unavailable = await groupedAnalyticsSql(
          'entity',
          groupedQuery({}, { mode: 'per_capita', requirePopulation: true, ...pagination }),
          () => undefined
        ).execute(trx);
        expect(unavailable.rows[0]?.missing_coverage).toBe(true);
      }
      const narrowed = await groupedAnalyticsSql(
        'entity',
        groupedQuery(
          { is_territorial_executive: true },
          { mode: 'per_capita', requirePopulation: true }
        ),
        () => undefined
      ).execute(trx);
      expect(narrowed.rows[0]?.missing_coverage).toBe(false);
      expect(narrowed.rows[0]?.entity_cui).toBe('111');
      await sql`delete from core.organizations where cui='777'`.execute(trx);
      const absent = await groupedAnalyticsSql(
        'entity',
        groupedQuery({ search: '777' }),
        () => undefined
      ).execute(trx);
      expect(absent.rows[0]?.entity_name).toBe('777');
    });
  });

  it('withholds restricted organization identity even with a PE name, without removing classification money', async () => {
    await rollbackTerritoryFixture(async (trx) => {
      await sql`insert into core.organizations(cui,name,first_seen_source,privacy_class) values('111','Restricted evidence','test','restricted')`.execute(
        trx
      );
      const entity = await groupedAnalyticsSql(
        'entity',
        groupedQuery({ entity_cuis: ['111'] }),
        () => undefined
      ).execute(trx);
      expect(entity.rows[0]?.total_count).toBe('0');
      const classification = await groupedAnalyticsSql(
        'classification',
        groupedQuery({ entity_cuis: ['111'] }),
        () => undefined
      ).execute(trx);
      expect(Number(classification.rows[0]?.total_count)).toBeGreaterThan(0);
      // Fault injection: generated types admit NULL, so fail closed even after schema corruption.
      await sql`alter table core.organizations alter column privacy_class drop not null`.execute(
        trx
      );
      await sql`update core.organizations set privacy_class=null where cui='111'`.execute(trx);
      expect(
        (
          await groupedAnalyticsSql(
            'entity',
            groupedQuery({ entity_cuis: ['111'] }),
            () => undefined
          ).execute(trx)
        ).rows[0]?.total_count
      ).toBe('0');
    });
  });

  it('does not use withheld identities as search keys on aggregate roots', async () => {
    await rollbackTerritoryFixture(async (trx) => {
      await sql`update budget.execution_line_items set entity_cui='1234567890123' where entity_cui='333'`.execute(
        trx
      );
      await sql`insert into core.organizations(cui,name,first_seen_source,privacy_class) values
        ('1234567890123','1234567890123','test','public'),('111','Restricted evidence','test','restricted')`.execute(
        trx
      );
      for (const search of ['1234567890123', '111']) {
        for (const grouping of ['entity', 'classification'] as const) {
          const result = await groupedAnalyticsSql(
            grouping,
            groupedQuery({ search }),
            () => undefined
          ).execute(trx);
          expect(result.rows[0]?.total_count).toBe('0');
        }
      }
      // Aggregate totals without an identity search retain the source money.
      const total = await groupedAnalyticsSql(
        'classification',
        groupedQuery(),
        () => undefined
      ).execute(trx);
      expect(Number(total.rows[0]?.total_count)).toBeGreaterThan(0);
    });
  });

  it('divides each year before summing, exposes no single population for differing years', async () => {
    const populations = () =>
      sql`select id as territory_id, y.year, y.population from core.territories cross join (values (2023,100), (2024,200)) y(year,population)`;
    const result = await groupedAnalyticsSql(
      'entity',
      groupedQuery({ entity_cuis: ['111'] }, { mode: 'per_capita', requirePopulation: true }),
      () => undefined,
      populations
    ).execute(db!);
    const independent = await oracle(
      `x.entity_cui='111' and x.account_category='ch' and x.reporting_year between 2023 and 2024`,
      [],
      'YEAR'
    );
    const expected = independent.reduce(
      (sum, row) => sum.plus(legacyDecimal(row.amount).div(row.year === 2023 ? 100 : 200)),
      legacyDecimal(0)
    );
    expect(legacyDecimal(result.rows[0]!.amount!).toFixed(2)).toBe(expected.toFixed(2));
    expect(result.rows[0]?.population).toBeNull();
    const missingYear = () =>
      sql`select id as territory_id, 2023 as year, 100 as population from core.territories`;
    const unavailable = await groupedAnalyticsSql(
      'entity',
      groupedQuery(
        { entity_cuis: ['111'] },
        { mode: 'per_capita', requirePopulation: true, limit: 0 }
      ),
      () => undefined,
      missingYear
    ).execute(db!);
    expect(unavailable.rows[0]?.missing_coverage).toBe(true);
  });
});

describe('native grouped adversarial regressions', () => {
  it('changes rank only after yearly normalization and applies primary bounds after per-capita division', async () => {
    await rollbackTerritoryFixture(async (trx) => {
      // Exactly 100k in 2023 for 111 and 150k in 2024 for 222, regardless of
      // the seed's unequal fact counts. Division happens only in this test fixture.
      await sql`with counts as (
        select entity_cui, reporting_year, count(*) as n
        from budget.execution_line_items where is_yearly and account_category='ch'
          and report_type in (${RT1},${RT2}) group by entity_cui, reporting_year
      ) update budget.execution_line_items x set ytd_amount = case
          when x.entity_cui='111' and x.reporting_year=2023 then 100000::numeric / c.n
          when x.entity_cui='222' and x.reporting_year=2024 then 150000::numeric / c.n else 0 end
        from counts c where c.entity_cui=x.entity_cui and c.reporting_year=x.reporting_year`.execute(
        trx
      );
      await sql`update core.public_entities set is_territorial_executive=true where cui='222'`.execute(
        trx
      );
      const scope = { entity_cuis: ['111', '222'] };
      const nominal = await groupedAnalyticsSql(
        'entity',
        groupedQuery(scope),
        () => undefined
      ).execute(trx);
      expect(nominal.rows[0]?.entity_cui).toBe('222');
      const factors = new Map([
        [2023, legacyDecimal(10)],
        [2024, legacyDecimal(1)],
      ]);
      const normalized = await groupedAnalyticsSql(
        'entity',
        groupedQuery(scope, { moneyMultipliers: factors }),
        () => undefined
      ).execute(trx);
      expect(normalized.rows[0]?.entity_cui).toBe('111');
      const threshold = 1;
      const actual = await groupedAnalyticsSql(
        'entity',
        groupedQuery(
          { ...scope, aggregate_min_amount: threshold },
          {
            moneyMultipliers: factors,
            mode: 'per_capita',
            requirePopulation: true,
          }
        ),
        () => undefined
      ).execute(trx);
      const independent = await sql<{ cui: string; amount: string }>`
        select x.entity_cui as cui, sum(x.ytd_amount * case when x.reporting_year=2023 then 10 else 1 end / t.population)::text as amount
        from budget.execution_line_items x join core.public_entities e on e.cui=x.entity_cui
        join core.territories t on t.id=e.territory_id
        where x.entity_cui in ('111','222') and x.reporting_year between 2023 and 2024
          and x.report_type in (${RT1},${RT2}) and x.account_category='ch' and x.is_yearly
        group by x.entity_cui
        having sum(x.ytd_amount * case when x.reporting_year=2023 then 10 else 1 end / t.population) >= ${threshold}::numeric
        order by sum(x.ytd_amount * case when x.reporting_year=2023 then 10 else 1 end / t.population) desc, x.entity_cui
      `.execute(trx);
      expect(independent.rows).toHaveLength(1);
      expect(
        actual.rows.map((row) => [row.entity_cui, legacyDecimal(row.amount!).toFixed(2)])
      ).toEqual(independent.rows.map((row) => [row.cui, legacyDecimal(row.amount).toFixed(2)]));
    });
  });

  it('uses stable ties and NULLS LAST in both sort directions', async () => {
    await rollbackTerritoryFixture(async (trx) => {
      await sql`update budget.execution_line_items set ytd_amount=0`.execute(trx);
      for (const order of ['ASC', 'DESC'] as const) {
        const ties = await groupedAnalyticsSql(
          'entity',
          groupedQuery({}, { sort: { by: 'AMOUNT', order } }),
          () => undefined
        ).execute(trx);
        expect(ties.rows.map((row) => row.entity_cui)).toEqual(['111', '222', '333']);
        const nullable = await groupedAnalyticsSql(
          'entity',
          groupedQuery({}, { sort: { by: 'POPULATION', order } }),
          () => undefined
        ).execute(trx);
        expect(nullable.rows.map((row) => row.entity_cui)).toEqual(['111', '222', '333']);
      }
    });
  });

  it('checks native grouped scope completeness before hiding an off-page group', async () => {
    await rollbackTerritoryFixture(async (trx) => {
      await sql`update core.public_entities set is_territorial_executive=true, territory_id=null where cui='222'`.execute(
        trx
      );
      const query = cleanFilter(baseFilter({ entity_cuis: ['111', '222'] }))._unsafeUnwrap();
      const scope = resolveGroupedPopulationScope(query);
      expect(scope.kind).toBe('entityUnion');
      const population = await makeLegacyPopulationRepo(trx).scopedPopulation(scope);
      expect(population._unsafeUnwrap()).toBeNull();
      const calls: unknown[] = [];
      const result = await groupedClassificationAnalytics(
        {
          grouped: {
            entities: () => Promise.reject(new Error('unused')),
            classifications: (q) => {
              calls.push(q);
              return Promise.reject(new Error('must not run'));
            },
          },
          factors: noFactors,
          population: makeLegacyPopulationRepo(trx),
        },
        {
          filter: baseFilter({
            entity_cuis: ['111', '222'],
            normalization: 'per_capita',
            aggregate_min_amount: 999999999,
          }),
          limit: 0,
        }
      );
      expect(result.isErr()).toBe(true);
      expect(calls).toHaveLength(0);
      const cluj = await sql<{
        id: number;
      }>`select id from core.territories where territorial_siruta_code='54975'`.execute(trx);
      const requested = await geographicPopulationUnionSql({
        kind: 'territoriesUnion',
        ids: [cluj.rows[0]!.id, 99999999],
      }).execute(trx);
      expect(requested.rows[0]?.total).toBeNull();
    });
  });

  it('keeps the full explicit geographic denominator and suppresses selected descendants', async () => {
    const cluj = await sql<{
      id: number;
    }>`select id from core.territories where territorial_siruta_code in ('12','54975')`.execute(
      db!
    );
    const query = cleanFilter(
      baseFilter({ county_codes: ['CJ'], search: 'No matching name' })
    )._unsafeUnwrap();
    expect(resolveGroupedPopulationScope(query)).toEqual({ kind: 'countiesUnion', codes: ['CJ'] });
    expect(
      (
        await geographicPopulationUnionSql({
          kind: 'territoriesUnion',
          ids: cluj.rows.map((row) => row.id),
        }).execute(db!)
      ).rows[0]?.total
    ).toBe('700000');
  });

  it('rejects ambiguous county nodes while deduplicating repeated requested keys', async () => {
    expect(
      (
        await geographicPopulationUnionSql({ kind: 'countiesUnion', codes: ['CJ', 'CJ'] }).execute(
          db!
        )
      ).rows[0]?.total
    ).toBe('700000');
    await rollbackTerritoryFixture(async (trx) => {
      await sql`insert into core.territories(territorial_siruta_code,siruta_code,name,county_code,county_name,region,population,level,kind,territory_key)
        values('99999','99999','Ambiguous county','CJ','Cluj','Nord-Vest',700000,'county','county','test:ambiguous-county')`.execute(
        trx
      );
      expect(
        (await geographicPopulationUnionSql({ kind: 'countiesUnion', codes: ['CJ'] }).execute(trx))
          .rows[0]?.total
      ).toBeNull();
    });
  });

  it('does not apply any population arithmetic to GDP percentage', async () => {
    await rollbackTerritoryFixture(async (trx) => {
      await sql`update core.territories set population=null`.execute(trx);
      const result = await groupedAnalyticsSql(
        'entity',
        groupedQuery(
          {},
          {
            mode: 'percent_gdp',
            moneyMultipliers: new Map([
              [2023, legacyDecimal('0.001')],
              [2024, legacyDecimal('0.002')],
            ]),
          }
        ),
        () => undefined
      ).execute(trx);
      expect(result.rows[0]?.missing_coverage).toBe(false);
      expect(result.rows.every((row) => row.per_capita_amount === null)).toBe(true);
    });
  });

  it('gates both organization and identifier privacy independently', async () => {
    await rollbackTerritoryFixture(async (trx) => {
      const inserted = await sql<{
        org_id: string;
      }>`insert into core.organizations(cui,name,first_seen_source,privacy_class) values('888','Public organization','test','public') returning org_id::text`.execute(
        trx
      );
      const id = inserted.rows[0]!.org_id;
      await sql`insert into core.organization_identifiers(scheme,value,org_id,source,privacy_class) values
        ('test','public-id',${id}::bigint,'test','public'),('test','restricted-id',${id}::bigint,'test','restricted')`.execute(
        trx
      );
      const repo = makeIdentityRepo(trx);
      expect((await repo.getIdentifiers(id))._unsafeUnwrap().map((row) => row.value)).toEqual([
        'public-id',
      ]);
      await sql`alter table core.organization_identifiers alter column privacy_class drop not null`.execute(
        trx
      );
      await sql`update core.organization_identifiers set privacy_class=null where value='restricted-id'`.execute(
        trx
      );
      expect((await repo.getIdentifiers(id))._unsafeUnwrap().map((row) => row.value)).toEqual([
        'public-id',
      ]);
      await sql`update core.organizations set privacy_class='restricted' where cui='888'`.execute(
        trx
      );
      expect((await repo.getIdentifiers(id))._unsafeUnwrap()).toEqual([]);
      await sql`alter table core.organizations alter column privacy_class drop not null`.execute(
        trx
      );
      await sql`update core.organizations set privacy_class=null where cui='888'`.execute(trx);
      expect((await repo.getIdentifiers(id))._unsafeUnwrap()).toEqual([]);
    });
  });

  it('matches direct source sums through representative conditional joins and funding mapping', async () => {
    const cases: readonly [Partial<LegacyAnalyticsFilter>, string][] = [
      [
        { search: 'iasi', tags: ['kind::school'] },
        `pe.name ilike '%iasi%' and pe.tags @> '[{"tag":"kind::school"}]'`,
      ],
      [
        { exclude: { regions: ['Nord-Vest'] } },
        `(tt.region is null or tt.region not in ('Nord-Vest'))`,
      ],
      [
        { county_codes: ['CJ'], min_population: 100000 },
        `tt.county_code='CJ' and tt.population >= 100000`,
      ],
      [{ funding_source_ids: ['2'] }, `x.funding_source_id=3`],
      [
        { main_creditor_cui: '111', budget_sector_ids: ['5'], program_codes: ['P1'] },
        `x.main_creditor_cui='111' and x.budget_sector_id=5 and x.program_code='P1'`,
      ],
      [
        { economic_prefixes: ['10'], exclude: { functional_prefixes: ['51'] } },
        `x.economic_code like '10%' and x.functional_code not like '51%'`,
      ],
    ];
    const repo = makeGroupedAnalyticsRepo(db!);
    for (const [filter, where] of cases) {
      const expected = await oracle(
        `x.account_category='ch' and x.reporting_year between 2023 and 2024 and ${where}`,
        [],
        'YEAR'
      );
      const expectedTotal = expected.reduce((sum, row) => sum.plus(row.amount), legacyDecimal(0));
      const entities = (await repo.entities(groupedQuery(filter)))._unsafeUnwrap();
      const classifications = (await repo.classifications(groupedQuery(filter)))._unsafeUnwrap();
      for (const page of [entities, classifications])
        expect(
          page.nodes.reduce((sum, row) => sum.plus(row.amount), legacyDecimal(0)).toFixed(2)
        ).toBe(expectedTotal.toFixed(2));
    }
  });
});

/** The map reader with one question. */
const mapAmounts = async (query: LegacyAggregateQuery, granularity: 'UAT' | 'County') =>
  (await makeBudgetMapRepo(db!).yearlyAmounts([query], granularity)).map(([rows]) => rows!);

describe('native map execution aggregation', () => {
  it('preserves executive county execution totals when council UAT flags change', async () => {
    await rollbackTerritoryFixture(async (trx) => {
      await sql`update budget.execution_line_items set entity_cui='444' where entity_cui='222'`.execute(
        trx
      );
      const read = async (isUat?: boolean) =>
        (
          await mapAnalyticsSql(
            cleanFilter(
              baseFilter({
                entity_cuis: ['111', '444'],
                is_territorial_executive: true,
                is_uat: isUat,
              })
            )._unsafeUnwrap(),
            'County',
            () => undefined
          ).execute(trx)
        ).rows;
      const independent = (
        await sql<{ year: number; amount: string; hall: string; council: string }>`
        select reporting_year as year, sum(ytd_amount)::text as amount,
          sum(ytd_amount) filter (where entity_cui='111')::text as hall,
          sum(ytd_amount) filter (where entity_cui='444')::text as council
        from budget.execution_line_items where entity_cui in ('111','444')
          and reporting_year between 2023 and 2024 and is_yearly and account_category='ch'
          and report_type in (${RT1},${RT2}) group by reporting_year order by reporting_year
      `.execute(trx)
      ).rows;
      expect(independent).toHaveLength(2);
      expect(independent.every((row) => legacyDecimal(row.council).greaterThan(0))).toBe(true);
      const before = await read();
      expect(before.map((row) => [row.territory_code, row.year, row.amount])).toEqual(
        independent.map((row) => ['CJ', row.year, row.amount])
      );
      await sql`update core.public_entities set is_uat=false where cui='444'`.execute(trx);
      expect(await read()).toEqual(before);
      expect((await read(true)).map((row) => [row.territory_code, row.year, row.amount])).toEqual(
        independent.map((row) => ['CJ', row.year, row.hall])
      );
      expect((await read(false)).map((row) => [row.territory_code, row.year, row.amount])).toEqual(
        independent.map((row) => ['CJ', row.year, row.council])
      );
    });
  });

  it('retains exact yearly amounts and unresolved anchors without dropping facts', async () => {
    const rows = (
      await mapAmounts(cleanFilter(baseFilter())._unsafeUnwrap(), 'County')
    )._unsafeUnwrap();
    const expected = await oracle(
      "x.account_category='ch' and x.reporting_year between 2023 and 2024",
      [],
      'YEAR'
    );
    for (const year of [2023, 2024]) {
      const actual = rows
        .filter((r) => r.year === year)
        .reduce((sum, r) => sum.plus(r.nominalAmount), legacyDecimal(0));
      expect(actual.toString()).toBe(
        legacyDecimal(expected.find((r) => r.year === year)!.amount).toString()
      );
    }
    expect(rows.filter((r) => r.coverage === 'unresolved')).toHaveLength(2);
    expect(rows.filter((r) => r.coverage === 'mapped').map((r) => r.territoryCode)).toEqual([
      'CJ',
      'CJ',
      'IS',
      'IS',
    ]);
  });

  it('includes PMB, sector creditors and county institutions in county totals independently of UAT presentation', async () => {
    await rollbackTerritoryFixture(async (trx) => {
      await sql`update core.public_entities set territory_id=(select id from core.territories where territorial_siruta_code='179132') where cui='111'`.execute(
        trx
      );
      await sql`update core.public_entities set territory_id=(select id from core.territories where territorial_siruta_code='179141') where cui='222'`.execute(
        trx
      );
      await sql`update core.public_entities set territory_id=(select id from core.territories where territorial_siruta_code='12') where cui='333'`.execute(
        trx
      );
      const q = cleanFilter(baseFilter())._unsafeUnwrap();
      const counties = (await mapAnalyticsSql(q, 'County', () => undefined).execute(trx)).rows;
      const uats = (await mapAnalyticsSql(q, 'UAT', () => undefined).execute(trx)).rows;
      expect(counties.every((r) => r.coverage === 'mapped')).toBe(true);
      expect(counties.map((r) => r.territory_code)).toEqual(['B', 'B', 'CJ', 'CJ']);
      expect(uats.filter((r) => r.coverage === 'mapped').map((r) => r.territory_code)).toEqual([
        '179141',
        '179141',
      ]);
      expect(uats.filter((r) => r.coverage === 'outside_view')).toHaveLength(2);
      for (const year of [2023, 2024]) {
        const expected = (
          await sql<{
            amount: string;
          }>`select sum(ytd_amount)::text amount from budget.execution_line_items where entity_cui in ('111','222') and reporting_year=${year} and is_yearly and account_category='ch' and report_type in (${RT1},${RT2})`.execute(
            trx
          )
        ).rows[0]!.amount;
        expect(
          legacyDecimal(
            counties.find((r) => r.territory_code === 'B' && r.year === year)!.amount!
          ).toString()
        ).toBe(legacyDecimal(expected).toString());
      }
    });
  });

  it('does not multiply facts when county identity is ambiguous', async () => {
    await rollbackTerritoryFixture(async (trx) => {
      await sql`insert into core.territories(territorial_siruta_code,siruta_code,name,county_code,county_name,region,population,level,kind,territory_key) values('99999','99999','Ambiguous county','CJ','Cluj','Nord-Vest',700000,'county','county','test:map-ambiguous-county')`.execute(
        trx
      );
      const q = cleanFilter(baseFilter({ entity_cuis: ['111'] }))._unsafeUnwrap();
      const rows = (await mapAnalyticsSql(q, 'County', () => undefined).execute(trx)).rows;
      expect(rows).toHaveLength(2);
      expect(rows.every((r) => r.coverage === 'unresolved' && r.territory_code === null)).toBe(
        true
      );
      const independent = await oracle(
        "x.entity_cui='111' and x.account_category='ch' and x.reporting_year between 2023 and 2024",
        [],
        'YEAR'
      );
      expect(rows.map((r) => legacyDecimal(r.amount!).toString())).toEqual(
        independent.map((r) => legacyDecimal(r.amount).toString())
      );
    });
  });

  it('preserves funding, source, creditor, classification, search and geography filters', async () => {
    const cases: readonly [Partial<LegacyAnalyticsFilter>, string][] = [
      [
        { search: 'iasi', tags: ['kind::school'] },
        'pe.name ilike \'%iasi%\' and pe.tags @> \'[{"tag":"kind::school"}]\'',
      ],
      [
        { exclude: { regions: ['Nord-Vest'] } },
        "(tt.region is null or tt.region not in ('Nord-Vest'))",
      ],
      [
        { county_codes: ['CJ'], min_population: 100000 },
        "tt.county_code='CJ' and tt.population>=100000",
      ],
      [{ funding_source_ids: ['2'] }, 'x.funding_source_id=3'],
      [
        { main_creditor_cui: '111', budget_sector_ids: ['5'], program_codes: ['P1'] },
        "x.main_creditor_cui='111' and x.budget_sector_id=5 and x.program_code='P1'",
      ],
      [
        { economic_prefixes: ['10'], exclude: { functional_prefixes: ['51'] } },
        "x.economic_code like '10%' and x.functional_code not like '51%'",
      ],
      [{ is_territorial_executive: false }, 'pe.is_territorial_executive=false'],
      [{ is_uat: true }, 'pe.is_uat=true'],
    ];
    for (const [filter, where] of cases) {
      const expected = await oracle(
        `x.account_category='ch' and x.reporting_year between 2023 and 2024 and ${where}`,
        [],
        'YEAR'
      );
      const actual = (
        await mapAmounts(cleanFilter(baseFilter(filter))._unsafeUnwrap(), 'County')
      )._unsafeUnwrap();
      expect(
        actual.reduce((sum, r) => sum.plus(r.nominalAmount), legacyDecimal(0)).toString()
      ).toBe(expected.reduce((sum, r) => sum.plus(r.amount), legacyDecimal(0)).toString());
    }
  });

  it('rejects incomplete or non-finite selected amounts instead of serving partial sums', async () => {
    await rollbackTerritoryFixture(async (trx) => {
      await sql`update budget.execution_line_items set quarterly_amount=null where entity_cui='111' and reporting_year=2023 and reporting_month=3 and report_type=${RT1}`.execute(
        trx
      );
      const filter = cleanFilter(
        baseFilter({ report_period: { type: 'QUARTER', selection: { dates: ['2023-Q1'] } } })
      )._unsafeUnwrap();
      // The production repository owns a read-only transaction, so invoke its
      // statement here and verify the same invalid-row signal, without nesting.
      const rows = (await mapAnalyticsSql(filter, 'County', () => undefined).execute(trx)).rows;
      expect(rows.some((r) => r.invalid_amount)).toBe(true);
      expect(decodeBudgetMapRows(rows)._unsafeUnwrapErr()).toEqual({
        type: 'ServiceUnavailable',
        message: 'Selected map amounts are incomplete or invalid',
      });
      expect(rows.some((r) => r.amount !== null && r.invalid_amount)).toBe(true);
      await sql`update budget.execution_line_items set ytd_amount='NaN'::numeric where entity_cui='111' and reporting_year=2024 and is_yearly and report_type=${RT1}`.execute(
        trx
      );
      const invalid = (
        await mapAnalyticsSql(
          cleanFilter(baseFilter())._unsafeUnwrap(),
          'County',
          () => undefined
        ).execute(trx)
      ).rows;
      expect(invalid.some((r) => r.invalid_amount && r.amount === 'NaN')).toBe(true);
      expect(decodeBudgetMapRows(invalid).isErr()).toBe(true);
    });
  });

  it('leaves aggregate limits for the final normalized territory result', async () => {
    const base = (
      await mapAmounts(cleanFilter(baseFilter())._unsafeUnwrap(), 'County')
    )._unsafeUnwrap();
    const bounded = (
      await mapAmounts(
        cleanFilter(baseFilter({ aggregate_min_amount: 999999999 }))._unsafeUnwrap(),
        'County'
      )
    )._unsafeUnwrap();
    expect(bounded).toEqual(base);
  });

  it('distinguishes incomplete metadata and restricted geography from intentional exclusions', async () => {
    await rollbackTerritoryFixture(async (trx) => {
      const query = cleanFilter(baseFilter({ entity_cuis: ['111'] }))._unsafeUnwrap();
      const check = async (granularity: 'UAT' | 'County') => {
        const rows = (await mapAnalyticsSql(query, granularity, () => undefined).execute(trx)).rows;
        expect(rows).toHaveLength(2);
        expect(rows.every((r) => r.coverage === 'unresolved' && r.territory_code === null)).toBe(
          true
        );
      };
      await sql`update core.territories set level=null where territorial_siruta_code='54975'`.execute(
        trx
      );
      await check('UAT');
      await sql`update core.territories set level='locality',kind=null where territorial_siruta_code='54975'`.execute(
        trx
      );
      await check('UAT');
      await sql`update core.territories set level='uat',privacy_class='restricted' where territorial_siruta_code='54975'`.execute(
        trx
      );
      await check('UAT');
      await check('County');
      await sql`update core.territories set privacy_class='public' where territorial_siruta_code='54975'`.execute(
        trx
      );
      await sql`update core.territories set privacy_class='restricted' where territorial_siruta_code='12'`.execute(
        trx
      );
      await check('County');
    });
  });

  it('aggregates selected months and quarters into their own years', async () => {
    for (const [type, dates] of [
      ['MONTH', ['2023-02', '2024-01']],
      ['QUARTER', ['2023-Q1', '2024-Q4']],
    ] as const) {
      const filter = baseFilter({ report_period: { type, selection: { dates } } });
      const rows = (
        await mapAmounts(cleanFilter(filter)._unsafeUnwrap(), 'County')
      )._unsafeUnwrap();
      const independent = await oracle(
        "x.account_category='ch' and ((x.reporting_year=2023 and x.reporting_month=" +
          (type === 'MONTH' ? '2' : '3') +
          ') or (x.reporting_year=2024 and x.reporting_month=' +
          (type === 'MONTH' ? '1' : '12') +
          '))',
        [],
        type
      );
      for (const year of [2023, 2024]) {
        expect(
          rows
            .filter((r) => r.year === year)
            .reduce((sum, r) => sum.plus(r.nominalAmount), legacyDecimal(0))
            .toString()
        ).toBe(legacyDecimal(independent.find((r) => r.year === year)!.amount).toString());
      }
    }
  });
});

describe('native map presentation universe over actual territory DDL', () => {
  it('returns every UAT and sector independently of budgets and population', async () => {
    await rollbackTerritoryFixture(async (trx) => {
      await sql`update core.territories set population = null`.execute(trx);
      expect(await makeNativeMapTerritoryLookup(trx)()).toEqual([
        '179141',
        '179150',
        '179169',
        '179178',
        '179187',
        '179196',
        '54975',
        '95060',
      ]);
      expect(await makeNativeMapTerritoryLookup(trx, 'County')()).toEqual(['B', 'CJ', 'IS']);
    });
  });

  it('keeps county keys stable across L2 without copying PMB into sectors', async () => {
    await rollbackTerritoryFixture(async (trx) => {
      await sql`insert into core.territories (territorial_siruta_code, name, level, kind, territory_key, county_code)
        values ('403', 'Bucuresti county', 'county', 'county', 'siruta:403', 'B')`.execute(trx);
      expect(await makeNativeMapTerritoryLookup(trx, 'County')()).toEqual(['B', 'CJ', 'IS']);
      const uats = await makeNativeMapTerritoryLookup(trx)();
      expect(uats).toHaveLength(8);
      expect(uats).not.toContain('403');
      expect(uats).not.toContain('179132');
      await sql`update core.territories set privacy_class='restricted' where territorial_siruta_code in ('403','54975')`.execute(
        trx
      );
      expect(await makeNativeMapTerritoryLookup(trx, 'County')()).toEqual(['CJ', 'IS']);
      expect(await makeNativeMapTerritoryLookup(trx)()).not.toContain('54975');
    });
  });

  for (const privacy of ['public', 'restricted']) {
    it(`refuses a duplicate ${privacy} county identity`, async () => {
      await rollbackTerritoryFixture(async (trx) => {
        await sql`insert into core.territories (territorial_siruta_code,name,level,kind,territory_key,county_code,privacy_class)
          values ('99999','Conflicting county','county','county','test:map-duplicate','CJ',${privacy})`.execute(
          trx
        );
        await expect(makeNativeMapTerritoryLookup(trx, 'County')()).rejects.toThrow(
          'incomplete or ambiguous'
        );
      });
    });
  }

  it('refuses a missing Bucharest UAT key instead of treating it as PMB', async () => {
    await rollbackTerritoryFixture(async (trx) => {
      await sql`insert into core.territories (name,level,kind,territory_key,county_code)
        values ('Incomplete key','uat','municipality','test:map-missing-key','B')`.execute(trx);
      await expect(makeNativeMapTerritoryLookup(trx)()).rejects.toThrow('incomplete or ambiguous');
    });
  });

  it('refuses an empty public universe', async () => {
    await rollbackTerritoryFixture(async (trx) => {
      await sql`update core.territories set privacy_class='restricted'`.execute(trx);
      await expect(makeNativeMapTerritoryLookup(trx)()).rejects.toThrow('unavailable');
    });
  });
});

describe('native commitment map aggregation', () => {
  const principal = 'Executie - Angajamente bugetare agregat principal';
  const detailed = 'Executie - Angajamente bugetare detaliat';
  const seed = async (
    trx: Kysely<ProdDatabase>,
    report: string,
    entity: string,
    value: string,
    economic = '10.01',
    year = 2024
  ) => {
    await sql`insert into budget.commitment_line_items
      (report_id,line_key,line_order,reporting_year,reporting_month,quarter,entity_cui,report_type,budget_sector_id,functional_code,economic_code,
       ytd_credite_angajament,ytd_limita_credit_angajament,ytd_credite_bugetare,ytd_credite_angajament_initiale,ytd_credite_bugetare_initiale,
       ytd_credite_angajament_definitive,ytd_credite_bugetare_definitive,ytd_credite_angajament_disponibile,ytd_credite_bugetare_disponibile,
       ytd_receptii_totale,ytd_plati_trezor,ytd_plati_non_trezor,ytd_receptii_neplatite,monthly_receptii_neplatite,credite_angajament,is_yearly,is_monthly)
      values (${report + entity},${economic},1,${year},12,4,${entity},${report},2,'65.02.04',${economic},${value}::numeric,0,0,0,0,0,0,0,0,0,0,0,0,${value}::numeric,${value}::numeric,true,true)`.execute(
      trx
    );
  };
  it('preserves available-credit fact metrics across every period value', async () => {
    await rollbackTerritoryFixture(async (trx) => {
      await seed(trx, principal, '111', '100.01');
      await sql`update budget.commitment_line_items set
        ytd_credite_angajament_disponibile=123.45,
        monthly_credite_angajament_disponibile=-10.01,
        quarterly_credite_angajament_disponibile=0,
        credite_angajament_disponibile=null,
        ytd_credite_bugetare_disponibile=987.65,
        monthly_credite_bugetare_disponibile=0,
        quarterly_credite_bugetare_disponibile=-20.02,
        credite_bugetare_disponibile=456.78
        where reporting_year=2024 and report_type=${principal} and entity_cui='111'`.execute(trx);
      const result = await makeBudgetRepo(trx).listCommitmentLineItems({
        filter: {
          reportingYear: { eq: 2024 },
          reportType: { eq: 'COMMITMENT_AGG_PRINCIPAL' },
          frequency: { eq: 'YEAR' },
          entityCuis: { in: ['111'] },
        },
        metric: 'plati_trezor',
        sort: 'LINE_ORDER',
        page: { first: 20 },
      });
      expect(result.isOk()).toBe(true);
      if (result.isErr()) throw new Error(result.error.message);
      expect(result.value.items).toHaveLength(1);
      expect(result.value.items[0]?.crediteAngajamentDisponibile).toEqual({
        ytd: '123.45',
        monthly: '-10.01',
        quarterly: '0.00',
        latest: null,
      });
      expect(result.value.items[0]?.crediteBugetareDisponibile).toEqual({
        ytd: '987.65',
        monthly: '0.00',
        quarterly: '-20.02',
        latest: '456.78',
      });
    });
  });

  it('collapses creditor rows before commitment series and top-N ranking', async () => {
    await rollbackTerritoryFixture(async (trx) => {
      await seed(trx, principal, '111', '100.01', '10.01');
      await seed(trx, principal, '111', '200.02', '20.01');
      await seed(trx, principal, '444', '250.01', '30.01');
      await sql`update budget.commitment_line_items set main_creditor_cui=case economic_code
        when '10.01' then '991' when '20.01' then '992' else '993' end,
        monthly_credite_angajament=ytd_credite_angajament,
        quarterly_credite_angajament=ytd_credite_angajament,is_quarterly=true
        where report_type=${principal} and entity_cui in ('111','444') and reporting_year=2024`.execute(
        trx
      );
      await sql`refresh materialized view budget.mv_commitment_summary_annual`.execute(trx);
      await sql`refresh materialized view budget.mv_commitment_summary_monthly`.execute(trx);
      await sql`refresh materialized view budget.mv_commitment_summary_quarterly`.execute(trx);
      const repo = makeBudgetRepo(trx);
      for (const frequency of ['YEAR', 'MONTH', 'QUARTER'] as const) {
        const rows = (
          await repo.commitmentTimeseries({
            entityCui: '111',
            reportType: 'COMMITMENT_AGG_PRINCIPAL',
            metric: 'credite_angajament',
            frequency,
            yearFrom: 2024,
            yearTo: 2024,
          })
        )._unsafeUnwrap();
        expect(rows).toHaveLength(1);
        expect(new Decimal(rows[0]!.amount).toFixed(2)).toBe('300.03');
      }
      const top = (
        await repo.rankCommitmentEntities({
          reportType: 'COMMITMENT_AGG_PRINCIPAL',
          metric: 'credite_angajament',
          year: 2024,
          limit: 1,
        })
      )._unsafeUnwrap();
      expect(top.map((row) => row.entityCui)).toEqual(['111']);
      expect(new Decimal(top[0]!.amount).toFixed(2)).toBe('300.03');
      const full = (
        await repo.rankCommitmentEntities({
          reportType: 'COMMITMENT_AGG_PRINCIPAL',
          metric: 'credite_angajament',
          year: 2024,
          limit: 10,
        })
      )._unsafeUnwrap();
      expect(full.map((row) => row.entityCui)).toEqual(['111', '444']);
    });
  });
  it('preserves executive county commitment totals when council UAT flags change', async () => {
    await rollbackTerritoryFixture(async (trx) => {
      await seed(trx, principal, '111', '10.01');
      await seed(trx, principal, '444', '20.02');
      const read = async (isUat?: boolean) => {
        const filter = cleanFilter(
          baseFilter({ entity_cuis: ['111', '444'], is_territorial_executive: true, is_uat: isUat })
        )._unsafeUnwrap();
        return (
          await commitmentsMapSql(
            { ...filter, reportType: principal },
            'County',
            'CREDITE_ANGAJAMENT',
            false,
            () => undefined
          ).execute(trx)
        ).rows;
      };
      const independent = (
        await sql<{ amount: string }>`select sum(ytd_credite_angajament)::text as amount
        from budget.commitment_line_items where entity_cui in ('111','444') and reporting_year=2024
          and is_yearly and report_type=${principal}`.execute(trx)
      ).rows[0]!.amount;
      expect(independent).toBe('30.03');
      const before = await read();
      expect(before.map((row) => [row.territory_code, row.year, row.amount])).toEqual([
        ['CJ', 2024, independent],
      ]);
      await sql`update core.public_entities set is_uat=false where cui='444'`.execute(trx);
      expect(await read()).toEqual(before);
      expect((await read(true)).map((row) => row.amount)).toEqual(['10.01']);
      expect((await read(false)).map((row) => row.amount)).toEqual(['20.02']);
    });
  });

  it('selects one report priority per entity/year, preserving zero and exact county totals', async () => {
    await rollbackTerritoryFixture(async (trx) => {
      await seed(trx, principal, '111', '10.01');
      await seed(trx, detailed, '111', '999.99');
      await seed(trx, detailed, '222', '0');
      const q = cleanFilter(baseFilter())._unsafeUnwrap();
      const rows = (
        await commitmentsMapSql(
          { ...q, reportType: null },
          'County',
          'CREDITE_ANGAJAMENT',
          false,
          () => undefined
        ).execute(trx)
      ).rows;
      expect(rows.map((row) => [row.territory_code, row.amount])).toEqual([
        ['CJ', '10.01'],
        ['IS', '0.00'],
      ]);
      const selected = (
        await commitmentsMapSql(
          { ...q, reportType: detailed },
          'County',
          'CREDITE_ANGAJAMENT',
          false,
          () => undefined
        ).execute(trx)
      ).rows;
      expect(selected.find((row) => row.territory_code === 'CJ')?.amount).toBe('999.99');
    });
  });
  it('applies transfer exclusion and item thresholds to the chosen metric, not territory totals', async () => {
    await rollbackTerritoryFixture(async (trx) => {
      await seed(trx, principal, '111', '60');
      await seed(trx, principal, '111', '900', '51.01.01');
      const q = cleanFilter(baseFilter({ aggregate_min_amount: 100 }))._unsafeUnwrap();
      const excluded = (
        await commitmentsMapSql(q, 'County', 'CREDITE_ANGAJAMENT', true, () => undefined).execute(
          trx
        )
      ).rows;
      expect(excluded[0]?.amount).toBe('60.00');
      const included = (
        await commitmentsMapSql(q, 'County', 'CREDITE_ANGAJAMENT', false, () => undefined).execute(
          trx
        )
      ).rows;
      expect(included[0]?.amount).toBe('960.00');
      const items = (
        await commitmentsMapSql(
          { ...q, itemMinAmount: '100' },
          'County',
          'CREDITE_ANGAJAMENT',
          false,
          () => undefined
        ).execute(trx)
      ).rows;
      expect(items[0]?.amount).toBe('900.00');
    });
  });
  it('falls back to detailed reports when filters remove the principal report', async () => {
    await rollbackTerritoryFixture(async (trx) => {
      await seed(trx, principal, '111', '10', '10.01');
      await seed(trx, detailed, '111', '20', '20.01');
      const q = cleanFilter(baseFilter({ economic_prefixes: ['20'] }))._unsafeUnwrap();
      const rows = (
        await commitmentsMapSql(
          { ...q, reportType: null },
          'County',
          'CREDITE_ANGAJAMENT',
          false,
          () => undefined
        ).execute(trx)
      ).rows;
      expect(rows.map((row) => row.amount)).toEqual(['20.00']);
    });
  });
  it('selects report priority independently for each year', async () => {
    await rollbackTerritoryFixture(async (trx) => {
      await seed(trx, principal, '111', '10');
      await seed(trx, detailed, '111', '999');
      await seed(trx, detailed, '111', '20', '10.01', 2025);
      const q = cleanFilter(
        baseFilter({ report_period: { type: 'YEAR', selection: { dates: ['2024', '2025'] } } })
      )._unsafeUnwrap();
      const rows = (
        await commitmentsMapSql(
          { ...q, reportType: null },
          'County',
          'CREDITE_ANGAJAMENT',
          false,
          () => undefined
        ).execute(trx)
      ).rows;
      expect(rows.map((row) => [row.year, row.amount])).toEqual([
        [2024, '10.00'],
        [2025, '20.00'],
      ]);
    });
  });
  it('uses annual population bounds for commitments maps', async () => {
    await rollbackTerritoryFixture(async (trx) => {
      await seed(trx, principal, '111', '10');
      await sql`update core.territories set population=1 where id=(select territory_id from core.public_entities where cui='111')`.execute(
        trx
      );
      await sql`update core.population_annual set population=300 where territory_id=(select territory_id from core.public_entities where cui='111') and applied_year=2024`.execute(
        trx
      );
      const q = cleanFilter(baseFilter({ entity_cuis: ['111'] }))._unsafeUnwrap();
      const read = async (minPopulation?: number) =>
        (
          await commitmentsMapSql(
            { ...q, reportType: null, ...(minPopulation === undefined ? {} : { minPopulation }) },
            'County',
            'CREDITE_ANGAJAMENT',
            false,
            () => undefined
          ).execute(trx)
        ).rows;
      const all = await read();
      expect(all.map((row) => row.amount)).toEqual(['10.00']);
      expect(await read(250)).toEqual(all);
      expect(await read(350)).toEqual([]);
    });
  });
  it('rejects partial sums when a selected annual amount is missing', async () => {
    await rollbackTerritoryFixture(async (trx) => {
      await seed(trx, principal, '111', '10');
      await seed(trx, principal, '111', '20', '20.01');
      await sql`update budget.commitment_line_items set credite_angajament = null where economic_code = '20.01'`.execute(
        trx
      );
      const q = cleanFilter(baseFilter())._unsafeUnwrap();
      const rows = (
        await commitmentsMapSql(q, 'County', 'CREDITE_ANGAJAMENT', false, () => undefined).execute(
          trx
        )
      ).rows;
      expect(rows[0]?.amount).toBe('10.00');
      expect(rows[0]?.invalid_amount).toBe(true);
      expect(decodeBudgetMapRows(rows).isErr()).toBe(true);
    });
  });
  it('reads the native unpaid-change column instead of the legacy column alias', async () => {
    await rollbackTerritoryFixture(async (trx) => {
      await seed(trx, principal, '111', '-3.25');
      const q = cleanFilter(
        baseFilter({ report_period: { type: 'MONTH', selection: { dates: ['2024-12'] } } })
      )._unsafeUnwrap();
      const rows = (
        await commitmentsMapSql(
          q,
          'County',
          'RECEPTII_NEPLATITE_CHANGE',
          false,
          () => undefined
        ).execute(trx)
      ).rows;
      expect(rows[0]?.amount).toBe('-3.25');
    });
  });
});

describe('mounted native map routes', () => {
  it('serves native county data and protects private maps with the existing owner rules', async () => {
    const schema = 'map_routes_' + String(Date.now());
    const connectionString = process.env['E2E_BUDGET_PG_URL'] ?? container?.getConnectionUri();
    if (connectionString === undefined) throw new Error('Disposable database required');
    const setup = new pg.Client({ connectionString });
    await setup.connect();
    let userDb: Kysely<UserDatabase> | undefined;
    const app = fastifyLib({ logger: false });
    let deny = false;
    try {
      await setup.query(`create schema ${schema}`);
      await setup.query(`set search_path to ${schema}`);
      await setup.query(fs.readFileSync('src/infra/database/user/schema.sql', 'utf8'));
      userDb = new Kysely<UserDatabase>({
        dialect: new PostgresDialect({
          pool: new pg.Pool({ connectionString, options: `-c search_path=${schema}` }),
        }),
      });
      await registerNativeMapRoutes(app, {
        db: db!,
        userDb,
        rateLimiter: {
          consume: () => ({ allowed: !deny, remaining: 1, retryAfterMs: deny ? 1000 : 0 }),
        },
        authProvider: {
          verifyToken: (token) =>
            Promise.resolve(
              ok({ userId: toUserId(token), expiresAt: new Date(Date.now() + 60000) })
            ),
        },
        budget: {
          repo: makeBudgetMapRepo(db!),
          factors: noFactors,
          population: { annualUnions: () => Promise.resolve(ok([])) },
        },
        createInsReadSession: () => {
          throw new Error('This fixture must not read INS');
        },
      });
      const anonymous = await app.inject({
        method: 'GET',
        url: '/api/v1/advanced-map-analytics/maps',
      });
      expect(anonymous.statusCode).toBe(401);
      const created = await app.inject({
        method: 'POST',
        url: '/api/v1/advanced-map-analytics/maps',
        headers: { authorization: 'Bearer owner' },
        payload: { title: 'Native private fixture', visibility: 'private' },
      });
      expect(created.statusCode, created.body).toBe(201);
      const mapId = created.json<{ data: { mapId: string } }>().data.mapId;
      const own = await app.inject({
        method: 'GET',
        url: `/api/v1/advanced-map-analytics/maps/${mapId}`,
        headers: { authorization: 'Bearer owner' },
      });
      expect(own.statusCode, own.body).toBe(200);
      const other = await app.inject({
        method: 'GET',
        url: `/api/v1/advanced-map-analytics/maps/${mapId}`,
        headers: { authorization: 'Bearer other' },
      });
      expect(other.statusCode).toBe(404);
      const publish = await app.inject({
        method: 'POST',
        url: '/api/v1/advanced-map-analytics/maps',
        headers: { authorization: 'Bearer owner' },
        payload: { title: 'Must not publish', visibility: 'public' },
      });
      expect(publish.statusCode).toBe(403);
      const response = await app.inject({
        method: 'POST',
        url: '/api/v1/advanced-map-analytics/grouped-series',
        payload: {
          granularity: 'County',
          series: [
            {
              id: 'execution',
              type: 'line-items-aggregated-yearly',
              filter: baseFilter({ report_type: RT1 }),
            },
          ],
          groups: [
            {
              groupWorkspaceId: 'workspace',
              groupId: 'cluj',
              sourceSeriesId: 'execution',
              memberTerritoryCodes: ['CJ'],
            },
          ],
          payload: { format: 'csv_wide_matrix_v1', compression: 'none' },
        },
      });
      expect(response.statusCode, response.body).toBe(200);
      expect(
        response.json<{ data: { manifest: { granularity: string } } }>().data.manifest.granularity
      ).toBe('County');
      expect(response.body).toContain('CJ');
      expect(response.json<{ data: { groupValues: unknown[] } }>().data.groupValues).toEqual([
        expect.objectContaining({
          groupWorkspaceId: 'workspace',
          groupId: 'cluj',
          sourceSeriesId: 'execution',
          memberTerritoryCodes: ['CJ'],
        }),
      ]);
      deny = true;
      expect(
        (
          await app.inject({
            method: 'GET',
            url: '/api/v1/advanced-map-analytics/maps',
            headers: { 'cf-connecting-ip': '203.0.113.7' },
          })
        ).statusCode
      ).toBe(429);
    } finally {
      await app.close();
      await userDb?.destroy();
      await setup.query('set search_path to public');
      await setup.query(`drop schema if exists ${schema} cascade`);
      await setup.end();
    }
  });
});

registerBudgetEvolutionCases(it, rollbackTerritoryFixture);
registerBudgetPeriodEligibilityCases(it, rollbackTerritoryFixture);

registerBudgetRankingPopulationCases(it, rollbackTerritoryFixture);

registerBudgetMcpCases(it, rollbackTerritoryFixture, () => db!);
registerBudgetMoneyCases(it, rollbackTerritoryFixture);

registerBudgetAnnualTableCases(it, rollbackTerritoryFixture);

registerMapAnnualPopulationCases(it, rollbackTerritoryFixture);

registerBudgetObservedZeroCases(it, rollbackTerritoryFixture);

registerBudgetOrganisationClassCases(it, rollbackTerritoryFixture);
registerBudgetSharedFilterClassCases(it, rollbackTerritoryFixture);
registerBudgetSingleInstitutionClassCases(it, rollbackTerritoryFixture);

registerBudgetSummaryChartCases(it, rollbackTerritoryFixture);

registerBudgetMapTotalsCases(it, () =>
  ready && db !== undefined && mainPool !== undefined ? { db, pool: mainPool } : undefined
);
