/**
 * The sitemap key lists on the real schema: the kernel's guards (the directory rule and the name
 * mask's own natural-person-form function) and a whole build through them, plus every step-1
 * module's candidate query.
 *
 * Prerequisite: `SITEMAP_TEST_DATABASE_URL` points at a FRESH, DISPOSABLE PostgreSQL database on
 * which the data platform's migration chain has been applied (through
 * `20261130T160001__procurement_v3_ca_foreign_winners_validate`). The file refuses a database that
 * already holds an ONRC edition; every seeded row stays behind. Never point it at a shared or
 * production database. Not part of the default runs (`*.pg.test.ts`).
 *
 * Seeding follows the name-mask sweep: one transaction under `session_replication_role =
 * replica`, for the fixture's guard triggers only; the checks, views and statements are the real
 * ones. Every code is invented, with a wrong company check digit.
 */

import { Kysely, PostgresDialect } from 'kysely';
import { err, ok } from 'neverthrow';
import { Pool } from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { makeBudgetSitemapSources } from '@/modules/budget/shell/repo/sitemap-keys.js';
import { REGISTRY_UNAVAILABLE_REASON } from '@/modules/companies/core/registry.js';
import { reportedValue } from '@/modules/companies/core/usecases.js';
import { makeCompaniesRepo } from '@/modules/companies/shell/repo/companies-repo.js';
import { makeCompaniesSitemapSources } from '@/modules/companies/shell/repo/sitemap-keys.js';
import { makeElectionsSitemapSources } from '@/modules/elections/shell/repo/sitemap-keys.js';
import { makeInsSitemapSources } from '@/modules/ins-native/shell/repo/sitemap-keys.js';
import { makeJudicialSitemapSources } from '@/modules/judicial/shell/repo/sitemap-keys.js';
import { makePublicEnterpriseSitemapSources } from '@/modules/public-enterprises/shell/repo/sitemap-keys.js';
import { serviceUnavailable } from '@/modules/shared/core/errors.js';
import { maskedIdentityRepo } from '@/modules/shared/core/name-masked-repos.js';
import { sitemapType, type SitemapTypeSpec } from '@/modules/shared/core/sitemap.js';
import { FiscalCodeSet } from '@/modules/shared/core/types.js';
import {
  makeDirectPurchasesRepo,
  withDirectPurchases,
} from '@/modules/shared/shell/repo/direct-purchases-repo.js';
import { makeFlowsRepo } from '@/modules/shared/shell/repo/flows-repo.js';
import { makeIdentityRepo } from '@/modules/shared/shell/repo/identity-repo.js';
import { makeNaturalPersonFormRepo } from '@/modules/shared/shell/repo/natural-person-form-repo.js';
import { withSupplierDisclosure } from '@/modules/shared/shell/repo/supplier-disclosure-repo.js';
import { makeSitemapGuards } from '@/modules/shared/shell/sitemap/guards.js';
import { encodeSharedList, type SitemapShare } from '@/modules/shared/shell/sitemap/share.js';
import { makeSitemapStore } from '@/modules/shared/shell/sitemap/snapshot-store.js';

import { seedPersonCodes } from '../../fixtures/person-codes.js';
import { fakeSitemapSource, inventedCode, manualTime } from '../../fixtures/sitemap.js';

import type { ProdDatabase, SupplierDisclosurePort } from '@/modules/shared/index.js';

const URL = process.env['SITEMAP_TEST_DATABASE_URL'] ?? '';
const d = URL.length > 0 ? describe : describe.skip;

// ── fixture (hand-written) ────────────────────────────────────────────────────

const CODE = {
  publicBody: '9921004', // a public organization, in the public-entities list
  restrictedBody: '9921005', // a restricted organization, in the public-entities list
  bodyWithoutRow: '9921012', // no organization row, in the public-entities list
  withoutRow: '9920009', // no organization row, not in the list
  soleTraderBody: '9921001', // public, in the list, a PFA in a sealed (unpublished) edition
  publishedPerson: '9921020', // a public company the published edition reads as a PF
  moderate: '9921021', // a personal_moderate organization
  listedPerson: '9921040', // a public organization, in the public-entities list and in the list of persons' codes
} as const;
const ALL = Object.values(CODE);

/** Buyers for the name markers: none in the public-entities list unless said. */
const MARKED = {
  noProfile: inventedCode(992_103), // 'TESTARE VASILE II', no registry profile
  withProfile: inventedCode(992_104), // 'TESTARE ION PFA', with a profile in the published edition
  publicBody: inventedCode(992_105), // a marker in its name, but in the public-entities list
  plain: inventedCode(992_106), // no marker, no profile
  displayOnly: inventedCode(992_107), // the marker only in its display name
  sealedProfile: inventedCode(992_108), // 'TESTARE ANA PFA', a profile in the sealed edition only
  blankName: inventedCode(992_109), // a blank name, no profile
  buildingProfile: inventedCode(992_114), // 'TESTARE DAN PFA', a profile in an edition being built only
} as const;
/** Buyers for the page names. */
const NAMELESS = {
  placeholder: inventedCode(992_126), // its directory name is the code itself
  named: inventedCode(992_127), // 'TESTARE GAMA SA'
} as const;
const COURT = 'TRIBFICTIV';

/** Companies for the companies list: each a legal person of the published edition unless said. */
const COMPANY = {
  typed: inventedCode(993_101), // a typed year with turnover reported
  employeesOnly: inventedCode(993_102), // a typed year with employees reported, no turnover
  held: inventedCode(993_103), // a typed year of a statement profile the policy does not admit
  money: inventedCode(993_104), // counted purchases of the release, no year
  moneyZero: inventedCode(993_105), // receipts that sum to zero
  commitment: inventedCode(993_106), // a PNRR commitment only: not money received
  unallocated: inventedCode(993_119), // only a kind without allocated amounts: not served
  oldPurchase: inventedCode(993_114), // a direct purchase of the flow table only: not served
  hiddenSupplier: inventedCode(993_115), // purchases of a supplier that is not disclosed
  unclearedSupplier: inventedCode(993_116), // disclosed, without a row in the names view
  excluded: inventedCode(993_107), // a sole trader of the edition, with a reported year
  noOrg: inventedCode(993_108), // no directory row: the page does not open
  marked: inventedCode(993_109), // 'TESTARE ION AF', a reported year
  coreName: inventedCode(993_110), // no registry name: named by the directory
  nameless: inventedCode(993_111), // no registry name and a blank directory name
  sealedSoleTrader: inventedCode(993_112), // a reported year; a sole-trader profile when sealed (G2)
  invisibleCode: inventedCode(993_113), // no registry name; the directory names it by its code only
} as const;
/** The statement profile the fixture's admission policy admits, and one it does not. */
const ADMITTED = 'a1'.repeat(32);
const NOT_ADMITTED = 'b2'.repeat(32);
const METRICS = [
  'turnover',
  'net_profit',
  'net_loss',
  'employees',
  'total_revenue',
  'total_expenses',
  'gross_profit',
  'gross_loss',
  'receivables',
  'current_assets',
  'fixed_assets',
  'cash_and_bank',
  'prepaid_expenses',
  'deferred_income',
  'subscribed_capital',
  'inventories',
  'debts',
  'provisions',
  'total_equity',
  'patrimony_regie',
  'net_result',
] as const;
/** A v1 admission policy admitting one statement profile, every metric, 2019 to 2025. */
const POLICY = JSON.stringify({
  admittedProfiles: [
    { metricRuleVersion: 'fixture-rules', sourceSystem: 'anaf', statementProfileHash: ADMITTED },
  ],
  metrics: Object.fromEntries(
    METRICS.map((metric) => [
      metric,
      {
        holdMetricIssues: [],
        holdProfiles: [],
        holdQualityFlags: [],
        years: [2019, 2020, 2021, 2022, 2023, 2024, 2025],
      },
    ])
  ),
  observationHolds: [],
  policyVersion: 'sitemap-pg-test',
  qualification: { approvedBy: 'fixture', approvedOn: '2026-10-02', evidence: 'fixture' },
  requiredYears: [2023],
});
/** The page can read both IFRS views (the module's own probe answers a series). */
const IFRS_READABLE = async () => ok(true);
/** D6 off: a supplier's direct-acquisition money shows on its page. */
const D6_OFF: SupplierDisclosurePort = {
  enforced: false,
  publicSupplierCodes: async () => ok(new FiscalCodeSet()),
  privacyAsOf: async () => ok(null),
};

const sha = (c: string): string => c.repeat(64);
const resource = (name: string) => ({
  bytes: 1000,
  data_rows: 10,
  object_uri: `s3://onrc-test/${name}.csv`,
  object_version_id: 'v1',
  sha256: sha('c'),
  source_url: `https://example.invalid/onrc/${name}.csv`,
});
const MANIFEST = JSON.stringify({
  resources: {
    OD_CAEN_AUTORIZAT: resource('caen'),
    OD_FIRME: resource('firme'),
    OD_STARE_FIRMA: resource('stare'),
  },
  row_hash_algorithm: 'sha256-json-stringify-csv-row-v1',
  row_number_convention: 'data_row_1_based_after_header',
});

let pool: Pool;
let db: Kysely<ProdDatabase>;

const purchases = () => makeDirectPurchasesRepo(db);
/** The flow answers as the kernel gives them, before the disclosure gate. */
const pageFlows = () =>
  withDirectPurchases(makeFlowsRepo(db), purchases(), async () => new Map<string, string>());

/** The identity read the kernel's resolvers use: the directory, with every name as served. */
const identityOf = (database: Kysely<ProdDatabase>) =>
  maskedIdentityRepo(makeIdentityRepo(database), makeNaturalPersonFormRepo(database));

/**
 * The purchase release on its real tables. The classification admits only a code whose control digit
 * is right, and every code here is invented with a wrong one: this throwaway database drops that check.
 */
const seedPurchases = async (
  q: (text: string, values?: unknown[]) => Promise<unknown>
): Promise<void> => {
  await q(
    'alter table procurement_v3.supplier_privacy drop constraint supplier_privacy_code_check'
  );
  const sellers = [COMPANY.typed, COMPANY.money, COMPANY.hiddenSupplier, COMPANY.unclearedSupplier];
  for (const cui of sellers) {
    const isPublic = cui !== COMPANY.hiddenSupplier;
    await q(
      `insert into procurement_v3.supplier_privacy (fiscal_code_clean, supplier_kind, public, method)
       values ($1, $2, $3, 'fixture')`,
      [cui, isPublic ? 'company' : 'sole_trader', isPublic]
    );
    if (cui !== COMPANY.unclearedSupplier) {
      await q(
        `insert into procurement_v3.supplier_naming
           (fiscal_code_clean, lanes, in_onrc, naming, policy_version, built_at)
         values ($1, array['da'], true, 'code_only', 'fixture', now())`,
        [cui]
      );
    }
    await q(
      `insert into procurement_v3.da_rollup_supplier_month
         (supplier_ref, month, purchases, counted_purchases, counted_value, symbolic_purchases)
       select supplier_id, '2024-05-01', 3, 2, 50, 0
         from procurement_v3.supplier_privacy where fiscal_code_clean = $1`,
      [cui]
    );
  }
  await q(
    `insert into procurement_v3.da_purchases
     select r.* from jsonb_populate_record(null::procurement_v3.da_purchases, $1::jsonb) r`,
    [PURCHASE]
  );
};

/** One counted purchase, as the table's checks want it: only its day is read. */
const PURCHASE = JSON.stringify({
  ...{ purchase_id: 'fixture', source_key: 'fixture', native_id: '1', raw_item_ref: 1 },
  ...{ source_name: 'elicitatie_api_pub', source_url: 'https://example.invalid/da/1' },
  ...{ in_scope: true, outcome: 'accepted', finalization_day: '2024-05-31' },
  ...{ value_status: 'numeric', value_disagreement: false, measure_state: 'accepted' },
  ...{ amount: 50, currency: 'RON', vat_basis: 'excluded', counted: true, counted_value: 50 },
  ...{ value_corrected: false, counting_rule_version: 'fixture', disposition: 'counted' },
  ...{ closing_currency: 'RON', closing_vat_basis: 'excluded', closing_rule_version: 'fixture' },
  ...{ cond_not_accepted: false, cond_closing_value_missing: false, cond_detail_unusable: false },
  ...{ cond_state_disagrees: false, cond_finalization_day_disagrees: false },
  ...{ cond_value_disagrees: false, cond_reviewed_entry_error: false },
  ...{ cond_value_not_qualified: false, item_sum_differs: false, symbolic_price: false },
  ...{ cancelled_after_acceptance: false, correction_recorded: false, open_for_correction: false },
  ...{ value_under_review: false, detail_quality: 'complete', children_state: 'none' },
  ...{ detail_pending: false, source_flags: {}, supplier_text_kind: 'company' },
  ...{ supplier_kind: 'company', title_public: false, description_public: false },
});

const seed = async (): Promise<void> => {
  const existing = await pool.query<{ n: string }>(
    `select count(*)::text as n from companies_v2.onrc_editions`
  );
  if (existing.rows[0]?.n !== '0') {
    throw new Error('SITEMAP_TEST_DATABASE_URL must be a FRESH throwaway database');
  }
  const client = await pool.connect();
  const q = async (text: string, values: unknown[] = []): Promise<Record<string, unknown>[]> =>
    (await client.query<Record<string, unknown>>(text, values)).rows;
  try {
    await q('begin');
    await q('set local session_replication_role = replica');
    await seedPersonCodes(q, { listed: [CODE.listedPerson] });
    const organization = (
      cui: string,
      kind: string,
      privacy: string,
      name = 'FIXTURE NAME',
      displayName: string | null = null
    ) =>
      q(
        `insert into core.organizations
           (cui, kind, name, display_name, normalized_name, first_seen_source, privacy_class,
            attrs)
         values ($1, $2, $4, $5, 'fixture name', 'test', $3, '{}'::jsonb)`,
        [cui, kind, privacy, name, displayName]
      );
    await organization(MARKED.noProfile, 'company', 'public', 'TESTARE VASILE II');
    await organization(MARKED.withProfile, 'company', 'public', 'TESTARE ION PFA');
    await organization(
      MARKED.publicBody,
      'public_entity',
      'public',
      'TESTARE ÎNTREPRINDERE INDIVIDUALĂ'
    );
    await organization(MARKED.plain, 'company', 'public', 'TESTARE ALFA SA');
    await organization(
      MARKED.displayOnly,
      'company',
      'public',
      'TESTARE BETA',
      'Testare Beta I.I.'
    );
    await organization(MARKED.sealedProfile, 'company', 'public', 'TESTARE ANA PFA');
    await organization(MARKED.blankName, 'company', 'public', ' ');
    await organization(MARKED.buildingProfile, 'company', 'public', 'TESTARE DAN PFA');
    await organization(NAMELESS.placeholder, 'company', 'public', NAMELESS.placeholder);
    await organization(NAMELESS.named, 'company', 'public', 'TESTARE GAMA SA');
    await q(`insert into core.public_entities (cui, name) values ($1, 'FIXTURE BODY')`, [
      MARKED.publicBody,
    ]);
    await organization(CODE.publicBody, 'public_entity', 'public');
    await organization(CODE.restrictedBody, 'public_entity', 'restricted');
    await organization(CODE.soleTraderBody, 'public_entity', 'public');
    await organization(CODE.listedPerson, 'public_entity', 'public');
    await organization(CODE.publishedPerson, 'company', 'public');
    await organization(CODE.moderate, 'company', 'personal_moderate');
    for (const cui of [
      CODE.publicBody,
      CODE.restrictedBody,
      CODE.bodyWithoutRow,
      CODE.listedPerson,
      CODE.soleTraderBody,
    ]) {
      await q(`insert into core.public_entities (cui, name) values ($1, 'FIXTURE BODY')`, [cui]);
    }

    const edition = async (
      contentKey: string,
      snapshot: string,
      state: 'verified' | 'building' = 'verified'
    ): Promise<string> => {
      const inserted = await q(
        `insert into companies_v2.onrc_editions
           (content_key, source_snapshot_id, source_published_at, manifest,
            interpretation_version, privacy_policy_version, dimension_policy_version,
            eligibility_policy_version, address_match_bundle_sha256, reference_bundle_sha256,
            state, seal)
         values ($1, $2, '2026-06-01'::date, $3::jsonb, 'onrc-interpretation-v1',
                 'onrc-privacy-v1', 'onrc-dimension-v1', 'public-legal-person-v1', $4, $5,
                 $6, case when $6 = 'verified' then '{"fixture":true}'::jsonb end)
         returning edition_id::text as id`,
        [contentKey, snapshot, MANIFEST, sha('d'), sha('e'), state]
      );
      return String(inserted[0]?.['id']);
    };
    const profile = (editionId: string, cui: string, legalForm: string, eligibility: string) =>
      q(
        `insert into companies_v2.onrc_edition_profiles
           (edition_id, cui, identity_observations, identifier_count, unresolved_identifier_count,
            unidentified_observations, name, name_basis, legal_form, legal_form_basis,
            recorded_date, recorded_date_basis, county_code, county_basis, uat_siruta_code,
            uat_basis, status_code, status_basis, caen_coverage, status_coverage,
            legal_person_eligibility, eligibility_reason, eligibility_policy_version,
            privacy_class)
         values ($1::bigint, $2, 1, 1, 0, 0, 'FIXTURE NAME', 'single_observation', $3,
                 'single_observation', null, 'missing', null, 'missing', null, 'missing', null,
                 'missing', 'complete', 'complete', $4, $5, 'public-legal-person-v1', 'public')`,
        [
          editionId,
          cui,
          legalForm,
          eligibility,
          eligibility === 'eligible' ? null : 'natural_person_form',
        ]
      );
    const published = await edition(sha('a'), 'test-sitemap-published');
    const sealed = await edition(sha('c'), 'test-sitemap-sealed');
    const building = await edition(sha('f'), 'test-sitemap-building', 'building');
    await profile(published, CODE.publishedPerson, 'PF', 'excluded');
    await profile(published, CODE.soleTraderBody, 'SRL', 'eligible');
    await profile(sealed, CODE.soleTraderBody, 'PFA', 'excluded');
    await profile(published, MARKED.withProfile, 'SRL', 'eligible');
    await profile(sealed, MARKED.sealedProfile, 'SRL', 'eligible');
    // An edition still being built says nothing: this code is read as having no profile.
    await profile(building, MARKED.buildingProfile, 'SRL', 'eligible');

    await q(`update companies_analytics.privacy_state set epoch = epoch + 1 where singleton`);
    const event = await q(
      `insert into companies_v2.onrc_publications
         (event_kind, edition_id, previous_active_edition_id, new_active_edition_id,
          publication_epoch, privacy_epoch, load_run_id, actor, reason, receipt, transaction_id)
       values ('publish', $1::bigint, null, $1::bigint, 1,
               (select epoch from companies_analytics.privacy_state where singleton), 990101,
               'fixture', 'sitemap lists', '{}'::jsonb, pg_current_xact_id())
       returning event_id::text as id`,
      [published]
    );
    await q(
      `update companies_v2.onrc_publication
          set active_edition_id = $1::bigint, previous_edition_id = null, epoch = 1,
              last_event_id = $2::bigint
        where singleton`,
      [published, event[0]?.['id']]
    );
    // ── the companies ──
    const companyProfile = (cui: string, name: string | null, eligible = true) =>
      q(
        `insert into companies_v2.onrc_edition_profiles
           (edition_id, cui, identity_observations, identifier_count, unresolved_identifier_count,
            unidentified_observations, name, name_basis, legal_form, legal_form_basis,
            recorded_date, recorded_date_basis, county_code, county_basis, uat_siruta_code,
            uat_basis, status_code, status_basis, caen_coverage, status_coverage,
            legal_person_eligibility, eligibility_reason, eligibility_policy_version,
            privacy_class)
         values ($1::bigint, $2, 1, 1, 0, 0, $3, $4, $5, 'single_observation', null, 'missing',
                 null, 'missing', null, 'missing', null, 'missing', 'complete', 'complete', $6, $7,
                 'public-legal-person-v1', 'public')`,
        [
          published,
          cui,
          name,
          name === null ? 'missing' : 'single_observation',
          eligible ? 'SRL' : 'PFA',
          eligible ? 'eligible' : 'excluded',
          eligible ? null : 'natural_person_form',
        ]
      );
    const year = (
      cui: string,
      turnover: string | null,
      employees: string | null,
      profile = ADMITTED
    ) =>
      q(
        `insert into companies_v2.financials
           (cui, year, source_system, statement_profile_hash, metric_rule_version,
            source_snapshot_id, raw_row_sha256, turnover, employees, privacy_class, source_url)
         values ($1, 2023, 'anaf', $2, 'fixture-rules', 'fixture-snapshot', $3, $4, $5, 'public',
                 'https://example.invalid/anaf/fixture')`,
        [cui, profile, sha('9'), turnover, employees]
      );
    let flow = 0;
    const receipt = (cui: string, type: string, amount: string) =>
      q(
        `insert into flows.money_flows (flow_type, source_id, source_ref, payee_cui, amount_ron)
         values ($1, 'fixture', $2, $3, $4::numeric)`,
        [type, `ref-${String((flow += 1))}`, cui, amount]
      );
    for (const [cui, name] of [
      [COMPANY.typed, 'TESTARE ALFA SRL'],
      [COMPANY.employeesOnly, 'TESTARE BETA SRL'],
      [COMPANY.held, 'TESTARE GAMA SRL'],
      [COMPANY.money, 'TESTARE DELTA SRL'],
      [COMPANY.moneyZero, 'TESTARE EPSILON SRL'],
      [COMPANY.commitment, 'TESTARE ZETA SRL'],
      [COMPANY.unallocated, 'TESTARE KAPPA SRL'],
      [COMPANY.oldPurchase, 'TESTARE LAMBDA SRL'],
      [COMPANY.hiddenSupplier, 'TESTARE MIU SRL'],
      [COMPANY.unclearedSupplier, 'TESTARE NIU SRL'],
      [COMPANY.noOrg, 'TESTARE ETA SRL'],
      [COMPANY.marked, 'TESTARE ION AF'],
      [COMPANY.coreName, null],
      [COMPANY.nameless, null],
      [COMPANY.sealedSoleTrader, 'TESTARE IOTA SRL'],
      [COMPANY.invisibleCode, null],
    ] as const) {
      await companyProfile(cui, name);
    }
    await companyProfile(COMPANY.excluded, 'TESTARE ION PFA', false);
    for (const cui of Object.values(COMPANY)) {
      if (cui === COMPANY.noOrg) continue;
      const coreName =
        cui === COMPANY.coreName
          ? 'TESTARE THETA SRL'
          : cui === COMPANY.nameless
            ? ' '
            : cui === COMPANY.invisibleCode
              ? `\u200b${cui}`
              : 'FIXTURE CO';
      await organization(cui, 'company', 'public', coreName);
    }
    for (const cui of [
      COMPANY.typed,
      COMPANY.excluded,
      COMPANY.noOrg,
      COMPANY.marked,
      COMPANY.coreName,
      COMPANY.nameless,
      COMPANY.sealedSoleTrader,
      COMPANY.invisibleCode,
    ]) {
      await year(cui, '1000', null);
    }
    // A sole-trader profile in the sealed edition: the natural-person forms (G2) give the code.
    await profile(sealed, COMPANY.sealedSoleTrader, 'PFA', 'excluded');
    // Direct-acquisition money beside a reported year: D6 never takes the year away.
    await seedPurchases(q);
    await receipt(COMPANY.oldPurchase, 'direct_acquisition', '20');
    await year(COMPANY.employeesOnly, null, '5');
    await year(COMPANY.held, '1000', '5', NOT_ADMITTED);
    await receipt(COMPANY.moneyZero, 'procurement_contract', '50');
    await receipt(COMPANY.moneyZero, 'procurement_contract', '-50');
    await receipt(COMPANY.commitment, 'pnrr_commitment', '100');
    await receipt(COMPANY.unallocated, 'pnrr_subcontract', '100');
    // The active analytics release, whose admission policy qualifies the typed years.
    const release = await q(
      `insert into companies_analytics.releases
         (attempt_key, schema_version, population_policy_version, prepare_run_id,
          admission_policy, admission_policy_sha256)
       values (gen_random_uuid(), 'fixture', 'fixture', 1, $1::jsonb, $2)
       returning release_id::text as id`,
      [POLICY, sha('7')]
    );
    await q(
      `insert into companies_analytics.publications (release_id, load_run_id, reason)
       values ($1::bigint, 1, 'fixture')`,
      [release[0]?.['id']]
    );

    await q(
      `insert into justice.courts (institution_code, ordinal, court_level)
       values ($1, 1, 'tribunal')`,
      [COURT]
    );
    await q('commit');
  } catch (error) {
    await q('rollback').catch(() => undefined);
    throw error;
  } finally {
    client.release();
  }
  // The throwaway chain leaves its materialized views unpopulated.
  const views = await pool.query<{ name: string }>(
    `select format('%I.%I', schemaname, matviewname) as name from pg_matviews where not ispopulated`
  );
  for (const view of views.rows) await pool.query(`refresh materialized view ${view.name}`);
};

const spec = (type: string): SitemapTypeSpec => {
  const found = sitemapType(type);
  if (found === null) throw new Error(type);
  return found;
};

const always = () => true;

d('sitemap lists on the real schema', () => {
  beforeAll(async () => {
    pool = new Pool({ connectionString: URL, max: 4 });
    db = new Kysely<ProdDatabase>({ dialect: new PostgresDialect({ pool }) });
    await seed();
  }, 180_000);

  afterAll(async () => {
    await db.destroy();
  });

  it('lets a public-body type stand in the list for a missing row, and a row always decides', async () => {
    const guards = makeSitemapGuards(db, makeNaturalPersonFormRepo(db), identityOf(db));
    const entities = await guards.directoryAllowed(spec('entities'), ALL, always);
    expect([...entities._unsafeUnwrap()].sort()).toEqual(
      [
        ...[CODE.publicBody, CODE.bodyWithoutRow, CODE.soleTraderBody, CODE.publishedPerson],
        CODE.listedPerson,
      ].sort()
    );
    const enterprises = await guards.directoryAllowed(spec('public-enterprises'), ALL, always);
    expect([...enterprises._unsafeUnwrap()].sort()).toEqual(
      [CODE.publicBody, CODE.soleTraderBody, CODE.publishedPerson, CODE.listedPerson].sort()
    );
  });

  it('asks the name mask function: a form in the published or in a sealed edition, across batches', async () => {
    // The function's reads are counted, so a guard that asked once for every code would fail.
    let sent = 0;
    const counted = new Kysely<ProdDatabase>({
      dialect: new PostgresDialect({ pool }),
      log: () => {
        sent += 1;
      },
    });
    const guards = makeSitemapGuards(db, makeNaturalPersonFormRepo(counted), identityOf(db), {
      batch: 1_000,
    });
    await guards.personCodes([inventedCode(9_939_999)], always);
    const perBatch = sent;
    expect(perBatch).toBeGreaterThan(0);
    // The two persons on either side of the first batch boundary.
    const filler = Array.from({ length: 1_998 }, (_, i) => inventedCode(9_940_000 + i));
    const codes = [
      ...filler.slice(0, 999),
      CODE.soleTraderBody,
      CODE.publishedPerson,
      CODE.listedPerson,
      ...filler.slice(999),
    ];
    const batchesOf = async (some: readonly string[]) => {
      const from = sent;
      const persons = await guards.personCodes(some, always);
      expect([...persons._unsafeUnwrap()].sort()).toEqual(
        [CODE.soleTraderBody, CODE.publishedPerson, CODE.listedPerson].sort()
      );
      return (sent - from) / perBatch;
    };
    // Batches of exactly 1,000 codes: 2,000 codes in two, one more in a third.
    expect(await batchesOf(codes.slice(0, 2_000))).toBe(2);
    expect(await batchesOf(codes)).toBe(3);
  });

  it('gives the buyers outside the list with no profile whose name carries a legal-form marker', async () => {
    const guards = makeSitemapGuards(db, makeNaturalPersonFormRepo(db), identityOf(db));
    // A profile in a sealed edition exempts a code as one in the published edition does.
    const marked = await guards.nameMarked(Object.values(MARKED), always);
    expect([...marked._unsafeUnwrap()].sort()).toEqual(
      [MARKED.noProfile, MARKED.displayOnly, MARKED.blankName, MARKED.buildingProfile].sort()
    );
  });

  it('gives the buyers the organization label does not name: a placeholder, a blank name, no row', async () => {
    const guards = makeSitemapGuards(db, makeNaturalPersonFormRepo(db), identityOf(db));
    const unnamed = await guards.unnamed(
      [
        NAMELESS.placeholder,
        NAMELESS.named,
        MARKED.blankName,
        CODE.bodyWithoutRow,
        CODE.publicBody,
      ],
      always
    );
    // A body in the public-entities list with no row is named by nothing the label reads: left out.
    expect([...unnamed._unsafeUnwrap()].sort()).toEqual(
      [NAMELESS.placeholder, MARKED.blankName, CODE.bodyWithoutRow].sort()
    );
  });

  it('builds and publishes only the public bodies that pass every guard, in order', async () => {
    const time = manualTime();
    const store = makeSitemapStore({
      sources: [fakeSitemapSource('entities', [...ALL, '99210050012', '09921004'])],
      guards: makeSitemapGuards(db, makeNaturalPersonFormRepo(db), identityOf(db)),
      logger: { info: () => undefined, warn: () => undefined },
      now: time.now,
      timers: time.timers,
      options: { startStaggerMaxMs: 0 },
    });
    store.start();
    await time.advance(0);
    await store.settled();
    const read = store.read('entities');
    expect(read?.kind).toBe('ready');
    expect(read?.kind === 'ready' ? read.snapshot.keys : null).toEqual([
      CODE.publicBody,
      CODE.bodyWithoutRow,
    ]);
    store.close();
  });

  it('lists a public body whose only budget row is a transfer: the reported summary counts it', async () => {
    const body = inventedCode(992_130);
    const client = await pool.connect();
    try {
      await client.query('begin');
      await client.query('set local session_replication_role = replica');
      await client.query(
        `insert into core.public_entities (cui, name) values ($1, 'FIXTURE BODY')`,
        [body]
      );
      // An expense under economic code 51.01: a transfer, which the older summary leaves out.
      await client.query(
        `insert into budget.execution_line_items
           (report_id, line_key, line_order, reporting_year, reporting_month, entity_cui, report_type,
            main_creditor_cui, budget_sector_id, account_category, functional_code, economic_code,
            ytd_amount, monthly_amount, quarterly_amount, is_monthly, is_quarterly, is_yearly, quarter,
            previous_available_month, interval_start_month, months_covered, is_interval,
            is_latest_ytd, is_year_end)
         values ('sitemap-transfer', 'fixture', 1, 2024, 12, $1, 'Executie bugetara detaliata', $1,
                 1, 'ch', '51.01.03', '51.01.01', 25, 0, null, true, false, true, null,
                 11, 12, 1, false, true, true)`,
        [body]
      );
      await client.query('commit');
      await client.query('refresh materialized view budget.mv_execution_reported_annual');
      await client.query('refresh materialized view budget.mv_execution_summary_annual');
    } catch (error) {
      await client.query('rollback');
      throw error;
    } finally {
      client.release();
    }
    const budgetRepo = {
      asOf: async () => ok({ latestLoadedYear: 2025, latestCompleteYear: 2024, refreshedAt: null }),
    };
    const [entities] = makeBudgetSitemapSources(db, budgetRepo);
    const keys = await entities?.listKeys(new AbortController().signal);
    expect(keys?._unsafeUnwrap()).toContain(body);
    const older = await pool.query<{ n: string }>(
      `select count(*)::text as n from budget.mv_execution_summary_annual where entity_cui = $1`,
      [body]
    );
    // The older summary has no row for it: only the reported one lists it.
    expect(older.rows[0]?.n).toBe('0');
  });

  describe('the companies', () => {
    /** What the source lists; the kernel's G2 then drops the sealed sole trader. */
    const LISTED = [
      COMPANY.typed,
      COMPANY.employeesOnly,
      COMPANY.money,
      COMPANY.coreName,
      COMPANY.sealedSoleTrader,
    ].sort();
    const GUARDED = LISTED.filter((cui) => cui !== COMPANY.sealedSoleTrader);

    /** An in-memory share, as the queue's Redis would hold it. */
    const memoryShare = () => {
      const blobs = new Map<string, Buffer>();
      const lives: number[] = [];
      return {
        blobs,
        lives,
        share: {
          read: async (key: string) => ok(blobs.get(key) ?? null),
          write: async (key: string, blob: Buffer, ttlSeconds: number) => {
            blobs.set(key, blob);
            lives.push(ttlSeconds);
            return ok(undefined);
          },
          close: () => undefined,
        },
      };
    };
    const listOf = async (share: SitemapShare | null) => {
      const [source] = makeCompaniesSitemapSources({
        db,
        share,
        supplierDisclosure: D6_OFF,
        directPurchases: purchases(),
        ifrsReadable: IFRS_READABLE,
      });
      if (source === undefined) throw new Error('no source');
      return source.listKeys(new AbortController().signal);
    };

    it('lists the open legal persons with substance, by the name their page shows', async () => {
      const answer = (await listOf(null))._unsafeUnwrap() as {
        keys: readonly string[];
        facts: Record<string, unknown>;
      };
      expect([...answer.keys].sort()).toEqual(LISTED);
      // Nine have substance and open; the marked name, the two pages named by the code alone
      // (a blank directory name, and the code behind an invisible character) and the supplier whose
      // code the names view does not clear are left out. A supplier that is not disclosed, and a
      // purchase of the flow table, are no substance at all.
      expect(answer.facts).toEqual({
        withSubstance: 9,
        droppedShownNameMarker: 1,
        droppedNameless: 2,
        droppedWithheldMoney: 1,
        listPath: 'built',
        shareRead: 'share-off',
        share: 'share-off',
      });
    });

    /** A client of the same pool that records every statement it sends. */
    const recording = (onStatement: (statement: string) => void = () => undefined) => {
      const statements: string[] = [];
      const recorded = new Kysely<ProdDatabase>({
        dialect: new PostgresDialect({ pool }),
        log: (event) => {
          const statement = event.query.sql.trim().replace(/\s+/gu, ' ');
          statements.push(statement);
          onStatement(statement);
        },
      });
      return { recorded, statements };
    };
    const fromBegin = (statements: readonly string[]) =>
      statements.slice(
        statements.findIndex((statement) => /^(begin|start transaction)/iu.test(statement))
      );

    it('reads in one read-only transaction, planned whole, under the lock, through a cursor', async () => {
      const { recorded, statements } = recording();
      const [source] = makeCompaniesSitemapSources({
        db: recorded,
        share: null,
        supplierDisclosure: D6_OFF,
        directPurchases: purchases(),
        ifrsReadable: IFRS_READABLE,
      });
      expect((await source?.listKeys(new AbortController().signal))?.isOk()).toBe(true);
      const sent = fromBegin(statements);
      const expected = [
        /^(begin|start transaction)/iu,
        /^set transaction read only$/u,
        /^set local statement_timeout = '600s'$/u,
        /^set local cursor_tuple_fraction = 1$/u,
        /^select pg_try_advisory_xact_lock\(hashtext\('transparenta\.sitemap\.companies'\)\) as locked$/u,
        /^declare sitemap_companies no scroll cursor for with typed as/u,
        /^fetch forward 20000 from sitemap_companies$/u,
      ];
      expected.forEach((pattern, index) => {
        expect(sent[index], String(pattern)).toMatch(pattern);
      });
      expect(sent.at(-1)).toMatch(/^commit/iu);
    });

    it('declares no cursor when abandoned while reading the share under the lock', async () => {
      const abort = new AbortController();
      let reads = 0;
      const abandoning: SitemapShare = {
        read: async () => {
          reads += 1;
          if (reads === 2) abort.abort();
          return ok(null);
        },
        write: async () => ok(undefined),
        close: () => undefined,
      };
      const { recorded, statements } = recording();
      const [source] = makeCompaniesSitemapSources({
        db: recorded,
        share: abandoning,
        supplierDisclosure: D6_OFF,
        directPurchases: purchases(),
        ifrsReadable: IFRS_READABLE,
      });
      expect((await source?.listKeys(abort.signal))?._unsafeUnwrapErr().message).toContain(
        'abandoned'
      );
      expect(reads).toBe(2);
      expect(statements.some((statement) => statement.startsWith('declare '))).toBe(false);
    });

    it('shares nothing when abandoned on the last, empty fetch', async () => {
      const abort = new AbortController();
      let fetches = 0;
      let writes = 0;
      const { recorded } = recording((statement) => {
        if (statement.startsWith('fetch ')) {
          fetches += 1;
          if (fetches === 2) abort.abort();
        }
      });
      const counting: SitemapShare = {
        read: async () => ok(null),
        write: async () => {
          writes += 1;
          return ok(undefined);
        },
        close: () => undefined,
      };
      const [source] = makeCompaniesSitemapSources({
        db: recorded,
        share: counting,
        supplierDisclosure: D6_OFF,
        directPurchases: purchases(),
        ifrsReadable: IFRS_READABLE,
      });
      expect((await source?.listKeys(abort.signal))?._unsafeUnwrapErr().message).toContain(
        'abandoned'
      );
      expect([fetches, writes]).toEqual([2, 0]);
    });

    it('fails as abandoned when abandoned while the scope is checked last, after the share', async () => {
      const abort = new AbortController();
      let captures = 0;
      let writes = 0;
      // The scope is captured at the start, and again last inside the transaction, after the share
      // is written: the attempt still fails, and returns no list.
      const { recorded } = recording((statement) => {
        if (statement.startsWith('select c.publication_state')) {
          captures += 1;
          if (captures === 2) abort.abort();
        }
      });
      const counting: SitemapShare = {
        read: async () => ok(null),
        write: async () => {
          writes += 1;
          return ok(undefined);
        },
        close: () => undefined,
      };
      const [source] = makeCompaniesSitemapSources({
        db: recorded,
        share: counting,
        supplierDisclosure: D6_OFF,
        directPurchases: purchases(),
        ifrsReadable: IFRS_READABLE,
      });
      expect((await source?.listKeys(abort.signal))?._unsafeUnwrapErr().message).toContain(
        'abandoned'
      );
      expect([captures, writes]).toEqual([2, 1]);
    });

    it('checks no scope when abandoned while its share is written', async () => {
      const abort = new AbortController();
      let captures = 0;
      let d6Reads = 0;
      const { recorded } = recording((statement) => {
        if (statement.startsWith('select c.publication_state')) captures += 1;
      });
      const abandoning: SitemapShare = {
        read: async () => ok(null),
        write: async () => {
          abort.abort();
          return ok(undefined);
        },
        close: () => undefined,
      };
      const [source] = makeCompaniesSitemapSources({
        db: recorded,
        share: abandoning,
        supplierDisclosure: {
          enforced: true,
          publicSupplierCodes: async () => {
            d6Reads += 1;
            return ok(new FiscalCodeSet([COMPANY.money], 'p'));
          },
          privacyAsOf: async () => ok(null),
        },
        directPurchases: purchases(),
        ifrsReadable: IFRS_READABLE,
      });
      expect((await source?.listKeys(abort.signal))?._unsafeUnwrapErr().message).toContain(
        'abandoned'
      );
      // The capture and the D6 read at the start only: the cursor and the lock go at once.
      expect([captures, d6Reads]).toEqual([1, 1]);
    });

    it('leaves the IFRS-file leg out while the page cannot read it, and fails on a failed probe', async () => {
      // The view gone, as a missing migration or a revoked grant leaves it: the page's probe
      // answers no series, and the list still holds every company its other legs hold up.
      const { recorded, statements } = recording();
      await pool.query(
        'alter view companies_v2.ifrs_form_financials rename to ifrs_form_financials_hidden'
      );
      try {
        const unreadable = makeCompaniesSitemapSources({
          db: recorded,
          share: null,
          supplierDisclosure: D6_OFF,
          directPurchases: purchases(),
          ifrsReadable: async () => ok(false),
        })[0];
        const listed = (
          await unreadable?.listKeys(new AbortController().signal)
        )?._unsafeUnwrap() as {
          keys: readonly string[];
        };
        expect([...listed.keys].sort()).toEqual(LISTED);
      } finally {
        await pool.query(
          'alter view companies_v2.ifrs_form_financials_hidden rename to ifrs_form_financials'
        );
      }
      const declared = statements.find((statement) => statement.startsWith('declare '));
      expect(declared).not.toContain('ifrs_form_financials');
      const failing = makeCompaniesSitemapSources({
        db,
        share: null,
        supplierDisclosure: D6_OFF,
        directPurchases: purchases(),
        ifrsReadable: async () => err(serviceUnavailable('the IFRS views could not be probed')),
      })[0];
      expect(
        (await failing?.listKeys(new AbortController().signal))?._unsafeUnwrapErr().message
      ).toBe('the IFRS views could not be probed');
    });

    it('starts no transaction when abandoned while the IFRS views are probed', async () => {
      const { recorded, statements } = recording();
      const abort = new AbortController();
      const [source] = makeCompaniesSitemapSources({
        db: recorded,
        share: null,
        supplierDisclosure: D6_OFF,
        directPurchases: purchases(),
        ifrsReadable: async () => {
          abort.abort();
          return ok(true);
        },
      });
      expect((await source?.listKeys(abort.signal))?._unsafeUnwrapErr().message).toContain(
        'abandoned'
      );
      expect(statements.some((statement) => /^(begin|start transaction)/iu.test(statement))).toBe(
        false
      );
    });

    it('stops between fetches once its build is abandoned, and rolls back', async () => {
      const abort = new AbortController();
      const { recorded, statements } = recording((statement) => {
        if (statement.startsWith('fetch ')) abort.abort();
      });
      const [source] = makeCompaniesSitemapSources({
        db: recorded,
        share: null,
        supplierDisclosure: D6_OFF,
        directPurchases: purchases(),
        ifrsReadable: IFRS_READABLE,
      });
      const answer = await source?.listKeys(abort.signal);
      expect(answer?._unsafeUnwrapErr().message).toContain('abandoned');
      const sent = fromBegin(statements);
      expect(sent.filter((statement) => statement.startsWith('fetch ')).length).toBe(1);
      expect(sent.at(-1)).toMatch(/^rollback/iu);
    });

    it('reads the share again once it holds the lock, and then builds nothing', async () => {
      let reads = 0;
      let writes = 0;
      const lateShare: SitemapShare = {
        // The other pod's list lands while this one waits for the lock.
        read: async (key) => {
          reads += 1;
          return ok(reads === 1 ? null : await encodeSharedList(key, LISTED));
        },
        write: async () => {
          writes += 1;
          return ok(undefined);
        },
        close: () => undefined,
      };
      const { recorded, statements } = recording();
      const [source] = makeCompaniesSitemapSources({
        db: recorded,
        share: lateShare,
        supplierDisclosure: D6_OFF,
        directPurchases: purchases(),
        ifrsReadable: IFRS_READABLE,
      });
      const answer = (await source?.listKeys(new AbortController().signal))?._unsafeUnwrap() as {
        keys: readonly string[];
        facts: Record<string, unknown>;
      };
      expect(answer.keys).toEqual(LISTED);
      expect(answer.facts).toEqual({ listPath: 'shared', share: 'share-read' });
      expect([reads, writes]).toEqual([2, 0]);
      expect(statements.some((statement) => statement.includes('pg_try_advisory_xact_lock'))).toBe(
        true
      );
      expect(statements.some((statement) => statement.startsWith('declare '))).toBe(false);
    });

    it('agrees with the page own reads, code by code: a reported year and a valued receipt', async () => {
      const repo = makeCompaniesRepo(db, makeNaturalPersonFormRepo(db));
      const flows = pageFlows();
      const answer = (await listOf(null))._unsafeUnwrap() as { keys: readonly string[] };
      for (const cui of [
        COMPANY.typed,
        COMPANY.employeesOnly,
        COMPANY.held,
        COMPANY.money,
        COMPANY.moneyZero,
        COMPANY.commitment,
        COMPANY.unallocated,
        COMPANY.oldPurchase,
        COMPANY.hiddenSupplier,
        COMPANY.unclearedSupplier,
      ]) {
        const years = (await repo.getFinancials(cui))._unsafeUnwrap();
        const yearShows = years.some((y) =>
          (['turnover', 'employees', 'net_result'] as const).some(
            (m) => reportedValue(y, m) !== null
          )
        );
        const summary = (await flows.getFlowSummary(cui, 'in', false))._unsafeUnwrap();
        const receipts = [
          'direct_acquisition',
          'procurement_contract',
          'pnrr_payment',
          'budget_execution',
        ];
        const moneyShows = summary.byFlowType.some(
          (b) =>
            receipts.includes(b.flowType) &&
            b.totalAmountRon !== null &&
            !(Number(b.totalAmountRon) === 0 && b.count > 0)
        );
        expect(answer.keys.includes(cui), cui).toBe(yearShows || moneyShows);
      }
    });

    it('shares its list: the next build reads it, and a list of another scope is refused', async () => {
      const memory = memoryShare();
      const first = (await listOf(memory.share))._unsafeUnwrap() as {
        facts: Record<string, unknown>;
      };
      expect(first.facts).toMatchObject({
        listPath: 'built',
        shareRead: 'share-missing',
        share: 'share-written',
      });
      expect(memory.blobs.size).toBe(1);
      // Two hours: shorter than the refresh age, so a refresh never takes an old list as new.
      expect(memory.lives).toEqual([7_200]);
      const second = (await listOf(memory.share))._unsafeUnwrap() as {
        keys: readonly string[];
        facts: Record<string, unknown>;
      };
      expect([...second.keys].sort()).toEqual(LISTED);
      expect(second.facts).toEqual({ listPath: 'shared', share: 'share-read' });
      // A blob under this key that another scope wrote is refused, and the list is built again.
      const [key] = [...memory.blobs.keys()];
      memory.blobs.set(
        String(key),
        await encodeSharedList('sitemap:companies:onrc:published:0:0:0', ['9921004'])
      );
      const third = (await listOf(memory.share))._unsafeUnwrap() as {
        facts: Record<string, unknown>;
      };
      expect(third.facts).toMatchObject({
        listPath: 'built',
        shareRead: 'share-other-scope',
        share: 'share-written',
      });
      // A damaged blob is refused too, and built again: never an empty list.
      memory.blobs.set(String(key), Buffer.from('not a list'));
      const fourth = (await listOf(memory.share))._unsafeUnwrap() as {
        keys: readonly string[];
        facts: Record<string, unknown>;
      };
      expect([...fourth.keys].sort()).toEqual(LISTED);
      expect(fourth.facts).toMatchObject({ listPath: 'built', shareRead: 'share-corrupt' });
    });

    it('builds when the share cannot be read, and says so; a failed write is no failure', async () => {
      const unreachable = {
        read: async () => err(serviceUnavailable('down')),
        write: async () => err(serviceUnavailable('down')),
        close: () => undefined,
      };
      const answer = (await listOf(unreachable))._unsafeUnwrap() as {
        keys: readonly string[];
        facts: Record<string, unknown>;
      };
      expect([...answer.keys].sort()).toEqual(LISTED);
      expect(answer.facts).toMatchObject({
        listPath: 'built',
        shareRead: 'share-unreachable',
        share: 'share-write-failed',
      });
    });

    it('starts no transaction once its build is abandoned, before or during the share read', async () => {
      const { recorded, statements } = recording();
      const before = new AbortController();
      before.abort();
      const [source] = makeCompaniesSitemapSources({
        db: recorded,
        share: null,
        supplierDisclosure: D6_OFF,
        directPurchases: purchases(),
        ifrsReadable: IFRS_READABLE,
      });
      expect((await source?.listKeys(before.signal))?._unsafeUnwrapErr().message).toContain(
        'abandoned'
      );
      // Abandoned while the share is being read: the build stops before its transaction.
      const during = new AbortController();
      const abandoning: SitemapShare = {
        read: async () => {
          during.abort();
          return ok(null);
        },
        write: async () => ok(undefined),
        close: () => undefined,
      };
      const [late] = makeCompaniesSitemapSources({
        db: recorded,
        share: abandoning,
        supplierDisclosure: D6_OFF,
        directPurchases: purchases(),
        ifrsReadable: IFRS_READABLE,
      });
      expect((await late?.listKeys(during.signal))?._unsafeUnwrapErr().message).toContain(
        'abandoned'
      );
      expect(statements.some((statement) => /^(begin|start transaction)/iu.test(statement))).toBe(
        false
      );
    });

    it('builds only one at a time: while another holds the lock, it fails and reads nothing', async () => {
      const holder = await pool.connect();
      try {
        await holder.query(`select pg_advisory_lock(hashtext('transparenta.sitemap.companies'))`);
        const busy = await listOf(null);
        expect(busy._unsafeUnwrapErr().message).toContain('another pod is building');
      } finally {
        await holder.query(`select pg_advisory_unlock(hashtext('transparenta.sitemap.companies'))`);
        holder.release();
      }
    });

    /**
     * A D6 port, enforced: each answer is its own publication (`<publication>-<n>`), the last one
     * repeating. `onRead` marks each read among the statements.
     */
    const d6 = (
      answers: readonly (readonly string[] | 'error')[],
      onRead: () => void = () => undefined,
      publication = 'p'
    ) => {
      const asked: unknown[] = [];
      let call = 0;
      const port: SupplierDisclosurePort = {
        enforced: true,
        publicSupplierCodes: async (options) => {
          asked.push(options);
          onRead();
          const index = Math.min(call, answers.length - 1);
          call += 1;
          const answer = answers[index];
          return answer === 'error' || answer === undefined
            ? err(serviceUnavailable('the public suppliers could not be read'))
            : ok(new FiscalCodeSet(answer, `${publication}-${String(index)}`));
        },
        privacyAsOf: async () => ok(null),
      };
      return { asked, port };
    };
    const sourceUnder = (port: SupplierDisclosurePort, over: Kysely<ProdDatabase> = db) =>
      makeCompaniesSitemapSources({
        db: over,
        share: null,
        supplierDisclosure: port,
        directPurchases: purchases(),
        ifrsReadable: IFRS_READABLE,
      })[0];
    const listUnder = async (port: SupplierDisclosurePort) =>
      sourceUnder(port)?.listKeys(new AbortController().signal);

    it('withholds a supplier on direct-acquisition money alone, as its page does under D6', async () => {
      const answer = (await listUnder(d6([[]]).port))?._unsafeUnwrap() as {
        keys: readonly string[];
        facts: Record<string, unknown>;
      };
      expect([...answer.keys].sort()).toEqual(LISTED.filter((cui) => cui !== COMPANY.money));
      expect(answer.facts).toMatchObject({ droppedWithheldMoney: 2 });
      // The page agrees: under the same D6 its money shows nothing, and its year still shows.
      const flows = withSupplierDisclosure(pageFlows(), d6([[]]).port);
      const valued = async (cui: string) =>
        (await flows.getFlowSummary(cui, 'in', false))
          ._unsafeUnwrap()
          .byFlowType.some((b) => b.totalAmountRon !== null && Number(b.totalAmountRon) !== 0);
      expect(await valued(COMPANY.money)).toBe(false);
      expect(await valued(COMPANY.typed)).toBe(false);
      expect(answer.keys).toContain(COMPANY.typed);
    });

    it('lists a public supplier, reading D6 before the cursor and again after the last fetch', async () => {
      const { recorded, statements } = recording();
      const kept = d6([[COMPANY.money]], () => statements.push('d6'));
      const listed = (
        await sourceUnder(kept.port, recorded)?.listKeys(new AbortController().signal)
      )?._unsafeUnwrap() as { keys: readonly string[] };
      expect([...listed.keys].sort()).toEqual(LISTED);
      // Each read at least as new as anything read before it.
      expect(kept.asked).toEqual([{ fresh: true }, { fresh: true }]);
      const declared = statements.findIndex((statement) => statement.startsWith('declare '));
      const lastFetch = statements.reduce(
        (last, statement, index) => (statement.startsWith('fetch ') ? index : last),
        -1
      );
      expect(declared).toBeGreaterThan(-1);
      expect(statements.indexOf('d6')).toBeLessThan(declared);
      expect(statements.lastIndexOf('d6')).toBeGreaterThan(lastFetch);
    });

    it('fails the attempt when D6 publishes during the read, or cannot be read', async () => {
      // Public at the start, withheld by a new publication at the end: never listed as public.
      const moved = await listUnder(d6([[COMPANY.money], []]).port);
      expect(moved?._unsafeUnwrapErr().message).toContain(
        'changed while the sitemap list was read'
      );
      // A read that fails is that failure, never a scope change: G3 tells the two apart.
      for (const answers of [['error'], [[COMPANY.money], 'error']] as const) {
        const failed = await listUnder(d6(answers).port);
        expect(failed?._unsafeUnwrapErr().message).toBe('the public suppliers could not be read');
      }
    });

    it('never reads the list of another D6 publication: the share is keyed by it', async () => {
      const memory = memoryShare();
      const listWith = async (publication: string) =>
        (
          await makeCompaniesSitemapSources({
            db,
            share: memory.share,
            supplierDisclosure: d6([[COMPANY.money]], undefined, publication).port,
            directPurchases: purchases(),
            ifrsReadable: IFRS_READABLE,
          })[0]?.listKeys(new AbortController().signal)
        )?._unsafeUnwrap() as { facts: Record<string, unknown> };
      expect((await listWith('a')).facts).toMatchObject({ share: 'share-written' });
      expect((await listWith('a')).facts).toMatchObject({ listPath: 'shared' });
      expect((await listWith('b')).facts).toMatchObject({
        listPath: 'built',
        shareRead: 'share-missing',
      });
    });

    it('refuses a shared list once D6 publishes while it was read', async () => {
      const memory = memoryShare();
      const listWith = async (answers: readonly (readonly string[])[]) =>
        makeCompaniesSitemapSources({
          db,
          share: memory.share,
          supplierDisclosure: d6(answers).port,
          directPurchases: purchases(),
          ifrsReadable: IFRS_READABLE,
        })[0]?.listKeys(new AbortController().signal);
      // Shared under the publication that makes the supplier public.
      const built = (await listWith([[COMPANY.money]]))?._unsafeUnwrap() as {
        keys: readonly string[];
      };
      expect(built.keys).toContain(COMPANY.money);
      // Found under that publication, then a new one withholds the supplier: never served.
      const read = await listWith([[COMPANY.money], []]);
      expect(read?._unsafeUnwrapErr().message).toContain('changed while the sitemap list was read');
      expect(memory.blobs.size).toBe(1);
    });

    /** Moves the publication epoch, as a publication event would, bypassing its guard trigger. */
    const moveEpoch = async (by: number) => {
      const client = await pool.connect();
      try {
        await client.query('begin');
        await client.query('set local session_replication_role = replica');
        await client.query(
          `update companies_v2.onrc_publication set epoch = epoch + ${String(by)} where singleton`
        );
        await client.query('commit');
      } finally {
        client.release();
      }
    };

    it('refuses a shared list once the registry has moved while it was read', async () => {
      const moving: SitemapShare = {
        read: async (key) => {
          await moveEpoch(1);
          return ok(await encodeSharedList(key, LISTED));
        },
        write: async () => ok(undefined),
        close: () => undefined,
      };
      try {
        const answer = await makeCompaniesSitemapSources({
          db,
          share: moving,
          supplierDisclosure: D6_OFF,
          directPurchases: purchases(),
          ifrsReadable: IFRS_READABLE,
        })[0]?.listKeys(new AbortController().signal);
        expect(answer?._unsafeUnwrapErr().message).toContain(
          'changed while the sitemap list was read'
        );
      } finally {
        await moveEpoch(-1);
      }
    });

    it('fails a shared list with the reason the registry cannot be read, not as a change', async () => {
      // The access epoch's table gone while the share is read: the registry reads as unavailable.
      const hiding: SitemapShare = {
        read: async (key) => {
          await pool.query(
            'alter table companies_analytics.privacy_state rename to privacy_state_hidden'
          );
          return ok(await encodeSharedList(key, LISTED));
        },
        write: async () => ok(undefined),
        close: () => undefined,
      };
      try {
        const answer = await makeCompaniesSitemapSources({
          db,
          share: hiding,
          supplierDisclosure: D6_OFF,
          directPurchases: purchases(),
          ifrsReadable: IFRS_READABLE,
        })[0]?.listKeys(new AbortController().signal);
        expect(answer?._unsafeUnwrapErr().message).toBe(REGISTRY_UNAVAILABLE_REASON);
      } finally {
        await pool.query(
          'alter table if exists companies_analytics.privacy_state_hidden rename to privacy_state'
        );
      }
    });

    it('never reads the list of an earlier scope: a new scope finds no share and builds', async () => {
      const memory = memoryShare();
      const listWith = async () =>
        (
          await makeCompaniesSitemapSources({
            db,
            share: memory.share,
            supplierDisclosure: D6_OFF,
            directPurchases: purchases(),
            ifrsReadable: IFRS_READABLE,
          })[0]?.listKeys(new AbortController().signal)
        )?._unsafeUnwrap() as { facts: Record<string, unknown> };
      expect((await listWith()).facts).toMatchObject({ listPath: 'built', share: 'share-written' });
      await moveEpoch(1);
      try {
        expect((await listWith()).facts).toMatchObject({
          listPath: 'built',
          shareRead: 'share-missing',
          share: 'share-written',
        });
        expect(memory.blobs.size).toBe(2);
      } finally {
        await moveEpoch(-1);
      }
    });

    it('refuses a built list once the registry has moved during the build', async () => {
      let reads = 0;
      let writes = 0;
      const moving: SitemapShare = {
        // The second read is the one under the lock: the registry moves just before the cursor.
        read: async () => {
          reads += 1;
          if (reads === 2) await moveEpoch(1);
          return ok(null);
        },
        write: async () => {
          writes += 1;
          return ok(undefined);
        },
        close: () => undefined,
      };
      try {
        const answer = await makeCompaniesSitemapSources({
          db,
          share: moving,
          supplierDisclosure: D6_OFF,
          directPurchases: purchases(),
          ifrsReadable: IFRS_READABLE,
        })[0]?.listKeys(new AbortController().signal);
        expect(answer?._unsafeUnwrapErr().message).toContain(
          'changed while the sitemap list was read'
        );
        // Written before the last check, under the scope it was built for: a reader of the new
        // scope looks under another key (the earlier-scope case above).
        expect([reads, writes]).toEqual([2, 1]);
      } finally {
        await moveEpoch(-1);
      }
    });

    it('passes the kernel guards: the directory rule and the natural-person forms', async () => {
      const time = manualTime();
      const store = makeSitemapStore({
        sources: makeCompaniesSitemapSources({
          db,
          share: null,
          supplierDisclosure: D6_OFF,
          directPurchases: purchases(),
          ifrsReadable: IFRS_READABLE,
        }),
        guards: makeSitemapGuards(db, makeNaturalPersonFormRepo(db), identityOf(db)),
        logger: { info: () => undefined, warn: () => undefined },
        now: time.now,
        timers: time.timers,
        options: { startStaggerMaxMs: 0 },
      });
      store.start();
      await time.advance(0);
      await store.settled();
      const read = store.read('companies');
      // The source lists the sealed sole trader; G2 drops it, as on a pod that read the share.
      expect(read?.kind === 'ready' ? read.snapshot.keys : null).toEqual(
        [...GUARDED].sort((a, b) => Number(a) - Number(b))
      );
      store.close();
    });
  });

  it('runs every step-1 candidate query on the real schema', async () => {
    const budgetRepo = {
      asOf: async () => ok({ latestLoadedYear: 2025, latestCompleteYear: 2024, refreshedAt: null }),
    };
    const sources = [
      ...makeBudgetSitemapSources(db, budgetRepo),
      ...makeElectionsSitemapSources(db),
      ...makeInsSitemapSources(db),
      ...makeJudicialSitemapSources(db),
      ...makePublicEnterpriseSitemapSources(db),
    ];
    for (const source of sources) {
      const keys = await source.listKeys(new AbortController().signal);
      expect(keys.isOk(), source.type).toBe(true);
    }
    const courts = await makeJudicialSitemapSources(db)[0]?.listKeys(new AbortController().signal);
    expect(courts?._unsafeUnwrap()).toContain(COURT);
  });

  // Last: it withdraws the publication for the rest of the file.
  it('counts no profile while no edition is published, so the name markers read every buyer', async () => {
    const withdraw = async (statement: string) => {
      const client = await pool.connect();
      try {
        await client.query('begin');
        await client.query('set local session_replication_role = replica');
        await client.query(statement);
        await client.query('commit');
      } finally {
        client.release();
      }
    };
    const expected = [
      MARKED.noProfile,
      MARKED.withProfile,
      MARKED.displayOnly,
      MARKED.sealedProfile,
      MARKED.blankName,
      MARKED.buildingProfile,
    ].sort();
    const guards = makeSitemapGuards(db, makeNaturalPersonFormRepo(db), identityOf(db));
    // The published edition closed to the public: the publication reads as unavailable.
    await withdraw(
      `update companies_v2.onrc_editions e
          set public_access_enabled = false, access_withdrawal_reason = 'sitemap lists',
              access_withdrawn_at = now()
         from companies_v2.onrc_publication p
        where p.singleton and e.edition_id = p.active_edition_id`
    );
    const unavailable = await guards.nameMarked(Object.values(MARKED), always);
    expect([...unavailable._unsafeUnwrap()].sort()).toEqual(expected);
    // No company page opens while access is withdrawn, so no company is listed.
    const closedShare: SitemapShare = {
      read: async () => {
        throw new Error('read');
      },
      write: async () => {
        throw new Error('write');
      },
      close: () => undefined,
    };
    const listCompanies = async () =>
      (
        await makeCompaniesSitemapSources({
          db,
          share: closedShare,
          supplierDisclosure: D6_OFF,
          directPurchases: purchases(),
          ifrsReadable: IFRS_READABLE,
        })[0]?.listKeys(new AbortController().signal)
      )?._unsafeUnwrap();
    expect(await listCompanies()).toEqual({
      keys: [],
      facts: { withSubstance: 0, listPath: 'built', share: 'share-off' },
    });
    // No edition published at all.
    await withdraw(
      `update companies_v2.onrc_publication set active_edition_id = null where singleton`
    );
    const unpublished = await guards.nameMarked(Object.values(MARKED), always);
    expect([...unpublished._unsafeUnwrap()].sort()).toEqual(expected);
    // Nor with no edition published (and no share is read or written either way).
    expect(await listCompanies()).toEqual({
      keys: [],
      facts: { withSubstance: 0, listPath: 'built', share: 'share-off' },
    });
  });
});
