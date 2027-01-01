/**
 * The name of a natural-person form is served masked on every surface — a sweep
 * through the composed application on real DDL. Not part of the default runs:
 * without its database URL the suite is skipped.
 *
 * Prerequisite: `NAME_MASK_TEST_DATABASE_URL` points at a FRESH, DISPOSABLE
 * PostgreSQL database on localhost on which the scrapper's prod migration chain
 * has been applied. The file refuses a URL that is not a plain one of a local
 * database with its port and database name written out, and a database that
 * already holds a registry edition, a money flow or one of the fixture's
 * organizations. Every seeded row stays behind. Never point it at a shared or
 * production database.
 *
 * The fixture: one invented sole trader (`PERSON`) whose name is spelled with a
 * different invented word in every place a name is stored, a second one the
 * edition does not name (`PERSON_UNNAMED`), a code recorded under two legal
 * forms (`TWO_FORMS`), four codes to judge by what their rows record
 * (`TWO_COMPANY_FORMS`, `CLOSED_ROW`, `UNKNOWN_FORM`, `NO_FORM`), one limited
 * company (`CONTROL`) and one public body (`PAYER`), in a published registry
 * edition that follows an earlier one. Seeding is one transaction under `session_replication_role = replica`, for
 * the fixture only; the tables, their CHECK constraints, the views and the
 * application's SQL are the real ones. Every code fails the company check
 * digit.
 *
 * Each case calls one surface of the application built by `buildRedesignApp`
 * and holds three things, so that a case cannot pass by answering nothing:
 *  - the call succeeds;
 *  - none of the invented words appears anywhere in the answer, in any case and
 *    with or without diacritics;
 *  - the answer shows what the case names: the masked form of the spelling it
 *    reads, and the limited company's name in full where it reads one.
 * The expected texts are written by hand from the mask's rule.
 *
 * The generated sweeps then run again with no published edition (once with no
 * active edition, once with the active one closed to the public). Nothing says
 * who is a sole trader then, so no surface names one at all, and the reads that
 * serve no name still answer.
 */
import { CompiledQuery, Kysely, PostgresDialect } from 'kysely';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { buildRedesignApp } from '@/app/build-redesign-app.js';
import { DATASETS, type Dataset } from '@/modules/agent/core/tool-catalog.js';
import { makeNaturalPersonFormRepo } from '@/modules/shared/shell/repo/natural-person-form-repo.js';

import { READS_WITH_OWN_KEY, READS_WITHOUT_ANSWER } from '../../fixtures/name-sweep-own-key.js';
import { seedPersonCodes } from '../../fixtures/person-codes.js';
import { makeProbeRoleLedger, newRunNonce, probeRoleName } from '../companies/probe-roles.js';

import type { NaturalPersonFormRepo } from '@/modules/shared/core/ports.js';
import type { ProdDatabase } from '@/modules/shared/shell/db/types.js';
import type { FastifyInstance } from 'fastify';

const DATABASE_URL = process.env['NAME_MASK_TEST_DATABASE_URL'] ?? '';
const d = DATABASE_URL.length > 0 ? describe : describe.skip;

// ── fixture (hand-written, synthetic) ─────────────────────────────────────────

/** A sole trader: in the edition as a natural-person form. */
const PERSON = '9921001';
/** A limited company in the same edition. */
const CONTROL = '9921004';
/** A public body, outside the edition. */
const PAYER = '9921005';
/** A sole trader whose row in the edition has no name: the directory names it. */
const PERSON_UNNAMED = '9921012';
/** Every code of the fixture: each is read by code on every surface. */
/** A sole trader that only a sealed edition, not published yet, knows. */
const PERSON_SEALED = '9921020';
/** A limited company in the published edition that a sealed edition reads as a sole trader. */
const PERSON_LATER = '9921021';
/** A code the published edition records under two legal forms, one of them a sole trader's. */
const TWO_FORMS = '9921030';
/** A code recorded under two forms, both of companies: named in full. */
const TWO_COMPANY_FORMS = '9921031';
/** A code whose profile shows a company's form; a row closed to the public records a sole trader's. */
const CLOSED_ROW = '9921032';
/** A code recorded under a form the platform does not know. */
const UNKNOWN_FORM = '9921034';
/** A code recorded without any form. */
const NO_FORM = '9921035';
/** A sole trader whose name has only short words: the mask would hide no letter of it. */
const SHORT_NAME = '9921037';
/** An individual practice: no registry edition has it, the list of persons' codes does. */
const PRACTICE = '9921040';
const FIXTURE_CODES: readonly string[] = [
  PERSON,
  PERSON_UNNAMED,
  CONTROL,
  PAYER,
  PERSON_SEALED,
  PERSON_LATER,
  TWO_FORMS,
  TWO_COMPANY_FORMS,
  CLOSED_ROW,
  UNKNOWN_FORM,
  NO_FORM,
  SHORT_NAME,
  PRACTICE,
];
/** The registration numbers of the two sole traders, as the edition keys them. */
const PERSON_NUMBER = 'F40/1/2020';
const PERSON_UNNAMED_NUMBER = 'F40/3/2020';
const PERSON_LATER_NUMBER = 'J40/9/2020';
/** The two registration numbers of the code with two forms, one per form. */
const TWO_FORMS_NUMBERS = ['F40/11/2020', 'J40/12/2020'] as const;

/**
 * One spelling per stored place: every first word is found nowhere else, and among names of one form
 * it has a first letter of its own, so that the served name says which place it comes from.
 */
const STORED = {
  registry: 'AXREGISTRU QVALERIAN PFA',
  organization: 'BXORGANIZ QVALERIAN PFA',
  folded: 'axfolded qvalerian pfa',
  sourceName: 'Axsursa Qvalerian',
  registration: 'CXLEGALNAME QVALERIAN PFA',
  observed: 'DXOBSERVED QVALERIAN PFA',
  fiscal: 'AXFISCAL QVALERIAN PERSOANA FIZICA AUTORIZATA',
  asPayee: 'BXPAYEE QVALERIAN',
  asPayer: 'CXPAYER QVALERIAN',
  earlier: 'EXEARLIER QVALERIAN PFA',
  directory: 'AXDIRECT QVALERIAN II',
  directoryFolded: 'axdirect qvalerian ii',
  // The sole trader of the sealed edition: an organization row as an edition adds one.
  sealedOrganization: 'FXAPPENDED QVALERIAN PFA',
  sealedShown: 'GXAPPSHOWN QVALERIAN PFA',
  sealedFolded: 'bxappfold qvalerian pfa',
  sealedSourceName: 'Dxappsursa Qvalerian',
  sealedFiscal: 'BXAPPFISCAL QVALERIAN PERSOANA FIZICA AUTORIZATA',
  sealedAsPayee: 'EXAPPPAYEE QVALERIAN',
  sealedAsPayer: 'FXAPPPAYER QVALERIAN',
  sealedRegistry: 'HXSEALED QVALERIAN PFA',
  // The code the two editions read differently.
  laterOrganization: 'AXTURNED QVALERIAN SRL',
  laterFolded: 'axturnfold qvalerian srl',
  laterRegistry: 'BXTURNREG QVALERIAN SRL',
  laterSealedRegistry: 'JXTURNSEAL QVALERIAN PFA',
  laterObserved: 'CXTURNOBS QVALERIAN SRL',
  laterEarlier: 'DXTURNOLD QVALERIAN SRL',
  // The code recorded under two legal forms.
  twoOrganization: 'KXSEVERAL QVALERIAN PFA',
  twoFolded: 'cxsevfold qvalerian pfa',
  twoRegistry: 'GXSEVREG QVALERIAN',
  twoObservedPerson: 'LXSEVOBS QVALERIAN PFA',
  twoObservedCompany: 'EXSEVCOMP QVALERIAN SRL',
  twoFiscal: 'CXSEVFISCAL QVALERIAN PERSOANA FIZICA AUTORIZATA',
  twoAsPayee: 'HXSEVPAYEE QVALERIAN',
  twoAsPayer: 'JXSEVPAYER QVALERIAN',
  twoEarlier: 'FXSEVOLD QVALERIAN SRL',
  // The three codes that are masked for what their rows record, or do not.
  closedOrganization: 'GXCLOSED QVALERIAN SRL',
  closedRegistry: 'HXCLOREG QVALERIAN SRL',
  closedObserved: 'JXCLOOBS QVALERIAN SRL',
  closedHidden: 'MXCLOHID QVALERIAN PFA',
  unknownOrganization: 'KXUNKNOWN QVALERIAN',
  unknownRegistry: 'LXUNKREG QVALERIAN',
  noneOrganization: 'MXNOFORM QVALERIAN',
  noneRegistry: 'NXNOFREG QVALERIAN',
  // The same short name everywhere.
  short: 'ZAB XIW PFA',
  practice: 'CABINET MEDICAL INDIVIDUAL AXPRACTIC QVALERIAN',
  practiceFolded: 'cabinet medical individual axpracfold qvalerian',
  practiceAsPayer: 'CABINET MEDICAL INDIVIDUAL BXPRACPAYER QVALERIAN',
} as const;

/** The same spellings as served: the first letter of a word and three stars. */
const SERVED = {
  registry: 'A*** Q*** PFA',
  organization: 'B*** Q*** PFA',
  folded: 'a*** q*** pfa',
  sourceName: 'A*** Q***',
  registration: 'C*** Q*** PFA',
  observed: 'D*** Q*** PFA',
  asPayee: 'B*** Q***',
  asPayer: 'C*** Q***',
  earlier: 'E*** Q*** PFA',
  directory: 'A*** Q*** II',
  sealedOrganization: 'F*** Q*** PFA',
  sealedFolded: 'b*** q*** pfa',
  sealedSourceName: 'D*** Q***',
  sealedAsPayee: 'E*** Q***',
  sealedAsPayer: 'F*** Q***',
  laterOrganization: 'A*** Q*** SRL',
  laterFolded: 'a*** q*** srl',
  laterRegistry: 'B*** Q*** SRL',
  laterObserved: 'C*** Q*** SRL',
  laterEarlier: 'D*** Q*** SRL',
  twoOrganization: 'K*** Q*** PFA',
  twoFolded: 'c*** q*** pfa',
  twoRegistry: 'G*** Q***',
  twoObservedPerson: 'L*** Q*** PFA',
  twoObservedCompany: 'E*** Q*** SRL',
  closedOrganization: 'G*** Q*** SRL',
  closedRegistry: 'H*** Q*** SRL',
  closedObserved: 'J*** Q*** SRL',
  unknownOrganization: 'K*** Q***',
  unknownRegistry: 'L*** Q***',
  noneOrganization: 'M*** Q***',
  noneRegistry: 'N*** Q***',
  practice: 'CABINET MEDICAL INDIVIDUAL A*** Q***',
  practiceFolded: 'cabinet medical individual a*** q***',
  short: 'Z*** X*** PFA',
} as const;

const CONTROL_NAME = 'ALFA CONTROL TEST SRL';
const PAYER_NAME = 'PRIMARIA TEST ORASUL FICTIV';
/** The names of the code with two forms of companies, one per place: each served in full. */
const TWO_COMPANY_NAMES = {
  organization: 'BETA DIRECTOR TEST SRL',
  registry: 'BETA REGISTRU TEST',
  asLimited: 'BETA LIMITATA TEST SRL',
  asJointStock: 'BETA ACTIUNI TEST SA',
} as const;

/** No answer may hold any of these, in any case, with or without diacritics. */
const INVENTED_WORDS = [
  'xregistru',
  'xpractic',
  'xpracfold',
  'xpracpayer',
  'xorganiz',
  'xfolded',
  'xsursa',
  'xlegalname',
  'xobserved',
  'xfiscal',
  'xpayee',
  'xpayer',
  'xearlier',
  'xdirect',
  'xappended',
  'xappshown',
  'xappfold',
  'xappsursa',
  'xappfiscal',
  'xapppayee',
  'xapppayer',
  'xsealed',
  'xturned',
  'xturnfold',
  'xturnreg',
  'xturnseal',
  'xturnobs',
  'xturnold',
  'xseveral',
  'xsevfold',
  'xsevreg',
  'xsevobs',
  'xsevcomp',
  'xsevfiscal',
  'xsevpayee',
  'xsevpayer',
  'xsevold',
  'xclosed',
  'xcloreg',
  'xcloobs',
  'xclohid',
  'xunknown',
  'xunkreg',
  'xnoform',
  'xnofreg',
  'zab xiw',
  'qvalerian',
] as const;

const fold = (text: string): string => text.normalize('NFKD').replace(/[̀-ͯ]/gu, '').toLowerCase();

/**
 * What the opaque tokens of an answer hold, read as base64url text: a keyset
 * cursor carries the sort keys of its row that way.
 */
const insideTokens = (answer: string): string =>
  [...answer.matchAll(/[A-Za-z0-9_-]{8,}/gu)]
    .map((token) => Buffer.from(token[0], 'base64url').toString('utf8'))
    .join('\n');

/**
 * The invented words an answer holds, in its text or inside its opaque tokens,
 * each with the text around it. `typed` are the words the caller put in the
 * request: the text of an answer may repeat them (the echo of a query), and no
 * others. Inside a token nothing is an echo: a word there is a stored value.
 */
const inventedWordsIn = (answer: string, typed: readonly string[] = []): string[] => {
  const text = fold(answer);
  const tokens = fold(insideTokens(answer));
  return INVENTED_WORDS.flatMap((word) => {
    const found = [
      ...(typed.includes(word) || !text.includes(word) ? [] : [text]),
      ...(tokens.includes(word) ? [tokens] : []),
    ][0];
    if (found === undefined) return [];
    const at = found.indexOf(word);
    return [`${word}: …${found.slice(Math.max(0, at - 90), at + 60)}…`];
  });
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

// ── database ──────────────────────────────────────────────────────────────────

/**
 * Only a plain URL of a local database, with its port and database name written
 * out. The error carries no part of the URL.
 */
const isPlainLocalUrl = (raw: string): boolean => {
  try {
    const url = new URL(raw);
    return (
      /^postgres(ql)?:$/u.test(url.protocol) &&
      (url.hostname === '127.0.0.1' || url.hostname === 'localhost') &&
      url.port !== '' &&
      /^\/[^/]+$/u.test(url.pathname) &&
      url.search === '' &&
      url.hash === ''
    );
  } catch {
    return false;
  }
};

type Query = (text: string, values?: unknown[]) => Promise<Record<string, unknown>[]>;

const seed = async (pool: pg.Pool): Promise<void> => {
  const existing = await pool.query<{ editions: string; flows: string; organizations: string }>(
    `select (select count(*) from companies_v2.onrc_editions)::text as editions,
            (select count(*) from flows.money_flows)::text as flows,
            (select count(*) from core.organizations where cui = any($1::text[]))::text
              as organizations`,
    [FIXTURE_CODES]
  );
  const counts = existing.rows[0];
  if (counts?.editions !== '0' || counts.flows !== '0' || counts.organizations !== '0') {
    throw new Error('refusing a database that already holds an edition, a flow or the fixture');
  }
  const client = await pool.connect();
  const q: Query = async (text, values = []) =>
    (await client.query(text, values)).rows as Record<string, unknown>[];
  try {
    await q('begin');
    await q('set local session_replication_role = replica');

    const organization = (
      cui: string,
      kind: string,
      name: string,
      folded: string | null,
      attrs: Record<string, unknown>
    ) =>
      q(
        `insert into core.organizations
           (cui, kind, name, normalized_name, first_seen_source, privacy_class, attrs)
         values ($1, $2, $3, $4, 'test', 'public', $5::jsonb)`,
        [cui, kind, name, folded, JSON.stringify(attrs)]
      );
    await organization(PERSON, 'company', STORED.organization, STORED.folded, {
      source_name: STORED.sourceName,
      category: 'test',
    });
    await organization(PERSON_UNNAMED, 'company', STORED.directory, STORED.directoryFolded, {});
    await organization(CONTROL, 'company', CONTROL_NAME, 'alfa control test srl', {});
    await organization(PAYER, 'public_entity', PAYER_NAME, 'primaria test orasul fictiv', {});
    await organization(PERSON_LATER, 'company', STORED.laterOrganization, STORED.laterFolded, {});
    await organization(TWO_FORMS, 'company', STORED.twoOrganization, STORED.twoFolded, {});
    for (const [cui, name] of [
      [TWO_COMPANY_FORMS, TWO_COMPANY_NAMES.organization],
      [CLOSED_ROW, STORED.closedOrganization],
      [UNKNOWN_FORM, STORED.unknownOrganization],
      [NO_FORM, STORED.noneOrganization],
      [SHORT_NAME, STORED.short],
    ] as const) {
      await organization(cui, 'company', name, name.toLowerCase(), {});
    }
    await q(`insert into core.public_entities (cui, name) values ($1, $2)`, [PAYER, PAYER_NAME]);

    // The practice is on the list of persons' codes. The control company was once, and was taken
    // back: its name is served.
    await seedPersonCodes(q, { listed: [PRACTICE], takenBack: [CONTROL] });
    await organization(PRACTICE, 'company', STORED.practice, STORED.practiceFolded, {});

    for (const [index, [cui, legalName, legalForm]] of [
      [PERSON, STORED.registration, 'PFA'],
      [CONTROL, CONTROL_NAME, 'SRL'],
    ].entries()) {
      await q(
        `insert into companies_v2.registrations
           (cui, organization_id, legal_name, normalized_legal_name, legal_form,
            registration_date_source, source_snapshot_id, source_row_number, source_url,
            raw_row_sha256)
         values ($1, $2, $3, $3, $4, 'missing', 'test', $5, 'https://example.invalid/test', $6)`,
        [cui, `test:${String(cui)}`, legalName, legalForm, index + 1, sha('a')]
      );
    }

    const flow = (
      ref: string,
      payer: string,
      payerName: string,
      payee: string,
      payeeName: string,
      ron: string,
      type: string
    ) =>
      q(
        `insert into flows.money_flows
           (flow_type, source_id, source_ref, payer_cui, payer_name, payee_cui, payee_name,
            amount_ron, currency, flow_date, flow_year)
         values ($7, 'test', $1, $2, $3, $4, $5, $6::numeric, 'RON',
                 '2024-05-05'::date, 2024)`,
        [ref, payer, payerName, payee, payeeName, ron, type]
      );
    await flow('s1', PAYER, PAYER_NAME, PERSON, STORED.asPayee, '500.00', 'procurement_contract');
    await flow('s2', PAYER, PAYER_NAME, CONTROL, CONTROL_NAME, '400.00', 'procurement_contract');
    await flow('s3', PERSON, STORED.asPayer, CONTROL, CONTROL_NAME, '300.00', 'pnrr_payment');
    await flow(
      's4',
      PAYER,
      PAYER_NAME,
      PERSON_SEALED,
      STORED.sealedAsPayee,
      '200.00',
      'procurement_contract'
    );
    await flow(
      's5',
      PERSON_SEALED,
      STORED.sealedAsPayer,
      CONTROL,
      CONTROL_NAME,
      '100.00',
      'pnrr_payment'
    );
    await flow(
      's6',
      PAYER,
      PAYER_NAME,
      TWO_FORMS,
      STORED.twoAsPayee,
      '90.00',
      'procurement_contract'
    );
    await flow('s7', TWO_FORMS, STORED.twoAsPayer, CONTROL, CONTROL_NAME, '80.00', 'pnrr_payment');
    await flow(
      's9',
      PRACTICE,
      STORED.practiceAsPayer,
      CONTROL,
      CONTROL_NAME,
      '60.00',
      'pnrr_payment'
    );
    await flow('s8', SHORT_NAME, STORED.short, CONTROL, CONTROL_NAME, '70.00', 'pnrr_payment');

    const edition = async (
      contentKey: string,
      snapshot: string,
      sourcePublishedAt: string,
      state: 'verified' | 'building' = 'verified'
    ): Promise<string> => {
      const inserted = await q(
        `insert into companies_v2.onrc_editions
           (content_key, source_snapshot_id, source_published_at, manifest,
            interpretation_version, privacy_policy_version, dimension_policy_version,
            eligibility_policy_version, address_match_bundle_sha256, reference_bundle_sha256,
            state, seal)
         values ($1, $2, $3::date, $4::jsonb, 'onrc-interpretation-v1', 'onrc-privacy-v1',
                 'onrc-dimension-v1', 'public-legal-person-v1', $5, $6, $7,
                 case when $7 = 'verified' then '{"fixture":true}'::jsonb end)
         returning edition_id::text as id`,
        [contentKey, snapshot, sourcePublishedAt, MANIFEST, sha('d'), sha('e'), state]
      );
      return String(inserted[0]?.['id']);
    };
    const profile = (
      editionId: string,
      cui: string,
      name: string | null,
      legalForm: string | null,
      eligibility: string,
      reason: string | null,
      // No form is shown for a code recorded under more than one.
      formBasis = legalForm === null ? 'multiple_values' : 'single_observation'
    ) =>
      q(
        `insert into companies_v2.onrc_edition_profiles
           (edition_id, cui, identity_observations, identifier_count, unresolved_identifier_count,
            unidentified_observations, name, name_basis, legal_form, legal_form_basis,
            recorded_date, recorded_date_basis, county_code, county_basis, uat_siruta_code,
            uat_basis, status_code, status_basis, caen_coverage, status_coverage,
            legal_person_eligibility, eligibility_reason, eligibility_policy_version,
            privacy_class)
         values ($1::bigint, $2, 1, 1, 0, 0, $3, $4, $5, $8,
                 null, 'missing', null, 'missing', null, 'missing', null, 'missing', 'complete',
                 'complete', $6, $7, 'public-legal-person-v1', 'public')`,
        [
          editionId,
          cui,
          name,
          name === null ? 'missing' : 'single_observation',
          legalForm,
          eligibility,
          reason,
          formBasis,
        ]
      );
    const observation = (
      editionId: string,
      row: number,
      cui: string,
      name: string,
      legalForm: string | null,
      key: string,
      closed = false
    ) =>
      q(
        `insert into companies_v2.onrc_identity_observations
           (edition_id, source_row_number, source_row_sha256, cui_token, cui_token_class, cui,
            cui_checksum, identifier_token, identifier_key, name_token, euid_token,
            legal_form_token, recorded_date_token, recorded_date_state, recorded_date,
            privacy_class, address_privacy_class)
         values ($1::bigint, $2, $3, $4, 'public_shape_2_10', $4, 'invalid', $5, $5, $6, null, $7,
                 null, 'blank', null, $8, $9)`,
        [
          editionId,
          row,
          sha('f'),
          cui,
          key,
          name,
          legalForm,
          closed ? 'restricted' : 'public',
          closed ? 'restricted' : 'personal_moderate',
        ]
      );
    const identifier = (editionId: string, row: number, cui: string, key: string) =>
      q(
        `insert into companies_v2.onrc_identifier_profiles
           (edition_id, identifier_key, identity_resolution, cui, identity_row_count,
            identity_row_numbers, status_codes, public_status_codes, status_summary_code,
            status_summary_basis, status_observations, unparsed_status_observations,
            restricted_status_observations, county_codes, county_basis, caen_observations,
            unparsed_caen_observations, unknown_revision_caen_observations,
            restricted_caen_observations, privacy_class)
         values ($1::bigint, $2, 'resolved_cui', $3, 1, array[$4::int], '{}', '{}', null,
                 'none_observed', 0, 0, 0, '{}', 'missing', 0, 0, 0, 0, 'public')`,
        [editionId, key, cui, row]
      );

    // An earlier edition, in which the sole trader was observed under another spelling.
    const earlier = await edition(sha('9'), 'test-snapshot-earlier', '2025-06-01');
    await profile(earlier, PERSON, STORED.earlier, 'PFA', 'excluded', 'natural_person_form');
    await profile(earlier, CONTROL, CONTROL_NAME, 'SRL', 'eligible', null);
    await profile(earlier, PERSON_LATER, STORED.laterEarlier, 'SRL', 'eligible', null);
    await observation(earlier, 2, PERSON_LATER, STORED.laterEarlier, 'SRL', PERSON_LATER_NUMBER);
    // One form, a company's: only the edition after it records two.
    await profile(earlier, TWO_FORMS, STORED.twoEarlier, 'SRL', 'eligible', null);
    await observation(earlier, 3, TWO_FORMS, STORED.twoEarlier, 'SRL', TWO_FORMS_NUMBERS[1]);
    await observation(earlier, 1, PERSON, STORED.earlier, 'PFA', PERSON_NUMBER);

    // The edition that is served.
    const current = await edition(sha('b'), 'test-snapshot', '2026-01-01');
    await profile(current, PERSON, STORED.registry, 'PFA', 'excluded', 'natural_person_form');
    await profile(current, PERSON_UNNAMED, null, 'II', 'excluded', 'natural_person_form');
    await profile(current, CONTROL, CONTROL_NAME, 'SRL', 'eligible', null);
    await profile(current, PERSON_LATER, STORED.laterRegistry, 'SRL', 'eligible', null);
    await observation(current, 1, PERSON, STORED.observed, 'PFA', PERSON_NUMBER);
    await observation(current, 2, CONTROL, CONTROL_NAME, 'SRL', 'J40/2/2020');
    await identifier(current, 1, PERSON, PERSON_NUMBER);
    await identifier(current, 3, PERSON_UNNAMED, PERSON_UNNAMED_NUMBER);
    await observation(current, 4, PERSON_LATER, STORED.laterObserved, 'SRL', PERSON_LATER_NUMBER);
    await identifier(current, 4, PERSON_LATER, PERSON_LATER_NUMBER);
    await profile(
      current,
      TWO_FORMS,
      STORED.twoRegistry,
      null,
      'unresolved',
      'legal_form_multiple_values'
    );
    const [personNumber, companyNumber] = TWO_FORMS_NUMBERS;
    await observation(current, 5, TWO_FORMS, STORED.twoObservedPerson, 'PFA', personNumber);
    await identifier(current, 5, TWO_FORMS, personNumber);
    await observation(current, 6, TWO_FORMS, STORED.twoObservedCompany, 'SRL', companyNumber);
    await identifier(current, 6, TWO_FORMS, companyNumber);

    // Two forms again, both of companies.
    const conflict = 'legal_form_multiple_values';
    const both = TWO_COMPANY_NAMES;
    await profile(current, TWO_COMPANY_FORMS, both.registry, null, 'unresolved', conflict);
    await observation(current, 7, TWO_COMPANY_FORMS, both.asLimited, 'SRL', 'J40/21/2020');
    await identifier(current, 7, TWO_COMPANY_FORMS, 'J40/21/2020');
    await observation(current, 8, TWO_COMPANY_FORMS, both.asJointStock, 'SA', 'J40/22/2020');
    await identifier(current, 8, TWO_COMPANY_FORMS, 'J40/22/2020');
    // A company's form on the profile: its basis says that a row does not show the same.
    await profile(
      current,
      CLOSED_ROW,
      STORED.closedRegistry,
      'SRL',
      'eligible',
      null,
      'partial_observations'
    );
    await observation(current, 9, CLOSED_ROW, STORED.closedObserved, 'SRL', 'J40/23/2020');
    await identifier(current, 9, CLOSED_ROW, 'J40/23/2020');
    await observation(current, 10, CLOSED_ROW, STORED.closedHidden, 'PFA', 'F40/24/2020', true);
    await profile(
      current,
      UNKNOWN_FORM,
      STORED.unknownRegistry,
      'P.F.A.',
      'excluded',
      'legal_form_unknown_code'
    );
    await observation(current, 11, UNKNOWN_FORM, STORED.unknownRegistry, 'P.F.A.', 'F40/25/2020');
    await profile(
      current,
      NO_FORM,
      STORED.noneRegistry,
      null,
      'excluded',
      'legal_form_unverified',
      'missing'
    );
    await observation(current, 12, NO_FORM, STORED.noneRegistry, null, 'F40/26/2020');
    await profile(current, SHORT_NAME, STORED.short, 'PFA', 'excluded', 'natural_person_form');
    await observation(current, 13, SHORT_NAME, STORED.short, 'PFA', 'F40/27/2020');
    await identifier(current, 13, SHORT_NAME, 'F40/27/2020');

    // An edition that is sealed and not published. Its new sole trader has an organization
    // row already, written as an edition adds one: named, public, attributed to the edition.
    const sealed = await edition(sha('c'), 'test-snapshot-sealed', '2026-06-01');
    await profile(
      sealed,
      PERSON_SEALED,
      STORED.sealedRegistry,
      'PFA',
      'excluded',
      'natural_person_form'
    );
    await profile(sealed, CONTROL, CONTROL_NAME, 'SRL', 'eligible', null);
    await profile(
      sealed,
      PERSON_LATER,
      STORED.laterSealedRegistry,
      'PFA',
      'excluded',
      'natural_person_form'
    );
    await q(
      `insert into core.organizations
         (cui, kind, name, display_name, normalized_name, first_seen_source, privacy_class, attrs)
       values ($1, 'company', $2, $3, $4, 'test', 'public', $5::jsonb)`,
      [
        PERSON_SEALED,
        STORED.sealedOrganization,
        STORED.sealedShown,
        STORED.sealedFolded,
        JSON.stringify({
          onrc_edition_id: Number(sealed),
          onrc_spine_plan_sha256: sha('7'),
          source_name: STORED.sealedSourceName,
        }),
      ]
    );

    // An edition still being built, not sealed: what it says of a code counts for nothing.
    const building = await edition(sha('8'), 'test-snapshot-building', '2026-09-01', 'building');
    await profile(building, CONTROL, CONTROL_NAME, 'PFA', 'excluded', 'natural_person_form');

    for (const [index, [cui, name]] of [
      [PERSON, STORED.fiscal],
      [CONTROL, CONTROL_NAME],
      [PERSON_SEALED, STORED.sealedFiscal],
      [TWO_FORMS, STORED.twoFiscal],
      [SHORT_NAME, STORED.short],
    ].entries()) {
      await q(
        `insert into companies_v2.fiscal_status
           (cui, registered_name, normalized_registered_name, is_vat_payer, is_inactive,
            source_snapshot_id, source_row_number, source_url, privacy_class)
         values ($1, $2, $2, false, false, 'test', $3, 'https://example.invalid/test', 'public')`,
        [cui, name, index + 1]
      );
    }

    // Publish both, as the platform's own entry does: an event each, then the pointer.
    await q(`update companies_analytics.privacy_state set epoch = epoch + 1 where singleton`);
    const publish = async (
      editionId: string,
      previous: string | null,
      epoch: number
    ): Promise<unknown> => {
      const event = await q(
        `insert into companies_v2.onrc_publications
           (event_kind, edition_id, previous_active_edition_id, new_active_edition_id,
            publication_epoch, privacy_epoch, load_run_id, actor, reason, receipt, transaction_id)
         values ('publish', $1::bigint, $2::bigint, $1::bigint, $3,
                 (select epoch from companies_analytics.privacy_state where singleton), $4,
                 'fixture', 'name mask sweep', '{}'::jsonb, pg_current_xact_id())
         returning event_id::text as id`,
        [editionId, previous, epoch, 990000 + epoch]
      );
      return event[0]?.['id'];
    };
    await publish(earlier, null, 1);
    const lastEvent = await publish(current, earlier, 2);
    await q(
      `update companies_v2.onrc_publication
          set active_edition_id = $1::bigint, previous_edition_id = $2::bigint, epoch = 2,
              last_event_id = $3::bigint
        where singleton`,
      [current, earlier, lastEvent]
    );
    await q('commit');
  } catch (error) {
    await q('rollback').catch(() => undefined);
    throw error;
  } finally {
    client.release();
  }
};

// ── the surfaces ──────────────────────────────────────────────────────────────

interface Answer {
  /** The call succeeded: a 200, no GraphQL error, no tool error. */
  readonly succeeded: boolean;
  /** The whole body, as sent. */
  readonly body: string;
}

let app: FastifyInstance | undefined;

const application = (): FastifyInstance => {
  if (app === undefined) throw new Error('application not built');
  return app;
};

const graphql = async (query: string): Promise<Answer> => {
  const response = await application().inject({
    method: 'POST',
    url: '/api/v1/graphql',
    headers: { 'content-type': 'application/json' },
    payload: JSON.stringify({ query }),
  });
  const succeeded = response.statusCode === 200 && !/"errors"\s*:/u.test(response.body);
  return { succeeded, body: response.body };
};

let toolCalls = 0;

/**
 * One MCP tool call. The endpoint allows an address a fixed number of calls a
 * minute; that limit is not what the sweep reads, so each call comes from an
 * address of its own.
 */
const tool = async (name: string, args: Record<string, unknown>): Promise<Answer> => {
  toolCalls += 1;
  const response = await application().inject({
    method: 'POST',
    url: '/api/v1/mcp',
    remoteAddress: `10.${String((toolCalls >> 16) & 255)}.${String((toolCalls >> 8) & 255)}.${String(toolCalls & 255)}`,
    headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
    payload: JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: { name, arguments: args },
    }),
  });
  const succeeded =
    response.statusCode === 200 &&
    !/"isError"\s*:\s*true/u.test(response.body) &&
    !/"error"\s*:\s*\{/u.test(response.body);
  return { succeeded, body: response.body };
};

// ── every read by code, taken from the application itself ────────────────────

interface TypeRef {
  readonly kind: string;
  readonly name: string | null;
  readonly ofType: TypeRef | null;
}
interface SchemaField {
  readonly name: string;
  readonly args: readonly { readonly name: string; readonly type: TypeRef }[];
  readonly type: TypeRef;
}
interface SchemaType {
  readonly kind: string;
  readonly name: string;
  readonly fields: readonly SchemaField[] | null;
  readonly possibleTypes: readonly { readonly name: string }[] | null;
  readonly inputFields: readonly { readonly name: string; readonly type: TypeRef }[] | null;
  readonly enumValues: readonly { readonly name: string }[] | null;
}

const INTROSPECTION = `
  { schema: __schema { queryType { name } types { kind name possibleTypes { name }
      inputFields { name type { ...Ref } } enumValues { name }
      fields { name args { name type { ...Ref } } type { ...Ref } } } } }
  fragment Ref on __Type { kind name ofType { kind name ofType { kind name ofType { kind name
    ofType { kind name ofType { kind name ofType { kind name } } } } } } }`;

const namedType = (ref: TypeRef): string =>
  ref.name ?? (ref.ofType === null ? '' : namedType(ref.ofType));

/** Every field of a type that can be asked without an argument, down to `depth` levels. */
const selectionOf = (
  types: ReadonlyMap<string, SchemaType>,
  typeName: string,
  depth: number,
  above: readonly string[] = []
): string => {
  const type = types.get(typeName);
  if (type === undefined) return '';
  if (type.kind === 'UNION' || type.kind === 'INTERFACE') {
    const members = (type.possibleTypes ?? [])
      .map((member) => [member.name, selectionOf(types, member.name, depth, above)] as const)
      .filter(([, inner]) => inner !== '')
      .map(([name, inner]) => `... on ${name} { ${inner} }`);
    return ['__typename', ...members].join(' ');
  }
  const parts: string[] = [];
  for (const field of type.fields ?? []) {
    if (field.args.some((argument) => argument.type.kind === 'NON_NULL')) continue;
    const target = types.get(namedType(field.type));
    if (target === undefined || target.kind === 'SCALAR' || target.kind === 'ENUM') {
      parts.push(field.name);
    } else if (depth > 1 && !above.includes(target.name)) {
      const inner = selectionOf(types, target.name, depth - 1, [...above, typeName]);
      if (inner !== '') parts.push(`${field.name} { ${inner} }`);
    }
  }
  return parts.join(' ');
};

let schemaTypes: ReadonlyMap<string, SchemaType> = new Map();
let queryRoot = 'Query';

/** Every field of a GraphQL type, as deep as the application's depth limit allows. */
const everythingOf = (typeName: string): string => selectionOf(schemaTypes, typeName, 7);

/** The root fields whose one required argument is a company code. */
const fieldsReadByCode = (types: ReadonlyMap<string, SchemaType>, root: string): SchemaField[] =>
  (types.get(root)?.fields ?? []).filter((field) => {
    const required = field.args.filter((argument) => argument.type.kind === 'NON_NULL');
    return required.length === 1 && namedType(required[0]?.type ?? field.type) === 'CUI';
  });

// ── every list, search and resolve, taken from the application itself ────────

/** The word both sole traders' names share, and how it is served. */
const FAMILY_WORD = 'qvalerian';
const FAMILY_WORD_SERVED = 'q***';
/** The arguments and inputs through which a caller types a name. */
const NAME_INPUTS: readonly string[] = ['q', 'query', 'search', 'name', 'text', 'term'];
/** At most this many calls for one field or tool (its dimensions times its name inputs). */
const CALLS_PER_READ = 24;

/** Every way of choosing one value per key. */
const combinations = (
  choices: readonly (readonly [string, readonly string[]])[]
): Record<string, string>[] =>
  choices.reduce<Record<string, string>[]>(
    (rows, [key, values]) =>
      rows.flatMap((row) => values.map((value) => ({ ...row, [key]: value }))),
    [{}]
  );

/**
 * The calls that read a root field as a list, a search or a resolve: one per
 * value of each required dimension, with the sole trader's code where a code is
 * required and the shared word where a name is, then once more per optional
 * name input. Null: the field needs an argument this sweep cannot give.
 */
const listCallsOf = (
  types: ReadonlyMap<string, SchemaType>,
  field: SchemaField,
  depth: number
): { readonly query: string; readonly typed: readonly string[] }[] | null => {
  const required: (readonly [string, readonly string[]])[] = [];
  const optional: string[] = [];
  for (const argument of field.args) {
    const named = namedType(argument.type);
    const type = types.get(named);
    const nameInput = NAME_INPUTS.includes(argument.name) && named === 'String';
    if (argument.type.kind !== 'NON_NULL') {
      if (nameInput) optional.push(`${argument.name}: "${FAMILY_WORD}"`);
      for (const input of type?.inputFields ?? []) {
        const others = (type?.inputFields ?? []).filter(
          (other) => other.name !== input.name && other.type.kind === 'NON_NULL'
        );
        if (
          NAME_INPUTS.includes(input.name) &&
          namedType(input.type) === 'String' &&
          others.length === 0
        ) {
          optional.push(`${argument.name}: { ${input.name}: "${FAMILY_WORD}" }`);
        }
      }
    } else if (type?.kind === 'ENUM') {
      required.push([argument.name, (type.enumValues ?? []).map((value) => value.name)]);
    } else if (named === 'CUI') {
      required.push([argument.name, [`"${PERSON}"`]]);
    } else if (nameInput) {
      required.push([argument.name, [`"${FAMILY_WORD}"`]]);
    } else {
      return null;
    }
  }
  const inner = selectionOf(types, namedType(field.type), depth);
  const selection = inner === '' ? '' : ` { ${inner} }`;
  const calls: { query: string; typed: readonly string[] }[] = [];
  for (const row of combinations(required)) {
    const base = Object.entries(row).map(([name, value]) => `${name}: ${value}`);
    for (const extra of [null, ...optional]) {
      const args = extra === null ? base : [...base, extra];
      const text = args.length === 0 ? '' : `(${args.join(', ')})`;
      calls.push({
        query: `{ ${field.name}${text}${selection} }`,
        typed: text.includes(FAMILY_WORD) ? [FAMILY_WORD] : [],
      });
    }
  }
  return calls.slice(0, CALLS_PER_READ);
};

interface ToolInput {
  readonly required?: readonly string[];
  readonly properties?: Readonly<
    Record<string, { readonly type?: unknown; readonly enum?: readonly unknown[] }>
  >;
}

/** The same for an MCP tool, from its input schema. */
const toolCallsOf = (
  input: ToolInput
): { readonly args: Record<string, string>; readonly typed: readonly string[] }[] | null => {
  const required: (readonly [string, readonly string[]])[] = [];
  const optional: string[] = [];
  for (const [name, property] of Object.entries(input.properties ?? {})) {
    const nameInput = NAME_INPUTS.includes(name) && property.type === 'string';
    const values = (property.enum ?? []).filter(
      (value): value is string => typeof value === 'string'
    );
    if (!(input.required ?? []).includes(name)) {
      if (nameInput) optional.push(name);
    } else if (values.length > 0) {
      required.push([name, values]);
    } else if (name === 'cui') {
      required.push([name, [PERSON]]);
    } else if (nameInput) {
      required.push([name, [FAMILY_WORD]]);
    } else {
      return null;
    }
  }
  const calls: { args: Record<string, string>; typed: readonly string[] }[] = [];
  for (const row of combinations(required)) {
    for (const extra of [null, ...optional]) {
      const args = extra === null ? row : { ...row, [extra]: FAMILY_WORD };
      calls.push({
        args,
        typed: Object.values(args).includes(FAMILY_WORD) ? [FAMILY_WORD] : [],
      });
    }
  }
  return calls.slice(0, CALLS_PER_READ);
};

/** Every GET route of the application, from its own route tree. */
const getRoutes = (): string[] => {
  const above: string[] = [];
  const routes: string[] = [];
  for (const line of application().printRoutes({ commonPrefix: false }).split('\n')) {
    const match = /^((?:[│ ] {3})*)[├└]── (\S+)(?: \(([^)]*)\))?/u.exec(line);
    if (match === null) continue;
    above.length = (match[1] ?? '').length / 4;
    above.push(match[2] ?? '');
    if ((match[3] ?? '').split(', ').includes('GET')) routes.push(above.join(''));
  }
  return routes;
};

/** A route the sweep reads as a list or a search: no value in its path. */
const isListRoute = (route: string): boolean =>
  route.startsWith('/api/v1/') && !route.includes(':') && !/graphql|mcp/u.test(route);

// ── the reads with a key of their own ─────────────────────────────────────────

/** A read with its inputs, `name(required, optional?)`: a new input can bring a new answer. */
const signatureOf = (
  name: string,
  inputs: readonly { readonly name: string; readonly required: boolean }[]
): string =>
  `${name}(${inputs
    .map((input) => `${input.name}${input.required ? '' : '?'}`)
    .sort()
    .join(', ')})`;

const fieldSignature = (field: SchemaField, type = ''): string =>
  signatureOf(
    `${type}${field.name}`,
    field.args.map(({ name, type: { kind } }) => ({ name, required: kind === 'NON_NULL' }))
  );

/** Registered only where sign-in is configured; `tests/integration/mcp-oauth.test.ts`. */
const SIGN_IN_TOOL = 'check_mcp_connection';

/** Every read with a required key or selection of its own. */
const readsWithOwnKey = async () => {
  const tools = await listedTools();
  const built = new Set(tools.map((candidate) => candidate.name));
  const catalogue = Object.values<Dataset>(DATASETS).flatMap((set) =>
    Object.values(set.packs).flat()
  );
  return {
    graphqlRoot: (schemaTypes.get(queryRoot)?.fields ?? [])
      .filter((field) => listCallsOf(schemaTypes, field, 1) === null)
      .map((field) => fieldSignature(field)),
    // `selectionOf` asks for the fields that need no argument.
    graphqlInside: [...schemaTypes.values()]
      .filter((type) => type.kind === 'OBJECT' && ![queryRoot, 'Mutation'].includes(type.name))
      .filter((type) => !type.name.startsWith('__'))
      .flatMap((type) =>
        (type.fields ?? [])
          .filter((field) => field.args.some((argument) => argument.type.kind === 'NON_NULL'))
          .map((field) => fieldSignature(field, `${type.name}.`))
      ),
    mcp: tools
      .filter((candidate) => toolCallsOf(candidate.inputSchema) === null)
      .map(({ name, inputSchema: { properties, required } }) =>
        signatureOf(
          name,
          Object.keys(properties ?? {}).map((input) => ({
            name: input,
            required: (required ?? []).includes(input),
          }))
        )
      ),
    // In the assistant's catalogue; their service is not part of this application.
    mcpOtherService: [...new Set([...catalogue, SIGN_IN_TOOL])].filter((name) => !built.has(name)),
    rest: getRoutes().filter((route) => !isListRoute(route) && !route.includes(':cui')),
  };
};

interface SweepCase {
  /** `<transport> <name>: <what is read>`. */
  readonly id: string;
  readonly call: () => Promise<Answer>;
  /** Texts the answer must show: masked spellings, and names served in full. */
  readonly shows: readonly string[];
  /** What it leaves out: a masked name is not found by a part of it. */
  readonly absent?: readonly string[];
  /** Invented words the request itself carries (a query); the answer may repeat only these. */
  readonly typed?: readonly string[];
}

const CASES: readonly SweepCase[] = [
  {
    id: 'graphql entity: the organization of a sole trader',
    call: () =>
      graphql(
        `{ entity(cui: "${PERSON}") { cui organization { cui name normalizedName attrs } } }`
      ),
    shows: [SERVED.organization, SERVED.folded, SERVED.sourceName],
  },
  {
    id: 'graphql entity: the organization of a limited company, in full',
    call: () =>
      graphql(`{ entity(cui: "${CONTROL}") { cui organization { cui name normalizedName } } }`),
    shows: [CONTROL_NAME, 'alfa control test srl'],
  },
  {
    id: 'graphql company: a limited company is named in full, whatever an edition still being built says',
    call: () => graphql(`{ company(cui: "${CONTROL}") { cui name nameSource legalForm } }`),
    shows: [`"name":"${CONTROL_NAME}","nameSource":"ONRC_EDITION","legalForm":"SRL"`],
  },
  {
    id: 'graphql organizationLabels: a batch with both',
    call: () =>
      graphql(
        `{ organizationLabels(cuis: ["${PERSON}", "${CONTROL}", "${PAYER}"]) { cui canonicalName displayName status } }`
      ),
    shows: [SERVED.organization, CONTROL_NAME, PAYER_NAME],
  },
  {
    id: 'graphql entity: the organization of a sole trader only a sealed edition knows',
    call: () =>
      graphql(
        `{ entity(cui: "${PERSON_SEALED}") { cui organization { cui name normalizedName attrs } } }`
      ),
    shows: [SERVED.sealedOrganization, SERVED.sealedFolded, SERVED.sealedSourceName],
  },
  {
    id: 'graphql entity: a code that only a sealed edition reads as a sole trader',
    call: () =>
      graphql(
        `{ entity(cui: "${PERSON_LATER}") { cui organization { cui name normalizedName } } }`
      ),
    shows: [SERVED.laterOrganization, SERVED.laterFolded],
  },
  {
    id: 'graphql organizationLabels: a batch with the sole traders of a sealed edition',
    call: () =>
      graphql(
        `{ organizationLabels(cuis: ["${PERSON_SEALED}", "${PERSON_LATER}", "${CONTROL}"]) { cui canonicalName displayName status } }`
      ),
    shows: [SERVED.sealedOrganization, SERVED.laterOrganization, CONTROL_NAME],
  },
  {
    id: 'graphql referenceResolve: the sole trader of a sealed edition not by one word of the stored name',
    call: () =>
      graphql(`
        {
          referenceResolve(dim: organization, q: "xappfold") {
            kind
            value
            label
            score
            hint
          }
        }
      `),
    shows: [],
    absent: [SERVED.sealedOrganization],
    typed: ['xappfold'],
  },
  {
    id: 'mcp resolve_entity: the sole trader of a sealed edition not by one word of the stored name',
    call: () => tool('resolve_entity', { query: 'xappfold' }),
    shows: [],
    absent: [SERVED.sealedOrganization],
    typed: ['xappfold'],
  },
  {
    id: 'graphql referenceOrganization: the organization of a sole trader',
    call: () =>
      graphql(`{ referenceOrganization(cui: "${PERSON}") { cui name normalizedName attrs } }`),
    shows: [SERVED.organization, SERVED.folded, SERVED.sourceName],
  },
  {
    id: 'graphql referenceResolve: an organization not by one word of the stored name',
    call: () =>
      graphql(`
        {
          referenceResolve(dim: organization, q: "xfolded") {
            kind
            value
            label
            score
            hint
          }
        }
      `),
    shows: [],
    absent: [SERVED.organization],
    typed: ['xfolded'],
  },
  {
    id: 'mcp resolve_reference_filter: an organization not by one word of the stored name',
    call: () => tool('resolve_reference_filter', { dim: 'organization', q: 'xfolded' }),
    shows: [],
    absent: [SERVED.organization],
    typed: ['xfolded'],
  },
  {
    id: 'mcp resolve_entity: by code',
    call: () => tool('resolve_entity', { query: PERSON }),
    shows: [SERVED.organization],
  },
  {
    id: 'mcp resolve_entity: not by one word of the stored name',
    call: () => tool('resolve_entity', { query: 'xfolded' }),
    shows: [],
    absent: [SERVED.organization],
    typed: ['xfolded'],
  },
  {
    id: 'mcp resolve_entity: a limited company by name, in full',
    call: () => tool('resolve_entity', { query: CONTROL_NAME }),
    shows: [CONTROL_NAME],
  },
  {
    id: 'mcp get_entity_snapshot: a sole trader',
    call: () => tool('get_entity_snapshot', { cui: PERSON }),
    shows: [SERVED.organization, SERVED.registry],
  },

  // ── a code recorded under two legal forms ──────────────────────────────────
  {
    id: 'graphql entity: the organization and the companies card of a code with two forms',
    call: () =>
      graphql(
        `{ entity(cui: "${TWO_FORMS}") { cui organization { cui name normalizedName } company { cui name nameSource legalForm registryCuiState } } }`
      ),
    shows: [
      SERVED.twoOrganization,
      SERVED.twoFolded,
      `"company":{"cui":"${TWO_FORMS}","name":"${SERVED.twoRegistry}","nameSource":"ONRC_EDITION","legalForm":null,"registryCuiState":"IN_EDITION"}`,
    ],
  },
  {
    id: 'graphql organizationLabels: a batch with a code with two forms',
    call: () =>
      graphql(
        `{ organizationLabels(cuis: ["${TWO_FORMS}", "${CONTROL}"]) { cui canonicalName displayName status } }`
      ),
    shows: [SERVED.twoOrganization, CONTROL_NAME],
  },
  {
    id: 'graphql company: everything of a code with two forms',
    call: () => graphql(`{ company(cui: "${TWO_FORMS}") { ${everythingOf('Company')} } }`),
    // Both observed names. With two recorded names the comparison with the
    // edition before gives no change, so it shows none.
    shows: [
      `"cui":"${TWO_FORMS}"`,
      SERVED.twoRegistry,
      SERVED.twoObservedPerson,
      SERVED.twoObservedCompany,
      '"registeredName":null',
      '"status":"AMBIGUOUS","reason":null,"changes":[]',
    ],
  },
  {
    id: 'graphql companies: the directory with a code with two forms and a limited company',
    call: () => graphql(`{ companies(first: 20) { ${everythingOf('CompanyConnection')} } }`),
    shows: [`"cui":"${TWO_FORMS}"`, SERVED.twoRegistry, CONTROL_NAME],
  },
  {
    id: 'graphql companyResolve: a code with two forms, not by one word of the stored name',
    call: () =>
      graphql(
        `{ companyResolve(dim: NAME, q: "xsevfold") { ${everythingOf('CompanyResolveHit')} } }`
      ),
    shows: [],
    absent: [`"cui":"${TWO_FORMS}"`, SERVED.twoRegistry],
    typed: ['xsevfold'],
  },
  ...TWO_FORMS_NUMBERS.map((number) => ({
    id: `graphql companyResolve: a code with two forms, by the registration number ${number}`,
    call: () =>
      graphql(
        `{ companyResolve(dim: REGNUM, q: "${number}") { ${everythingOf('CompanyResolveHit')} } }`
      ),
    shows: [`"cui":"${TWO_FORMS}"`, SERVED.twoRegistry],
  })),
  {
    id: 'mcp get_entity_snapshot: a code with two forms',
    call: () => tool('get_entity_snapshot', { cui: TWO_FORMS }),
    shows: [SERVED.twoOrganization, SERVED.twoRegistry],
  },
  {
    id: 'mcp get_company_snapshot: a code with two forms',
    call: () => tool('get_company_snapshot', { cui: TWO_FORMS }),
    shows: [SERVED.twoRegistry],
  },
  {
    id: 'mcp list_companies: the directory with a code with two forms',
    call: () => tool('list_companies', {}),
    shows: [TWO_FORMS, SERVED.twoRegistry, CONTROL_NAME],
  },
  {
    id: 'mcp resolve_entity: a code with two forms, not by one word of the stored name',
    call: () => tool('resolve_entity', { query: 'xsevfold' }),
    shows: [],
    absent: [SERVED.twoOrganization],
    typed: ['xsevfold'],
  },

  // ── what the rows of a code record ─────────────────────────────────────────
  {
    id: 'graphql company: everything of a code with two forms of companies, in full',
    call: () => graphql(`{ company(cui: "${TWO_COMPANY_FORMS}") { ${everythingOf('Company')} } }`),
    shows: [
      `"name":"${TWO_COMPANY_NAMES.registry}","nameSource":"ONRC_EDITION","legalForm":null`,
      TWO_COMPANY_NAMES.asLimited,
      TWO_COMPANY_NAMES.asJointStock,
    ],
  },
  {
    id: 'graphql entity: the organization and the companies card of a code with two forms of companies, in full',
    call: () =>
      graphql(
        `{ entity(cui: "${TWO_COMPANY_FORMS}") { cui organization { cui name normalizedName } company { cui name } } }`
      ),
    shows: [
      `"name":"${TWO_COMPANY_NAMES.organization}","normalizedName":"beta director test srl"`,
      `"name":"${TWO_COMPANY_NAMES.registry}"`,
    ],
  },
  {
    id: 'graphql companyResolve: a code with two forms of companies, by name, in full',
    call: () =>
      graphql(
        `{ companyResolve(dim: NAME, q: "beta director") { ${everythingOf('CompanyResolveHit')} } }`
      ),
    shows: [TWO_COMPANY_NAMES.registry],
  },
  {
    id: 'mcp get_company_snapshot: a code with two forms of companies, in full',
    call: () => tool('get_company_snapshot', { cui: TWO_COMPANY_FORMS }),
    shows: [TWO_COMPANY_NAMES.registry],
  },
  {
    id: 'mcp get_entity_snapshot: a code with two forms of companies, in full',
    call: () => tool('get_entity_snapshot', { cui: TWO_COMPANY_FORMS }),
    shows: [TWO_COMPANY_NAMES.organization],
  },
  {
    id: 'graphql company: everything of a company with a closed row of a sole trader',
    call: () => graphql(`{ company(cui: "${CLOSED_ROW}") { ${everythingOf('Company')} } }`),
    shows: [SERVED.closedRegistry, SERVED.closedObserved, '"legalForm":"SRL"'],
  },
  {
    id: 'graphql company: everything of a code under a form the platform does not know',
    call: () => graphql(`{ company(cui: "${UNKNOWN_FORM}") { ${everythingOf('Company')} } }`),
    shows: [SERVED.unknownRegistry, '"legalForm":"P.F.A."'],
  },
  {
    id: 'graphql company: everything of a code without any form',
    call: () => graphql(`{ company(cui: "${NO_FORM}") { ${everythingOf('Company')} } }`),
    shows: [SERVED.noneRegistry, '"eligibilityReason":"legal_form_unverified"'],
  },
  {
    id: 'graphql organizationLabels: the codes masked for what their rows record, beside one that is not',
    call: () =>
      graphql(
        `{ organizationLabels(cuis: ["${CLOSED_ROW}", "${UNKNOWN_FORM}", "${NO_FORM}", "${TWO_COMPANY_FORMS}"]) { cui canonicalName } }`
      ),
    shows: [
      SERVED.closedOrganization,
      SERVED.unknownOrganization,
      SERVED.noneOrganization,
      TWO_COMPANY_NAMES.organization,
    ],
  },
  {
    id: 'mcp list_companies: the directory with every code of the fixture',
    call: () => tool('list_companies', {}),
    shows: [
      SERVED.closedRegistry,
      SERVED.unknownRegistry,
      SERVED.noneRegistry,
      TWO_COMPANY_NAMES.registry,
    ],
  },

  // ── an individual practice: only the list of persons' codes knows it ───────
  {
    id: 'graphql entity: an individual practice',
    call: () =>
      graphql(`{ entity(cui: "${PRACTICE}") { cui organization { name normalizedName } } }`),
    shows: [`"name":"${SERVED.practice}"`, `"normalizedName":"${SERVED.practiceFolded}"`],
  },
  {
    id: 'graphql organizationLabels: an individual practice beside a limited company',
    call: () =>
      graphql(
        `{ organizationLabels(cuis: ["${PRACTICE}", "${CONTROL}"]) { cui canonicalName displayName } }`
      ),
    shows: [SERVED.practice, CONTROL_NAME],
  },
  {
    id: 'graphql company: the payers of a limited company, an individual practice among them',
    call: () =>
      graphql(
        `{ company(cui: "${CONTROL}") { publicMoney { topPayers { cui name flowType totalRon } } } }`
      ),
    shows: [`"cui":"${PRACTICE}","name":"${SERVED.practice}"`],
  },
  {
    id: 'mcp resolve_entity: an individual practice by code',
    call: () => tool('resolve_entity', { query: PRACTICE }),
    shows: [SERVED.practice],
  },

  // ── a name with only short words: masked like any other ────────────────────
  {
    id: 'graphql company: everything of a sole trader with a short name',
    call: () => graphql(`{ company(cui: "${SHORT_NAME}") { ${everythingOf('Company')} } }`),
    shows: [`"cui":"${SHORT_NAME}"`, `"name":"${SERVED.short}"`],
  },
  {
    id: 'graphql entity: the organization and the companies card of a sole trader with a short name',
    call: () =>
      graphql(
        `{ entity(cui: "${SHORT_NAME}") { cui organization { cui name normalizedName } company { cui name } } }`
      ),
    shows: [
      `"organization":{"cui":"${SHORT_NAME}","name":"${SERVED.short}"`,
      `"company":{"cui":"${SHORT_NAME}","name":"${SERVED.short}"}`,
    ],
  },
  {
    id: 'graphql companyResolve: a sole trader with a short name, by that name',
    call: () =>
      graphql(
        `{ companyResolve(dim: NAME, q: "zab xiw") { ${everythingOf('CompanyResolveHit')} } }`
      ),
    shows: [`"cui":"${SHORT_NAME}"`, `"label":"${SERVED.short}"`],
    typed: ['zab xiw'],
  },
  {
    id: 'graphql companies: the directory with a sole trader with a short name and a limited company',
    call: () => graphql(`{ companies(first: 20) { ${everythingOf('CompanyConnection')} } }`),
    shows: [`"name":"${SERVED.short}"`, CONTROL_NAME],
  },
  {
    id: 'mcp get_company_snapshot: a sole trader with a short name',
    call: () => tool('get_company_snapshot', { cui: SHORT_NAME }),
    shows: [SHORT_NAME, SERVED.short],
  },
  {
    id: 'mcp resolve_entity: a sole trader by the whole name, as the register writes it',
    call: () => tool('resolve_entity', { query: 'zab xiw' }),
    shows: [SHORT_NAME, SERVED.short],
    typed: ['zab xiw'],
  },
  {
    id: 'mcp list_companies: a sole trader by the whole name',
    call: () => tool('list_companies', { q: 'zab xiw' }),
    shows: [SHORT_NAME, SERVED.short],
    typed: ['zab xiw'],
  },
  {
    id: 'mcp get_entity_snapshot: a sole trader with a short name',
    call: () => tool('get_entity_snapshot', { cui: SHORT_NAME }),
    shows: [SHORT_NAME, SERVED.short],
  },

  // ── companies: the registry name and the observed names ────────────────────
  {
    id: 'graphql company: everything of a sole trader',
    call: () => graphql(`{ company(cui: "${PERSON}") { ${everythingOf('Company')} } }`),
    // The earlier spelling is the other side of the comparison with the edition before.
    shows: [SERVED.registry, SERVED.observed, '"registeredName":null', SERVED.earlier],
  },
  {
    id: 'graphql company: a sole trader the edition does not name',
    call: () => graphql(`{ company(cui: "${PERSON_UNNAMED}") { ${everythingOf('Company')} } }`),
    shows: [SERVED.directory],
  },
  {
    id: 'graphql company: everything of the sole trader only a sealed edition knows',
    call: () => graphql(`{ company(cui: "${PERSON_SEALED}") { ${everythingOf('Company')} } }`),
    shows: [`"cui":"${PERSON_SEALED}"`, SERVED.sealedOrganization, '"registeredName":null'],
  },
  {
    id: 'graphql company: everything of a code that only a sealed edition reads as a sole trader',
    call: () => graphql(`{ company(cui: "${PERSON_LATER}") { ${everythingOf('Company')} } }`),
    // The profile name, the name the edition observed, and the one of the edition before it.
    shows: [
      `"cui":"${PERSON_LATER}"`,
      SERVED.laterRegistry,
      SERVED.laterObserved,
      SERVED.laterEarlier,
      '"legalForm":"SRL"',
    ],
  },
  {
    id: 'graphql entity: the companies card of the sole trader only a sealed edition knows',
    call: () =>
      graphql(
        `{ entity(cui: "${PERSON_SEALED}") { cui company { cui name nameSource legalForm registryCuiState } } }`
      ),
    shows: [
      `"company":{"cui":"${PERSON_SEALED}","name":"${SERVED.sealedOrganization}","nameSource":"CORE_ORGANIZATION","legalForm":null,"registryCuiState":"NOT_IN_EDITION"}`,
    ],
  },
  {
    id: 'graphql entity: the companies card of a code that only a sealed edition reads as a sole trader',
    call: () =>
      graphql(
        `{ entity(cui: "${PERSON_LATER}") { cui company { cui name nameSource legalForm registryCuiState } } }`
      ),
    shows: [
      `"company":{"cui":"${PERSON_LATER}","name":"${SERVED.laterRegistry}","nameSource":"ONRC_EDITION","legalForm":"SRL","registryCuiState":"IN_EDITION"}`,
    ],
  },
  {
    id: 'mcp get_entity_snapshot: the sole trader only a sealed edition knows',
    call: () => tool('get_entity_snapshot', { cui: PERSON_SEALED }),
    shows: [SERVED.sealedOrganization],
  },
  {
    id: 'graphql company: everything of a limited company a sole trader paid',
    call: () => graphql(`{ company(cui: "${CONTROL}") { ${everythingOf('Company')} } }`),
    // A payer is named by its organization row, not by the spelling on the flow.
    shows: [
      CONTROL_NAME,
      PAYER_NAME,
      SERVED.organization,
      SERVED.sealedOrganization,
      SERVED.twoOrganization,
    ],
  },
  {
    id: 'graphql companies: the directory, both forms on one page',
    call: () => graphql(`{ companies(first: 20) { ${everythingOf('CompanyConnection')} } }`),
    shows: [
      SERVED.registry,
      CONTROL_NAME,
      // The codes a sealed edition reads as sole traders are listed, masked.
      `"cui":"${PERSON_SEALED}"`,
      SERVED.sealedOrganization,
      `"cui":"${PERSON_LATER}"`,
      SERVED.laterRegistry,
    ],
  },
  {
    id: 'graphql companies: the sole trader only a sealed edition knows, not by one word of the stored name',
    call: () =>
      graphql(`{ companies(q: "xappfold", first: 10) { ${everythingOf('CompanyConnection')} } }`),
    shows: [],
    absent: [`"cui":"${PERSON_SEALED}"`, SERVED.sealedOrganization],
    typed: ['xappfold'],
  },
  {
    id: 'graphql companies: not by one word of the stored name',
    call: () =>
      graphql(`{ companies(q: "xfolded", first: 10) { ${everythingOf('CompanyConnection')} } }`),
    shows: [],
    absent: [SERVED.registry],
    typed: ['xfolded'],
  },
  {
    id: 'graphql companyResolve: not by one word of the stored name',
    call: () =>
      graphql(
        `{ companyResolve(dim: NAME, q: "xfolded") { ${everythingOf('CompanyResolveHit')} } }`
      ),
    shows: [],
    absent: [SERVED.registry],
    typed: ['xfolded'],
  },
  {
    id: 'graphql companyResolveResult: not by one word of the stored name',
    call: () =>
      graphql(
        `{ companyResolveResult(dim: NAME, q: "xfolded") { ${everythingOf('CompanyResolveResult')} } }`
      ),
    shows: [],
    absent: [SERVED.registry],
    typed: ['xfolded'],
  },
  {
    id: 'graphql companyResolve: the sole trader only a sealed edition knows, not by one word',
    call: () =>
      graphql(
        `{ companyResolve(dim: NAME, q: "xappfold") { ${everythingOf('CompanyResolveHit')} } }`
      ),
    shows: [],
    absent: [`"cui":"${PERSON_SEALED}"`, SERVED.sealedOrganization],
    typed: ['xappfold'],
  },
  {
    id: 'graphql companyResolve: a code that only a sealed edition reads as a sole trader, not by one word',
    call: () =>
      graphql(
        `{ companyResolve(dim: NAME, q: "xturnfold") { ${everythingOf('CompanyResolveHit')} } }`
      ),
    shows: [],
    absent: [`"cui":"${PERSON_LATER}"`, SERVED.laterRegistry],
    typed: ['xturnfold'],
  },
  {
    id: 'graphql companyResolve: a sole trader the edition does not name, not by one word',
    call: () =>
      graphql(
        `{ companyResolve(dim: NAME, q: "xdirect") { ${everythingOf('CompanyResolveHit')} } }`
      ),
    shows: [],
    absent: [SERVED.directory],
    typed: ['xdirect'],
  },
  {
    id: 'graphql companyResolve: by the registration number',
    call: () =>
      graphql(
        `{ companyResolve(dim: REGNUM, q: "${PERSON_NUMBER}") { ${everythingOf('CompanyResolveHit')} } }`
      ),
    shows: [SERVED.registry],
  },
  {
    id: 'graphql companyResolve: by the registration number, named by the directory',
    call: () =>
      graphql(
        `{ companyResolve(dim: REGNUM, q: "${PERSON_UNNAMED_NUMBER}") { ${everythingOf('CompanyResolveHit')} } }`
      ),
    shows: [SERVED.directory],
  },
  {
    id: 'graphql companyResolve: a code that only a sealed edition reads as a sole trader, by the registration number',
    call: () =>
      graphql(
        `{ companyResolve(dim: REGNUM, q: "${PERSON_LATER_NUMBER}") { ${everythingOf('CompanyResolveHit')} } }`
      ),
    shows: [`"cui":"${PERSON_LATER}"`, SERVED.laterRegistry],
  },
  {
    id: 'graphql companyResolve: a limited company by name, in full',
    call: () =>
      graphql(
        `{ companyResolve(dim: NAME, q: "alfa control") { ${everythingOf('CompanyResolveHit')} } }`
      ),
    shows: [CONTROL_NAME],
  },
  {
    id: 'mcp get_company_snapshot: a sole trader',
    call: () => tool('get_company_snapshot', { cui: PERSON }),
    shows: [SERVED.registry],
  },
  {
    id: 'mcp get_company_financials: one filing year of a sole trader',
    call: () => tool('get_company_financials', { cui: PERSON, fiscalYear: 2024 }),
    shows: ['No public statement returned for this CUI and year.'],
  },
  {
    id: 'mcp get_company_snapshot: the sole trader only a sealed edition knows',
    call: () => tool('get_company_snapshot', { cui: PERSON_SEALED }),
    shows: [SERVED.sealedOrganization],
  },
  {
    id: 'mcp get_company_snapshot: a code that only a sealed edition reads as a sole trader',
    call: () => tool('get_company_snapshot', { cui: PERSON_LATER }),
    shows: [SERVED.laterRegistry],
  },
  {
    id: 'mcp list_companies: the directory, both forms on one page',
    call: () => tool('list_companies', {}),
    shows: [
      SERVED.registry,
      CONTROL_NAME,
      PERSON_SEALED,
      SERVED.sealedOrganization,
      PERSON_LATER,
      SERVED.laterRegistry,
    ],
  },
  {
    id: 'mcp resolve_company_filter: the sole trader only a sealed edition knows, not by one word',
    call: () => tool('resolve_company_filter', { dim: 'name', q: 'xappfold' }),
    shows: [],
    absent: [PERSON_SEALED, SERVED.sealedOrganization],
    typed: ['xappfold'],
  },
  {
    id: 'mcp list_companies: not by one word of the stored name',
    call: () => tool('list_companies', { q: 'xfolded' }),
    shows: [],
    absent: [SERVED.registry],
    typed: ['xfolded'],
  },
  {
    id: 'mcp resolve_company_filter: not by one word of the stored name',
    call: () => tool('resolve_company_filter', { dim: 'name', q: 'xfolded' }),
    shows: [],
    absent: [SERVED.registry],
    typed: ['xfolded'],
  },
  {
    id: 'mcp resolve_company_filter: by the registration number',
    call: () => tool('resolve_company_filter', { dim: 'regnum', q: PERSON_NUMBER }),
    shows: [SERVED.registry],
  },
];

/**
 * The by-code reads that answer for the sole trader's code in this fixture, in
 * the application's own order. Pinned so that the generated sweep cannot pass
 * by every read answering nothing.
 */
const GRAPHQL_FIELDS_ANSWERING_BY_CODE: readonly string[] = [
  'entity',
  'pnrrFirmContracts',
  'referenceOrganization',
  'primariiEntitySnapshots',
  'primariiEntitySalaryClaims',
  'company',
  'companyMainActivityHistory',
];
/**
 * The lists, searches and resolves that name a sole trader of this fixture
 * (masked), in the application's own order. Pinned for the same reason.
 */
const GRAPHQL_LISTS_NAMING_A_SOLE_TRADER: readonly string[] = [
  'entity',
  'referenceOrganization',
  'company',
  'companies',
];
const MCP_LISTS_NAMING_A_SOLE_TRADER: readonly string[] = [
  'get_entity_snapshot',
  'get_company_snapshot',
  'list_companies',
];
/** None: the REST routes serve PNRR, procurement, courts, laws and elections, empty or unpublished here. */
const REST_LISTS_NAMING_A_SOLE_TRADER: readonly string[] = [];

/**
 * What still answers for the sole trader's code while no registry edition is
 * published: reads that serve no name. Everything that would name a company is
 * refused in that state, since the edition is what says whose name is a person's.
 */
const GRAPHQL_FIELDS_ANSWERING_WITHOUT_AN_EDITION: readonly string[] = [
  'pnrrFirmContracts',
  'primariiEntitySnapshots',
  'primariiEntitySalaryClaims',
  'companyMainActivityHistory',
];
const MCP_TOOLS_ANSWERING_WITHOUT_AN_EDITION: readonly string[] = [
  'get_pnrr_entity',
  'get_pnrr_firm_participation',
  'get_reference_public_entity',
  'get_primarii_entity_transparency',
  'get_company_financials',
  'get_company_main_activity_history',
  'get_company_litigation',
  'list_company_litigation_cases',
];

const MCP_TOOLS_ANSWERING_BY_CODE: readonly string[] = [
  'get_entity_snapshot',
  'get_pnrr_entity',
  'get_pnrr_firm_participation',
  'get_reference_public_entity',
  'get_primarii_entity_transparency',
  'get_company_snapshot',
  'get_company_financials',
  'get_company_main_activity_history',
  'get_company_litigation',
  'list_company_litigation_cases',
];

// ── the generated sweeps ──────────────────────────────────────────────────────

/** One generated call: what it asked, whether it answered, and how its answer starts. */
interface Outcome {
  readonly call: string;
  readonly succeeded: boolean;
  /** Neither refused nor null; an empty list is an answer. */
  readonly answered: boolean;
  /** It carries the refusal of a read that needs the published edition. */
  readonly refusedForTheEdition: boolean;
  readonly start: string;
}

/** The refusals this standard gives while no published edition can be read. */
const EDITION_REFUSAL =
  /ONRC registry edition is \w+: .{1,80}? cannot be evaluated|the registry forms of the served names could not be read/u;

const outcomeOf = (
  call: string,
  succeeded: boolean,
  body: string,
  answered = succeeded
): Outcome => ({
  call,
  succeeded,
  answered,
  refusedForTheEdition: EDITION_REFUSAL.test(body),
  start: body.slice(0, 300),
});

const graphqlAnswered = (response: { statusCode: number; body: string }): boolean =>
  response.statusCode === 200 && !/"errors"\s*:/u.test(response.body);

/** The generated calls that answered under the published edition. */
const answeredWhilePublished = new Set<string>();
/** By read, `<transport> <name>`: whether any generated call of it was answered. */
const readsAnswered = new Map<string, boolean>();
/** Its list is made in the background, so the same call can answer or not. */
const MADE_LATER = 'rest /api/v1/sitemap';

/** `<transport> <name>` of a generated call, without its arguments. */
const readOf = (call: string): string =>
  (/^\w+ (?:\{ )?[^\s(?]+/u.exec(call)?.[0] ?? call).replace('{ ', '').replace(PERSON, ':cui');

const rememberAnswered = (sweep: { outcomes: readonly Outcome[] }): void => {
  for (const outcome of sweep.outcomes) {
    if (outcome.succeeded) answeredWhilePublished.add(outcome.call);
    const read = readOf(outcome.call);
    const answered = outcome.answered && read !== MADE_LATER;
    readsAnswered.set(read, answered || readsAnswered.get(read) === true);
  }
};

/** Notes `name` once when the answer names the sole trader, in the masked form. */
const noteNaming = (naming: string[], name: string, body: string): void => {
  if (fold(body).includes(FAMILY_WORD_SERVED) && !naming.includes(name)) naming.push(name);
};

const postGraphql = (query: string) =>
  application().inject({
    method: 'POST',
    url: '/api/v1/graphql',
    headers: { 'content-type': 'application/json' },
    payload: JSON.stringify({ query }),
  });

/** The value of a root field in an answer; null when there is none. */
const valueOf = (response: Awaited<ReturnType<typeof postGraphql>>, field: string): unknown =>
  response.statusCode === 200
    ? (response.json<{ data?: Record<string, unknown> | null }>().data?.[field] ?? null)
    : null;

const listedTools = async (): Promise<{ name: string; inputSchema: ToolInput }[]> => {
  const listed = await application().inject({
    method: 'POST',
    url: '/api/v1/mcp',
    headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
    payload: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
  });
  return listed.json<{ result: { tools: { name: string; inputSchema: ToolInput }[] } }>().result
    .tools;
};

/** Every GraphQL field read by one code, for each code of the fixture. */
const sweepGraphqlByCode = async () => {
  const problems: string[] = [];
  const notAnswered: string[] = [];
  const answered: string[] = [];
  const naming: string[] = [];
  const outcomes: Outcome[] = [];
  // Each code of the fixture: a sole trader is also named in what its counterparties serve.
  for (const cui of FIXTURE_CODES) {
    for (const field of fieldsReadByCode(schemaTypes, queryRoot)) {
      const argument = field.args.find((candidate) => candidate.type.kind === 'NON_NULL');
      const inner = selectionOf(schemaTypes, namedType(field.type), 7);
      const response = await postGraphql(
        `{ ${field.name}(${argument?.name ?? 'cui'}: "${cui}")${inner === '' ? '' : ` { ${inner} }`} }`
      );
      const read = `${field.name} ${cui}`;
      const value = valueOf(response, field.name);
      outcomes.push(
        outcomeOf(`graphql ${read}`, graphqlAnswered(response), response.body, value !== null)
      );
      problems.push(...inventedWordsIn(response.body).map((found) => `${read}: ${found}`));
      noteNaming(naming, field.name, response.body);
      if (response.statusCode !== 200) {
        notAnswered.push(
          `${read}: status ${String(response.statusCode)} ${response.body.slice(0, 300)}`
        );
        continue;
      }
      if (cui === PERSON && value !== null && !(Array.isArray(value) && value.length === 0)) {
        answered.push(field.name);
      }
    }
  }
  return { problems, notAnswered, answered, naming, outcomes };
};

/** Every MCP tool whose only required input is a code, for each code of the fixture. */
const sweepMcpByCode = async () => {
  const tools = (await listedTools()).filter(
    (candidate) =>
      'cui' in (candidate.inputSchema.properties ?? {}) &&
      (candidate.inputSchema.required ?? []).every((name) => name === 'cui')
  );
  const problems: string[] = [];
  const answered: string[] = [];
  const naming: string[] = [];
  const outcomes: Outcome[] = [];
  for (const cui of FIXTURE_CODES) {
    for (const candidate of tools) {
      const answer = await tool(candidate.name, { cui });
      outcomes.push(outcomeOf(`mcp ${candidate.name} ${cui}`, answer.succeeded, answer.body));
      if (cui === PERSON && answer.succeeded) answered.push(candidate.name);
      noteNaming(naming, candidate.name, answer.body);
      problems.push(
        ...inventedWordsIn(answer.body).map((found) => `${candidate.name} ${cui}: ${found}`)
      );
    }
  }
  return { problems, answered, naming, outcomes };
};

/** Every REST route with a code in its path, for the sole trader's code. */
const sweepRestByCode = async () => {
  const routes = getRoutes()
    .filter((route) => route.includes(':cui'))
    .map((route) => route.replace(':cui', PERSON));
  const problems: string[] = [];
  const naming: string[] = [];
  const statuses: (readonly [string, number])[] = [];
  const outcomes: Outcome[] = [];
  for (const url of routes) {
    const response = await application().inject({ method: 'GET', url });
    statuses.push([url, response.statusCode]);
    outcomes.push(outcomeOf(`rest ${url}`, response.statusCode === 200, response.body));
    noteNaming(naming, url, response.body);
    problems.push(...inventedWordsIn(response.body).map((found) => `${url}: ${found}`));
  }
  return { problems, statuses, naming, outcomes };
};

/** Every GraphQL list, search and resolve, in each combination the generator builds. */
const sweepGraphqlLists = async () => {
  const problems: string[] = [];
  const naming: string[] = [];
  const tooLarge: string[] = [];
  const outcomes: Outcome[] = [];
  let called = 0;
  for (const field of schemaTypes.get(queryRoot)?.fields ?? []) {
    // As deep as the application allows; shallower when it refuses the size of the query.
    for (const depth of [7, 4, 2]) {
      let refused = false;
      for (const call of listCallsOf(schemaTypes, field, depth) ?? []) {
        const response = await postGraphql(call.query);
        called += 1;
        outcomes.push(
          outcomeOf(
            `graphql ${call.query}`,
            graphqlAnswered(response),
            response.body,
            valueOf(response, field.name) !== null
          )
        );
        refused ||= response.body.includes('exceeds maximum');
        problems.push(
          ...inventedWordsIn(response.body, call.typed).map(
            (found) => `${call.query.slice(0, 80)}: ${found}`
          )
        );
        noteNaming(naming, field.name, response.body);
      }
      if (!refused) break;
      if (depth === 2) tooLarge.push(field.name);
    }
  }
  return { problems, naming, tooLarge, called, outcomes };
};

/** Every MCP list, search and resolve, in each combination the generator builds. */
const sweepMcpLists = async () => {
  const problems: string[] = [];
  const naming: string[] = [];
  const outcomes: Outcome[] = [];
  let called = 0;
  for (const candidate of await listedTools()) {
    for (const call of toolCallsOf(candidate.inputSchema) ?? []) {
      const answer = await tool(candidate.name, call.args);
      called += 1;
      outcomes.push(
        outcomeOf(
          `mcp ${candidate.name} ${JSON.stringify(call.args)}`,
          answer.succeeded,
          answer.body
        )
      );
      problems.push(
        ...inventedWordsIn(answer.body, call.typed).map(
          (found) => `${candidate.name} ${JSON.stringify(call.args)}: ${found}`
        )
      );
      noteNaming(naming, candidate.name, answer.body);
    }
  }
  return { problems, naming, called, outcomes };
};

/** Every REST list and search: as it is, and with the family word in each name input. */
const sweepRestLists = async () => {
  const routes = getRoutes().filter(isListRoute);
  const problems: string[] = [];
  const naming: string[] = [];
  const outcomes: Outcome[] = [];
  for (const route of routes) {
    for (const query of ['', ...NAME_INPUTS.map((name) => `?${name}=${FAMILY_WORD}`)]) {
      const response = await application().inject({ method: 'GET', url: `${route}${query}` });
      outcomes.push(outcomeOf(`rest ${route}${query}`, response.statusCode === 200, response.body));
      problems.push(
        ...inventedWordsIn(response.body, query === '' ? [] : [FAMILY_WORD]).map(
          (found) => `${route}${query}: ${found}`
        )
      );
      noteNaming(naming, route, response.body);
    }
  }
  return { problems, naming, routes: routes.length, outcomes };
};

d('the name of a natural-person form, on every surface (real DDL)', () => {
  let pool: pg.Pool | undefined;

  beforeAll(async () => {
    if (!isPlainLocalUrl(DATABASE_URL)) {
      throw new Error(
        'NAME_MASK_TEST_DATABASE_URL must be a plain localhost URL with a port and a database'
      );
    }
    pool = new pg.Pool({ connectionString: DATABASE_URL, max: 2 });
    await seed(pool);
    const built = await buildRedesignApp({
      logLevel: 'silent',
      procurementWarmCache: false,
      kernelConfig: {
        loadHiddenNames: () => Promise.resolve([]),
        prodDatabaseUrl: DATABASE_URL,
        poolMax: 4,
        meiliHost: '',
        meiliApiKey: '',
        opensearchUrl: '',
      },
    });
    app = built.app;
    await app.ready();
    const introspected = await app.inject({
      method: 'POST',
      url: '/api/v1/graphql',
      headers: { 'content-type': 'application/json' },
      payload: JSON.stringify({ query: INTROSPECTION }),
    });
    const schema = introspected.json<{
      data: { schema: { queryType: { name: string }; types: SchemaType[] } };
    }>().data.schema;
    schemaTypes = new Map(schema.types.map((type) => [type.name, type]));
    queryRoot = schema.queryType.name;
  }, 180_000);

  afterAll(async () => {
    await app?.close();
    await pool?.end();
  });

  it('holds a fixture the published edition reads as three sole traders, two limited companies and five codes to judge by their rows', async () => {
    const rows = await pool?.query<{
      cui: string;
      legal_form: string | null;
      reason: string | null;
    }>(
      `select p.cui, p.legal_form, p.eligibility_reason as reason
         from companies_v2.onrc_published_profiles p
         join companies_v2.onrc_current_publication c on c.edition_id = p.edition_id
        where c.publication_state = 'published'
        order by p.cui`
    );
    expect(rows?.rows).toEqual([
      { cui: PERSON, legal_form: 'PFA', reason: 'natural_person_form' },
      { cui: CONTROL, legal_form: 'SRL', reason: null },
      { cui: PERSON_UNNAMED, legal_form: 'II', reason: 'natural_person_form' },
      { cui: PERSON_LATER, legal_form: 'SRL', reason: null },
      { cui: TWO_FORMS, legal_form: null, reason: 'legal_form_multiple_values' },
      { cui: TWO_COMPANY_FORMS, legal_form: null, reason: 'legal_form_multiple_values' },
      { cui: CLOSED_ROW, legal_form: 'SRL', reason: null },
      { cui: UNKNOWN_FORM, legal_form: 'P.F.A.', reason: 'legal_form_unknown_code' },
      { cui: NO_FORM, legal_form: null, reason: 'legal_form_unverified' },
      { cui: SHORT_NAME, legal_form: 'PFA', reason: 'natural_person_form' },
    ]);
  });

  it('holds a sealed edition and one being built, neither published, each with its own reading', async () => {
    const rows = await pool?.query<{
      snapshot: string;
      state: string;
      cui: string;
      legal_form: string;
      published: boolean;
    }>(
      `select e.source_snapshot_id as snapshot, e.state, pr.cui, pr.legal_form,
              exists (select from companies_v2.onrc_published_profiles p
                       where p.cui = pr.cui and p.edition_id = pr.edition_id) as published
         from companies_v2.onrc_edition_profiles pr
         join companies_v2.onrc_editions e on e.edition_id = pr.edition_id
        where e.source_snapshot_id in ('test-snapshot-sealed', 'test-snapshot-building')
        order by e.source_snapshot_id desc, pr.cui`
    );
    const sealed = { snapshot: 'test-snapshot-sealed', state: 'verified', published: false };
    expect(rows?.rows).toEqual([
      { ...sealed, cui: CONTROL, legal_form: 'SRL' },
      { ...sealed, cui: PERSON_SEALED, legal_form: 'PFA' },
      { ...sealed, cui: PERSON_LATER, legal_form: 'PFA' },
      {
        snapshot: 'test-snapshot-building',
        state: 'building',
        cui: CONTROL,
        legal_form: 'PFA',
        published: false,
      },
    ]);
  });

  it('reads inside an opaque token: a stored spelling in a cursor is found', () => {
    const cursor = Buffer.from(JSON.stringify({ k: [STORED.registry, PERSON] })).toString(
      'base64url'
    );
    expect(inventedWordsIn(JSON.stringify({ endCursor: cursor }))).not.toEqual([]);
    const masked = Buffer.from(JSON.stringify({ k: [SERVED.registry, PERSON] })).toString(
      'base64url'
    );
    expect(inventedWordsIn(JSON.stringify({ endCursor: masked }))).toEqual([]);
  });

  it('reads inside a short token too', () => {
    const short = Buffer.from('xsursa').toString('base64url');
    expect(short).toHaveLength(8);
    expect(inventedWordsIn(JSON.stringify({ endCursor: short }))).not.toEqual([]);
  });

  it('takes a typed word for the echo of the query in the text of an answer, never inside a token', () => {
    expect(inventedWordsIn(JSON.stringify({ query: 'qvalerian' }), ['qvalerian'])).toEqual([]);
    const cursor = Buffer.from(JSON.stringify({ k: ['qvalerian', PERSON] })).toString('base64url');
    expect(inventedWordsIn(JSON.stringify({ endCursor: cursor }), ['qvalerian'])).not.toEqual([]);
  });

  it('serves no stored spelling from any GraphQL field that is read by a code', async () => {
    const sweep = await sweepGraphqlByCode();
    rememberAnswered(sweep);
    expect(sweep.problems).toEqual([]);
    expect(sweep.notAnswered).toEqual([]);
    // Not vacuous: these are the fields that answer for the sole trader's code.
    expect(sweep.answered).toEqual(GRAPHQL_FIELDS_ANSWERING_BY_CODE);
  });

  it('serves no stored spelling from any MCP tool that is read by a code', async () => {
    const sweep = await sweepMcpByCode();
    rememberAnswered(sweep);
    expect(sweep.problems).toEqual([]);
    expect(sweep.answered).toEqual(MCP_TOOLS_ANSWERING_BY_CODE);
  });

  it('serves no stored spelling from any REST route that is read by a code', async () => {
    const sweep = await sweepRestByCode();
    rememberAnswered(sweep);
    expect(sweep.problems).toEqual([]);
    // The PNRR tables are empty here: the module answers that it has no release to serve.
    // Its names are pinned on the wrapped repository (`tests/unit/pnrr/served-names.test.ts`).
    expect(sweep.statuses).toEqual([
      [`/api/v1/pnrr/organizations/${PERSON}`, 503],
      [`/api/v1/judicial/companies/${PERSON}/litigation`, 200],
      [`/api/v1/judicial/companies/${PERSON}/cases`, 200],
    ]);
  });

  it('budget entityAnalytics, whose filter the generated sweep cannot build, answers through the mask', async () => {
    // No execution line in this fixture, so no row: the masked names of this read are pinned
    // on the wire schema, for both of its reads (`tests/unit/budget/legacy-analytics/entity-names.test.ts`).
    const answer = await graphql(`{
      entityAnalytics(
        filter: {
          account_category: ch
          report_period: { type: YEAR, selection: { dates: ["2024"] } }
          entity_cuis: ["${PERSON}", "${PERSON_UNNAMED}"]
        }
      ) {
        nodes { entity_cui entity_name }
        pageInfo { totalCount }
      }
    }`);
    expect(inventedWordsIn(answer.body)).toEqual([]);
    expect(answer.body).toBe(
      '{"data":{"entityAnalytics":{"nodes":[],"pageInfo":{"totalCount":0}}}}'
    );
  });

  it('knows every read with a key of its own', async () => {
    const found = await readsWithOwnKey();
    expect({
      graphqlRoot: found.graphqlRoot.sort(),
      graphqlInside: found.graphqlInside.sort(),
      mcp: found.mcp.sort(),
      mcpOtherService: found.mcpOtherService.sort(),
      rest: found.rest.sort(),
    }).toEqual(READS_WITH_OWN_KEY);
  });

  it('serves no stored spelling from any GraphQL list, search or resolve', async () => {
    const sweep = await sweepGraphqlLists();
    rememberAnswered(sweep);
    expect(sweep.problems).toEqual([]);
    expect(sweep.tooLarge).toEqual([]);
    expect(sweep.called).toBeGreaterThan(300);
    expect(sweep.naming).toEqual(GRAPHQL_LISTS_NAMING_A_SOLE_TRADER);
  }, 600_000);

  it('serves no stored spelling from any MCP list, search or resolve', async () => {
    const sweep = await sweepMcpLists();
    rememberAnswered(sweep);
    expect(sweep.problems).toEqual([]);
    expect(sweep.called).toBeGreaterThan(100);
    expect(sweep.naming).toEqual(MCP_LISTS_NAMING_A_SOLE_TRADER);
  }, 600_000);

  it('serves no stored spelling from any REST list or search', async () => {
    const sweep = await sweepRestLists();
    rememberAnswered(sweep);
    expect(sweep.problems).toEqual([]);
    expect(sweep.routes).toBeGreaterThan(30);
    expect(sweep.naming).toEqual(REST_LISTS_NAMING_A_SOLE_TRADER);
  }, 600_000);

  it('knows every read that gives the generated calls no answer here', () => {
    // The sweeps above, by code and as lists.
    const without = [...readsAnswered].filter(([, answered]) => !answered).map(([read]) => read);
    expect(without.sort()).toEqual(READS_WITHOUT_ANSWER);
  });

  it.each(CASES.map((sweepCase) => [sweepCase.id, sweepCase] as const))(
    '%s',
    async (_id, sweepCase) => {
      const answer = await sweepCase.call();
      expect(answer.succeeded, answer.body.slice(0, 600)).toBe(true);
      expect(inventedWordsIn(answer.body, sweepCase.typed)).toEqual([]);
      for (const text of sweepCase.shows) expect(answer.body).toContain(text);
      for (const text of sweepCase.absent ?? []) expect(answer.body).not.toContain(text);
    }
  );

  // ── the forms read under the grants it needs, and under one fewer ──────────

  describe('the forms read, as a reader with only its own grants', () => {
    const nonce = newRunNonce();
    const READER = probeRoleName(nonce, 'forms');
    const WITHOUT_PROFILES = probeRoleName(nonce, 'formsnoprofiles');
    const WITHOUT_ROWS = probeRoleName(nonce, 'formsnorows');
    const WITHOUT_LIST = probeRoleName(nonce, 'formsnolist');
    const roles = makeProbeRoleLedger(async (text) => {
      await pool?.query(text);
    });
    const probes: { db: Kysely<ProdDatabase>; pool: pg.Pool }[] = [];

    /** The real read over a pool whose every connection runs as `role`. */
    const formsAs = (role: string): { forms: NaturalPersonFormRepo; probe: pg.Pool } => {
      const probe = new pg.Pool({ connectionString: DATABASE_URL, max: 1 });
      const db = new Kysely<ProdDatabase>({
        dialect: new PostgresDialect({
          pool: probe,
          onCreateConnection: async (connection) => {
            await connection.executeQuery(CompiledQuery.raw(`set role ${role}`));
          },
        }),
      });
      probes.push({ db, pool: probe });
      return { forms: makeNaturalPersonFormRepo(db), probe };
    };

    beforeAll(async () => {
      for (const role of [READER, WITHOUT_PROFILES, WITHOUT_ROWS, WITHOUT_LIST]) {
        await roles.create(role);
        if (role !== WITHOUT_LIST) {
          await pool?.query(`grant usage on schema core to ${role}`);
          await pool?.query(`grant select on core.person_codes to ${role}`);
        }
        await pool?.query(`grant usage on schema companies_v2 to ${role}`);
        await pool?.query(`grant select on companies_v2.onrc_current_publication to ${role}`);
        await pool?.query(
          `grant select (edition_id, state) on companies_v2.onrc_editions to ${role}`
        );
      }
      for (const role of [READER, WITHOUT_LIST]) {
        await pool?.query(
          `grant select (edition_id, cui, legal_form_token)
             on companies_v2.onrc_identity_observations to ${role}`
        );
      }
      for (const role of [READER, WITHOUT_ROWS, WITHOUT_LIST]) {
        await pool?.query(
          `grant select (edition_id, cui, eligibility_reason, legal_form, legal_form_basis)
             on companies_v2.onrc_edition_profiles to ${role}`
        );
      }
      // Each other reader has the published views instead of the table it lacks.
      await pool?.query(
        `grant select on companies_v2.onrc_published_profiles,
                         companies_v2.onrc_published_editions to ${WITHOUT_PROFILES}`
      );
      await pool?.query(
        `grant select on companies_v2.onrc_published_identity_observations to ${WITHOUT_ROWS}`
      );
    });

    afterAll(async () => {
      for (const probe of probes) await probe.db.destroy();
      await roles.cleanup();
    });

    it('reads every form with the publication row, ten columns of three tables and the list', async () => {
      const { forms } = formsAs(READER);
      const codes = (await forms.naturalPersonCodes(FIXTURE_CODES))._unsafeUnwrap();
      expect([...codes].sort()).toEqual(
        [
          ...[PERSON, PERSON_UNNAMED, PERSON_SEALED, PERSON_LATER, TWO_FORMS],
          ...[CLOSED_ROW, UNKNOWN_FORM, NO_FORM, SHORT_NAME, PRACTICE],
        ].sort()
      );
    });

    it("gives no answer without the list of persons' codes", async () => {
      const result = await formsAs(WITHOUT_LIST).forms.naturalPersonCodes(FIXTURE_CODES);
      expect(result._unsafeUnwrapErr().message).toBe(
        'the registry forms of the served names could not be read'
      );
    });

    it('and that reader can read no other column of the three tables', async () => {
      const GRANTED: Readonly<Record<string, readonly string[]>> = {
        onrc_editions: ['edition_id', 'state'],
        onrc_edition_profiles: [
          ...['edition_id', 'cui', 'eligibility_reason', 'legal_form', 'legal_form_basis'],
        ],
        onrc_identity_observations: ['edition_id', 'cui', 'legal_form_token'],
      };
      const columns = await pool?.query<{ table_name: string; column_name: string }>(
        `select table_name::text, column_name::text from information_schema.columns
          where table_schema = 'companies_v2' and table_name = any($1::text[])
          order by table_name, ordinal_position`,
        [Object.keys(GRANTED)]
      );
      const { probe } = formsAs(READER);
      const client = await probe.connect();
      const readable: string[] = [];
      try {
        await client.query(`set role ${READER}`);
        for (const { table_name: table, column_name: column } of columns?.rows ?? []) {
          const read = await client
            .query(`select ${column} from companies_v2.${table} limit 1`)
            .then(
              () => 'read',
              (error: unknown) => (error instanceof Error ? error.message : String(error))
            );
          if (read === 'read') readable.push(`${table}.${column}`);
          else expect(read, `${table}.${column}`).toMatch(/permission denied/u);
        }
      } finally {
        client.release();
      }
      // Exactly the ten: the name of a profile or a row and every other fact of it stay closed.
      expect(readable.sort()).toEqual(
        Object.entries(GRANTED)
          .flatMap(([table, names]) => names.map((name) => `${table}.${name}`))
          .sort()
      );
      expect((columns?.rows ?? []).length).toBeGreaterThan(20);
    });

    it.each([
      ['profiles', WITHOUT_PROFILES, 'onrc_published_profiles'],
      ['rows', WITHOUT_ROWS, 'onrc_published_identity_observations'],
    ])(
      'gives no answer without the %s of the editions, though the published ones can be read',
      async (_what, role, view) => {
        const { forms, probe } = formsAs(role);
        const client = await probe.connect();
        try {
          await client.query(`set role ${role}`);
          const published = await client.query<{ n: string }>(
            `select count(*)::text as n from companies_v2.${view}`
          );
          expect(Number(published.rows[0]?.n)).toBeGreaterThan(0);
        } finally {
          client.release();
        }
        const result = await forms.naturalPersonCodes(FIXTURE_CODES);
        expect(result.isErr()).toBe(true);
        expect(result._unsafeUnwrapErr().message).toBe(
          'the registry forms of the served names could not be read'
        );
      }
    );
  });

  /** One statement as the seeding does it: no trigger of the platform's own entry runs. */
  const alter = async (text: string, values: unknown[] = []): Promise<void> => {
    const client = await pool?.connect();
    if (client === undefined) throw new Error('no pool');
    try {
      await client.query('begin');
      await client.query('set local session_replication_role = replica');
      await client.query(text, values);
      await client.query('commit');
    } catch (error) {
      await client.query('rollback').catch(() => undefined);
      throw error;
    } finally {
      client.release();
    }
  };

  // From here on the blocks change the publication, and put it back when done.

  describe('while an earlier edition is the published one again', () => {
    let pointer: Record<string, unknown> | undefined;

    beforeAll(async () => {
      pointer = (
        await pool?.query<Record<string, unknown>>(
          `select active_edition_id::text as active from companies_v2.onrc_publication where singleton`
        )
      )?.rows[0];
      await alter(
        `update companies_v2.onrc_publication
            set active_edition_id = (select edition_id from companies_v2.onrc_editions
                                      where source_snapshot_id = 'test-snapshot-earlier')
          where singleton`
      );
      const state = await pool?.query<{ state: string; snapshot: string }>(
        `select publication_state as state, source_snapshot_id as snapshot
           from companies_v2.onrc_current_publication`
      );
      expect(state?.rows).toEqual([{ state: 'published', snapshot: 'test-snapshot-earlier' }]);
    });

    afterAll(async () => {
      await alter(
        `update companies_v2.onrc_publication set active_edition_id = $1::bigint where singleton`,
        [pointer?.['active']]
      );
    });

    it('no surface serves a stored spelling', async () => {
      const sweeps = [
        await sweepGraphqlByCode(),
        await sweepMcpByCode(),
        await sweepRestByCode(),
        await sweepGraphqlLists(),
        await sweepMcpLists(),
        await sweepRestLists(),
      ];
      expect(sweeps.flatMap((sweep) => sweep.problems)).toEqual([]);
      // Not by refusing: the reads answer under the earlier edition as they did under the later.
      const outcomes = sweeps.flatMap((sweep) => sweep.outcomes);
      expect(
        outcomes
          .filter((outcome) => answeredWhilePublished.has(outcome.call) && !outcome.succeeded)
          .map((outcome) => `${outcome.call.slice(0, 160)}: ${outcome.start}`)
      ).toEqual([]);
      expect(outcomes.filter((outcome) => outcome.succeeded).length).toBeGreaterThan(100);
    }, 900_000);

    it('a sole trader that only the later edition knows is served masked', async () => {
      // No profile in the published edition now: the directory row is all that names it.
      const organization = await graphql(
        `{ entity(cui: "${PERSON_UNNAMED}") { cui organization { cui name normalizedName } } }`
      );
      expect(organization.succeeded, organization.body.slice(0, 300)).toBe(true);
      expect(organization.body).toContain(SERVED.directory);
      const company = await graphql(
        `{ company(cui: "${PERSON_UNNAMED}") { ${everythingOf('Company')} } }`
      );
      expect(company.succeeded, company.body.slice(0, 300)).toBe(true);
      const named = await graphql(
        `{ company(cui: "${PERSON_UNNAMED}") { cui name nameSource registry { cuiState } } }`
      );
      expect(named.body).toBe(
        `{"data":{"company":{"cui":"${PERSON_UNNAMED}","name":"${SERVED.directory}","nameSource":"CORE_ORGANIZATION","registry":{"cuiState":"NOT_IN_EDITION"}}}}`
      );
      const listed = await graphql(
        `{ companies(first: 20) { ${everythingOf('CompanyConnection')} } }`
      );
      expect(listed.succeeded, listed.body.slice(0, 300)).toBe(true);
      expect(listed.body).toContain(`"cui":"${PERSON_UNNAMED}"`);
      expect(listed.body).toContain(SERVED.directory);
      for (const answer of [organization, company, listed]) {
        expect(inventedWordsIn(answer.body)).toEqual([]);
      }
    });

    it('the codes a sealed edition reads as sole traders are still served, masked', async () => {
      const sealed = await graphql(
        `{ company(cui: "${PERSON_SEALED}") { cui name nameSource registry { cuiState } } }`
      );
      expect(sealed.body).toBe(
        `{"data":{"company":{"cui":"${PERSON_SEALED}","name":"${SERVED.sealedOrganization}","nameSource":"CORE_ORGANIZATION","registry":{"cuiState":"NOT_IN_EDITION"}}}}`
      );
      // The earlier edition has a profile of the other one, as a company, under its own spelling.
      const later = await graphql(
        `{ company(cui: "${PERSON_LATER}") { cui name nameSource legalForm registry { cuiState } } }`
      );
      expect(later.body).toBe(
        `{"data":{"company":{"cui":"${PERSON_LATER}","name":"${SERVED.laterEarlier}","nameSource":"ONRC_EDITION","legalForm":"SRL","registry":{"cuiState":"IN_EDITION"}}}}`
      );
      const listed = await graphql(`
        {
          companies(first: 20) {
            edges {
              node {
                cui
                name
              }
            }
          }
        }
      `);
      expect(listed.succeeded, listed.body.slice(0, 300)).toBe(true);
      expect(listed.body).toContain(
        `{"cui":"${PERSON_SEALED}","name":"${SERVED.sealedOrganization}"}`
      );
      expect(listed.body).toContain(`{"cui":"${PERSON_LATER}","name":"${SERVED.laterEarlier}"}`);
      const everything = await graphql(
        `{ company(cui: "${PERSON_LATER}") { ${everythingOf('Company')} } }`
      );
      expect(everything.succeeded, everything.body.slice(0, 300)).toBe(true);
      expect(inventedWordsIn(everything.body)).toEqual([]);
    });

    it('a limited company is still named in full', async () => {
      const company = await graphql(`{ company(cui: "${CONTROL}") { cui name nameSource } }`);
      expect(company.body).toBe(
        `{"data":{"company":{"cui":"${CONTROL}","name":"${CONTROL_NAME}","nameSource":"ONRC_EDITION"}}}`
      );
      const organization = await graphql(
        `{ entity(cui: "${CONTROL}") { cui organization { cui name } } }`
      );
      expect(organization.body).toContain(CONTROL_NAME);
    });
  });

  describe.each([
    [
      'no edition is the active one',
      `update companies_v2.onrc_publication set active_edition_id = null where singleton`,
    ],
    [
      'the active edition is closed to the public',
      // Only a sealed edition can be closed; the one still being built is left as it is.
      `update companies_v2.onrc_editions
          set public_access_enabled = false, access_withdrawal_reason = 'name mask sweep',
              access_withdrawn_at = now()
        where state = 'verified'`,
    ],
  ])('while %s', (_state, change) => {
    let pointer: Record<string, unknown> | undefined;

    beforeAll(async () => {
      pointer = (
        await pool?.query<Record<string, unknown>>(
          `select active_edition_id::text as active from companies_v2.onrc_publication where singleton`
        )
      )?.rows[0];
      await alter(change);
      const state = await pool?.query<{ state: string }>(
        `select publication_state as state from companies_v2.onrc_current_publication`
      );
      expect(state?.rows.map((row) => row.state)).not.toContain('published');
    });

    afterAll(async () => {
      await alter(
        `update companies_v2.onrc_publication set active_edition_id = $1::bigint where singleton`,
        [pointer?.['active']]
      );
      await alter(
        `update companies_v2.onrc_editions
            set public_access_enabled = true, access_withdrawal_reason = null,
                access_withdrawn_at = null`
      );
    });

    it('no surface names a sole trader, as stored or masked', async () => {
      const sweeps = [
        await sweepGraphqlByCode(),
        await sweepMcpByCode(),
        await sweepRestByCode(),
        await sweepGraphqlLists(),
        await sweepMcpLists(),
        await sweepRestLists(),
      ];
      expect(sweeps.flatMap((sweep) => sweep.problems)).toEqual([]);
      // Without the edition nobody is known to be a sole trader, so no name is served at all.
      expect(sweeps.flatMap((sweep) => sweep.naming)).toEqual([]);
      // Not for another reason: a call that answered under the published edition
      // still answers, or is refused for the edition. No other failure is read here.
      const outcomes = sweeps.flatMap((sweep) => sweep.outcomes);
      expect(answeredWhilePublished.size).toBeGreaterThan(100);
      expect(
        outcomes
          .filter(
            (outcome) =>
              answeredWhilePublished.has(outcome.call) &&
              !outcome.succeeded &&
              !outcome.refusedForTheEdition
          )
          .map((outcome) => `${outcome.call.slice(0, 160)}: ${outcome.start}`)
      ).toEqual([]);
      // And the refusal is what stopped the rest: the pass is not one of calls that all answer.
      expect(outcomes.filter((outcome) => outcome.refusedForTheEdition).length).toBeGreaterThan(0);
    }, 900_000);

    it('the reads that serve no name still answer for the same code', async () => {
      const byCode = await sweepGraphqlByCode();
      expect(byCode.answered).toEqual(GRAPHQL_FIELDS_ANSWERING_WITHOUT_AN_EDITION);
      expect((await sweepMcpByCode()).answered).toEqual(MCP_TOOLS_ANSWERING_WITHOUT_AN_EDITION);
      // The profile is refused as a whole; the financial statements of the same code are not.
      const profile = await graphql(`{ company(cui: "${PERSON}") { cui name } }`);
      expect(profile.succeeded).toBe(false);
      expect(profile.body).toContain('company names cannot be evaluated');
      const financials = await graphql(
        `{ companyFinancials(cui: "${PERSON}") { years { year } } }`
      );
      expect(financials.succeeded, financials.body.slice(0, 300)).toBe(true);
    });
  });
});
