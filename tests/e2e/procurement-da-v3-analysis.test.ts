/**
 * E2E — the analysis API's direct_acquisition grain answered from
 * procurement_v3 against a REAL Postgres, through the analysis usecases and the
 * routing repo (no ClickHouse configured, so only the DA grain answers):
 * the SQL runs, the counted-value figures, buckets, distincts, concentration
 * and records are right on the contract's example rows, buyer geography joins
 * through public entities to public territories, D6 keys every withheld
 * supplier as one `natural_person` bucket (all of them while supplier_disclosure
 * is unreadable, even with a party view that lists every supplier), named
 * suppliers carry their public registry name (party_public_names, by code), no
 * response carries a withheld supplier's name or code, and a read against a
 * moved publication is refused. Parties are read only through the platform's
 * public views (SEC-GRANTS-PROC-2211).
 *
 * Minimal-shape schema from the serving contract (not the data platform's
 * migration, which waits for the owner) plus the three kernel geography tables
 * the join reads. Docker-guarded like the other e2e suites.
 */

import { PostgreSqlContainer, type StartedPostgreSqlContainer } from '@testcontainers/postgresql';
import { Decimal } from 'decimal.js';
import fastifyLib from 'fastify';
import { CompiledQuery, Kysely, PostgresDialect, sql } from 'kysely';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it as vitestIt } from 'vitest';

import { makeGraphQLPlugin } from '@/infra/graphql/index.js';
import {
  analysisBreakdown,
  analysisConcentration,
  analysisRecords,
  analysisSeries,
  analysisStats,
  type AnalysisDeps,
} from '@/modules/procurement/core/analysis-usecases.js';
import { makeProcurementModule } from '@/modules/procurement/index.js';
import { makeUnconfiguredAnalysisRepo } from '@/modules/procurement/shell/repo/clickhouse-analysis-repo.js';
import { makeDaRoutingAnalysisRepo } from '@/modules/procurement/shell/repo/da-routing-analysis-repo.js';
import {
  DA_V3_VALUE_NOTE,
  makeDaV3AnalysisSource,
  type DaV3AnalysisSource,
} from '@/modules/procurement/shell/repo/da-v3-analysis-source.js';
import {
  supplierCodesSql,
  supplierNamesByCode,
  supplierNamesSql,
} from '@/modules/procurement/shell/repo/da-v3-sql.js';
import {
  baseTypeDefs,
  maskPersonName,
  mergeGraphqlSlices,
  scalarResolvers,
  type ProdDatabase,
} from '@/modules/shared/index.js';
import { createProdDb } from '@/modules/shared/shell/db/pool.js';
import { makeNaturalPersonFormRepo } from '@/modules/shared/shell/repo/natural-person-form-repo.js';
import { makeSupplierDisclosureRepo } from '@/modules/shared/shell/repo/supplier-disclosure-repo.js';

import { dockerCliUp } from './disposable-postgres.js';
import { noNaturalPersonForms } from '../fixtures/natural-person-forms.js';
import { createOnrcFormsRelations, dropOnrcFormsRelations } from '../fixtures/onrc-forms-ddl.js';
import {
  BAD_CODE_SUPPLIER,
  BUYER,
  BUYER_BAD_CODE,
  COMPANY,
  NATURAL_PERSON,
  PURCHASES,
  SECRET,
  SHOWN_PARTIES_VIEW,
  SOLE_TRADER,
  UNVERIFIED,
} from '../fixtures/procurement/da-release.js';

import type { DaPartyRecord } from '@/modules/procurement/core/da-release.js';

let container: StartedPostgreSqlContainer | undefined;
let db: Kysely<ProdDatabase> | undefined;
let dockerAvailable = false;

/**
 * Analysis deps over one DA v3 source, as production wires them: its names view clearance is the
 * one the final check of a supplier answer reads (PROC-82X4 review).
 */
const daDeps = (source: ReturnType<typeof makeDaV3AnalysisSource>) => ({
  analysisRepo: makeDaRoutingAnalysisRepo(makeUnconfiguredAnalysisRepo(), source),
  supplierClearance: { clearedSupplierCodes: source.clearedSupplierCodes },
});

const it = (name: string, test: () => unknown, limitMs?: number): void => {
  vitestIt(
    name,
    async ({ skip }) => {
      if (!dockerAvailable) skip();
      await test();
    },
    limitMs
  );
};

const SOURCE = 'elicitatie_api_pub';
const AS_OF = '2026-11-18T03:10:00.123456Z';
const AS_OF_2 = '2026-11-19T03:10:00.654321Z';
const micros = (iso: string): string => {
  const [whole, fraction = '0'] = iso.replace('Z', '').split('.');
  return (
    BigInt(Date.parse(`${whole ?? ''}Z`)) * 1000n +
    BigInt(fraction.padEnd(6, '0').slice(0, 6))
  ).toString();
};

const DDL = `
  create schema procurement_v3;
  create table procurement_v3.da_purchases (
    purchase_id text primary key, source_name text not null, native_id text, code text,
    outcome text not null, finalization_day date, reported_value numeric(20,2),
    counted boolean not null, counted_value numeric(20,2), symbolic_price boolean not null default false,
    title text, description text, category_code text, category_as_written text,
    buyer_party_id text, supplier_party_id text
  );
  create table procurement_v3.da_parties (
    source_name text not null, party_kind text not null, portal_party_id text not null,
    fiscal_code_clean text, fiscal_code_status text, name_as_written text,
    primary key (source_name, party_kind, portal_party_id)
  );
  create table procurement_v3.da_release (data_as_of timestamptz not null);
  -- Before the D6 view: a public party view the reader may read, but no
  -- supplier_disclosure, so D6 must withhold every supplier the view lists.
  create view procurement_v3.da_parties_public with (security_barrier = true) as
    select source_name, party_kind, portal_party_id, fiscal_code_clean, fiscal_code_status, name_as_written
    from procurement_v3.da_parties;
  create schema core;
  create table core.public_entities (cui text primary key, territorial_siruta_code text);
  create table core.territories (
    id serial primary key, territorial_siruta_code text, county_code text, region text,
    privacy_class text not null default 'public'
  );
  create schema companies_v2;
  create table companies_v2.registrations (cui text primary key, selected_uat_siruta_code text);
`;

const load = async (trx: Kysely<ProdDatabase>): Promise<void> => {
  await sql.raw(DDL).execute(trx);
  await sql`insert into procurement_v3.da_release values (${AS_OF})`.execute(trx);
  const parties = new Map<string, { kind: string; party: DaPartyRecord }>();
  for (const row of PURCHASES) {
    if (row.buyer !== null)
      parties.set(`b${row.buyer.portalPartyId}`, { kind: 'buyer', party: row.buyer });
    if (row.supplier !== null)
      parties.set(`s${row.supplier.portalPartyId}`, { kind: 'supplier', party: row.supplier });
  }
  for (const { kind, party } of parties.values())
    await sql`insert into procurement_v3.da_parties values (${SOURCE}, ${kind}, ${party.portalPartyId},
      ${party.fiscalCode}, ${party.fiscalCodeStatus}, ${party.name})`.execute(trx);
  for (const row of PURCHASES)
    await sql`insert into procurement_v3.da_purchases values (${row.purchaseId}, ${SOURCE}, ${row.nativeId},
      ${row.code}, ${row.outcome}, ${row.finalizationDay}, ${row.reportedValue}, ${row.counted},
      ${row.countedValue}, ${row.symbolicPrice}, ${row.title}, ${row.description}, ${row.categoryCode},
      ${row.categoryAsWritten}, ${row.buyer?.portalPartyId ?? null}, ${row.supplier?.portalPartyId ?? null})`.execute(
      trx
    );
  // The buyer resolves through its public entity; a restricted territory never answers.
  await sql`insert into core.public_entities values (${BUYER.fiscalCode}, '54975')`.execute(trx);
  await sql`insert into core.territories (territorial_siruta_code, county_code, region)
    values ('54975', 'CJ', 'Nord-Vest')`.execute(trx);
  await sql`insert into core.territories (territorial_siruta_code, county_code, region, privacy_class)
    values ('54975', 'XX', ${`${SECRET} restricted`}, 'restricted')`.execute(trx);
};

/** The registry name the API serves for the public company (never its name as written). */
const COMPANY_REGISTRY_NAME = 'EXEMPLU REGISTRU SA';

/** The API's login under the approved SEC-GRANTS-PROC-2211 v3 grants (DA analysis part). */
const API_LOGIN = 'procurement_api_e2e';
/** The approved column grants; this minimal schema holds a subset, so each is cut to its columns. */
const APPROVED_COLUMNS: Readonly<Record<string, readonly string[]>> = {
  da_release: [
    'data_as_of',
    'rows',
    'dated',
    'counted',
    'accepted',
    'with_cpv',
    'with_geo',
    'money',
    'money_dated',
    'money_geo',
    'free_text_rule',
    'registry_as_of',
  ],
  da_purchases: [
    'purchase_id',
    'native_id',
    'code',
    'source_name',
    'source_url',
    'outcome',
    'state_label',
    'publication_day',
    'finalization_day',
    'ca_decision_at',
    'supplier_decision_at',
    'reported_value',
    'counted',
    'counted_value',
    'not_counted_reason',
    'value_corrected',
    'value_review_rule',
    'symbolic_price',
    'title_shown',
    'title_public',
    'description_public',
    'category_code',
    'category_as_written',
    'acquisition_type_label',
    'listed_now',
    'buyer_party_id',
    'supplier_party_id',
  ],
};
const APPROVED_TABLES = [
  'da_buyer_geography',
  'da_rollup_county_month',
  'da_rollup_cpv_month',
  'da_rollup_authority_month',
  'da_rollup_county_cpv_month',
  'da_rollup_authority_cpv_month',
  'da_rollup_supplier_month',
  'da_rollup_supplier_cpv_month',
  'da_rollup_authority_supplier_month',
  'da_rollup_distinct',
  'supplier_disclosure',
  'da_parties_public',
  'party_public_names',
  'supplier_names_public',
];

const columnsOf = async (trx: Kysely<ProdDatabase>): Promise<Map<string, Set<string>>> => {
  const rows = await sql<{ table_name: string; column_name: string }>`
    select table_name, column_name from information_schema.columns
    where table_schema = 'procurement_v3'`.execute(trx);
  const out = new Map<string, Set<string>>();
  for (const row of rows.rows) {
    const set = out.get(row.table_name) ?? new Set<string>();
    set.add(row.column_name);
    out.set(row.table_name, set);
  }
  return out;
};

const approvedAnalysisGrants = (columns: Map<string, Set<string>>): string => {
  const columnGrants = Object.entries(APPROVED_COLUMNS).map(([table, approved]) => {
    const present = approved.filter((column) => columns.get(table)?.has(column) === true);
    return present.length === 0
      ? ''
      : `grant select (${present.join(', ')}) on procurement_v3.${table} to procurement_api_read;`;
  });
  // Idempotent, and cut to the relations that exist, so any test in this file can call it.
  const tables = APPROVED_TABLES.filter((table) => columns.has(table));
  return `
    do $$ begin
      if not exists (select from pg_roles where rolname = 'procurement_api_read') then
        create role procurement_api_read nologin;
      end if;
      if not exists (select from pg_roles where rolname = '${API_LOGIN}') then
        create role ${API_LOGIN} login password '${API_LOGIN}' in role procurement_api_read;
      end if;
    end $$;
    grant usage on schema procurement_v3 to procurement_api_read;
    ${columnGrants.join('\n')}
    ${tables.length === 0 ? '' : `grant select on ${tables.map((t) => `procurement_v3.${t}`).join(', ')} to procurement_api_read;`}`;
};

const SUPPLIER_NAMES_VIEW = sql`create or replace view procurement_v3.supplier_names_public as
  select fiscal_code_clean, naming, display_name, code_shown from procurement_v3.supplier_name_rows`;

/**
 * The migration lands the D6 classification and the platform's public views in
 * a new publication (data_as_of moves). The supplier id is the opaque key the
 * rollups carry instead of a code (stable, never reused).
 */
const publishPrivacy = async (trx: Kysely<ProdDatabase>): Promise<void> => {
  await sql`create table procurement_v3.supplier_privacy (
    fiscal_code_clean text primary key, supplier_kind text, public boolean not null,
    supplier_id bigint generated always as identity)`.execute(trx);
  for (const [party, isPublic, kind] of [
    [COMPANY, true, 'company'],
    [SOLE_TRADER, false, 'sole_trader'],
    [NATURAL_PERSON, false, 'natural_person'],
    [BAD_CODE_SUPPLIER, false, 'unverified'],
  ] as const)
    await sql`insert into procurement_v3.supplier_privacy (fiscal_code_clean, public, supplier_kind)
      values (${party.fiscalCode}, ${isPublic}, ${kind})`.execute(trx);
  await sql`create view procurement_v3.supplier_disclosure with (security_barrier = true) as
    select fiscal_code_clean, supplier_id from procurement_v3.supplier_privacy
    where public and supplier_kind = 'company'`.execute(trx);
  await sql`create or replace view procurement_v3.da_parties_public with (security_barrier = true) as
    select source_name, party_kind, portal_party_id, fiscal_code_clean, fiscal_code_status,
           case when party_kind = 'buyer' then name_as_written end as name_as_written
    from procurement_v3.da_parties
    where party_kind = 'buyer'
       or fiscal_code_clean in (select fiscal_code_clean from procurement_v3.supplier_disclosure)`.execute(
    trx
  );
  await sql`create table procurement_v3.party_public_names (
    fiscal_code_clean text primary key, registry_name text,
    buyer_name_public boolean, supplier_name_public boolean)`.execute(trx);
  await sql`insert into procurement_v3.party_public_names values
    (${COMPANY.fiscalCode}, ${COMPANY_REGISTRY_NAME}, true, true),
    (${SOLE_TRADER.fiscalCode}, ${`${SECRET} REGISTRY PFA`}, false, false)`.execute(trx);
  // The names view (naming step 2, granted on prod). PROC-DG0B: a supplier code scopes a read, keys
  // a ranking or names a row only with a view row that shows it; the company has one.
  await sql`create table procurement_v3.supplier_name_rows (
    fiscal_code_clean text primary key, naming text, display_name text, code_shown boolean)`.execute(
    trx
  );
  await SUPPLIER_NAMES_VIEW.execute(trx);
  await sql`insert into procurement_v3.supplier_names_public values
    (${COMPANY.fiscalCode}, 'named', ${COMPANY_REGISTRY_NAME}, true)`.execute(trx);
  await sql`update procurement_v3.da_release set data_as_of = ${AS_OF_2}`.execute(trx);
};

let deps: AnalysisDeps;

/**
 * VACUUM marks a page all-visible only when no open snapshot is older than its rows, and without
 * that the planner leaves the index-only plan. Another session's snapshot (an autovacuum
 * worker's, say) can be older for a moment: vacuum again until every page is marked.
 */
const vacuumUntilAllVisible = async (on: Kysely<ProdDatabase>): Promise<void> => {
  for (let attempt = 0; attempt < 40; attempt += 1) {
    await sql`vacuum analyze procurement_v3.da_purchases`.execute(on);
    const pages = await sql<{ marked: boolean }>`
      select relallvisible >= relpages as marked from pg_class
      where oid = 'procurement_v3.da_purchases'::regclass`.execute(on);
    if (pages.rows[0]?.marked === true) return;
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
  throw new Error('da_purchases is not all-visible: another session keeps an older snapshot open');
};

beforeAll(async () => {
  if (!dockerCliUp()) return;
  try {
    container = await new PostgreSqlContainer('postgres:16-alpine').withDatabase('da_v3').start();
  } catch (error) {
    console.warn(
      `Testcontainers runtime unavailable: ${error instanceof Error ? error.message : String(error)}`
    );
    return;
  }
  dockerAvailable = true;
  db = new Kysely<ProdDatabase>({
    dialect: new PostgresDialect({
      pool: new pg.Pool({ connectionString: container.getConnectionUri(), max: 2 }),
    }),
  });
  await load(db);
  deps = {
    ...daDeps(makeDaV3AnalysisSource(db, noNaturalPersonForms)),
  };
});

afterAll(async () => {
  await db?.destroy();
  await container?.stop();
});

const DA = { grain: 'direct_acquisition' } as const;
type DaV3Names = DaV3AnalysisSource['namesOf'];
const WITHHELD_CODES = [SOLE_TRADER, NATURAL_PERSON, UNVERIFIED, BAD_CODE_SUPPLIER].map(
  (party) => party.fiscalCode ?? ''
);

const noLeak = (value: unknown): void => {
  const raw = JSON.stringify(value);
  expect(raw).not.toContain(SECRET);
  for (const code of WITHHELD_CODES) expect(raw).not.toContain(`"${code}"`);
};

describe('before supplier_disclosure exists (fails closed)', () => {
  it('serves the counted value, measures its own verdict and withholds every supplier', async () => {
    const stats = (await analysisStats(deps, { scope: DA }))._unsafeUnwrap().blocks[0];
    expect(stats).toMatchObject({
      recordCount: String(PURCHASES.length),
      withValueCount: '9',
      valueAwardedSum: '188822600.01',
      minMonth: '2021-11',
      maxMonth: '2026-11',
    });
    expect(stats?.meta.buildId).toBe(micros(AS_OF));
    expect(stats?.meta.caveats).toContain(DA_V3_VALUE_NOTE);
    expect(stats?.meta.valueBasis).toBe('counted');
    // No supplier_disclosure yet: everyone is withheld, and the D6 key says so.
    expect(stats?.meta.disclosureKey).toBe('unavailable');

    const bySupplier = (
      await analysisBreakdown(deps, { scope: DA, dimension: 'supplier', topN: 10 })
    )._unsafeUnwrap()[0];
    const top = bySupplier?.buckets.filter((bucket) => bucket.kind === 'top') ?? [];
    expect(top.map((bucket) => bucket.key)).toEqual(['natural_person']);
    expect(top[0]?.recordCount).toBe(String(PURCHASES.length - 1));
    noLeak(bySupplier);
    expect(JSON.stringify(bySupplier)).not.toContain(`"${COMPANY.fiscalCode ?? ''}"`);
  });
});

describe('with supplier_disclosure and the public party views', () => {
  it('buckets suppliers by the public set, reconciles to the totals and leaks nothing', async () => {
    if (db === undefined) throw new Error('no database');
    await publishPrivacy(db);
    const breakdown = (
      await analysisBreakdown(deps, { scope: DA, dimension: 'supplier', topN: 10 })
    )._unsafeUnwrap()[0];
    expect(breakdown?.meta.buildId).toBe(micros(AS_OF_2));
    expect(
      breakdown?.buckets.map((bucket) => [
        bucket.kind,
        bucket.key,
        bucket.recordCount,
        bucket.valueSum,
      ])
    ).toEqual([
      ['top', COMPANY.fiscalCode, '7', '188820850.00'],
      ['top', 'natural_person', '5', '1650.01'],
      ['other', null, '0', null],
      ['unknown', null, '1', '100.00'],
    ]);
    noLeak(breakdown);
  });

  it('places buyers through public entities and public territories only', async () => {
    const byCounty = (
      await analysisBreakdown(deps, { scope: DA, dimension: 'buyerCounty', topN: 10 })
    )._unsafeUnwrap()[0];
    expect(
      byCounty?.buckets.map((bucket) => [bucket.kind, bucket.key, bucket.recordCount])
    ).toEqual([
      ['top', 'CJ', String(PURCHASES.length - 1)],
      ['other', null, '0'],
      ['unknown', null, '1'],
    ]);
    noLeak(byCounty);
    const cj = (await analysisStats(deps, { scope: { ...DA, buyerCounty: 'CJ' } }))._unsafeUnwrap()
      .blocks[0];
    expect(cj?.recordCount).toBe(String(PURCHASES.length - 1));
  });

  it('counts the withheld suppliers as one in distincts and concentration', async () => {
    const distinct = (
      await analysisSeries(deps, { scope: DA, measure: 'distinctSuppliers', bucket: 'year' })
    )._unsafeUnwrap()[0];
    expect(distinct?.points.map((point) => [point.bucket, point.value])).toEqual([
      ['2021', '1'],
      ['2025', '2'],
      ['2026', '1'],
    ]);
    // The one purchase of 2021 is not counted: a year with records and no counted party (PROC-G0YS).
    const counted = (
      await analysisSeries(deps, {
        scope: DA,
        measure: 'distinctCountedSuppliers',
        bucket: 'year',
      })
    )._unsafeUnwrap()[0];
    expect(counted?.points.map((point) => [point.bucket, point.value])).toEqual([
      ['2021', '0'],
      ['2025', '2'],
      ['2026', '1'],
    ]);
    const concentration = (
      await analysisConcentration(deps, { scope: DA, basis: 'value' })
    )._unsafeUnwrap()[0];
    expect(concentration?.supplierCount).toBe(2);
    expect(concentration?.countedSupplierCount).toBe(2);
    noLeak(concentration);
    const uncounted = (
      await analysisConcentration(deps, { scope: { ...DA, year: 2021 }, basis: 'value' })
    )._unsafeUnwrap()[0];
    expect(uncounted).toMatchObject({ supplierCount: 1, countedSupplierCount: 0 });
  });

  it('lists records by counted value with the D6 shape and the CPV label in the title’s place', async () => {
    const records = (
      await analysisRecords(deps, {
        scope: { ...DA, year: 2025 },
        sort: 'value_desc',
        pageSize: 100,
      })
    )._unsafeUnwrap();
    expect(records.items[0]).toMatchObject({
      id: PURCHASES[4]?.purchaseId,
      valueRon: '188800000.00',
      title: null,
      supplierName: COMPANY_REGISTRY_NAME,
      supplierDisplayKind: 'company',
      cpvLabel: 'Materiale de constructii',
    });
    const withheld = records.items.find((row) => row.id === PURCHASES[9]?.purchaseId);
    expect(withheld).toMatchObject({
      supplierCui: null,
      supplierName: null,
      supplierDisplayKind: 'natural_person',
    });
    expect(
      records.items.find((row) => row.id === PURCHASES[12]?.purchaseId)?.supplierDisplayKind
    ).toBeNull();
    noLeak(records);
    expect(JSON.stringify(records)).not.toContain(COMPANY.name ?? '~');
  });

  it('matches a supplier scope only for a public supplier', async () => {
    const pfa = (
      await analysisStats(deps, { scope: { ...DA, supplierCui: SOLE_TRADER.fiscalCode ?? '' } })
    )._unsafeUnwrap();
    expect(pfa.blocks[0]?.recordCount).toBe('0');
    const company = (
      await analysisStats(deps, { scope: { ...DA, supplierCui: COMPANY.fiscalCode ?? '' } })
    )._unsafeUnwrap();
    expect(company.blocks[0]?.recordCount).toBe('7');
    // A legacy or client code keeping leading zeros matches the platform's code.
    const zeros = (
      await analysisStats(deps, { scope: { ...DA, supplierCui: `00${COMPANY.fiscalCode ?? ''}` } })
    )._unsafeUnwrap();
    expect(zeros.blocks[0]?.recordCount).toBe('7');
  });

  it('agrees on supplier totals, series and rankings for the same public territory', async () => {
    // The fixture has one public territory in CJ. The county uses the old subquery.
    const window = { ...DA, from: '2021-01', to: '2026-11' };
    for (const code of [COMPANY.fiscalCode, SOLE_TRADER.fiscalCode]) {
      const base = { ...window, supplierCui: code ?? '' };
      const read = async (filter: { buyerSiruta: string } | { buyerCounty: string }) => {
        const scope = { ...base, ...filter };
        const stats = (await analysisStats(deps, { scope }))._unsafeUnwrap().blocks[0];
        const series = (
          await analysisSeries(deps, { scope, measure: 'recordCount', bucket: 'year' })
        )._unsafeUnwrap()[0];
        const values = (
          await analysisSeries(deps, { scope, measure: 'valueAwardedSum', bucket: 'year' })
        )._unsafeUnwrap()[0];
        const ranking = (
          await analysisBreakdown(deps, { scope, dimension: 'cpvDivision', topN: 10 })
        )._unsafeUnwrap()[0];
        return {
          count: stats?.recordCount,
          counts: series?.points,
          values: values?.points,
          buckets: ranking?.buckets,
        };
      };
      const actual = await read({ buyerSiruta: '54975' });
      expect(actual).toEqual(await read({ buyerCounty: 'CJ' }));
      if (code === COMPANY.fiscalCode) expect(Number(actual.count)).toBeGreaterThan(0);
      else expect(actual.count).toBe('0');
      noLeak(actual);
    }
  });

  it('rechecks access with generic supplier plans and reconnects after a result type change', async () => {
    if (db === undefined || container === undefined) throw new Error('no database');
    const owner = db;
    await sql.raw(approvedAnalysisGrants(await columnsOf(owner))).execute(owner);
    const url = new URL(container.getConnectionUri());
    url.username = API_LOGIN;
    url.password = API_LOGIN;
    const { db: api } = createProdDb({ connectionString: url.href, max: 1 }, 'procurement');
    const source = makeDaV3AnalysisSource(api, noNaturalPersonForms);
    const code = COMPANY.fiscalCode ?? '';
    const pid = async () =>
      (await sql<{ pid: number }>`select pg_backend_pid() as pid`.execute(api)).rows[0]!.pid;
    const readNames = () =>
      api
        .transaction()
        .setIsolationLevel('repeatable read')
        .execute((trx) => supplierNamesByCode(trx, [code]));
    const check = async (shown: boolean) => {
      const cleared = (await source.clearedSupplierCodes([code]))._unsafeUnwrap();
      expect(cleared.has(code)).toBe(shown);
      const names = await readNames();
      expect(names.get(code)).toMatchObject(
        shown ? { kind: 'company', name: COMPANY_REGISTRY_NAME } : { kind: 'hidden', name: null }
      );
    };
    try {
      const backend = await pid();
      for (let i = 0; i < 6; i++) await check(true);
      const plans = await sql<{ name: string }>`
        select name from pg_prepared_statements
        where name in ('da_opening', 'supplier_code', 'supplier_name') and generic_plans > 0
        order by name`.execute(api);
      expect(plans.rows.map((row) => row.name)).toEqual([
        'da_opening',
        'supplier_code',
        'supplier_name',
      ]);

      await sql`update procurement_v3.supplier_name_rows set code_shown = false
        where fiscal_code_clean = ${code}`.execute(owner);
      await check(false);
      await sql`update procurement_v3.supplier_name_rows set code_shown = true
        where fiscal_code_clean = ${code}`.execute(owner);
      await check(true);

      await sql`revoke select on procurement_v3.supplier_names_public from procurement_api_read`.execute(
        owner
      );
      await check(false);
      // Exercise the prepared statements directly, without the application grant probe.
      await expect(supplierNamesSql([code]).execute(api)).rejects.toMatchObject({ code: '42501' });
      await expect(supplierCodesSql([code]).execute(api)).rejects.toMatchObject({ code: '42501' });
      await sql`grant select on procurement_v3.supplier_names_public to procurement_api_read`.execute(
        owner
      );
      await check(true);

      const scopeCodes = () => source.clearedCodesOf(micros(AS_OF_2), [code]);
      expect((await scopeCodes())._unsafeUnwrap()).toEqual(new Set([code]));
      // The snapshot probe should stop the read before the supplier lookup.
      const lookupCount = async () => {
        const result = await sql<{ calls: number }>`
          select (custom_plans + generic_plans)::integer as calls
          from pg_prepared_statements where name = 'supplier_code'`.execute(api);
        return result.rows[0]!.calls;
      };
      const before = await lookupCount();
      await sql`revoke select on procurement_v3.supplier_disclosure from procurement_api_read`.execute(
        owner
      );
      expect((await scopeCodes())._unsafeUnwrapErr()).toMatchObject({
        type: 'ServiceUnavailable',
        reason: 'not_readable',
      });
      expect(await lookupCount()).toBe(before);
      await sql`grant select on procurement_v3.supplier_disclosure to procurement_api_read`.execute(
        owner
      );
      expect((await scopeCodes())._unsafeUnwrap()).toEqual(new Set([code]));

      await sql`create or replace view procurement_v3.supplier_names_public as
        select fiscal_code_clean, naming, display_name, false as code_shown
        from procurement_v3.supplier_name_rows`.execute(owner);
      await check(false);
      expect(await pid()).toBe(backend);

      await sql`drop view procurement_v3.supplier_names_public`.execute(owner);
      await sql`create view procurement_v3.supplier_names_public as
        select fiscal_code_clean, naming, display_name, code_shown::text as code_shown
        from procurement_v3.supplier_name_rows`.execute(owner);
      await sql`grant select on procurement_v3.supplier_names_public to procurement_api_read`.execute(
        owner
      );
      await expect(readNames()).rejects.toMatchObject({ code: '0A000' });
      // Only a boolean true clears the code. The replacement view returns text.
      expect((await readNames()).get(code)).toEqual({ kind: 'hidden', name: null, source: 'view' });
      expect(await pid()).not.toBe(backend);
    } finally {
      await api.destroy();
      await sql`drop view if exists procurement_v3.supplier_names_public`.execute(owner);
      await SUPPLIER_NAMES_VIEW.execute(owner);
      await sql`grant select on procurement_v3.supplier_names_public, procurement_v3.supplier_disclosure
        to procurement_api_read`.execute(owner);
      await sql`update procurement_v3.supplier_name_rows set code_shown = true
        where fiscal_code_clean = ${code}`.execute(owner);
    }
  });

  it('refuses a read against a moved publication', async () => {
    if (db === undefined) throw new Error('no database');
    const source = makeDaV3AnalysisSource(db, noNaturalPersonForms);
    const gen = (await source.generation())._unsafeUnwrap();
    if (gen === null) throw new Error('no generation');
    await sql`update procurement_v3.da_release set data_as_of = now()`.execute(db);
    const moved = await source.statsFor(DA, { ...DA, authorityCui: BUYER.fiscalCode ?? '' }, gen);
    expect(moved._unsafeUnwrapErr().type).toBe('ServiceUnavailable');
  });
});

/**
 * The publish-time rollups answer exactly as the live rows do. A reference
 * build (the data platform's rules, agreed 18 Nov) runs over a varied seed; a
 * battery of reads runs live first, then over the rollups through a fresh
 * source, and every answer must be identical.
 *
 * Sequential, like the whole file: these tests build on the publication, the
 * public views (earlier describes), the seed, the rollups and the approved-grant
 * login the parity test creates. Run the file, not a single test.
 */
describe('rollups answer exactly as the live rows', () => {
  const ROLLUP_BASE = `
    create table procurement_v3.f_rollup_base as
    select case when b.fiscal_code_status = 'valid' then b.fiscal_code_clean end as authority_cui,
           case when p.supplier_party_id is null then null
                when sv.supplier_id is not null and s.fiscal_code_status = 'valid' and s.fiscal_code_clean is not null
                  then sv.supplier_id
                else 0 end as supplier_ref,
           case when p.category_code ~ '^[0-9]{2}' then left(p.category_code, 8) end as cpv8,
           t.county_code, t.region,
           date_trunc('month', p.finalization_day)::date as month,
           p.counted, p.counted_value, p.symbolic_price
    from procurement_v3.da_purchases p
    left join procurement_v3.da_parties b
      on b.source_name = p.source_name and b.party_kind = 'buyer' and b.portal_party_id = p.buyer_party_id
    left join procurement_v3.da_parties s
      on s.source_name = p.source_name and s.party_kind = 'supplier' and s.portal_party_id = p.supplier_party_id
    left join procurement_v3.supplier_disclosure sv on sv.fiscal_code_clean = s.fiscal_code_clean
    left join core.public_entities pe
      on pe.cui = b.fiscal_code_clean and b.fiscal_code_status = 'valid'
    left join companies_v2.registrations areg
      on areg.cui = b.fiscal_code_clean and b.fiscal_code_status = 'valid'
     and pe.territorial_siruta_code is null
    left join core.territories t
      on t.territorial_siruta_code = coalesce(pe.territorial_siruta_code, areg.selected_uat_siruta_code)
     and t.privacy_class = 'public'`;
  const MEASURES = `count(*) as purchases, count(*) filter (where counted) as counted_purchases,
    coalesce(sum(counted_value) filter (where counted), 0)::numeric(20,2) as counted_value,
    count(*) filter (where symbolic_price) as symbolic_purchases`;
  const TABLES: readonly (readonly [string, string])[] = [
    ['da_rollup_authority_month', 'authority_cui'],
    ['da_rollup_supplier_month', 'supplier_ref'],
    ['da_rollup_cpv_month', 'cpv8'],
    ['da_rollup_county_month', 'county_code, region'],
    ['da_rollup_authority_supplier_month', 'authority_cui, supplier_ref, county_code, region'],
    ['da_rollup_supplier_cpv_month', 'supplier_ref, cpv8'],
    ['da_rollup_county_cpv_month', 'county_code, region, cpv8'],
    ['da_rollup_authority_cpv_month', 'authority_cui, cpv8'],
  ];

  const seed = async (trx: Kysely<ProdDatabase>): Promise<void> => {
    for (const [id, code, status] of [
      ['rb1', '1000001', 'valid'],
      ['rb2', '1000002', 'valid'],
      ['rb3', '1000003', 'valid'],
      ['rb4', '1000004', 'invalid'],
      ['rb5', '1000005', 'valid'],
    ] as const)
      await sql`insert into procurement_v3.da_parties values (${SOURCE}, 'buyer', ${id}, ${code}, ${status}, 'B')`.execute(
        trx
      );
    await sql`insert into procurement_v3.da_parties values (${SOURCE}, 'supplier', 'rc2', '2000002', 'valid', 'C2')`.execute(
      trx
    );
    await sql`insert into procurement_v3.supplier_privacy (fiscal_code_clean, public, supplier_kind)
      values ('2000002', true, 'company')`.execute(trx);
    // Named by the view (code only), so its supplier scopes read rows (PROC-DG0B).
    await sql`insert into procurement_v3.supplier_names_public values
      ('2000002', 'withheld', null, true)`.execute(trx);
    await sql`insert into core.public_entities values ('1000001', '777')`.execute(trx);
    await sql`insert into companies_v2.registrations values ('1000002', '777')`.execute(trx);
    await sql`insert into core.territories (territorial_siruta_code, county_code, region)
      values ('777', 'AB', 'Centru')`.execute(trx);
    // A public territory with no county: geography resolves, the county bucket is unknown.
    await sql`insert into core.public_entities values ('1000005', '888')`.execute(trx);
    await sql`insert into core.territories (territorial_siruta_code, county_code, region)
      values ('888', null, null)`.execute(trx);
    await sql`
      insert into procurement_v3.da_purchases
        (purchase_id, source_name, outcome, finalization_day, counted, counted_value, symbolic_price,
         category_code, buyer_party_id, supplier_party_id)
      select 'x' || g, ${SOURCE}, case when g % 7 = 0 then 'refused' else 'accepted' end,
             case when g % 13 = 0 then null else date '2023-01-01' + ((g * 11) % 1095) end,
             g % 5 <> 0, case when g % 5 <> 0 then ((g * 37) % 1000)::numeric + 0.25 end, g % 17 = 0,
             (array['44110000-4', '44111000-1', '45200000-9', '03100000-2', '4', 'X1234', null])[1 + g % 7],
             (array['rb1', 'rb2', 'rb3', 'rb4', 'rb5', ${BUYER.portalPartyId}])[1 + g % 6],
             (array[${COMPANY.portalPartyId}, 'rc2', ${SOLE_TRADER.portalPartyId}, null])[1 + g % 4]
      from generate_series(1, 400) g`.execute(trx);
  };

  const buildRollups = async (trx: Kysely<ProdDatabase>): Promise<void> => {
    await sql.raw(ROLLUP_BASE).execute(trx);
    // The buyer's place, pinned to the publication (GEO_JOIN, one row per valid buyer code).
    await sql
      .raw(
        `create table procurement_v3.da_buyer_geography as
         select distinct on (b.fiscal_code_clean) b.fiscal_code_clean as authority_cui,
                t.territorial_siruta_code, t.county_code, t.region, now() as copied_at
         from procurement_v3.da_parties b
         left join core.public_entities pe on pe.cui = b.fiscal_code_clean
         left join companies_v2.registrations areg
           on areg.cui = b.fiscal_code_clean and pe.territorial_siruta_code is null
         left join core.territories t
           on t.territorial_siruta_code = coalesce(pe.territorial_siruta_code, areg.selected_uat_siruta_code)
          and t.privacy_class = 'public'
         where b.party_kind = 'buyer' and b.fiscal_code_status = 'valid'
         order by b.fiscal_code_clean`
      )
      .execute(trx);
    for (const [table, keys] of TABLES)
      await sql
        .raw(
          `create table procurement_v3.${table} as select ${keys}, month, ${MEASURES}
           from procurement_v3.f_rollup_base group by ${keys}, month`
        )
        .execute(trx);
    await sql
      .raw(
        `create table procurement_v3.da_rollup_distinct as
         select kind as bucket_kind, bucket,
                count(distinct authority_cui) as distinct_authorities,
                count(distinct supplier_ref) filter (where supplier_ref > 0) as distinct_public_suppliers,
                coalesce(bool_or(supplier_ref = 0), false) as has_withheld
         from (select 'month' as kind, month as bucket, authority_cui, supplier_ref
                 from procurement_v3.f_rollup_base where month is not null
               union all
               select 'quarter', date_trunc('quarter', month)::date, authority_cui, supplier_ref
                 from procurement_v3.f_rollup_base where month is not null
               union all
               select 'year', date_trunc('year', month)::date, authority_cui, supplier_ref
                 from procurement_v3.f_rollup_base where month is not null) x
         group by 1, 2`
      )
      .execute(trx);
  };

  const COUNTED_SCOPES: readonly Record<string, unknown>[] = [
    {},
    { year: 2025 },
    { from: '2023-01' },
    { from: '2024-03', to: '2025-06' },
    { authorityCui: '1000001', year: 2024 },
    { supplierCui: COMPANY.fiscalCode, from: '2023-01' },
    { supplierCui: '2000002', year: 2025 },
    { supplierCui: SOLE_TRADER.fiscalCode },
    { buyerCounty: 'AB' },
    { buyerRegion: 'Centru', cpvDivision: '44' },
    { cpvGroup: '441' },
    { authorityCui: '1000002', supplierCui: '2000002' },
    { supplierCui: '2000002', cpvClass: '4411' },
    // A buyer and a CPV filter together, unbounded: the authority x CPV table answers every
    // shape, and its zeroed row for this buyer and code (in an empty month) must add nothing.
    { authorityCui: '1000001', cpvDivision: '44' },
    // One county with one category, in a period: part of each answer is read from a monthly table.
    { buyerCounty: 'AB', cpvDivision: '44', from: '2024-03', to: '2025-06' },
  ];

  const DISTINCT = [
    'distinctAuthorities',
    'distinctSuppliers',
    'distinctCountedAuthorities',
    'distinctCountedSuppliers',
  ] as const;

  /**
   * The battery's requests in order, each flagged when the analysis contract refuses it by design:
   * a distinct count, breakdown or concentration over a key the scope already fixes (a CPV scope
   * fixes its level and every coarser one).
   */
  const batteryRefusals = (): boolean[] => {
    const out: boolean[] = [];
    for (const extra of COUNTED_SCOPES) {
      const authority = 'authorityCui' in extra;
      const supplier = 'supplierCui' in extra;
      // A CPV scope fixes its level and every coarser one.
      const cpvLevels = ['cpvDivision', 'cpvGroup', 'cpvClass', 'cpvCategory'];
      const cpvScope = Math.max(...cpvLevels.map((level, i) => (level in extra ? i : -1)));
      const fixes = (dimension: string): boolean => {
        if (dimension === 'authority') return authority;
        if (dimension === 'supplier') return supplier;
        const level = cpvLevels.indexOf(dimension);
        if (level >= 0) return level <= cpvScope;
        return dimension in extra;
      };
      out.push(false, false, false);
      for (const measure of DISTINCT)
        for (let bucket = 0; bucket < 3; bucket += 1)
          out.push(measure.endsWith('Authorities') ? authority : supplier);
      for (const dimension of [
        'authority',
        'supplier',
        'cpvDivision',
        'cpvGroup',
        'cpvClass',
        'cpvCategory',
        'buyerCounty',
        'buyerRegion',
      ])
        for (let rank = 0; rank < 2; rank += 1) out.push(fixes(dimension));
      out.push(supplier, supplier, false);
    }
    return out;
  };

  const battery = async (d: AnalysisDeps): Promise<unknown[]> => {
    const out: unknown[] = [];
    for (const extra of COUNTED_SCOPES) {
      const scope = { ...DA, ...extra };
      out.push(await analysisStats(d, { scope }));
      out.push(await analysisSeries(d, { scope, measure: 'valueAwardedSum', bucket: 'month' }));
      out.push(await analysisSeries(d, { scope, measure: 'recordCount', bucket: 'year' }));
      for (const measure of DISTINCT)
        for (const bucket of ['month', 'quarter', 'year'] as const)
          out.push(await analysisSeries(d, { scope, measure, bucket }));
      for (const dimension of [
        'authority',
        'supplier',
        'cpvDivision',
        'cpvGroup',
        'cpvClass',
        'cpvCategory',
        'buyerCounty',
        'buyerRegion',
      ] as const)
        for (const rankBy of ['value', 'count'] as const)
          out.push(
            await analysisBreakdown(d, {
              scope,
              dimension,
              // Fewer than the fixture's supplier keys, so the supplier remainder is not empty.
              topN: dimension === 'supplier' ? 2 : 3,
              rankBy,
            })
          );
      for (const basis of ['value', 'count'] as const)
        out.push(await analysisConcentration(d, { scope, basis }));
      out.push(await analysisRecords(d, { scope, sort: 'value_desc', pageSize: 5 }));
    }
    return out;
  };

  /**
   * PROC-NZ8X: the first places by counted purchases, against the older ranking by records over a
   * scope that holds counted purchases only. The older ranking of the full scope names others.
   */
  const expectCountedRanking = async (d: AnalysisDeps): Promise<void> => {
    let others = 0;
    for (const extra of COUNTED_SCOPES) {
      for (const [dimension, fixed] of [
        ['authority', 'authorityCui'],
        ['supplier', 'supplierCui'],
      ] as const) {
        if (fixed in extra) continue;
        const buckets = async (
          scope: Record<string, unknown>,
          rankBy: 'count' | 'countedCount',
          topN: number
        ) => {
          const block = (
            await analysisBreakdown(d, { scope: { ...DA, ...scope }, dimension, topN, rankBy })
          )._unsafeUnwrap()[0];
          expect(block?.rankedBy).toBe(rankBy);
          return block?.buckets ?? [];
        };
        const places = async (...asked: Parameters<typeof buckets>) =>
          (await buckets(...asked))
            .filter((bucket) => bucket.kind === 'top' && bucket.withValueCount !== '0')
            .map((bucket) => [bucket.key, bucket.withValueCount]);
        // Another order of the same population: every record is still in the answer.
        const records = async (rankBy: 'count' | 'countedCount') =>
          (await buckets(extra, rankBy, 2)).reduce((n, b) => n + Number(b.recordCount), 0);
        expect(await records('countedCount')).toBe(await records('count'));
        for (const topN of [1, 2]) {
          const got = await places(extra, 'countedCount', topN);
          expect(got, `${JSON.stringify(extra)} ${dimension} ${String(topN)}`).toEqual(
            await places({ valueMin: 0, ...extra }, 'count', topN)
          );
          if (JSON.stringify(got) !== JSON.stringify(await places(extra, 'count', topN)))
            others += 1;
        }
      }
    }
    // Ranked by every record, some first places are other ones, or the comparison proves nothing.
    expect(others).toBeGreaterThan(0);
  };

  /**
   * PROC-G0YS: the parties of counted purchases, against the older counts over a scope that holds
   * counted purchases only (a value of at least 0, read from the rows). A period with records and no
   * counted purchase is 0 here and no point there.
   */
  const expectCountedParties = async (d: AnalysisDeps): Promise<void> => {
    let fewer = 0;
    for (const extra of COUNTED_SCOPES) {
      const scope = { ...DA, ...extra };
      const countedOnly = { valueMin: 0, ...scope };
      const label = JSON.stringify(extra);
      for (const [counted, every, fixed] of [
        ['distinctCountedAuthorities', 'distinctAuthorities', 'authorityCui'],
        ['distinctCountedSuppliers', 'distinctSuppliers', 'supplierCui'],
      ] as const) {
        if (fixed in extra) continue;
        for (const bucket of ['month', 'quarter', 'year'] as const) {
          const points = async (over: typeof scope, measure: typeof counted | typeof every) =>
            (await analysisSeries(d, { scope: over, measure, bucket }))._unsafeUnwrap()[0]
              ?.points ?? [];
          const got = await points(scope, counted);
          const all = await points(scope, every);
          const reference = new Map(
            (await points(countedOnly, every)).map((point) => [point.bucket, point.value])
          );
          expect(got, `${label} ${counted} ${bucket}`).toEqual(
            all.map((point) => ({
              bucket: point.bucket,
              value: reference.get(point.bucket) ?? '0',
            }))
          );
          if (JSON.stringify(got) !== JSON.stringify(all)) fewer += 1;
        }
      }
      if ('supplierCui' in extra) continue;
      const block = async (over: typeof scope) =>
        (await analysisConcentration(d, { scope: over, basis: 'value' }))._unsafeUnwrap()[0];
      expect((await block(scope))?.countedSupplierCount, label).toBe(
        (await block(countedOnly))?.supplierCount
      );
    }
    // Refused and expired offers alone name some party here, or the comparison proves nothing.
    expect(fewer).toBeGreaterThan(0);
  };

  /**
   * The buyer's locality (owner, 11 Dec 2026): answered from da_rollup_authority_month joined to the
   * pinned geography. Localities ranked under scopes that leave the locality free, and a locality's
   * own figures, series, buyer and county rankings and records total. Buyers 1000001 (public
   * entity) and 1000002 (registered office) sit in 777 (AB, Centru); 1000005 in 888, which has no
   * county; 1000003 has no place and 1000004 no valid code. '0999' matches nothing.
   */
  const LOCALITY_SCOPES: readonly Record<string, unknown>[] = [
    {},
    { year: 2025 },
    { buyerCounty: 'AB' },
    { buyerRegion: 'Centru', from: '2024-03', to: '2025-06' },
    { buyerSiruta: '777' },
    { buyerSiruta: '777', year: 2024 },
    { buyerSiruta: '888' },
    { buyerSiruta: '777', authorityCui: '1000002' },
    { buyerSiruta: '0999' },
    // A locality with its own county, and with a region it is not in (no rows).
    { buyerSiruta: '777', buyerCounty: 'AB' },
    { buyerSiruta: '777', buyerRegion: 'Vest' },
    // Localities ranked in one county with one category, in a period.
    { buyerCounty: 'AB', cpvDivision: '44', from: '2024-03', to: '2025-06' },
    // Localities ranked under a buyer, alone and with a county.
    { authorityCui: '1000001' },
    { buyerCounty: 'AB', authorityCui: '1000002' },
  ];
  const localityBattery = async (d: AnalysisDeps): Promise<unknown[]> => {
    const out: unknown[] = [];
    for (const extra of LOCALITY_SCOPES) {
      const scope = { ...DA, ...extra };
      if (!('buyerSiruta' in extra)) {
        for (const rankBy of ['value', 'count'] as const)
          out.push(
            await analysisBreakdown(d, { scope, dimension: 'buyerSiruta', topN: 3, rankBy })
          );
        continue;
      }
      out.push(await analysisStats(d, { scope }));
      out.push(await analysisSeries(d, { scope, measure: 'valueAwardedSum', bucket: 'month' }));
      if (!('authorityCui' in extra)) {
        out.push(
          await analysisBreakdown(d, { scope, dimension: 'authority', topN: 3, rankBy: 'value' })
        );
        for (const bucket of ['month', 'quarter', 'year'] as const)
          out.push(await analysisSeries(d, { scope, measure: 'distinctAuthorities', bucket }));
      }
      // A county scope fixes the county: that breakdown is refused by design, so it is not asked.
      if (!('buyerCounty' in extra))
        out.push(
          await analysisBreakdown(d, { scope, dimension: 'buyerCounty', topN: 3, rankBy: 'value' })
        );
      out.push(await analysisRecords(d, { scope, sort: 'value_desc', pageSize: 5 }));
    }
    return out;
  };

  // Every question over the live rows and over the rollups: about half a minute.
  it('every stats, series, distinct, breakdown, concentration and records answer is identical', async () => {
    if (db === undefined || container === undefined) throw new Error('no database');
    await sql`update procurement_v3.da_release set data_as_of = ${AS_OF_2}`.execute(db);
    await seed(db);
    const live = await battery({
      ...daDeps(makeDaV3AnalysisSource(db, noNaturalPersonForms)),
    });
    const liveLocality = await localityBattery({
      ...daDeps(makeDaV3AnalysisSource(db, noNaturalPersonForms)),
    });
    await buildRollups(db);
    // The rollup answers are read as the API's login under the approved grants (SEC-GRANTS-PROC-2211):
    // any read of an ungranted relation or column fails the parity below.
    await sql.raw(approvedAnalysisGrants(await columnsOf(db))).execute(db);
    const statements: string[] = [];
    const failedStatements: string[] = [];
    const logged = new Kysely<ProdDatabase>({
      dialect: new PostgresDialect({
        pool: new pg.Pool({
          host: container.getHost(),
          port: container.getPort(),
          database: container.getDatabase(),
          user: API_LOGIN,
          password: API_LOGIN,
          max: 2,
        }),
      }),
      log: (event) => {
        if (event.level === 'query') statements.push(event.query.sql);
        else failedStatements.push(event.query.sql);
      },
    });
    try {
      const rolled = await battery({
        ...daDeps(makeDaV3AnalysisSource(logged, noNaturalPersonForms)),
      });
      expect(rolled.length).toBe(live.length);
      await expectCountedParties({
        ...daDeps(makeDaV3AnalysisSource(logged, noNaturalPersonForms)),
      });
      await expectCountedRanking({
        ...daDeps(makeDaV3AnalysisSource(logged, noNaturalPersonForms)),
      });
      // Parity of answers, not of failures: every live answer is a real one.
      const failures = (answers: unknown[]) =>
        answers.flatMap((answer, index) => {
          const result = answer as {
            isOk: () => boolean;
            _unsafeUnwrapErr: () => { type: string; message: string };
          };
          return result.isOk()
            ? []
            : [[index, result._unsafeUnwrapErr().type, result._unsafeUnwrapErr().message]];
        });
      // Some scope × shape pairs are refused by design: a distinct count or a breakdown over a key
      // the scope already fixes. Exactly those, and nothing else, may fail.
      const refused = failures(live);
      expect(
        refused.filter(
          ([, type, message]) =>
            type !== 'InvalidInput' ||
            !/requires the measured key \w+ to remain free|is already fixed by the \w+ scope|concentration requires \w+ to remain free/u.test(
              String(message)
            )
        )
      ).toEqual([]);
      // Exactly the requests the contract refuses, by position, and no other.
      const expectedRefused = batteryRefusals().flatMap((isRefused, index) =>
        isRefused ? [index] : []
      );
      expect(batteryRefusals()).toHaveLength(live.length);
      expect(refused.map(([index]) => index)).toEqual(expectedRefused);
      expect(expectedRefused).toHaveLength(96);
      for (let index = 0; index < live.length; index += 1)
        expect({ index, answer: rolled[index] }).toEqual({ index, answer: live[index] });
      // Every rollup and the pinned geography were read, not just present (a rollup the login
      // could not read would fall back to live rows and still match).
      for (const table of [
        ...TABLES.map(([name]) => name),
        'da_rollup_distinct',
        'da_buyer_geography',
      ])
        expect(
          statements.some((text) => text.includes(`"procurement_v3"."${table}"`)),
          table
        ).toBe(true);
      // The buyer and CPV scope read the authority x CPV table itself (a live fallback would also
      // match, and leave its zeroed row untested).
      expect(
        statements.some(
          (text) =>
            text.includes('"procurement_v3"."da_rollup_authority_cpv_month"') &&
            text.includes('r.authority_cui = $') &&
            text.includes('left(r.cpv8, 2) =')
        )
      ).toBe(true);
      // One county with one category: no scope totals are read from the purchases.
      expect(
        statements.filter(
          (text) =>
            text.includes('"procurement_v3"."da_purchases"') &&
            text.includes('as undated_value') &&
            text.includes('t.county_code = $') &&
            !text.includes('p.counted_value >= $')
        )
      ).toEqual([]);
      // The buyer's locality: every answer equals the live one, none fails, and the aggregates
      // read the buyer rollup joined to the pinned geography, never the purchases (only the
      // records page lists purchases).
      statements.length = 0;
      const rolledLocality = await localityBattery({
        ...daDeps(makeDaV3AnalysisSource(logged, noNaturalPersonForms)),
      });
      expect(failures(liveLocality)).toEqual([]);
      expect(rolledLocality.length).toBe(liveLocality.length);
      for (let index = 0; index < liveLocality.length; index += 1)
        expect({ index, answer: rolledLocality[index] }).toEqual({
          index,
          answer: liveLocality[index],
        });
      const joined = statements.filter((text) =>
        text.includes(
          'left join "procurement_v3"."da_buyer_geography" g on g.authority_cui = r.authority_cui'
        )
      );
      expect(joined.some((text) => text.includes('g.territorial_siruta_code as key'))).toBe(true);
      expect(joined.some((text) => text.includes('g.territorial_siruta_code = $'))).toBe(true);
      expect(joined.some((text) => text.includes('da_rollup_authority_cpv_month'))).toBe(true);
      // Besides the records page's rows, only the publication's quality measurement (meta, read once
      // per publication) may read the purchases.
      expect(
        statements.filter(
          (text) =>
            text.includes('"procurement_v3"."da_purchases"') &&
            !text.includes('as supplier_display_kind') &&
            !text.includes('as with_geo')
        )
      ).toEqual([]);
      // PROC-YP8P: whole-release distinct suppliers by quarter come from the quarter rows (a
      // marked quarter row shows through), and a publication without them counts as before.
      const quarterly = async (window: Record<string, unknown> = {}) =>
        analysisSeries(
          {
            ...daDeps(makeDaV3AnalysisSource(logged, noNaturalPersonForms)),
          },
          { scope: { ...DA, ...window }, measure: 'distinctSuppliers', bucket: 'quarter' }
        );
      const pointsOf = (answer: Awaited<ReturnType<typeof quarterly>>) =>
        (answer._unsafeUnwrap()[0]?.points ?? []).map((point) => [point.bucket, point.value]);
      // A window ending mid-quarter is not aligned: counted from the facts, never the quarter rows.
      const MID = { from: '2023-01', to: '2025-05' };
      const counted = JSON.stringify(await quarterly());
      const midCounted = JSON.stringify(await quarterly(MID));
      const quarterPoints = pointsOf(await quarterly());
      await sql`update procurement_v3.da_rollup_distinct set distinct_public_suppliers = distinct_public_suppliers + 1000
        where bucket_kind = 'quarter'`.execute(db);
      // Every dated quarter shows the marked count exactly (the undated bucket is never served).
      expect(pointsOf(await quarterly())).toEqual(
        quarterPoints.map(([bucket, value]) => [
          bucket,
          bucket === null ? value : String(Number(value) + 1000),
        ])
      );
      statements.length = 0;
      expect(JSON.stringify(await quarterly(MID))).toEqual(midCounted);
      // ...and never even probes the quarter rows.
      expect(statements.some((text) => text.includes('"da_rollup_distinct"'))).toBe(false);
      await sql`update procurement_v3.da_rollup_distinct set distinct_public_suppliers = distinct_public_suppliers - 1000
        where bucket_kind = 'quarter'`.execute(db);
      await sql`create table procurement_v3.f_quarters as
        select * from procurement_v3.da_rollup_distinct where bucket_kind = 'quarter'`.execute(db);
      await sql`delete from procurement_v3.da_rollup_distinct where bucket_kind = 'quarter'`.execute(
        db
      );
      expect(JSON.stringify(await quarterly())).toEqual(counted);
      await sql`insert into procurement_v3.da_rollup_distinct select * from procurement_v3.f_quarters`.execute(
        db
      );
      await sql`drop table procurement_v3.f_quarters`.execute(db);
      expect(JSON.stringify(await quarterly())).toEqual(counted);
      // The kernel's geography moves after the publish: every answer keeps the published
      // place (rollups and live rows both read the pinned table), so nothing changes.
      await sql`update core.territories set county_code = 'QQ' where territorial_siruta_code = '777'`.execute(
        db
      );
      const moved = await battery({
        ...daDeps(makeDaV3AnalysisSource(logged, noNaturalPersonForms)),
      });
      for (let index = 0; index < live.length; index += 1)
        expect({ index, answer: moved[index] }).toEqual({ index, answer: live[index] });
      // The locality reads keep the published place too (the rollup's join reads the pinned table).
      const movedLocality = await localityBattery({
        ...daDeps(makeDaV3AnalysisSource(logged, noNaturalPersonForms)),
      });
      for (let index = 0; index < liveLocality.length; index += 1)
        expect({ index, answer: movedLocality[index] }).toEqual({
          index,
          answer: liveLocality[index],
        });
      await sql`update core.territories set county_code = 'AB' where territorial_siruta_code = '777'`.execute(
        db
      );
      // A code that flipped to restricted keeps its old rows, zeroed (never deleted): they
      // must never contribute a key, a count or a name, in buckets, distincts or key lists.
      const owner = db;
      const idOf = async (code: string): Promise<string> =>
        (
          await sql<{
            id: string;
          }>`select supplier_id::text as id from procurement_v3.supplier_privacy
            where fiscal_code_clean = ${code}`.execute(owner)
        ).rows[0]?.id ?? '-1';
      const flipped = await idOf(SOLE_TRADER.fiscalCode ?? '');
      const publicRef = await idOf('2000002');
      // Real supplier ids: an unmapped ref would fold into natural_person and prove nothing.
      expect(flipped).toMatch(/^[1-9][0-9]*$/u);
      expect(publicRef).toMatch(/^[1-9][0-9]*$/u);
      expect(flipped).not.toBe(publicRef);
      for (const table of [
        'da_rollup_supplier_month',
        'da_rollup_supplier_cpv_month',
        'da_rollup_authority_supplier_month',
      ])
        await sql`insert into ${sql.table(`procurement_v3.${table}`)}
          (supplier_ref, month, purchases, counted_purchases, counted_value, symbolic_purchases)
          values (${flipped}::bigint, '2025-01-01', 0, 0, 0, 0)`.execute(db);
      // Zeroed rows in a month and under keys nothing else carries must not add a bucket,
      // a month (series points, min/max month) or a key either.
      for (const [table, keys, values] of [
        ['da_rollup_county_month', 'county_code, region', `'ZZ', 'Gone'`],
        ['da_rollup_cpv_month', 'cpv8', `'99999999'`],
        ['da_rollup_authority_month', 'authority_cui', `'9999999'`],
        ['da_rollup_county_cpv_month', 'county_code, region, cpv8', `'ZZ', 'Gone', '99999999'`],
        ['da_rollup_authority_cpv_month', 'authority_cui, cpv8', `'9999999', '99999999'`],
        ['da_rollup_authority_cpv_month', 'authority_cui, cpv8', `'1000001', '44110000'`],
        ['da_rollup_supplier_month', 'supplier_ref', publicRef],
        ['da_rollup_supplier_cpv_month', 'supplier_ref, cpv8', `${publicRef}, '99999999'`],
        [
          'da_rollup_authority_supplier_month',
          'authority_cui, supplier_ref, county_code, region',
          `'9999999', ${publicRef}, 'ZZ', 'Gone'`,
        ],
      ] as const)
        await sql
          .raw(
            `insert into procurement_v3.${table} (${keys}, month, purchases, counted_purchases, counted_value, symbolic_purchases)
             values (${values}, '2030-01-01', 0, 0, 0, 0)`
          )
          .execute(db);
      const zeroed = await battery({
        ...daDeps(makeDaV3AnalysisSource(logged, noNaturalPersonForms)),
      });
      for (let index = 0; index < live.length; index += 1)
        expect({ index, answer: zeroed[index] }).toEqual({ index, answer: live[index] });
      // Even a non-zero row under a restricted code (the build STOPs on it) is withheld on read:
      // its 3 purchases and 30 lei land in the one natural_person bucket, under no key of its own.
      const withheldBucket = async () => {
        const answer = await analysisBreakdown(
          {
            ...daDeps(makeDaV3AnalysisSource(logged, noNaturalPersonForms)),
          },
          { scope: { ...DA, year: 2025 }, dimension: 'supplier', topN: 10 }
        );
        noLeak(answer);
        const buckets = answer._unsafeUnwrap()[0]?.buckets ?? [];
        const bucket = buckets.find((b) => b.key === 'natural_person');
        return {
          keys: buckets.map((b) => b.key),
          records: BigInt(bucket?.recordCount ?? '-1'),
          value: new Decimal(bucket?.valueSum ?? '0'),
        };
      };
      const before = await withheldBucket();
      await sql`insert into procurement_v3.da_rollup_supplier_month
        (supplier_ref, month, purchases, counted_purchases, counted_value, symbolic_purchases)
        values (${flipped}::bigint, '2025-02-01', 3, 3, 30, 0)`.execute(db);
      const guarded = await withheldBucket();
      expect(before.records).toBeGreaterThan(0n);
      expect(guarded.keys).toEqual(before.keys);
      expect(guarded.records - before.records).toBe(3n);
      expect(guarded.value.minus(before.value).toFixed(2)).toBe('30.00');
      // Without the supplier_disclosure grant the rollups still answer (PROC-C4HN: summed per
      // supplier, nothing joined) and withhold every supplier: the same requests, and only
      // they, are refused, and no answer keys, echoes or names a supplier. Wired as production
      // wires it (D6 enforced), so a supplier scope echoes `withheld`.
      await sql`revoke select on procurement_v3.supplier_disclosure from procurement_api_read`.execute(
        db
      );
      try {
        statements.length = 0;
        failedStatements.length = 0;
        const closed = await battery({
          ...daDeps(makeDaV3AnalysisSource(logged, noNaturalPersonForms)),
          supplierDisclosure: makeSupplierDisclosureRepo(logged, true),
        });
        // The same refusals, by position, type and message; no statement failed (a caught error
        // must not stand in for a refusal or an answer).
        expect(failures(closed)).toEqual(refused);
        expect(failedStatements).toEqual([]);
        // The view is only probed for its privilege, never read.
        expect(
          statements.filter(
            (text) =>
              text.includes('supplier_disclosure') &&
              !text.includes('has_table_privilege') &&
              !text.includes('pg_attribute')
          )
        ).toEqual([]);
        // The supplier rollups answered (no fallback to the live rows), and nothing read the view
        // but the privilege probes.
        for (const table of [
          'da_rollup_supplier_month',
          'da_rollup_supplier_cpv_month',
          'da_rollup_authority_supplier_month',
        ])
          expect(
            statements.some((text) => text.includes(`"procurement_v3"."${table}"`)),
            table
          ).toBe(true);
        const supplierCodes = [COMPANY.fiscalCode ?? '', '2000002', ...WITHHELD_CODES].filter(
          (code) => code !== ''
        );
        expect(supplierCodes.length).toBeGreaterThanOrEqual(5);
        for (const answer of closed) {
          noLeak(answer);
          const raw = JSON.stringify(answer);
          // Anywhere, embedded or not (a canonicalScope echo included).
          for (const code of supplierCodes)
            expect(raw).not.toMatch(new RegExp(`(?<![0-9])${code}(?![0-9])`, 'u'));
          expect(raw).not.toContain(COMPANY_REGISTRY_NAME);
        }
      } finally {
        await sql`grant select on procurement_v3.supplier_disclosure to procurement_api_read`.execute(
          db
        );
      }
    } finally {
      await logged.destroy();
    }
  }, 90_000);

  it('pages records by value and by date in exactly the single-ORDER-BY order, across the keyed/unkeyed boundary', async () => {
    if (db === undefined) throw new Error('no database');
    const source = makeDaV3AnalysisSource(db, noNaturalPersonForms);
    const gen = (await source.generation())._unsafeUnwrap();
    if (gen === null) throw new Error('no generation');
    const undated = await sql<{ n: string }>`select count(*)::text as n
      from procurement_v3.da_purchases where finalization_day is null`.execute(db);
    expect(Number(undated.rows[0]?.n)).toBeGreaterThan(0);
    for (const [sort, direction, key] of [
      ['value_desc', 'desc', 'case when counted then counted_value end'],
      ['value_asc', 'asc', 'case when counted then counted_value end'],
      ['date_desc', 'desc', 'finalization_day'],
      ['date_asc', 'asc', 'finalization_day'],
    ] as const) {
      const expected = (
        await sql<{ id: string }>`select purchase_id as id from procurement_v3.da_purchases
          order by ${sql.raw(key)} ${sql.raw(direction)} nulls last,
                   purchase_id ${sql.raw(direction)}`.execute(db)
      ).rows.map((row) => row.id);
      const pages: string[][] = [];
      for (let offset = 0; offset < expected.length + 7; offset += 7) {
        const page = await source.recordsFor(DA, DA, gen, { sort, offset, limit: 7 });
        pages.push(page._unsafeUnwrap().rows.map((row) => row.id));
      }
      // Page by page: each page is exactly its slice of the one ORDER BY.
      expect({ sort, pages }).toEqual({
        sort,
        pages: pages.map((_, i) => expected.slice(i * 7, (i + 1) * 7)),
      });
    }

    // A geography scope pages over the buyer's pinned place, read as the API's login (the
    // approved grants; the role exists from the parity test above, this file is sequential).
    if (container === undefined) throw new Error('no container');
    const api = new Kysely<ProdDatabase>({
      dialect: new PostgresDialect({
        pool: new pg.Pool({
          host: container.getHost(),
          port: container.getPort(),
          database: container.getDatabase(),
          user: API_LOGIN,
          password: API_LOGIN,
          max: 1,
        }),
      }),
    });
    try {
      const geoSource = makeDaV3AnalysisSource(api, noNaturalPersonForms);
      const geoGen = (await geoSource.generation())._unsafeUnwrap();
      if (geoGen === null) throw new Error('no generation');
      const scope = { ...DA, buyerCounty: 'AB' };
      for (const [sort, direction] of [
        ['date_desc', 'desc'],
        ['date_asc', 'asc'],
      ] as const) {
        const expected = (
          await sql<{ id: string }>`select p.purchase_id as id from procurement_v3.da_purchases p
            join procurement_v3.da_parties b
              on b.source_name = p.source_name and b.party_kind = 'buyer'
             and b.portal_party_id = p.buyer_party_id and b.fiscal_code_status = 'valid'
            join procurement_v3.da_buyer_geography t on t.authority_cui = b.fiscal_code_clean
            where t.county_code = 'AB'
            order by p.finalization_day ${sql.raw(direction)} nulls last,
                     p.purchase_id ${sql.raw(direction)}`.execute(db)
        ).rows.map((row) => row.id);
        expect(expected.length).toBeGreaterThan(14);
        const pages: string[][] = [];
        for (let offset = 0; offset < expected.length + 7; offset += 7) {
          const page = await geoSource.recordsFor(DA, scope, geoGen, { sort, offset, limit: 7 });
          pages.push(page._unsafeUnwrap().rows.map((row) => row.id));
        }
        expect({ sort, pages }).toEqual({
          sort,
          pages: pages.map((_, i) => expected.slice(i * 7, (i + 1) * 7)),
        });
      }
    } finally {
      await api.destroy();
    }
  });

  it('pages a CPV scope exactly as the left() test does, with the index-able range beside it', async () => {
    // Prod, 26-27 Nov: 64 of 65 records timeouts were an 8-digit cpvCode under a value or date
    // order; left() has no statistics, so the planner walked a whole ordering index. The scope now
    // also carries the same prefix as a range on category_code; the rows must not change.
    if (db === undefined || container === undefined) throw new Error('no database');
    const statements: { sql: string; parameters: readonly unknown[] }[] = [];
    const aggregates: string[] = [];
    const logged = new Kysely<ProdDatabase>({
      dialect: new PostgresDialect({
        pool: new pg.Pool({ connectionString: container.getConnectionUri(), max: 1 }),
      }),
      log: (event) => {
        if (event.query.sql.includes('p.purchase_id as id'))
          statements.push({ sql: event.query.sql, parameters: event.query.parameters });
        else if (event.query.sql.includes('category_code')) aggregates.push(event.query.sql);
      },
    });
    try {
      const source = makeDaV3AnalysisSource(logged, noNaturalPersonForms);
      const gen = (await source.generation())._unsafeUnwrap();
      if (gen === null) throw new Error('no generation');
      const cases = [
        [{ cpvCode: '44110000' }, '44110000'],
        [{ cpvDivision: '44' }, '44'],
        [{ cpvDivision: '30' }, '30'],
        [{ cpvGroup: '441' }, '441'],
        // A leading zero: the next prefix keeps its width ('03' → '04', never '4').
        [{ cpvDivision: '03' }, '03'],
        // The last prefix of its length: a range with no upper bound.
        [{ cpvDivision: '99' }, '99'],
      ] as const;
      let seen = 0;
      const byPrefix = new Map<string, { sql: string; parameters: readonly unknown[] }[]>();
      for (const [scope, prefix] of cases) {
        const before = statements.length;
        for (const [sort, key] of [
          ['date_desc', 'finalization_day'],
          ['value_desc', 'case when counted then counted_value end'],
        ] as const) {
          const expected = (
            await sql<{ id: string }>`select purchase_id as id from procurement_v3.da_purchases
              where left(category_code, ${prefix.length}) = ${prefix}
              order by ${sql.raw(key)} desc nulls last, purchase_id desc`.execute(db)
          ).rows.map((row) => row.id);
          seen += expected.length;
          const got: string[] = [];
          for (let offset = 0; offset < expected.length + 7; offset += 7) {
            const page = await source.recordsFor(DA, { ...DA, ...scope }, gen, {
              sort,
              offset,
              limit: 7,
            });
            got.push(...page._unsafeUnwrap().rows.map((row) => row.id));
          }
          expect({ scope, sort, got }).toEqual({ scope, sort, got: expected });
        }
        byPrefix.set(prefix, statements.slice(before));
      }
      expect(seen).toBeGreaterThan(0);
      // Every CPV-scoped page statement carries the range; only the last prefix of its length (99)
      // has no upper bound (its next would be 100, which sorts before every 99… code).
      const lower = /p\.category_code >= \$\d+/u;
      const upper = /p\.category_code < \$\d+/u;
      for (const [prefix, list] of byPrefix) {
        expect(list.length, prefix).toBeGreaterThan(0);
        for (const statement of list) {
          expect(statement.sql, prefix).toMatch(lower);
          expect(upper.test(statement.sql), prefix).toBe(prefix !== '99');
        }
      }
      // The bounds' values: division 03 reads [03, 04).
      for (const statement of byPrefix.get('03') ?? []) {
        expect(statement.parameters).toContain('03');
        expect(statement.parameters).toContain('04');
      }
      // Aggregates (the page's total) keep the plain left() test.
      expect(aggregates.length).toBeGreaterThan(0);
      for (const statement of aggregates) expect(statement).not.toMatch(lower);
    } finally {
      await logged.destroy();
    }
  });

  it('pages one supplier by date per party id exactly as the single ORDER BY, across sources and shared ids', async () => {
    // PROC-Z6GX (owner, 5 Dec 2026): a supplier-only scope in date order reads each of the
    // code's party ids through the supplier-day index (limit + offset rows each), then sorts and
    // pages. The rows, their order and each page must not change. 2000002 keeps one id (rc2) in
    // both sources and has a second id (rc2b) whose days interleave with rc2's; 2000004's id (rc4)
    // is another company's (2000005) in the archive source, with newer rows, which the scope must
    // never list. Every ninth new row has no day, but none of the archive: such a one is not served.
    if (db === undefined || container === undefined) throw new Error('no database');
    const ARCHIVE = 'elicitatie_istoric_api_pub';
    const statements: { sql: string; parameters: readonly unknown[] }[] = [];
    const logged = new Kysely<ProdDatabase>({
      dialect: new PostgresDialect({
        pool: new pg.Pool({ connectionString: container.getConnectionUri(), max: 1 }),
      }),
      log: (event) => {
        if (event.query.sql.includes('p.purchase_id as id'))
          statements.push({ sql: event.query.sql, parameters: event.query.parameters });
      },
    });
    const parties = [
      [ARCHIVE, 'rc2', '2000002'],
      [SOURCE, 'rc2b', '2000002'],
      [SOURCE, 'rc4', '2000004'],
      [ARCHIVE, 'rc4', '2000005'],
    ] as const;
    try {
      for (const [source, id, code] of parties)
        await sql`insert into procurement_v3.da_parties
          (source_name, party_kind, portal_party_id, fiscal_code_clean, fiscal_code_status, name_as_written)
          values (${source}, 'supplier', ${id}, ${code}, 'valid', 'C')`.execute(db);
      for (const code of ['2000004', '2000005']) {
        await sql`insert into procurement_v3.supplier_privacy (fiscal_code_clean, public, supplier_kind)
          values (${code}, true, 'company')`.execute(db);
        await sql`insert into procurement_v3.supplier_names_public
          (fiscal_code_clean, naming, display_name, code_shown)
          values (${code}, 'withheld', null, true)`.execute(db);
      }
      // rc2's archive rows share days with its current-source rows (ties go by purchase id).
      await sql`insert into procurement_v3.da_purchases
          (purchase_id, source_name, outcome, finalization_day, counted, counted_value, symbolic_price,
           category_code, buyer_party_id, supplier_party_id)
        select 'pz6-' || r.tag || '-' || g, r.source, 'accepted',
               case when g % 9 = 0 and r.source = ${SOURCE} then null
                    else r.first_day + ((g * r.step) % r.span) end,
               true, g, false, '44110000-4', 'rb1', r.id
        from (values (${ARCHIVE}, 'rc2', 'a', date '2023-01-01', 11, 1095, 30),
                     (${SOURCE}, 'rc2b', 'd', date '2023-01-01', 13, 1095, 25),
                     (${SOURCE}, 'rc4', 'b', date '2023-01-01', 7, 400, 20),
                     (${ARCHIVE}, 'rc4', 'c', date '2025-01-01', 5, 300, 40))
             as r(source, id, tag, first_day, step, span, n),
             generate_series(1, r.n) g`.execute(db);

      const source = makeDaV3AnalysisSource(logged, noNaturalPersonForms);
      const gen = (await source.generation())._unsafeUnwrap();
      if (gen === null) throw new Error('no generation');
      // Both sources use buyer rb1 in territory 777. The same supplier ID (rc4) means
      // different companies in those sources. A cross-source match would count all 60.
      await sql`insert into procurement_v3.da_parties values
        (${ARCHIVE}, 'buyer', 'rb1', '1000001', 'valid', 'B')`.execute(db);
      for (const [supplierCui, count, sum] of [
        ['2000004', '20', '210.00'],
        ['2000005', '40', '820.00'],
      ] as const) {
        const stats = (
          await source.statsFor(DA, { ...DA, buyerSiruta: '777', supplierCui }, gen)
        )._unsafeUnwrap();
        expect(stats.rows).toBe(count);
        expect(stats.valueAwardedSum).toBe(sum);
      }
      for (const code of ['2000002', '2000004']) {
        for (const [sort, direction] of [
          ['date_desc', 'desc'],
          ['date_asc', 'asc'],
        ] as const) {
          const expected = (
            await sql<{ id: string }>`select p.purchase_id as id from procurement_v3.da_purchases p
              where (p.source_name, p.supplier_party_id) in (select d.source_name, d.portal_party_id
                from procurement_v3.da_parties d
                where d.party_kind = 'supplier' and d.fiscal_code_clean = ${code})
              order by p.finalization_day ${sql.raw(direction)} nulls last,
                       p.purchase_id ${sql.raw(direction)}`.execute(db)
          ).rows.map((row) => row.id);
          expect(expected.length).toBeGreaterThanOrEqual(20);
          for (const limit of [1, 3, 7]) {
            const pages: string[][] = [];
            const want: string[][] = [];
            for (let offset = 0; offset < expected.length + limit; offset += limit) {
              const page = await source.recordsFor(DA, { ...DA, supplierCui: code }, gen, {
                sort,
                offset,
                limit,
              });
              pages.push(page._unsafeUnwrap().rows.map((row) => row.id));
              want.push(expected.slice(offset, offset + limit));
            }
            expect({ code, sort, limit, pages }).toEqual({ code, sort, limit, pages: want });
          }
        }
      }
      // Only phase 1 of a supplier-only date page goes per party: never the undated phase, a
      // value order, or a scope with anything beside the supplier.
      const perParty = statements.filter((s) => s.sql.includes('cross join lateral'));
      expect(perParty.length).toBeGreaterThan(0);
      for (const s of statements.filter((s) => s.sql.includes('not (p.finalization_day')))
        expect(s.sql).not.toContain('cross join lateral');
      statements.length = 0;
      await source.recordsFor(DA, { ...DA, supplierCui: '2000002' }, gen, {
        sort: 'value_desc',
        offset: 0,
        limit: 7,
      });
      await source.recordsFor(DA, { ...DA, supplierCui: '2000002', year: 2024 }, gen, {
        sort: 'date_desc',
        offset: 0,
        limit: 7,
      });
      expect(statements.length).toBeGreaterThan(1);
      for (const s of statements) expect(s.sql).not.toContain('cross join lateral');

      // The plan of a per-party page, with the production index and enough rows to choose it:
      // the supplier-day index keyed on each party id, never a scan of all purchases.
      await sql`create index da_purchases_supplier_day_idx
        on procurement_v3.da_purchases (supplier_party_id, finalization_day)`.execute(db);
      await sql`insert into procurement_v3.da_purchases
          (purchase_id, source_name, outcome, finalization_day, counted, counted_value, symbolic_price,
           category_code, buyer_party_id, supplier_party_id)
        select 'pz6-f-' || g, ${SOURCE}, 'accepted', date '2020-01-01' + g % 2000, true, g, false,
               '44110000-4', 'rb1', 'filler' || g % 2000
        from generate_series(1, 40000) g`.execute(db);
      await sql`analyze procurement_v3.da_purchases`.execute(db);
      statements.length = 0;
      await source.recordsFor(DA, { ...DA, supplierCui: '2000002' }, gen, {
        sort: 'date_desc',
        offset: 0,
        limit: 1,
      });
      const pageStatement = statements.find((s) => s.sql.includes('cross join lateral'));
      if (pageStatement === undefined) throw new Error('no per-party statement');
      const plan = await logged.executeQuery<Record<string, unknown>>(
        CompiledQuery.raw(`explain (format json) ${pageStatement.sql}`, [
          ...pageStatement.parameters,
        ])
      );
      // Each scan of the purchases, with the node types above it (nearest first): its party's
      // Limit must come before any full Sort, or the scan would read all of the party's rows.
      const scans: { node: string; index: string; condition: string; limited: boolean }[] = [];
      const walk = (node: Readonly<Record<string, unknown>>, above: readonly string[]): void => {
        if (node['Relation Name'] === 'da_purchases') {
          const index = node['Index Name'];
          const condition = node['Index Cond'];
          const limit = above.indexOf('Limit');
          const sort = above.indexOf('Sort');
          scans.push({
            node: String(node['Node Type']),
            index: typeof index === 'string' ? index : '',
            condition: typeof condition === 'string' ? condition : '',
            limited: limit >= 0 && (sort < 0 || limit < sort),
          });
        }
        const children = node['Plans'];
        if (Array.isArray(children))
          for (const child of children as Readonly<Record<string, unknown>>[])
            walk(child, [String(node['Node Type']), ...above]);
      };
      const document = plan.rows[0]?.['QUERY PLAN'] as { Plan: Record<string, unknown> }[];
      walk(document[0]?.Plan ?? {}, []);
      expect(scans).toEqual([
        {
          node: 'Index Scan',
          index: 'da_purchases_supplier_day_idx',
          limited: true,
          // Keyed on one party id of the code (the planner may flatten `ids` into the view's alias).
          condition: expect.stringMatching(
            /\(supplier_party_id = \w+\.portal_party_id\)/u
          ) as unknown,
        },
      ]);
    } finally {
      await logged.destroy();
      await sql`drop index if exists procurement_v3.da_purchases_supplier_day_idx`.execute(db);
      await sql`delete from procurement_v3.da_purchases where purchase_id like 'pz6-%'`.execute(db);
      await sql`delete from procurement_v3.da_parties where
        source_name=${ARCHIVE} and party_kind='buyer' and portal_party_id='rb1'`.execute(db);
      await sql`delete from procurement_v3.da_parties where party_kind = 'supplier'
        and (source_name, portal_party_id) in ((${ARCHIVE}, 'rc2'), (${SOURCE}, 'rc2b'), (${SOURCE}, 'rc4'),
          (${ARCHIVE}, 'rc4'))`.execute(db);
      await sql`delete from procurement_v3.supplier_names_public
        where fiscal_code_clean in ('2000004', '2000005')`.execute(db);
      await sql`delete from procurement_v3.supplier_privacy
        where fiscal_code_clean in ('2000004', '2000005')`.execute(db);
      await sql`analyze procurement_v3.da_purchases`.execute(db);
    }
  });

  it('pages one buyer by value per party id exactly as the single ORDER BY, across sources and shared ids', async () => {
    // A buyer-only scope in value order reads each of the code's party ids through the buyer-value
    // index (limit + offset rows each), then sorts and pages. 1000077 has two ids in the current
    // source, one of them in the archive too; its second id is another buyer's (1000078) in the
    // archive, with the largest values, which the scope must never list. Values repeat (ties go by
    // purchase id) and every seventh purchase is not counted: those follow, by id.
    if (db === undefined || container === undefined) throw new Error('no database');
    const ARCHIVE = 'elicitatie_istoric_api_pub';
    const BUYER_CODE = '1000077';
    const statements: { sql: string; parameters: readonly unknown[] }[] = [];
    const logged = new Kysely<ProdDatabase>({
      dialect: new PostgresDialect({
        pool: new pg.Pool({ connectionString: container.getConnectionUri(), max: 1 }),
      }),
      log: (event) => {
        if (event.query.sql.includes('p.purchase_id as id'))
          statements.push({ sql: event.query.sql, parameters: event.query.parameters });
      },
    });
    try {
      await sql`insert into procurement_v3.da_parties
          (source_name, party_kind, portal_party_id, fiscal_code_clean, fiscal_code_status, name_as_written)
        values (${SOURCE}, 'buyer', 'bv1', ${BUYER_CODE}, 'valid', 'B'),
               (${SOURCE}, 'buyer', 'bv2', ${BUYER_CODE}, 'valid', 'B'),
               (${ARCHIVE}, 'buyer', 'bv1', ${BUYER_CODE}, 'valid', 'B'),
               (${ARCHIVE}, 'buyer', 'bv2', '1000078', 'valid', 'C')`.execute(db);
      await sql`insert into procurement_v3.da_purchases
          (purchase_id, source_name, outcome, finalization_day, counted, counted_value, symbolic_price,
           category_code, buyer_party_id, supplier_party_id)
        select 'pbv-' || r.tag || '-' || g, r.source, 'accepted', date '2023-01-01' + (g * 7) % 900,
               g % 7 <> 0, case when g % 7 <> 0 then r.base + (g * r.step) % 13 end, false,
               '44110000-4', r.id, 'filler-bv'
        from (values (${SOURCE}, 'bv1', 'a', 10, 5, 30),
                     (${SOURCE}, 'bv2', 'b', 12, 3, 25),
                     (${ARCHIVE}, 'bv1', 'c', 14, 11, 20),
                     (${ARCHIVE}, 'bv2', 'd', 1000, 7, 40)) as r(source, id, tag, base, step, n),
             generate_series(1, r.n) g`.execute(db);
      const source = makeDaV3AnalysisSource(logged, noNaturalPersonForms);
      const gen = (await source.generation())._unsafeUnwrap();
      if (gen === null) throw new Error('no generation');
      for (const [sort, direction] of [
        ['value_desc', 'desc'],
        ['value_asc', 'asc'],
      ] as const) {
        const expected = (
          await sql<{ id: string }>`select p.purchase_id as id from procurement_v3.da_purchases p
            where (p.source_name, p.buyer_party_id) in (select d.source_name, d.portal_party_id
              from procurement_v3.da_parties d
              where d.party_kind = 'buyer' and d.fiscal_code_clean = ${BUYER_CODE})
            order by p.counted_value ${sql.raw(direction)} nulls last,
                     p.purchase_id ${sql.raw(direction)}`.execute(db)
        ).rows.map((row) => row.id);
        expect(expected).toHaveLength(75);
        for (const limit of [1, 4, 20]) {
          const pages: string[][] = [];
          const want: string[][] = [];
          for (let offset = 0; offset < expected.length + limit; offset += limit) {
            const page = await source.recordsFor(DA, { ...DA, authorityCui: BUYER_CODE }, gen, {
              sort,
              offset,
              limit,
            });
            pages.push(page._unsafeUnwrap().rows.map((row) => row.id));
            want.push(expected.slice(offset, offset + limit));
          }
          expect({ sort, limit, pages }).toEqual({ sort, limit, pages: want });
        }
      }
      expect(statements.some((s) => s.sql.includes('cross join lateral'))).toBe(true);
      // Never the purchases without a value, a date order, or a scope with anything beside the buyer.
      for (const s of statements.filter((s) => s.sql.includes('not (p.counted')))
        expect(s.sql).not.toContain('cross join lateral');
      statements.length = 0;
      for (const [scope, sort] of [
        [{ ...DA, authorityCui: BUYER_CODE }, 'date_desc'],
        [{ ...DA, authorityCui: BUYER_CODE, year: 2024 }, 'value_desc'],
        [{ ...DA, authorityCui: BUYER_CODE, supplierCui: '2000002' }, 'value_desc'],
      ] as const)
        await source.recordsFor(DA, scope, gen, { sort, offset: 0, limit: 4 });
      expect(statements.length).toBeGreaterThan(2);
      for (const s of statements) expect(s.sql).not.toContain('cross join lateral');

      // With the platform's index and a buyer of many purchases: each id's rows come in the index's
      // order and stop at the page, never all of them.
      await sql`create index da_purchases_buyer_counted_value_idx on procurement_v3.da_purchases
        (buyer_party_id, counted_value desc, purchase_id desc) where counted`.execute(db);
      await sql`insert into procurement_v3.da_purchases
          (purchase_id, source_name, outcome, finalization_day, counted, counted_value, symbolic_price,
           category_code, buyer_party_id, supplier_party_id)
        select 'pbv-f-' || g, ${SOURCE}, 'accepted', date '2020-01-01' + g % 2000, true, g % 5000, false,
               '44110000-4', case when g % 2 = 0 then 'bv1' else 'filler-b' || g % 2000 end, 'filler-bv'
        from generate_series(1, 40000) g`.execute(db);
      await sql`analyze procurement_v3.da_purchases`.execute(db);
      for (const sort of ['value_desc', 'value_asc'] as const) {
        statements.length = 0;
        await source.recordsFor(DA, { ...DA, authorityCui: BUYER_CODE }, gen, {
          sort,
          offset: 0,
          limit: 5,
        });
        const page = statements.find((s) => s.sql.includes('cross join lateral'));
        if (page === undefined) throw new Error('no per-party statement');
        const ran = await logged.executeQuery<Record<string, unknown>>(
          CompiledQuery.raw(`explain (analyze, format json) ${page.sql}`, [...page.parameters])
        );
        let rowsRead = 0;
        const count = (node: Readonly<Record<string, unknown>>): void => {
          if (node['Relation Name'] === 'da_purchases')
            rowsRead +=
              (Number(node['Actual Rows']) + Number(node['Rows Removed by Filter'] ?? 0)) *
              Number(node['Actual Loops']);
          const children = node['Plans'];
          if (Array.isArray(children))
            for (const child of children as Readonly<Record<string, unknown>>[]) count(child);
        };
        count((ran.rows[0]?.['QUERY PLAN'] as { Plan: Record<string, unknown> }[])[0]?.Plan ?? {});
        expect(rowsRead, sort).toBeGreaterThan(0);
        expect(rowsRead, sort).toBeLessThan(200);
      }
    } finally {
      await logged.destroy();
      await sql`drop index if exists procurement_v3.da_purchases_buyer_counted_value_idx`.execute(
        db
      );
      await sql`delete from procurement_v3.da_purchases where purchase_id like 'pbv-%'`.execute(db);
      await sql`delete from procurement_v3.da_parties where portal_party_id in ('bv1', 'bv2')`.execute(
        db
      );
      await sql`analyze procurement_v3.da_purchases`.execute(db);
    }
  });

  it('pages one buyer and one supplier, largest first only, by both bound party ids, exactly as the single ORDER BY', async () => {
    // The supplier is large, the buyer is not, and they meet rarely. The archive id of each is
    // somebody else's in the current source: neither may bring a purchase.
    if (db === undefined || container === undefined) throw new Error('no database');
    const ARCHIVE = 'elicitatie_istoric_api_pub';
    const owner = db;
    const PAIR = { authorityCui: '1000088', supplierCui: '2000088' };
    const statements: { sql: string; parameters: readonly unknown[] }[] = [];
    const logged = new Kysely<ProdDatabase>({
      dialect: new PostgresDialect({
        pool: new pg.Pool({ connectionString: container.getConnectionUri(), max: 1 }),
      }),
      log: (event) => {
        if (event.query.sql.includes('p.purchase_id as id'))
          statements.push({ sql: event.query.sql, parameters: event.query.parameters });
      },
    });
    try {
      await sql`insert into procurement_v3.da_parties
          (source_name, party_kind, portal_party_id, fiscal_code_clean, fiscal_code_status, name_as_written)
        values (${SOURCE}, 'buyer', 'pb1', ${PAIR.authorityCui}, 'valid', 'B'),
               (${ARCHIVE}, 'buyer', 'pb2', ${PAIR.authorityCui}, 'valid', 'B'),
               (${SOURCE}, 'buyer', 'pb2', '1000089', 'valid', 'C'),
               (${SOURCE}, 'supplier', 'ps1', ${PAIR.supplierCui}, 'valid', 'S'),
               (${ARCHIVE}, 'supplier', 'ps2', ${PAIR.supplierCui}, 'valid', 'S'),
               (${SOURCE}, 'supplier', 'ps2', '2000089', 'valid', 'T')`.execute(db);
      await sql`insert into procurement_v3.supplier_privacy (fiscal_code_clean, public, supplier_kind)
        values (${PAIR.supplierCui}, true, 'company'), ('2000089', true, 'company')`.execute(db);
      await sql`insert into procurement_v3.supplier_names_public
          (fiscal_code_clean, naming, display_name, code_shown)
        values (${PAIR.supplierCui}, 'withheld', null, true)`.execute(db);
      await sql`insert into procurement_v3.da_purchases
          (purchase_id, source_name, outcome, finalization_day, counted, counted_value, symbolic_price,
           category_code, buyer_party_id, supplier_party_id)
        select 'pp-' || r.tag || '-' || g, r.source, 'accepted',
               case when r.tag = 'a' and g % 10 = 0 then null else date '2024-01-01' + (g * 7) % 700 end,
               g % 7 <> 0, case when g % 7 <> 0 then r.base + g % 5 end, false, '44110000-4',
               case r.side when 's' then 'other-b' || g % 500 else r.buyer end,
               case r.side when 'b' then 'other-s' || g % 500 else r.supplier end
        from (values ('a', ${SOURCE}, 'pb1', 'ps1', '', 10, 30),
                     ('b', ${ARCHIVE}, 'pb2', 'ps2', '', 20, 15),
                     ('c', ${SOURCE}, 'pb2', 'ps1', '', 900, 9),
                     ('d', ${SOURCE}, 'pb1', 'ps2', '', 900, 9),
                     ('e', ${SOURCE}, 'pb1', '', 'b', 500, 300),
                     ('f', ${SOURCE}, '', 'ps1', 's', 500, 9000)) as r(tag, source, buyer, supplier, side, base, n),
             generate_series(1, r.n) g`.execute(db);
      // The platform's two party indexes: neither holds the source.
      await sql`create index da_purchases_buyer_day_idx on procurement_v3.da_purchases
        (buyer_party_id, finalization_day)`.execute(db);
      await sql`create index da_purchases_supplier_day_idx on procurement_v3.da_purchases
        (supplier_party_id, finalization_day)`.execute(db);
      await sql`analyze procurement_v3.da_purchases`.execute(db);
      // The rollup of both parties holds none of these rows: without it the totals are counted live.
      await sql`alter table procurement_v3.da_rollup_authority_supplier_month
        rename to f_pair_rollup_aside`.execute(db);
      const source = makeDaV3AnalysisSource(logged, noNaturalPersonForms);
      const gen = (await source.generation())._unsafeUnwrap();
      if (gen === null) throw new Error('no generation');
      const plain = async (order: string, within: string): Promise<string[]> =>
        (
          await sql<{ id: string }>`select p.purchase_id as id from procurement_v3.da_purchases p
            where (p.source_name, p.buyer_party_id) in (select d.source_name, d.portal_party_id
                from procurement_v3.da_parties d
                where d.party_kind = 'buyer' and d.fiscal_code_clean = ${PAIR.authorityCui})
              and (p.source_name, p.supplier_party_id) in (select d.source_name, d.portal_party_id
                from procurement_v3.da_parties d
                where d.party_kind = 'supplier' and d.fiscal_code_clean = ${PAIR.supplierCui})
              and ${sql.raw(within)} order by ${sql.raw(order)}`.execute(owner)
        ).rows.map((row) => row.id);
      for (const [sort, order] of [
        ['value_desc', 'p.counted_value desc nulls last, p.purchase_id desc'],
        ['value_asc', 'p.counted_value asc nulls last, p.purchase_id asc'],
        ['date_desc', 'p.finalization_day desc nulls last, p.purchase_id desc'],
      ] as const)
        for (const [scope, within, size] of [
          [{ ...DA, ...PAIR }, 'true', 45],
          [
            { ...DA, ...PAIR, from: '2024-02', to: '2024-06' },
            "p.finalization_day >= date '2024-02-01' and p.finalization_day < date '2024-07-01'",
            null,
          ],
        ] as const) {
          const expected = await plain(order, within);
          if (size !== null) expect(expected).toHaveLength(size);
          expect(expected.length).toBeGreaterThan(10);
          const pages: { total: string; ids: string[] }[] = [];
          const want: typeof pages = [];
          for (let offset = 0; offset < expected.length + 4; offset += 4) {
            const page = await source.recordsFor(DA, scope, gen, { sort, offset, limit: 4 });
            const { total, rows } = page._unsafeUnwrap();
            pages.push({ total, ids: rows.map((row) => row.id) });
            want.push({
              total: String(expected.length),
              ids: expected.slice(offset, offset + 4),
            });
          }
          expect({ sort, within, pages }).toEqual({ sort, within, pages: want });
        }
      // Largest first, the page looks no party up; every other order or filter reads as before.
      statements.length = 0;
      for (const [scope, sort] of [
        [{ ...DA, ...PAIR }, 'date_desc'],
        [{ ...DA, ...PAIR }, 'value_asc'],
        [{ ...DA, ...PAIR, cpvDivision: '44' }, 'value_desc'],
      ] as const)
        await source.recordsFor(DA, scope, gen, { sort, offset: 0, limit: 4 });
      expect(statements.length).toBeGreaterThan(2);
      for (const s of statements)
        expect(s.sql).toContain('in (select pp.source_name, pp.portal_party_id');
      // The page reads the smaller side, not the supplier's thousands.
      statements.length = 0;
      await source.recordsFor(DA, { ...DA, ...PAIR, from: '2024-01', to: '2025-12' }, gen, {
        sort: 'value_desc',
        offset: 0,
        limit: 20,
      });
      const page = statements[0];
      if (page === undefined) throw new Error('no page statement');
      for (const s of statements)
        expect(s.sql).not.toContain('in (select pp.source_name, pp.portal_party_id');
      const ran = await logged.executeQuery<Record<string, unknown>>(
        CompiledQuery.raw(`explain (analyze, format json) ${page.sql}`, [...page.parameters])
      );
      let fetched = 0;
      const count = (node: Readonly<Record<string, unknown>>): void => {
        if (node['Relation Name'] === 'da_purchases')
          fetched +=
            (Number(node['Actual Rows']) +
              Number(node['Rows Removed by Filter'] ?? 0) +
              Number(node['Rows Removed by Index Recheck'] ?? 0)) *
            Number(node['Actual Loops']);
        const children = node['Plans'];
        if (Array.isArray(children))
          for (const child of children as Readonly<Record<string, unknown>>[]) count(child);
      };
      count((ran.rows[0]?.['QUERY PLAN'] as { Plan: Record<string, unknown> }[])[0]?.Plan ?? {});
      expect(fetched).toBeGreaterThan(0);
      expect(fetched).toBeLessThan(500);

      // A supplier the names view does not clear: nothing, and its ids are not bound.
      statements.length = 0;
      const withheld = await source.recordsFor(
        DA,
        { ...DA, authorityCui: PAIR.authorityCui, supplierCui: '2000089' },
        gen,
        { sort: 'value_desc', offset: 0, limit: 4 }
      );
      expect(withheld._unsafeUnwrap().rows).toEqual([]);
      for (const s of statements) expect(JSON.stringify(s.parameters)).not.toContain('ps2');
    } finally {
      await logged.destroy();
      await sql`alter table if exists procurement_v3.f_pair_rollup_aside
        rename to da_rollup_authority_supplier_month`.execute(db);
      await sql`drop index if exists procurement_v3.da_purchases_buyer_day_idx`.execute(db);
      await sql`drop index if exists procurement_v3.da_purchases_supplier_day_idx`.execute(db);
      await sql`delete from procurement_v3.da_purchases where purchase_id like 'pp-%'`.execute(db);
      await sql`delete from procurement_v3.da_parties where portal_party_id in ('pb1', 'pb2', 'ps1', 'ps2')`.execute(
        db
      );
      await sql`delete from procurement_v3.supplier_names_public where fiscal_code_clean = ${PAIR.supplierCui}`.execute(
        db
      );
      await sql`delete from procurement_v3.supplier_privacy where fiscal_code_clean in (${PAIR.supplierCui}, '2000089')`.execute(
        db
      );
      await sql`analyze procurement_v3.da_purchases`.execute(db);
    }
  });

  it("answers one county with one category by its buyers' ids exactly as by their joined place, across sources and a shared id", async () => {
    // The county's first buyer has an id in each source; the archive one is another county's buyer
    // in the current source. The same questions with the county's own region beside it take no row
    // away and keep the joins: both forms must give one answer.
    if (db === undefined || container === undefined) throw new Error('no database');
    const ARCHIVE = 'elicitatie_istoric_api_pub';
    const owner = db;
    const statements: string[] = [];
    const logged = new Kysely<ProdDatabase>({
      dialect: new PostgresDialect({
        pool: new pg.Pool({ connectionString: container.getConnectionUri(), max: 1 }),
      }),
      log: (event) => {
        if (event.query.sql.includes('"da_purchases" p')) statements.push(event.query.sql);
      },
    });
    const PLACED = `procurement_v3.da_purchases p
      join procurement_v3.da_parties b on b.source_name = p.source_name and b.party_kind = 'buyer'
        and b.portal_party_id = p.buyer_party_id and b.fiscal_code_status = 'valid'
      join procurement_v3.da_buyer_geography t on t.authority_cui = b.fiscal_code_clean`;
    try {
      await sql`insert into procurement_v3.da_parties
          (source_name, party_kind, portal_party_id, fiscal_code_clean, fiscal_code_status, name_as_written)
        values (${SOURCE}, 'buyer', 'kb1', '1000077', 'valid', 'B'),
               (${ARCHIVE}, 'buyer', 'kb2', '1000077', 'valid', 'B'),
               (${SOURCE}, 'buyer', 'kb2', '1000078', 'valid', 'C'),
               (${ARCHIVE}, 'buyer', 'kb3', '1000079', 'valid', 'D'),
               (${SOURCE}, 'buyer', 'kb4', '1000077', 'invalid', 'E')`.execute(db);
      await sql`insert into procurement_v3.da_buyer_geography
          (authority_cui, territorial_siruta_code, county_code, region)
        values ('1000077', '777', 'AB', 'Centru'), ('1000079', '776', 'AB', 'Centru'),
               ('1000078', '54975', 'CJ', 'Nord-Vest')`.execute(db);
      await sql`insert into procurement_v3.da_purchases
          (purchase_id, source_name, outcome, finalization_day, counted, counted_value, symbolic_price,
           category_code, buyer_party_id, supplier_party_id)
        select 'kc-' || r.tag || '-' || g, r.source, 'accepted',
               case when g % 10 = 0 then null else date '2024-01-01' + (g * 7) % 700 end,
               g % 7 <> 0, case when g % 7 <> 0 then r.base + g % 5 end, false,
               case when g % 11 = 0 then '45777777-7' else '44777777-7' end, r.buyer,
               (array[${COMPANY.portalPartyId}, 'rc2', ${SOLE_TRADER.portalPartyId}, null])[1 + g % 4]
        from (values ('a', ${SOURCE}, 'kb1', 10, 40), ('b', ${ARCHIVE}, 'kb2', 20, 30),
                     ('c', ${SOURCE}, 'kb2', 900, 20), ('d', ${ARCHIVE}, 'kb3', 30, 20),
                     ('e', ${SOURCE}, 'kb4', 900, 20)) as r(tag, source, buyer, base, n),
             generate_series(1, r.n) g`.execute(db);
      for (const [table, keys] of [
        ['da_rollup_county_cpv_month', 't.county_code, t.region'],
        ['da_rollup_authority_cpv_month', 'b.fiscal_code_clean'],
      ] as const)
        await sql
          .raw(
            `insert into procurement_v3.${table} (${keys.includes('county') ? 'county_code, region' : 'authority_cui'},
               cpv8, month, purchases, counted_purchases, counted_value, symbolic_purchases)
             select ${keys}, left(p.category_code, 8), date_trunc('month', p.finalization_day)::date,
                    count(*), count(*) filter (where p.counted),
                    coalesce(sum(p.counted_value) filter (where p.counted), 0), 0
             from ${PLACED}
             where p.purchase_id like 'kc-%'
               and (p.source_name <> '${ARCHIVE}' or p.finalization_day is not null)
             group by ${keys}, left(p.category_code, 8), date_trunc('month', p.finalization_day)::date`
          )
          .execute(db);
      const source = makeDaV3AnalysisSource(logged, noNaturalPersonForms);
      const gen = (await source.generation())._unsafeUnwrap();
      if (gen === null) throw new Error('no generation');
      const byIds = {
        ...DA,
        buyerCounty: 'AB',
        cpvClass: '4477',
        from: '2024-02',
        to: '2025-06',
      } as const;
      const byPlace = { ...byIds, buyerRegion: 'Centru' } as const;
      const PLACE = '"da_buyer_geography" t';
      const answers = async (scope: typeof byIds | typeof byPlace): Promise<unknown[]> => {
        const out: unknown[] = [];
        for (const basis of ['value', 'count'] as const)
          out.push((await source.concentrationFor(DA, scope, gen, basis))._unsafeUnwrap());
        for (const dimension of ['supplier', 'authority', 'buyerSiruta'] as const)
          for (const rankBy of ['value', 'count', 'countedCount'] as const)
            out.push(
              (await source.breakdownFor(DA, scope, gen, dimension, 1, rankBy))._unsafeUnwrap()
            );
        return out;
      };
      const placed = await answers(byPlace);
      expect(statements.length).toBeGreaterThan(0);
      for (const text of statements) expect(text).toContain(PLACE);
      statements.length = 0;
      expect(await answers(byIds)).toEqual(placed);
      // Only the suppliers are read from the purchases, and those reads name no place.
      expect(statements.length).toBeGreaterThan(0);
      for (const text of statements) {
        expect(text).toContain('s.fiscal_code_clean');
        expect(text).not.toContain(PLACE);
      }
      // Two public suppliers and the withheld one: a real answer, not an empty one.
      expect(placed[0]).toMatchObject({ supplierCount: 3 });

      // The list, largest first: each page is its slice of the one ORDER BY, past the valued rows
      // (five to a page, so one page holds rows of both kinds), and each row is served the same way.
      const expected = (
        await sql<{ id: string }>`select p.purchase_id as id from ${sql.raw(PLACED)}
          where t.county_code = 'AB' and left(p.category_code, 4) = '4477'
            and p.finalization_day >= date '2024-02-01' and p.finalization_day < date '2025-07-01'
          order by case when p.counted then p.counted_value end desc nulls last,
                   p.purchase_id desc`.execute(owner)
      ).rows.map((row) => row.id);
      expect(expected.length).toBeGreaterThan(30);
      statements.length = 0;
      const served: unknown[][] = [];
      for (const scope of [byIds, byPlace]) {
        const whole: unknown[] = [];
        const pages: { total: string; ids: string[] }[] = [];
        for (let offset = 0; offset < expected.length + 5; offset += 5) {
          const page = await source.recordsFor(DA, scope, gen, {
            sort: 'value_desc',
            offset,
            limit: 5,
          });
          const { total, rows } = page._unsafeUnwrap();
          pages.push({ total, ids: rows.map((row) => row.id) });
          whole.push(...rows);
        }
        expect(pages).toEqual(
          pages.map((_, i) => ({
            total: String(expected.length),
            ids: expected.slice(i * 5, (i + 1) * 5),
          }))
        );
        served.push(whole);
        if (scope === byIds) for (const text of statements) expect(text).not.toContain(PLACE);
      }
      expect(served[0]).toEqual(served[1]);
    } finally {
      await logged.destroy();
      await sql`delete from procurement_v3.da_purchases where purchase_id like 'kc-%'`.execute(db);
      await sql`delete from procurement_v3.da_parties where portal_party_id in ('kb1', 'kb2', 'kb3', 'kb4')`.execute(
        db
      );
      await sql`delete from procurement_v3.da_buyer_geography where authority_cui in ('1000077', '1000078', '1000079')`.execute(
        db
      );
      await sql`delete from procurement_v3.da_rollup_county_cpv_month where cpv8 in ('44777777', '45777777')`.execute(
        db
      );
      await sql`delete from procurement_v3.da_rollup_authority_cpv_month where cpv8 in ('44777777', '45777777')`.execute(
        db
      );
    }
  });

  it('breaks a buyer down by supplier through its bound party ids, across sources and a shared id', async () => {
    // PROC-5AZG (owner, 6 Dec 2026): a live supplier breakdown or concentration with a buyer code
    // binds the code's party ids, read first, per source. 1000006 has an id in each source (rb6,
    // rb6x); the archive's rb6 is another buyer's (1000007), with its own supplier (2000009), which
    // 1000006's answers must never count. No authority x CPV x supplier rollup exists: live reads.
    if (db === undefined || container === undefined) throw new Error('no database');
    const ARCHIVE = 'elicitatie_istoric_api_pub';
    const statements: { sql: string; parameters: readonly unknown[] }[] = [];
    const logged = new Kysely<ProdDatabase>({
      dialect: new PostgresDialect({
        pool: new pg.Pool({ connectionString: container.getConnectionUri(), max: 1 }),
      }),
      log: (event) => {
        statements.push({ sql: event.query.sql, parameters: event.query.parameters });
      },
    });
    const parties = [
      [SOURCE, 'buyer', 'rb6', '1000006'],
      [ARCHIVE, 'buyer', 'rb6x', '1000006'],
      [ARCHIVE, 'buyer', 'rb6', '1000007'],
      [ARCHIVE, 'supplier', 'rc2', '2000002'],
      [ARCHIVE, 'supplier', 'rc9', '2000009'],
    ] as const;
    try {
      for (const [source, kind, id, code] of parties)
        await sql`insert into procurement_v3.da_parties
          (source_name, party_kind, portal_party_id, fiscal_code_clean, fiscal_code_status, name_as_written)
          values (${source}, ${kind}, ${id}, ${code}, 'valid', 'P')`.execute(db);
      await sql`insert into procurement_v3.supplier_privacy (fiscal_code_clean, public, supplier_kind)
        values ('2000009', true, 'company')`.execute(db);
      await sql`insert into procurement_v3.supplier_names_public
        (fiscal_code_clean, naming, display_name, code_shown) values ('2000009', 'withheld', null, true)`.execute(
        db
      );
      await sql`insert into procurement_v3.da_purchases
          (purchase_id, source_name, outcome, finalization_day, counted, counted_value, symbolic_price,
           category_code, buyer_party_id, supplier_party_id)
        select 'p5a-' || r.tag || '-' || g, r.source, 'accepted',
               case when g % 9 = 0 and r.source = ${SOURCE} then null
                    else date '2024-07-01' + (g * 17) % 400 end,
               g % 5 <> 0, case when g % 5 <> 0 then g * 10 + 0.5 end, false,
               (array['45200000-9', '45100000-8', '44110000-4'])[1 + (g / 2) % 3], r.buyer,
               r.suppliers[1 + g % array_length(r.suppliers, 1)]
        from (values (${SOURCE}, 'rb6', 'a', 60, array['rc2', ${COMPANY.portalPartyId}, null]),
                     (${ARCHIVE}, 'rb6x', 'b', 30, array['rc2']),
                     (${ARCHIVE}, 'rb6', 'c', 30, array['rc9'])) as r(source, buyer, tag, n, suppliers),
             generate_series(1, r.n) g`.execute(db);

      const source = makeDaV3AnalysisSource(logged, noNaturalPersonForms);
      const gen = (await source.generation())._unsafeUnwrap();
      if (gen === null) throw new Error('no generation');
      const scopeOf = (code: string) => ({
        ...DA,
        authorityCui: code,
        cpvDivision: '45',
        year: 2025,
      });
      /** The scope's purchases as the party subquery selects them (dated 2025, or undated). */
      const oracle = async (code: string) =>
        (
          await sql<{
            rows: string;
            with_value: string;
            awarded: string | null;
            undated: string;
            rc2: string;
            unknown: string;
          }>`select count(*) filter (where p.finalization_day is not null)::text as rows,
                  count(*) filter (where p.finalization_day is not null and p.counted)::text as with_value,
                  (sum(p.counted_value) filter (where p.finalization_day is not null and p.counted))::text as awarded,
                  count(*) filter (where p.finalization_day is null)::text as undated,
                  count(*) filter (where p.finalization_day is not null and p.supplier_party_id = 'rc2')::text as rc2,
                  count(*) filter (where p.finalization_day is not null and p.supplier_party_id is null)::text as unknown
           from procurement_v3.da_purchases p
           where (p.source_name, p.buyer_party_id) in (select d.source_name, d.portal_party_id
               from procurement_v3.da_parties d
               where d.party_kind = 'buyer' and d.fiscal_code_status = 'valid' and d.fiscal_code_clean = ${code})
             and left(p.category_code, 2) = '45'
             and (p.finalization_day is null
               or (p.finalization_day >= date '2025-01-01' and p.finalization_day < date '2026-01-01'))`.execute(
            logged
          )
        ).rows[0];

      const want = await oracle('1000006');
      if (want === undefined) throw new Error('no oracle row');
      expect(Number(want.rows)).toBeGreaterThan(10);
      expect(Number(want.undated)).toBeGreaterThan(0);
      expect(Number(want.unknown)).toBeGreaterThan(0);
      const breakdown = (
        await source.breakdownFor(DA, scopeOf('1000006'), gen, 'supplier', 100, 'count')
      )._unsafeUnwrap();
      expect(breakdown.totals).toMatchObject({
        rows: want.rows,
        withValue: want.with_value,
        valueAwardedSum: want.awarded,
        undatedCount: want.undated,
      });
      // Every bucket together is the scope; the other buyer's supplier is never one of them.
      const keys = breakdown.buckets.flatMap((bucket) => (bucket.key === null ? [] : [bucket.key]));
      expect(keys).not.toContain('2000009');
      expect(breakdown.buckets.find((bucket) => bucket.key === '2000002')?.recordCount).toBe(
        want.rc2
      );
      // The unknown bucket (no supplier) is read on its own: compared directly.
      expect(breakdown.buckets.find((bucket) => bucket.kind === 'unknown')?.recordCount).toBe(
        want.unknown
      );
      expect(
        breakdown.buckets.reduce((sum, bucket) => sum + BigInt(bucket.recordCount), 0n).toString()
      ).toBe(want.rows);
      const concentration = (
        await source.concentrationFor(DA, scopeOf('1000006'), gen, 'count')
      )._unsafeUnwrap();
      expect(concentration.totals).toEqual(breakdown.totals);
      expect(concentration.supplierCount).toBe(
        breakdown.buckets.filter((bucket) => bucket.kind === 'top').length
      );
      expect(concentration.unknownSupplierMeasure).toBe(want.unknown);
      // The other buyer: its own supplier only, all of its rows.
      const other = await oracle('1000007');
      const otherBreakdown = (
        await source.breakdownFor(DA, scopeOf('1000007'), gen, 'supplier', 100, 'count')
      )._unsafeUnwrap();
      expect(otherBreakdown.buckets.filter((bucket) => bucket.kind === 'top')).toEqual([
        expect.objectContaining({ key: '2000009', recordCount: other?.rows }) as unknown,
      ]);
      // A code with no public party matches nothing.
      const none = (
        await source.breakdownFor(DA, scopeOf('1000999'), gen, 'supplier', 100, 'count')
      )._unsafeUnwrap();
      expect(none.totals.rows).toBe('0');
      expect(none.buckets.filter((bucket) => bucket.kind === 'top')).toEqual([]);

      // The statements: one key lookup, then only bound ids on the purchases.
      statements.length = 0;
      await source.breakdownFor(DA, scopeOf('1000006'), gen, 'supplier', 100, 'value');
      const lookup = statements.filter((s) =>
        s.sql.trimStart().startsWith('select pp.source_name, pp.portal_party_id')
      );
      expect(lookup.map((s) => s.parameters)).toEqual([['1000006']]);
      const reads = statements.filter((s) => s.sql.includes('"procurement_v3"."da_purchases" p'));
      expect(reads).toHaveLength(3);
      for (const s of reads) {
        expect(s.sql).not.toContain('(p.source_name, p.buyer_party_id) in (select');
        expect(s.parameters).toEqual(expect.arrayContaining([SOURCE, ['rb6'], ARCHIVE, ['rb6x']]));
      }

      // The totals' plan without nested loops (as the read runs), with the production index and
      // enough rows: both sources' ids keyed on da_purchases_buyer_day_idx, no scan of a window.
      await sql`create index da_purchases_buyer_day_idx
        on procurement_v3.da_purchases (buyer_party_id, finalization_day)`.execute(db);
      await sql`create index da_purchases_finalization_day_idx
        on procurement_v3.da_purchases (finalization_day)`.execute(db);
      await sql`insert into procurement_v3.da_purchases
          (purchase_id, source_name, outcome, finalization_day, counted, counted_value, symbolic_price,
           category_code, buyer_party_id, supplier_party_id)
        select 'p5a-f-' || g, ${SOURCE}, 'accepted', date '2024-01-01' + g % 700, true, g, false,
               '45200000-9', 'filler' || g % 500, 'rc2'
        from generate_series(1, 40000) g`.execute(db);
      await sql`analyze procurement_v3.da_purchases`.execute(db);
      const totals = reads.find((s) => s.sql.includes('as undated_value'));
      if (totals === undefined) throw new Error('no totals statement');
      const plan = await db.transaction().execute(async (trx) => {
        await sql`set local enable_nestloop = off`.execute(trx);
        return trx.executeQuery<Record<string, unknown>>(
          CompiledQuery.raw(`explain (format json) ${totals.sql}`, [...totals.parameters])
        );
      });
      const scans: { node: string; index: string; condition: string }[] = [];
      const walk = (node: Readonly<Record<string, unknown>>): void => {
        const index = node['Index Name'];
        if (
          node['Relation Name'] === 'da_purchases' ||
          (typeof index === 'string' && index.startsWith('da_purchases_'))
        ) {
          const condition = node['Index Cond'];
          scans.push({
            node: String(node['Node Type']),
            index: typeof index === 'string' ? index : '',
            condition: typeof condition === 'string' ? condition : '',
          });
        }
        const children = node['Plans'];
        if (Array.isArray(children))
          for (const child of children as Readonly<Record<string, unknown>>[]) walk(child);
      };
      const document = plan.rows[0]?.['QUERY PLAN'] as { Plan: Record<string, unknown> }[];
      walk(document[0]?.Plan ?? {});
      // Each source's ids keyed on the buyer index; the day index may serve only the undated rows
      // (as on prod, where it answers `finalization_day IS NULL`).
      const keyed = scans.filter((scan) => scan.index !== '');
      for (const scan of keyed)
        if (scan.index === 'da_purchases_buyer_day_idx')
          expect(scan.condition).toMatch(/buyer_party_id = ANY/u);
        else
          expect(scan).toMatchObject({
            index: 'da_purchases_finalization_day_idx',
            condition: '(finalization_day IS NULL)',
          });
      const byBuyer = keyed.filter((scan) => scan.index === 'da_purchases_buyer_day_idx');
      for (const ids of ["'{rb6}'", "'{rb6x}'"])
        expect(
          byBuyer.some((scan) => scan.condition.includes(ids)),
          ids
        ).toBe(true);
      expect(scans.some((scan) => scan.node === 'Seq Scan')).toBe(false);
    } finally {
      await logged.destroy();
      await sql`drop index if exists procurement_v3.da_purchases_buyer_day_idx`.execute(db);
      await sql`drop index if exists procurement_v3.da_purchases_finalization_day_idx`.execute(db);
      await sql`delete from procurement_v3.da_purchases where purchase_id like 'p5a-%'`.execute(db);
      for (const [source, kind, id] of parties)
        await sql`delete from procurement_v3.da_parties
          where source_name = ${source} and party_kind = ${kind} and portal_party_id = ${id}`.execute(
          db
        );
      await sql`delete from procurement_v3.supplier_names_public where fiscal_code_clean = '2000009'`.execute(
        db
      );
      await sql`delete from procurement_v3.supplier_privacy where fiscal_code_clean = '2000009'`.execute(
        db
      );
      await sql`analyze procurement_v3.da_purchases`.execute(db);
    }
  });

  it('reads value-bounded stats as a dated and an undated part, as one statement does, the dated one index-only', async () => {
    // PROC-5AZG (owner, 6 Dec 2026): value bounds within a window, and no other filter, read the
    // dated and the undated rows apart. The answer must be the one-statement answer, for ranges
    // with undated rows, with none and with no row at all.
    if (db === undefined || container === undefined) throw new Error('no database');
    const statements: { sql: string; parameters: readonly unknown[] }[] = [];
    const logged = new Kysely<ProdDatabase>({
      dialect: new PostgresDialect({
        pool: new pg.Pool({ connectionString: container.getConnectionUri(), max: 1 }),
      }),
      log: (event) => {
        if (event.query.sql.includes('d.n::text as rows'))
          statements.push({ sql: event.query.sql, parameters: event.query.parameters });
      },
    });
    try {
      const source = makeDaV3AnalysisSource(logged, noNaturalPersonForms);
      const gen = (await source.generation())._unsafeUnwrap();
      if (gen === null) throw new Error('no generation');
      const cases = [
        [{ valueMin: 100, valueMax: 500, year: 2024 }, '2024-01-01', '2025-01-01'],
        [{ valueMin: 300.25, year: 2025 }, '2025-01-01', '2026-01-01'],
        [{ valueMax: 250, from: '2023-03', to: '2025-06' }, '2023-03-01', '2025-07-01'],
        [{ valueMin: 999999, year: 2024 }, '2024-01-01', '2025-01-01'],
      ] as const;
      let undatedSeen = false;
      for (const [bounds, from, to] of cases) {
        const min = 'valueMin' in bounds ? String(bounds.valueMin) : null;
        const max = 'valueMax' in bounds ? String(bounds.valueMax) : null;
        // The one-statement answer (statsSelect over `dated or undated`).
        const one = (
          await sql<Record<string, string | null>>`
            with s as (select p.finalization_day as day, p.counted, p.counted_value,
                              p.finalization_day >= ${from}::date and p.finalization_day < ${to}::date as dated
                       from procurement_v3.da_purchases p
                       where p.counted
                         and (${min}::numeric is null or p.counted_value >= ${min}::numeric)
                         and (${max}::numeric is null or p.counted_value <= ${max}::numeric)
                         and ((p.finalization_day >= ${from}::date and p.finalization_day < ${to}::date)
                           or p.finalization_day is null))
            select count(*) filter (where dated)::text as rows,
                   count(*) filter (where dated and counted)::text as with_value,
                   case when count(*) filter (where dated and counted) = 0 then null
                        else (sum(counted_value) filter (where dated and counted))::text end as awarded,
                   to_char(min(day) filter (where dated), 'YYYY-MM') as min_month,
                   to_char(max(day) filter (where dated), 'YYYY-MM') as max_month,
                   count(*) filter (where day is null)::text as undated_count,
                   case when count(*) filter (where day is null and counted) = 0 then null
                        else (sum(counted_value) filter (where day is null and counted))::text end as undated_value
            from s`.execute(db)
        ).rows[0];
        const before = statements.length;
        const stats = (await source.statsFor(DA, { ...DA, ...bounds }, gen))._unsafeUnwrap();
        expect(statements.length, JSON.stringify(bounds)).toBe(before + 1);
        expect(
          {
            rows: stats.rows,
            with_value: stats.withValue,
            awarded: stats.valueAwardedSum,
            min_month: stats.minMonth,
            max_month: stats.maxMonth,
            undated_count: stats.undatedCount,
            undated_value: stats.undatedValueRon,
          },
          JSON.stringify(bounds)
        ).toEqual(one);
        if (stats.undatedCount !== '0' && stats.rows !== '0') undatedSeen = true;
        // A breakdown's totals over the same scope are the same answer.
        const breakdown = (
          await source.breakdownFor(DA, { ...DA, ...bounds }, gen, 'cpvDivision', 3, 'value')
        )._unsafeUnwrap();
        expect(breakdown.totals, JSON.stringify(bounds)).toEqual(stats);
      }
      expect(undatedSeen).toBe(true);

      // The plan, with the production index and enough rows, once vacuumed: the dated part reads the
      // index alone. The undated one needs the portal of its few rows too (`servedPurchase`).
      await sql`create index da_purchases_finalization_counted_value_idx
        on procurement_v3.da_purchases (finalization_day, counted_value desc) where counted`.execute(
        db
      );
      await sql`insert into procurement_v3.da_purchases
          (purchase_id, source_name, outcome, finalization_day, counted, counted_value, symbolic_price,
           category_code, buyer_party_id, supplier_party_id)
        select 'p5v-f-' || g, ${SOURCE}, 'accepted', date '2020-01-01' + g % 2500, g % 16 <> 0,
               case when g % 16 <> 0 then (g * 37) % 100000 + 0.5 end, false, '45200000-9', 'rb1', 'rc2'
        from generate_series(1, 40000) g`.execute(db);
      await vacuumUntilAllVisible(db);
      statements.length = 0;
      await source.statsFor(DA, { ...DA, valueMin: 10000, valueMax: 50000, year: 2024 }, gen);
      const statement = statements[0];
      if (statement === undefined) throw new Error('no split statement');
      const plan = await db.executeQuery<Record<string, unknown>>(
        CompiledQuery.raw(`explain (format json) ${statement.sql}`, [...statement.parameters])
      );
      const scans: { node: string; index: string }[] = [];
      const walk = (node: Readonly<Record<string, unknown>>): void => {
        if (node['Relation Name'] === 'da_purchases') {
          const index = node['Index Name'];
          scans.push({
            node: String(node['Node Type']),
            index: typeof index === 'string' ? index : '',
          });
        }
        const children = node['Plans'];
        if (Array.isArray(children))
          for (const child of children as Readonly<Record<string, unknown>>[]) walk(child);
      };
      const document = plan.rows[0]?.['QUERY PLAN'] as { Plan: Record<string, unknown> }[];
      walk(document[0]?.Plan ?? {});
      expect(scans).toHaveLength(2);
      expect(scans[0]).toEqual({
        node: 'Index Only Scan',
        index: 'da_purchases_finalization_counted_value_idx',
      });
    } finally {
      await logged.destroy();
      await sql`drop index if exists procurement_v3.da_purchases_finalization_counted_value_idx`.execute(
        db
      );
      await sql`delete from procurement_v3.da_purchases where purchase_id like 'p5v-%'`.execute(db);
      await sql`analyze procurement_v3.da_purchases`.execute(db);
    }
  });

  it('skips a supplier rollup still on the earlier shape and answers the same', async () => {
    if (db === undefined || container === undefined) throw new Error('no database');
    const scope = { ...DA, supplierCui: COMPANY.fiscalCode ?? '', from: '2023-01' };
    const ask = async (source: ReturnType<typeof makeDaV3AnalysisSource>) => {
      const d = {
        ...daDeps(source),
      };
      return [
        await analysisStats(d, { scope }),
        await analysisSeries(d, { scope, measure: 'valueAwardedSum', bucket: 'month' }),
        await analysisBreakdown(d, { scope, dimension: 'cpvDivision', topN: 3, rankBy: 'value' }),
      ];
    };
    const current = await ask(makeDaV3AnalysisSource(db, noNaturalPersonForms));
    const statements: string[] = [];
    const logged = new Kysely<ProdDatabase>({
      dialect: new PostgresDialect({
        pool: new pg.Pool({ connectionString: container.getConnectionUri(), max: 2 }),
      }),
      log: (event) => {
        if (event.level === 'query') statements.push(event.query.sql);
      },
    });
    await sql`alter table procurement_v3.da_rollup_supplier_month
      rename column supplier_ref to supplier_key`.execute(db);
    try {
      const earlier = await ask(makeDaV3AnalysisSource(logged, noNaturalPersonForms));
      expect(earlier.every((answer) => answer.isOk())).toBe(true);
      expect(earlier).toEqual(current);
      expect(statements.some((text) => text.includes('da_rollup_supplier_month'))).toBe(false);
    } finally {
      await sql`alter table procurement_v3.da_rollup_supplier_month
        rename column supplier_key to supplier_ref`.execute(db);
      await logged.destroy();
    }
  });

  it('reads the quality verdict from da_release when the platform publishes it, equal to live', async () => {
    if (db === undefined) throw new Error('no database');
    const liveGen = (
      await makeDaV3AnalysisSource(db, noNaturalPersonForms).generation()
    )._unsafeUnwrap();
    await sql
      .raw(
        `
      alter table procurement_v3.da_release
        add column rows bigint, add column dated bigint, add column counted bigint,
        add column accepted bigint, add column with_cpv bigint, add column with_geo bigint,
        add column money numeric(20,2), add column money_dated numeric(20,2), add column money_geo numeric(20,2);
      update procurement_v3.da_release r set
        rows = q.rows, dated = q.dated, counted = q.counted, accepted = q.accepted,
        with_cpv = q.with_cpv, with_geo = q.with_geo, money = q.money,
        money_dated = q.money_dated, money_geo = q.money_geo
      from (
        select count(*) as rows,
               count(*) filter (where p.finalization_day is not null) as dated,
               count(*) filter (where p.counted) as counted,
               count(*) filter (where p.outcome = 'accepted') as accepted,
               count(*) filter (where p.category_code ~ '^[0-9]{2}') as with_cpv,
               count(*) filter (where f.territorial_siruta_code is not null) as with_geo,
               coalesce(sum(p.counted_value) filter (where p.counted), 0) as money,
               coalesce(sum(p.counted_value) filter (where p.counted and p.finalization_day is not null), 0) as money_dated,
               coalesce(sum(p.counted_value) filter (where p.counted and f.territorial_siruta_code is not null), 0) as money_geo
        from procurement_v3.da_purchases p
        left join procurement_v3.da_parties b
          on b.source_name = p.source_name and b.party_kind = 'buyer' and b.portal_party_id = p.buyer_party_id
        left join core.public_entities pe on pe.cui = b.fiscal_code_clean and b.fiscal_code_status = 'valid'
        left join companies_v2.registrations areg
          on areg.cui = b.fiscal_code_clean and b.fiscal_code_status = 'valid' and pe.territorial_siruta_code is null
        left join core.territories f
          on f.territorial_siruta_code = coalesce(pe.territorial_siruta_code, areg.selected_uat_siruta_code)
         and f.privacy_class = 'public'
      ) q`
      )
      .execute(db);
    if (container === undefined) throw new Error('no container');
    // The published quality columns are read as the API's login under the approved grants
    // (the da_release grant now covers them: the helper grants every approved column present).
    await sql.raw(approvedAnalysisGrants(await columnsOf(db))).execute(db);
    const statements: string[] = [];
    const logged = new Kysely<ProdDatabase>({
      dialect: new PostgresDialect({
        pool: new pg.Pool({
          host: container.getHost(),
          port: container.getPort(),
          database: container.getDatabase(),
          user: API_LOGIN,
          password: API_LOGIN,
          max: 1,
        }),
      }),
      log: (event) => {
        if (event.level === 'query') statements.push(event.query.sql);
      },
    });
    try {
      const published = (
        await makeDaV3AnalysisSource(logged, noNaturalPersonForms).generation()
      )._unsafeUnwrap();
      expect(published?.quality).toEqual(liveGen?.quality);
      expect(published?.buildId).toBe(liveGen?.buildId);
      // The published columns answered: the whole-table scan never ran.
      expect(statements.some((text) => text.includes('with per_buyer'))).toBe(false);
      // A partial payload is not a measurement: the reader measures live and agrees.
      await sql`update procurement_v3.da_release set dated = null`.execute(db);
      statements.length = 0;
      const partial = (
        await makeDaV3AnalysisSource(logged, noNaturalPersonForms).generation()
      )._unsafeUnwrap();
      expect(partial?.quality).toEqual(liveGen?.quality);
      expect(statements.some((text) => text.includes('with per_buyer'))).toBe(true);
    } finally {
      await logged.destroy();
    }
  });

  // Every question again in each state of the release: about a minute.
  it('keeps every answer while a year of the old portal is loaded and not served yet', async () => {
    // The platform loads a year in many parts. Until the release's first served day
    // (`da_release.da_day_from`) reaches it, its purchases stand in `da_purchases` beside the others,
    // and each live read has to leave them out by itself. The monthly sums never hold them.
    if (db === undefined || container === undefined) throw new Error('no database');
    const owner = db;
    const OLD_PORTAL = 'elicitatie_istoric_api_pub';
    // The verdict is measured from the rows here, as while the platform publishes none.
    await sql`update procurement_v3.da_release set dated = null`.execute(owner);
    // The same parties at the old portal, under ids of its own.
    await sql`insert into procurement_v3.da_parties
      select ${OLD_PORTAL}, party_kind, 'old-' || portal_party_id, fiscal_code_clean, fiscal_code_status,
             name_as_written
      from procurement_v3.da_parties where source_name = ${SOURCE}`.execute(owner);
    /** One purchase a day for every party, larger than any other: it would lead each ranking. */
    const insert = (prefix: string, from: string, count: number) =>
      sql`
      insert into procurement_v3.da_purchases
        (purchase_id, source_name, outcome, finalization_day, counted, counted_value, symbolic_price,
         category_code, buyer_party_id, supplier_party_id)
      select ${prefix} || g, ${OLD_PORTAL}, 'accepted',
             case when ${prefix} = 'undated' then null else ${from}::date + g end, true,
             case when g % 2 = 0 then 900000 + g else 0.01 end, g % 2 = 1,
             (array['44110000-4', '45200000-9', null])[1 + g % 3],
             'old-' || (array['rb1', 'rb2', 'rb3', 'rb4', 'rb5'])[1 + g % 5],
             'old-' || (array[${COMPANY.portalPartyId}, 'rc2', ${SOLE_TRADER.portalPartyId}])[1 + g % 3]
      from generate_series(0, ${count}::int - 1) g`.execute(owner);
    const api = new Kysely<ProdDatabase>({
      dialect: new PostgresDialect({
        pool: new pg.Pool({
          host: container.getHost(),
          port: container.getPort(),
          database: container.getDatabase(),
          user: API_LOGIN,
          password: API_LOGIN,
          max: 2,
        }),
      }),
    });
    const RECORD_SCOPES: readonly Record<string, unknown>[] = [
      {},
      { supplierCui: COMPANY.fiscalCode },
      { authorityCui: '1000001' },
      { authorityCui: '1000001', supplierCui: '2000002' },
      { cpvDivision: '44' },
      { buyerCounty: 'AB' },
      { from: '2016-01', to: '2018-12' },
    ];
    const VALUE_SCOPES: readonly Record<string, unknown>[] = [
      { valueMin: 800000, from: '2016-01', to: '2018-12' },
      { valueMax: 1, from: '2016-01', to: '2025-12' },
      { valueMin: 800000, year: 2025 },
    ];
    const answers = async (): Promise<unknown[]> => {
      const source = makeDaV3AnalysisSource(api, noNaturalPersonForms);
      const d = daDeps(source);
      const out: unknown[] = [await source.generation()];
      out.push(...(await battery(d)), ...(await localityBattery(d)));
      for (const extra of RECORD_SCOPES)
        for (const sort of ['date_desc', 'date_asc', 'value_desc', 'value_asc'] as const)
          for (const page of [1, 2, 200])
            out.push(
              await analysisRecords(d, { scope: { ...DA, ...extra }, sort, page, pageSize: 5 })
            );
      for (const extra of VALUE_SCOPES)
        out.push(await analysisStats(d, { scope: { ...DA, ...extra } }));
      return out;
    };
    const rollups = [...TABLES.map(([name]) => name), 'da_rollup_distinct']
      .map((name) => `procurement_v3.${name}`)
      .join(', ');
    const setLive = (live: boolean) =>
      sql
        .raw(
          `${live ? 'revoke' : 'grant'} select on ${rollups} ${live ? 'from' : 'to'} procurement_api_read`
        )
        .execute(owner);
    /** Each answer against the one before, by position: a difference names its read. */
    const expectSame = (now: readonly unknown[], before: readonly unknown[]): void => {
      expect(now).toHaveLength(before.length);
      for (let index = 0; index < before.length; index += 1)
        expect({ index, answer: now[index] }).toEqual({ index, answer: before[index] });
    };
    try {
      // The old portal's purchases that are served today: the first day itself among them.
      await insert('served', '2018-01-01', 60);
      const before: Record<string, unknown[]> = {};
      for (const live of [true, false]) {
        await setLive(live);
        before[String(live)] = await answers();
      }
      expect(JSON.stringify(before['true'])).toContain('"served0"');
      await insert('hidden', '2016-12-01', 396);
      await insert('undated', '2017-01-01', 6);
      const check = async (state: string): Promise<void> => {
        for (const live of [true, false]) {
          await setLive(live);
          const now = await answers();
          expect(JSON.stringify(now), state).not.toMatch(/"(?:hidden|undated)[0-9]/u);
          expectSame(now, before[String(live)] ?? []);
        }
      };
      await check('the release has no such column');
      await sql`alter table procurement_v3.da_release add column da_day_from date`.execute(owner);
      await sql`update procurement_v3.da_release set da_day_from = '2007-01-01'`.execute(owner);
      await check('this login may not read the column');
      await sql`grant select (da_day_from) on procurement_v3.da_release to procurement_api_read`.execute(
        owner
      );
      await sql`update procurement_v3.da_release set da_day_from = null`.execute(owner);
      await check('the column is empty');
      // 2017 is served: that year and no other.
      await sql`update procurement_v3.da_release set da_day_from = '2017-01-01'`.execute(owner);
      await setLive(true);
      const after = JSON.stringify(await answers());
      // The 31 purchases of December 2016 are hidden0 to hidden30.
      expect(after).toContain('"hidden31"');
      expect(after).not.toMatch(/"(?:hidden(?:[0-9]|[12][0-9]|30)|undated[0-9])"/u);
    } finally {
      await setLive(false);
      await api.destroy();
      await sql`alter table procurement_v3.da_release drop column if exists da_day_from`.execute(
        owner
      );
      await sql`delete from procurement_v3.da_purchases where source_name = ${OLD_PORTAL}`.execute(
        owner
      );
      await sql`delete from procurement_v3.da_parties where source_name = ${OLD_PORTAL}`.execute(
        owner
      );
    }
  }, 180_000);
});

/**
 * PROC-B51G: a DA supplier bucket is named only through the D6 name gate
 * (party_public_names.supplier_name_public), read as the API's login under the approved grants, in
 * the publication the buckets came from. Sequential like the file: it reads the seed and rollups
 * the earlier tests built (run the file, not a single test).
 */
describe('DA supplier bucket names (PROC-B51G)', () => {
  it('names a public company only, fails closed, and never names across a revocation', async () => {
    if (db === undefined || container === undefined) throw new Error('no database');
    await sql.raw(approvedAnalysisGrants(await columnsOf(db))).execute(db);
    // A disclosed code whose registry name exists but is not public.
    const HIDDEN_NAME = 'NUME NEPUBLIC SRL';
    await sql`insert into procurement_v3.party_public_names values
      ('2000002', ${HIDDEN_NAME}, true, false)`.execute(db);
    const api = new Kysely<ProdDatabase>({
      dialect: new PostgresDialect({
        pool: new pg.Pool({
          host: container.getHost(),
          port: container.getPort(),
          database: container.getDatabase(),
          user: API_LOGIN,
          password: API_LOGIN,
          max: 1,
        }),
      }),
    });
    // One source for every call: its per-publication cache is warm after the first.
    const source = makeDaV3AnalysisSource(api, noNaturalPersonForms);
    const ask = (namesOf: DaV3Names = source.namesOf) =>
      analysisBreakdown(
        {
          ...daDeps(source),
          daSupplierNames: { namesOf },
        },
        { scope: DA, dimension: 'supplier', topN: 10 }
      );
    const named = (answer: Awaited<ReturnType<typeof ask>>): Record<string, unknown> =>
      Object.fromEntries(
        (answer._unsafeUnwrap()[0]?.buckets ?? [])
          .filter((bucket) => bucket.kind === 'top')
          .map((bucket): [string, unknown] => [
            bucket.key ?? '',
            [bucket.displayKind, bucket.displayName],
          ])
      );
    const expected = {
      [COMPANY.fiscalCode ?? '']: ['company', COMPANY_REGISTRY_NAME],
      // Disclosed, shown by its code only (its registry name is never read).
      '2000002': ['code_only', null],
      natural_person: ['natural_person', null],
    };
    try {
      for (let round = 0; round < 2; round += 1) {
        const answer = await ask();
        noLeak(answer);
        expect(JSON.stringify(answer)).not.toContain(HIDDEN_NAME);
        expect(named(answer)).toEqual(expected);
      }
      // supplier_disclosure revoked between the (cached) bucket read and the name read: refused,
      // retryably, never named under the earlier state.
      const owner = db;
      const revoking: DaV3Names = async (buildId, codes) => {
        await sql`revoke select on procurement_v3.supplier_disclosure from procurement_api_read`.execute(
          owner
        );
        return source.namesOf(buildId, codes);
      };
      try {
        const gap = await ask(revoking);
        expect(gap._unsafeUnwrapErr()).toMatchObject({
          type: 'ServiceUnavailable',
          message: expect.stringContaining('repeat the request') as unknown,
        });
        // Revoked before the read: every supplier withheld, nothing named or asked.
        const closed = await ask();
        expect(named(closed)).toEqual({ natural_person: ['natural_person', null] });
        expect(JSON.stringify(closed)).not.toContain(COMPANY_REGISTRY_NAME);
      } finally {
        await sql`grant select on procurement_v3.supplier_disclosure to procurement_api_read`.execute(
          db
        );
      }
      // A name read for an older publication is refused (a publish between read and name).
      expect(
        (await source.namesOf('1', [COMPANY.fiscalCode ?? '']))._unsafeUnwrapErr()
      ).toMatchObject({ type: 'ServiceUnavailable' });
      // Without the names view a ranking is refused, never named from another source (PROC-DG0B:
      // the registry stays readable and names the company).
      await sql`revoke select on procurement_v3.supplier_names_public from procurement_api_read`.execute(
        db
      );
      try {
        expect((await ask())._unsafeUnwrapErr()).toMatchObject({ type: 'ServiceUnavailable' });
      } finally {
        await sql`grant select on procurement_v3.supplier_names_public to procurement_api_read`.execute(
          db
        );
      }
      // A ranked code with no view row (not named yet) refuses the ranking, naming no code.
      await sql`delete from procurement_v3.supplier_names_public where fiscal_code_clean = '2000002'`.execute(
        db
      );
      try {
        const refused = await ask();
        expect(refused._unsafeUnwrapErr().type).toBe('Database');
        expect(JSON.stringify(refused)).not.toContain('2000002');
      } finally {
        await sql`insert into procurement_v3.supplier_names_public values
          ('2000002', 'withheld', null, true)`.execute(db);
      }
    } finally {
      await sql`delete from procurement_v3.party_public_names where fiscal_code_clean = '2000002'`.execute(
        db
      );
      await api.destroy();
    }
  });

  it('names through the production wiring, on GraphQL and MCP', async () => {
    if (db === undefined || container === undefined) throw new Error('no database');
    await sql.raw(approvedAnalysisGrants(await columnsOf(db))).execute(db);
    const api = new Kysely<ProdDatabase>({
      dialect: new PostgresDialect({
        pool: new pg.Pool({
          host: container.getHost(),
          port: container.getPort(),
          database: container.getDatabase(),
          user: API_LOGIN,
          password: API_LOGIN,
          max: 2,
        }),
      }),
    });
    const module = makeProcurementModule({
      naturalPersonForms: noNaturalPersonForms,
      db: api,
      warmCache: false,
      legacyEnabled: false,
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
          query:
            '{ procurementBreakdown(scope: { grain: direct_acquisition }, dimension: supplier, topN: 10) { buckets { kind key displayKind displayName } } }',
        }),
      });
      const body: {
        data?: { procurementBreakdown: { buckets: Record<string, unknown>[] }[] };
        errors?: unknown;
      } = res.json();
      expect(body.errors).toBeUndefined();
      const graphNames = (body.data?.procurementBreakdown[0]?.buckets ?? []).filter(
        (bucket) => bucket['kind'] === 'top'
      );
      expect(graphNames).toContainEqual({
        kind: 'top',
        key: COMPANY.fiscalCode,
        displayKind: 'company',
        displayName: COMPANY_REGISTRY_NAME,
      });
      expect(graphNames).toContainEqual({
        kind: 'top',
        key: 'natural_person',
        displayKind: 'natural_person',
        displayName: null,
      });
      const tool = module.mcpTools.find((candidate) => candidate.name === 'aggregate_procurement');
      if (tool === undefined) throw new Error('aggregate_procurement is not registered');
      const output = await tool.handler({
        shape: 'breakdown',
        scope: { grain: 'direct_acquisition' },
        dimension: 'supplier',
        topN: 10,
      });
      const raw = JSON.stringify(output);
      expect(raw).toContain(`"displayName":"${COMPANY_REGISTRY_NAME}"`);
      noLeak(output);
    } finally {
      await app.close();
      await api.destroy();
    }
  });
});

/**
 * Naming step 2b: the D6 gate column `da_parties_public.supplier_disclosed`. Its state is part of
 * the publication-keyed cache's key and of every after-read check, so a warm entry read under one
 * state is never served under another (a column-level revoke or restore on the same build).
 * Sequential like the file.
 */
describe('naming step 2b: the D6 column and the cache', () => {
  it('never serves a warm answer across a column-level revoke or restore', async () => {
    if (db === undefined || container === undefined) throw new Error('no database');
    const owner = db;
    const logged = new Kysely<ProdDatabase>({
      dialect: new PostgresDialect({
        pool: new pg.Pool({
          host: container.getHost(),
          port: container.getPort(),
          database: container.getDatabase(),
          user: API_LOGIN,
          password: API_LOGIN,
          max: 1,
        }),
      }),
    });
    // One source for the whole test: its cache is what is under test.
    const apiDeps: AnalysisDeps = {
      ...daDeps(makeDaV3AnalysisSource(logged, noNaturalPersonForms)),
    };
    const suppliers = async () =>
      (await analysisConcentration(apiDeps, { scope: DA, basis: 'value' }))._unsafeUnwrap()[0]
        ?.supplierCount;
    const distinct = async () =>
      (await analysisSeries(apiDeps, { scope: DA, measure: 'distinctSuppliers', bucket: 'year' }))
        ._unsafeUnwrap()[0]
        ?.points.map((point) => point.value);
    try {
      // 120020: the column, every listed supplier disclosed (true). Answers as before.
      await sql`create or replace view procurement_v3.da_parties_public with (security_barrier = true) as
        select source_name, party_kind, portal_party_id, fiscal_code_clean, fiscal_code_status,
               case when party_kind = 'buyer' then name_as_written end as name_as_written,
               case when party_kind = 'supplier' then coalesce(fiscal_code_clean in (
                 select fiscal_code_clean from procurement_v3.supplier_disclosure), false) end
                 as supplier_disclosed
        from procurement_v3.da_parties
        where party_kind = 'buyer'
           or fiscal_code_clean in (select fiscal_code_clean from procurement_v3.supplier_disclosure)`.execute(
        owner
      );
      const readable = { suppliers: await suppliers(), distinct: await distinct() };
      // The company and others the earlier tests seeded, plus the withheld bucket.
      expect(readable.suppliers).toBeGreaterThan(1);
      // Warm, and served from the cache while nothing changes.
      expect(await suppliers()).toBe(readable.suppliers);

      // A column-level revoke on the same build: the warm entry is never served; every
      // supplier is withheld (one bucket).
      await sql`revoke select on procurement_v3.da_parties_public from procurement_api_read`.execute(
        owner
      );
      await sql`grant select (source_name, party_kind, portal_party_id, fiscal_code_clean,
        fiscal_code_status, name_as_written) on procurement_v3.da_parties_public
        to procurement_api_read`.execute(owner);
      expect(await suppliers()).toBe(1);
      const denied = await distinct();
      expect(denied).not.toEqual(readable.distinct);
      expect(new Set(denied)).toEqual(new Set(['1']));

      // Restored: the withheld answers read while denied are never served either.
      await sql`grant select on procurement_v3.da_parties_public to procurement_api_read`.execute(
        owner
      );
      expect(await suppliers()).toBe(readable.suppliers);
      expect(await distinct()).toEqual(readable.distinct);
    } finally {
      await sql`drop view procurement_v3.da_parties_public`.execute(owner);
      await sql`create view procurement_v3.da_parties_public with (security_barrier = true) as
        select source_name, party_kind, portal_party_id, fiscal_code_clean, fiscal_code_status,
               case when party_kind = 'buyer' then name_as_written end as name_as_written
        from procurement_v3.da_parties
        where party_kind = 'buyer'
           or fiscal_code_clean in (select fiscal_code_clean from procurement_v3.supplier_disclosure)`.execute(
        owner
      );
      await sql`grant select on procurement_v3.da_parties_public to procurement_api_read`.execute(
        owner
      );
      await logged.destroy();
    }
  });
});

describe('naming step 2b: undisclosed suppliers in records and scopes (120030)', () => {
  it('names them at row level only, never as a scope, a bucket or a count', async () => {
    if (db === undefined || container === undefined) throw new Error('no database');
    const owner = db;
    const logged = new Kysely<ProdDatabase>({
      dialect: new PostgresDialect({
        pool: new pg.Pool({
          host: container.getHost(),
          port: container.getPort(),
          database: container.getDatabase(),
          user: API_LOGIN,
          password: API_LOGIN,
          max: 1,
        }),
      }),
    });
    // A new source per read set: the cache is keyed by build and column state, which the view
    // switch leaves unchanged, so every comparison below runs its SQL cold.
    const fresh = (): AnalysisDeps => ({
      ...daDeps(makeDaV3AnalysisSource(logged, noNaturalPersonForms)),
    });
    const SORTS = ['value_desc', 'date_desc'] as const;
    const RECORD_SCOPES = [
      { ...DA, year: 2025 },
      { ...DA, year: 2025, authorityCui: BUYER.fiscalCode ?? '' },
    ] as const;
    // Every page, in each order and scope: the fixture's rows sit on different pages.
    const pages = async () => {
      const deps = fresh();
      const all = [];
      for (const scope of RECORD_SCOPES)
        for (const sort of SORTS) {
          const first = (
            await analysisRecords(deps, { scope, sort, pageSize: 100 })
          )._unsafeUnwrap();
          const items = [...first.items];
          for (let page = 2; items.length < Number(first.total); page += 1) {
            const next = (
              await analysisRecords(deps, { scope, sort, page, pageSize: 100 })
            )._unsafeUnwrap();
            if (next.items.length === 0) break;
            items.push(...next.items);
          }
          all.push({ ...first, items });
        }
      return all;
    };
    // Rollups (seeded above) and live rows: a value bound forces the live supplier key.
    const LIVE = { ...DA, valueMin: 0 } as const;
    // The supplier breakdown as answered: without the names view's grant it is refused (PROC-DG0B:
    // no code is shown that the view cannot clear; the final check reads the clearance again).
    const settled = <T, E>(result: {
      isOk(): boolean;
      _unsafeUnwrap(): T;
      _unsafeUnwrapErr(): E;
    }) => (result.isOk() ? { ok: result._unsafeUnwrap() } : { err: result._unsafeUnwrapErr() });
    const aggregatesOf = async (deps: AnalysisDeps, scope: typeof DA | typeof LIVE) => ({
      stats: (await analysisStats(deps, { scope }))._unsafeUnwrap().blocks[0]?.recordCount,
      buckets: settled(await analysisBreakdown(deps, { scope, dimension: 'supplier', topN: 50 })),
      concentration: (await analysisConcentration(deps, { scope, basis: 'value' }))._unsafeUnwrap(),
      distinctByYear: (
        await analysisSeries(deps, { scope, measure: 'distinctSuppliers', bucket: 'year' })
      )._unsafeUnwrap(),
      distinctByMonth: (
        await analysisSeries(deps, { scope, measure: 'distinctSuppliers', bucket: 'month' })
      )._unsafeUnwrap(),
    });
    const aggregates = async () => {
      const deps = fresh();
      return { rollup: await aggregatesOf(deps, DA), live: await aggregatesOf(deps, LIVE) };
    };
    // A supplier scope, rollup and live, on stats, records and a buyer breakdown.
    const scoped = async (code: string) => {
      const deps = fresh();
      const inTerritory = (
        await analysisStats(deps, {
          scope: { ...DA, supplierCui: code, buyerSiruta: '54975' },
        })
      )._unsafeUnwrap().blocks[0];
      const records = (
        await analysisRecords(deps, {
          scope: { ...DA, supplierCui: code },
          sort: 'value_desc',
          pageSize: 100,
        })
      )._unsafeUnwrap();
      return {
        count: (await analysisStats(deps, { scope: { ...DA, supplierCui: code } }))._unsafeUnwrap()
          .blocks[0]?.recordCount,
        territory: { count: inTerritory?.recordCount, value: inTerritory?.valueAwardedSum },
        liveCount: (
          await analysisStats(deps, { scope: { ...LIVE, supplierCui: code } })
        )._unsafeUnwrap().blocks[0]?.recordCount,
        records: { total: records.total, items: records.items },
        byAuthority: (
          await analysisBreakdown(deps, {
            scope: { ...LIVE, supplierCui: code },
            dimension: 'authority',
            topN: 50,
          })
        )._unsafeUnwrap(),
      };
    };
    const view = (rows: 'gate' | 'step2b') => sql`
      create or replace view procurement_v3.da_parties_public with (security_barrier = true) as
      select source_name, party_kind, portal_party_id, fiscal_code_clean, fiscal_code_status,
             case when party_kind = 'buyer' then name_as_written end as name_as_written,
             case when party_kind = 'supplier' then coalesce(fiscal_code_clean in (
               select fiscal_code_clean from procurement_v3.supplier_disclosure), false) end
               as supplier_disclosed
      from procurement_v3.da_parties
      where party_kind = 'buyer'
         or fiscal_code_clean in (select fiscal_code_clean from procurement_v3.supplier_disclosure)
         ${
           rows === 'step2b'
             ? sql`or (fiscal_code_status = 'valid' and fiscal_code_clean in (
                 select fiscal_code_clean from procurement_v3.supplier_names_public))`
             : sql``
         }`;
    type Page = Awaited<ReturnType<typeof pages>>[number];
    type Row = Page['items'][number];
    const withheld = (row: Row): Row =>
      row.supplierDisplayKind === null
        ? row
        : { ...row, supplierCui: null, supplierName: null, supplierDisplayKind: 'natural_person' };
    const WITHHELD_BEFORE = {
      supplierCui: null,
      supplierName: null,
      supplierDisplayKind: 'natural_person',
    } as const;
    const MASKED = 'EXEMPLU M*** PFA';
    const soleTrader = SOLE_TRADER.fiscalCode ?? '';
    const unverified = UNVERIFIED.fiscalCode ?? '';
    const company = COMPANY.fiscalCode ?? '';
    try {
      try {
        // Without the naming grant: what the revoke below must return to.
        await sql`revoke select on procurement_v3.supplier_names_public from procurement_api_read`.execute(
          owner
        );
        const withoutNames = { pages: await pages(), aggregates: await aggregates() };
        for (const side of [withoutNames.aggregates.rollup, withoutNames.aggregates.live])
          expect(side.buckets).toMatchObject({ err: { type: 'ServiceUnavailable' } });
        // The company's row is the fixture's; step 2b's suppliers get theirs here.
        await sql`insert into procurement_v3.supplier_name_rows values
          (${company}, 'named', ${COMPANY_REGISTRY_NAME}, true),
          (${soleTrader}, 'masked', ${MASKED}, true),
          (${unverified}, 'withheld', null, true)
          on conflict (fiscal_code_clean) do update set naming = excluded.naming,
            display_name = excluded.display_name, code_shown = excluded.code_shown`.execute(owner);
        await sql`grant select on procurement_v3.supplier_names_public to procurement_api_read`.execute(
          owner
        );
        // Naming step 2 (the grant) is live before either migration: the baseline names by the view.
        const before = {
          pages: await pages(),
          aggregates: await aggregates(),
          company: await scoped(company),
          soleTrader: await scoped(soleTrader),
          unverified: await scoped(unverified),
        };
        expect(Number(before.company.count)).toBeGreaterThan(0);
        expect(Number(before.company.liveCount)).toBeGreaterThan(0);
        expect(before.soleTrader.count).toBe('0');
        expect(before.unverified.count).toBe('0');
        expect(Number(before.company.territory.count)).toBeGreaterThan(0);
        for (const blocked of [before.soleTrader, before.unverified])
          expect(blocked.territory).toEqual({ count: '0', value: null });
        for (const side of [before.aggregates.rollup, before.aggregates.live])
          expect(side.buckets).toHaveProperty('ok');

        // 120020: the column only. Records, aggregates and scopes are exactly as before.
        await view('gate').execute(owner);
        expect(await pages()).toEqual(before.pages);
        expect(await aggregates()).toEqual(before.aggregates);
        expect(await scoped(company)).toEqual(before.company);

        // 120030: valid codes with a naming row join the view, supplier_disclosed false.
        await view('step2b').execute(owner);
        const after = await pages();
        expect(after.length).toBe(before.pages.length);
        for (const [index, page] of after.entries()) {
          const prior = before.pages[index];
          if (prior === undefined) throw new Error('no prior page');
          // Same rows, same order, same total: only the undisclosed rows' supplier changes.
          expect(page.items.map((row) => row.id)).toEqual(prior.items.map((row) => row.id));
          expect(page.total).toEqual(prior.total);
          for (const [i, row] of page.items.entries()) {
            const was = prior.items[i];
            if (was === undefined) throw new Error('no prior row');
            if (row.supplierCui === soleTrader) {
              expect(was).toMatchObject(WITHHELD_BEFORE);
              expect(row).toEqual({
                ...was,
                supplierCui: soleTrader,
                supplierName: MASKED,
                supplierDisplayKind: 'person_masked',
              });
            } else if (row.supplierCui === unverified) {
              expect(was).toMatchObject(WITHHELD_BEFORE);
              expect(row).toEqual({
                ...was,
                supplierCui: unverified,
                supplierName: null,
                supplierDisplayKind: 'code_only',
              });
            } else {
              expect(row).toEqual(was);
            }
          }
          const raw = JSON.stringify(page);
          expect(raw).not.toContain(SECRET);
          for (const party of [NATURAL_PERSON, BAD_CODE_SUPPLIER])
            expect(raw).not.toContain(`"${party.fiscalCode ?? '~'}"`);
        }
        // The fixture's undisclosed purchases are on the year's pages, so both cases ran.
        for (const page of after.slice(0, SORTS.length)) {
          const servedCode = (id: string | undefined) =>
            page.items.find((row) => row.id === id)?.supplierCui;
          expect(servedCode(PURCHASES[10]?.purchaseId)).toBe(soleTrader);
          expect(servedCode(PURCHASES[8]?.purchaseId)).toBe(unverified);
        }
        // Never a bucket, a count or a distinct of its own: every aggregate, read cold, is as before.
        const aggregatesB = await aggregates();
        expect(aggregatesB).toEqual(before.aggregates);
        for (const code of [soleTrader, unverified])
          expect(JSON.stringify(aggregatesB)).not.toContain(`"${code}"`);
        // Never a scope: an undisclosed code answers exactly as while it was withheld.
        expect(await scoped(soleTrader)).toEqual(before.soleTrader);
        expect(await scoped(unverified)).toEqual(before.unverified);
        expect(await scoped(company)).toEqual(before.company);

        // A code the platform may not show (code_shown false): its rows are withheld again.
        await sql`update procurement_v3.supplier_names_public set code_shown = false
          where fiscal_code_clean = ${unverified}`.execute(owner);
        const hidden = await pages();
        for (const [index, page] of hidden.entries()) {
          const prior = before.pages[index];
          const later = after[index];
          if (prior === undefined || later === undefined) throw new Error('no page');
          expect(page).toEqual({
            ...later,
            items: later.items.map((row, i) =>
              row.supplierCui === unverified ? prior.items[i] : row
            ),
          });
        }
        expect(await scoped(unverified)).toEqual(before.unverified);

        // The naming view unreadable (grant revoked): an undisclosed code has no naming to be
        // served by, so every answer is the one before the grant, never a registry-named company.
        await sql`update procurement_v3.supplier_names_public set code_shown = true
          where fiscal_code_clean = ${unverified}`.execute(owner);
        await sql`revoke select on procurement_v3.supplier_names_public from procurement_api_read`.execute(
          owner
        );
        expect(await pages()).toEqual(withoutNames.pages);
        expect(await aggregates()).toEqual(withoutNames.aggregates);
        await sql`grant select on procurement_v3.supplier_names_public to procurement_api_read`.execute(
          owner
        );

        // The column present but unreadable by this login: every supplier withheld, rows included.
        await sql`revoke select on procurement_v3.da_parties_public from procurement_api_read`.execute(
          owner
        );
        await sql`grant select (source_name, party_kind, portal_party_id, fiscal_code_clean,
          fiscal_code_status, name_as_written) on procurement_v3.da_parties_public
          to procurement_api_read`.execute(owner);
        const denied = await pages();
        for (const [index, page] of denied.entries()) {
          const prior = before.pages[index];
          if (prior === undefined) throw new Error('no prior page');
          // D6 unreadable: the answer says so (never cached by a client) and withholds every supplier.
          expect(page).toEqual({
            ...prior,
            meta: { ...prior.meta, disclosureKey: 'unavailable' },
            items: prior.items.map(withheld),
          });
        }
        expect((await scoped(company)).count).toBe('0');
        // Live and rollup aggregates still answer (the supplier side never selects the denied
        // column) and name no supplier.
        const deniedAggregates = await aggregates();
        for (const code of [company, soleTrader, unverified])
          expect(JSON.stringify(deniedAggregates)).not.toContain(`"${code}"`);
      } finally {
        await sql`revoke select on procurement_v3.da_parties_public from procurement_api_read`.execute(
          owner
        );
        await sql`drop view procurement_v3.da_parties_public`.execute(owner);
        await sql`create view procurement_v3.da_parties_public with (security_barrier = true) as
          select source_name, party_kind, portal_party_id, fiscal_code_clean, fiscal_code_status,
                 case when party_kind = 'buyer' then name_as_written end as name_as_written
          from procurement_v3.da_parties
          where party_kind = 'buyer'
             or fiscal_code_clean in (select fiscal_code_clean from procurement_v3.supplier_disclosure)`.execute(
          owner
        );
        await sql`grant select on procurement_v3.da_parties_public to procurement_api_read`.execute(
          owner
        );
        await sql`delete from procurement_v3.supplier_names_public
          where fiscal_code_clean in (${soleTrader}, ${unverified})`.execute(owner);
        await sql`grant select on procurement_v3.supplier_names_public to procurement_api_read`.execute(
          owner
        );
      }
    } finally {
      await logged.destroy();
    }
  });
});

describe('a geography-scoped supplier breakdown (CPV x county x month timed out, 24 Nov)', () => {
  it('reconciles live supplier buckets and concentration with the scope stats', async () => {
    // A value bound forces the live rows (every rollup reads without one).
    const scope = { ...DA, buyerCounty: 'CJ', year: 2025, valueMin: 0 } as const;
    const stats = (await analysisStats(deps, { scope }))._unsafeUnwrap().blocks[0];
    expect(Number(stats?.recordCount)).toBeGreaterThan(0);
    const breakdown = (
      await analysisBreakdown(deps, { scope, dimension: 'supplier', topN: 50 })
    )._unsafeUnwrap()[0];
    const buckets = breakdown?.buckets ?? [];
    expect(buckets.some((bucket) => bucket.key === COMPANY.fiscalCode)).toBe(true);
    const sum = (field: 'recordCount' | 'valueAwardedSum') =>
      buckets.reduce((total, bucket) => total.plus(bucket[field] ?? '0'), new Decimal(0));
    expect(sum('recordCount').toString()).toBe(stats?.recordCount);
    expect(sum('valueAwardedSum').toFixed(2)).toBe(
      new Decimal(stats?.valueAwardedSum ?? '0').toFixed(2)
    );
    const concentration = (
      await analysisConcentration(deps, { scope, basis: 'value' })
    )._unsafeUnwrap()[0];
    expect(concentration?.supplierCount).toBe(
      buckets.filter((bucket) => bucket.kind === 'top').length
    );
    // The concentration's scope totals (compiled without the supplier join) are the stats'.
    expect(concentration?.meta.counts).toEqual(stats?.meta.counts);
    expect(concentration?.meta.undatedInScope).toEqual(stats?.meta.undatedInScope);
    expect(breakdown?.meta.counts).toEqual(stats?.meta.counts);
    expect(breakdown?.meta.undatedInScope).toEqual(stats?.meta.undatedInScope);
    noLeak({ breakdown, concentration });
  });
});

/**
 * PROC-DNZ3 (owner, 1 Dec): a DA party whose code is a natural-person form in the published
 * registry edition is served with its name masked on the analysis records page, through the
 * production wiring (the release readers: procurement-da-release.test.ts); when the edition cannot
 * be read the answer is the error. The registry tables are the minimal shape the kernel's
 * forms read takes, made here and dropped after.
 */
describe('DA party names of a natural-person form (PROC-DNZ3)', () => {
  it('serves the buyer masked on the records page, and fails closed', async () => {
    if (db === undefined || container === undefined) throw new Error('no database');
    await sql.raw(approvedAnalysisGrants(await columnsOf(db))).execute(db);
    const admin = db;
    await createOnrcFormsRelations(admin);
    const api = new Kysely<ProdDatabase>({
      dialect: new PostgresDialect({
        pool: new pg.Pool({
          host: container.getHost(),
          port: container.getPort(),
          database: container.getDatabase(),
          user: API_LOGIN,
          password: API_LOGIN,
          max: 2,
        }),
      }),
    });
    const module = makeProcurementModule({
      // The kernel's forms read, on the kernel's own login.
      naturalPersonForms: makeNaturalPersonFormRepo(admin),
      db: api,
      warmCache: false,
      legacyEnabled: false,
      daV3Enabled: true,
    });
    const { typeDefs } = mergeGraphqlSlices(baseTypeDefs, [module.graphqlSlice]);
    const app = fastifyLib({ logger: false });
    const query = async (text: string): Promise<{ data?: unknown; errors?: unknown }> =>
      (
        await app.inject({
          method: 'POST',
          url: '/graphql',
          headers: { 'content-type': 'application/json' },
          payload: JSON.stringify({ query: text }),
        })
      ).json();
    // The records page; the release readers are covered in procurement-da-release.test.ts.
    const READS = [
      '{ procurementRecords(scope: { grain: direct_acquisition }, pageSize: 100) { items { authority { cui name displayName } supplier { name } } } }',
    ];
    const masked = maskPersonName(BUYER.name) ?? '';
    // A buyer whose code fails its checksum: the page serves no code for it, its name it does.
    const maskedBadCode = maskPersonName(BUYER_BAD_CODE.name) ?? '';
    // Each buyer's own word (no other fixture party has it; EXEMPLU, they share).
    const hiddenWords = ['COMUNA', 'SCOALA'];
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
      expect(hiddenWords.length).toBeGreaterThan(0);
      // Published, the buyer a sole trader (PF); the company supplier is not in it.
      await sql`insert into companies_v2.onrc_current_publication values ('published', 7)`.execute(
        admin
      );
      await sql`insert into companies_v2.onrc_editions values (7, 'verified')`.execute(admin);
      // The second by its eligibility reason alone (the rule's other branch).
      await sql`insert into companies_v2.onrc_edition_profiles
                  values (7, ${BUYER.fiscalCode}, null, 'PF'),
                         (7, ${BUYER_BAD_CODE.fiscalCode}, 'natural_person_form', null),
                         (7, ${COMPANY.fiscalCode}, null, 'SRL')`.execute(admin);
      for (const read of READS) {
        const body = await query(read);
        expect(body.errors, read).toBeUndefined();
        const raw = JSON.stringify(body.data);
        expect(raw, read).toContain(masked);
        expect(raw, read).toContain(maskedBadCode);
        // Its stored code is the lookup's only: the page still serves no code for it.
        expect(raw, read).not.toContain(BUYER_BAD_CODE.fiscalCode ?? '~');
        for (const word of hiddenWords) expect(raw.toUpperCase(), read).not.toContain(word);
      }
      // No published edition: nothing says who is a sole trader, so no party name is served.
      await sql`update companies_v2.onrc_current_publication set publication_state = 'draft'`.execute(
        admin
      );
      for (const read of READS) {
        const body = await query(read);
        expect(body.errors, read).toBeDefined();
        for (const word of hiddenWords)
          expect(JSON.stringify(body.data ?? null).toUpperCase(), read).not.toContain(word);
      }
    } finally {
      await app.close();
      await api.destroy();
      await dropOnrcFormsRelations(admin);
    }
  });
});

/**
 * The company page shows one sentence for a supplier that is not shown and for a company without
 * purchases, so the analysis must give both the same answer, caveats included. Only the echo of the
 * scope (`meta.canonicalScope`) may differ, and the page does not read it.
 */
describe('a withheld supplier against a company without purchases', () => {
  it('gives both the same stats, breakdown and series, through the production wiring', async () => {
    if (db === undefined || container === undefined) throw new Error('no database');
    /** Public and cleared, without a purchase; and a code the platform has never seen. */
    const WITHOUT = '9920001';
    const UNKNOWN = '9920002';
    await sql.raw(approvedAnalysisGrants(await columnsOf(db))).execute(db);
    await sql`insert into procurement_v3.supplier_privacy (fiscal_code_clean, public, supplier_kind)
      values (${WITHOUT}, true, 'company')`.execute(db);
    // The state of today: a withheld supplier's code can be shown, and its purchases still are not.
    await sql`insert into procurement_v3.supplier_names_public values
      (${WITHOUT}, 'code_only', null, true), (${SOLE_TRADER.fiscalCode}, 'masked', 'EXEMPLU M*** PFA', true)
      on conflict (fiscal_code_clean) do nothing`.execute(db);
    await sql.raw(SHOWN_PARTIES_VIEW).execute(db);
    const api = new Kysely<ProdDatabase>({
      dialect: new PostgresDialect({
        pool: new pg.Pool({
          host: container.getHost(),
          port: container.getPort(),
          database: container.getDatabase(),
          user: API_LOGIN,
          password: API_LOGIN,
          max: 2,
        }),
      }),
    });
    const module = makeProcurementModule({
      naturalPersonForms: noNaturalPersonForms,
      db: api,
      warmCache: false,
      legacyEnabled: false,
      daV3Enabled: true,
      supplierDisclosure: makeSupplierDisclosureRepo(api, true),
    });
    const { typeDefs } = mergeGraphqlSlices(baseTypeDefs, [module.graphqlSlice]);
    const app = fastifyLib({ logger: false });
    const META = `meta { answerability reason policyKey grain valueBasis dateBasis population buildId
      counts { rows withValue } undatedInScope { count valueRon } provisional caveats
      disclosureKey caAwardDayFrom }`;
    const breakdown = (dimension: string) => (scope: string) =>
      `procurementBreakdown(scope: ${scope}, dimension: ${dimension}, topN: 10) {
        grain dimension rankedBy buckets { key kind recordCount withValueCount valueAwardedSum
        valueSum shareOfScope displayKind displayName } valueWithheldAssociationSum ${META} }`;
    const series = (bucket: string, measure: string) => (scope: string) =>
      `procurementSeries(scope: ${scope}, bucket: ${bucket}, measure: ${measure}) {
        grain measure bucket points { bucket value } ${META} }`;
    /** Every read of the company page. */
    const READS: Readonly<Record<string, (scope: string) => string>> = {
      stats: (
        scope
      ) => `procurementStats(scope: ${scope}) { blocks { grain recordCount withValueCount
        withEstimatedCount valueAwardedSum valueEstimatedSum valueCeilingSum valueModAdjustedSum
        valueAwardedMatchedSum avgValueAwarded valueWithheldAssociationSum minMonth maxMonth
        moneyVerdicts { measure answerability reason caveats } ${META} } }`,
      buyers: breakdown('authority'),
      divisions: breakdown('cpvDivision'),
      moneyByYear: series('year', 'valueAwardedSum'),
      moneyByMonth: series('month', 'valueAwardedSum'),
      recordsByMonth: series('month', 'recordCount'),
    };
    /** The whole response with its status and cache header; the scope's echo is not asked for. */
    const answerOf = async (read: (scope: string) => string, code: string) => {
      const res = await app.inject({
        method: 'POST',
        url: '/graphql',
        headers: { 'content-type': 'application/json' },
        payload: JSON.stringify({
          query: `{ ${read(`{ grain: direct_acquisition, supplierCui: "${code}" }`)} }`,
        }),
      });
      return {
        status: res.statusCode,
        cache: res.headers['cache-control'],
        body: res.json<{ errors?: unknown }>(),
      };
    };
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
      for (const [name, read] of Object.entries(READS)) {
        const without = await answerOf(read, WITHOUT);
        expect(without.status, name).toBe(200);
        expect(without.body.errors, name).toBeUndefined();
        for (const code of [SOLE_TRADER.fiscalCode ?? '', UNVERIFIED.fiscalCode ?? '', UNKNOWN]) {
          expect(await answerOf(read, code), `${name} ${code}`).toEqual(without);
        }
        // The comparison can tell answers apart: a company with purchases gives another one.
        expect(await answerOf(read, COMPANY.fiscalCode ?? ''), name).not.toEqual(without);
      }
    } finally {
      await app.close();
      await api.destroy();
    }
  });
});
