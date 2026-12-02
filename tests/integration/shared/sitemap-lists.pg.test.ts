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
import { ok } from 'neverthrow';
import { Pool } from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { makeBudgetSitemapSources } from '@/modules/budget/shell/repo/sitemap-keys.js';
import { makeElectionsSitemapSources } from '@/modules/elections/shell/repo/sitemap-keys.js';
import { makeInsSitemapSources } from '@/modules/ins-native/shell/repo/sitemap-keys.js';
import { makeJudicialSitemapSources } from '@/modules/judicial/shell/repo/sitemap-keys.js';
import { makePublicEnterpriseSitemapSources } from '@/modules/public-enterprises/shell/repo/sitemap-keys.js';
import { maskedIdentityRepo } from '@/modules/shared/core/name-masked-repos.js';
import { sitemapType, type SitemapTypeSpec } from '@/modules/shared/core/sitemap.js';
import { makeIdentityRepo } from '@/modules/shared/shell/repo/identity-repo.js';
import { makeNaturalPersonFormRepo } from '@/modules/shared/shell/repo/natural-person-form-repo.js';
import { makeSitemapGuards } from '@/modules/shared/shell/sitemap/guards.js';
import { makeSitemapStore } from '@/modules/shared/shell/sitemap/snapshot-store.js';

import { fakeSitemapSource, inventedCode, manualTime } from '../../fixtures/sitemap.js';

import type { ProdDatabase } from '@/modules/shared/index.js';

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

/** The identity read the kernel's resolvers use: the directory, with every name as served. */
const identityOf = (database: Kysely<ProdDatabase>) =>
  maskedIdentityRepo(makeIdentityRepo(database), makeNaturalPersonFormRepo(database));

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
    await organization(CODE.publishedPerson, 'company', 'public');
    await organization(CODE.moderate, 'company', 'personal_moderate');
    for (const cui of [
      CODE.publicBody,
      CODE.restrictedBody,
      CODE.bodyWithoutRow,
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
      [CODE.publicBody, CODE.bodyWithoutRow, CODE.soleTraderBody, CODE.publishedPerson].sort()
    );
    const enterprises = await guards.directoryAllowed(spec('public-enterprises'), ALL, always);
    expect([...enterprises._unsafeUnwrap()].sort()).toEqual(
      [CODE.publicBody, CODE.soleTraderBody, CODE.publishedPerson].sort()
    );
  });

  it('asks the name mask function: a form in the published or in a sealed edition, across batches', async () => {
    const guards = makeSitemapGuards(db, makeNaturalPersonFormRepo(db), identityOf(db));
    // 2,500 codes, the two persons on either side of the first batch boundary.
    const filler = Array.from({ length: 2_498 }, (_, i) => inventedCode(9_940_000 + i));
    const codes = [
      ...filler.slice(0, 999),
      CODE.soleTraderBody,
      CODE.publishedPerson,
      ...filler.slice(999),
    ];
    const persons = await guards.personCodes(codes, always);
    expect([...persons._unsafeUnwrap()].sort()).toEqual(
      [CODE.soleTraderBody, CODE.publishedPerson].sort()
    );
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
    // No edition published at all.
    await withdraw(
      `update companies_v2.onrc_publication set active_edition_id = null where singleton`
    );
    const unpublished = await guards.nameMarked(Object.values(MARKED), always);
    expect([...unpublished._unsafeUnwrap()].sort()).toEqual(expected);
  });
});
