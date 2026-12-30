/**
 * Contract awards (PROC-KB0Z step 1) over the data platform's REAL view DDL
 * (tests/fixtures/procurement/ca-public-views-ddl.ts, generated from the
 * scrapper's migrations), on a throwaway PostgreSQL 18, read as a login that
 * holds only the API's grants (the four views, the names views, da_release).
 *
 * Proves: the reader rules (keys first on plain columns, rows by key; no
 * computed column in a keys or count plan, so the 77 s path cannot return), the
 * floor (2021 until a release publishes its own) and undated records, a person buyer never named by code, winner
 * codes only through supplier_names_public, winner-code lists only for a code
 * in the D6 gate (one NotFound for every other code), a re-anchored id, and the
 * refusals (no grant, outside the window, absent).
 */

import { Writable } from 'node:stream';

import { makeExecutableSchema } from '@graphql-tools/schema';
import { PostgreSqlContainer, type StartedPostgreSqlContainer } from '@testcontainers/postgresql';
import fastifyLib from 'fastify';
import { graphql } from 'graphql';
import { CompiledQuery, Kysely, PostgresDialect, sql, type RawBuilder } from 'kysely';
import mercuriusPlugin from 'mercurius';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it as vitestIt } from 'vitest';

import { registerAccessLog } from '@/app/access-log.js';
import { makeGraphQLPlugin } from '@/infra/graphql/index.js';
import { makeGraphQLErrorFormatter } from '@/infra/graphql/security.js';
import {
  caBuyerSummary,
  caMoneyRecordDetails,
  caWinnerSummary,
  getCaRecord,
  listCaBuyerRecords,
  listCaWinnerRecords,
  OUTSIDE_WINDOW_RESOURCE,
  outsideWindowFloor,
  type CaRecordsDeps,
} from '@/modules/procurement/core/ca-records-usecases.js';
import {
  caRecordsTypeDefs,
  makeCaRecordsResolvers,
} from '@/modules/procurement/shell/graphql/ca-records-schema.js';
import { makeCaRecordsMcpTools } from '@/modules/procurement/shell/mcp/ca-records-tools.js';
import {
  awardDaySql,
  buyerCountsSql,
  buyerKeysSql,
  currentKeySql,
  currentKeysSql,
  keySetCountsSql,
  keySetPageSql,
  lotRowsSql,
  makeCaRecordsRepo,
  recordRowsSql,
  winnerRowsSql,
} from '@/modules/procurement/shell/repo/ca-records-repo.js';
import { makeCaRecordsRestPlugin } from '@/modules/procurement/shell/rest/ca-records-routes.js';
import {
  baseTypeDefs,
  createMcpHttpDispatcher,
  mergeGraphqlSlices,
  scalarResolvers,
  type ProdDatabase,
} from '@/modules/shared/index.js';
import { createKernelMcpServer } from '@/modules/shared/shell/mcp/server.js';

import { dockerCliUp } from './disposable-postgres.js';
import {
  CA_NAMING_DDL,
  CA_PLATFORM_TABLES,
  CA_PUBLIC_VIEWS_DDL,
} from '../fixtures/procurement/ca-public-views-ddl.js';

let dockerAvailable = false;
let container: StartedPostgreSqlContainer | undefined;
let owner: Kysely<ProdDatabase> | undefined;
let api: Kysely<ProdDatabase> | undefined;
let noGrant: Kysely<ProdDatabase> | undefined;
let noNames: Kysely<ProdDatabase> | undefined;
let noD6: Kysely<ProdDatabase> | undefined;
let deps: CaRecordsDeps;

const it = (name: string, test: () => Promise<void>): void => {
  vitestIt(name, async ({ skip }) => {
    if (!dockerAvailable) skip();
    await test();
  });
};

/** A mintable Romanian code: the body and its check digit (weights 7,5,3,2,1,7,5,3,2). */
const cui = (body: string): string => {
  const padded = body.padStart(9, '0');
  const weights = [7, 5, 3, 2, 1, 7, 5, 3, 2];
  const sum = weights.reduce((total, weight, i) => total + weight * Number(padded[i]), 0);
  const check = (sum * 10) % 11;
  return `${body}${String(check === 10 ? 0 : check)}`;
};

const BUYER = cui('4300001');
const PERSON_BUYER = cui('4300002');
const BIG_BUYER = cui('4300003');
const NO_RECORDS_BUYER = cui('4300004');
const OTHER_BUYER = cui('4300005');
const GATE_WINNER = cui('5100001');
const MASKED_WINNER = cui('5100002');
const WITHHELD_WINNER = cui('5100003');
const NO_NAMES_ROW_WINNER = cui('5100004');
/** In the D6 gate with a masked name (KR9T: a masked supplier keeps its code). */
const GATE_MASKED_WINNER = cui('5100005');
/** Outside D6, named by the view: a registry-named company seen only in awards (owner, 25 Nov). */
const NAMED_OFF_GATE_WINNER = cui('5100007');
/** Outside D6, shown by code only. */
const CODE_ONLY_OFF_GATE_WINNER = cui('5100008');
/** A valid code no record or view knows. */
const UNKNOWN_WINNER = cui('5100006');
/**
 * PROC-4ZMQ, release 2's shape: a gate code with records in the current source and older ones in the
 * archive host (all before the floor).
 */
const TWO_SOURCE_WINNER = cui('5100009');
/** PROC-4ZMQ: a gate code with dated records in both sources, a shared award day and a shared match id. */
const MIXED_SOURCE_WINNER = cui('5100010');
const SOURCES_BUYER = cui('4300006');
/** Buyers no registry names (the shared table holds their code as the name): the portal names the first on purchases. */
const PORTAL_BUYER = cui('4300007');
const PORTAL_NAME = 'ASOCIATIA DE DEZVOLTARE A TESTULUI';
/** The second one's purchase row is masked by the parties view: it gets no portal name. */
const MASKED_PORTAL_BUYER = cui('4300008');
const MAIN_PORTAL = 'elicitatie_api_pub';
/** The archive host's source name on prod (release 2); it sorts before the fixtures' 'seap'. */
const ARCHIVE = 'elicitatie_istoric_api_pub';
const BUYER_NAME = 'PRIMARIA TESTULUI';
const PERSON_REGISTRY_NAME = 'POPESCU IONELA PFA';
const SECRET_WINNER_NAME = 'SECRETA PERSOANA';

const STUBS_DDL = `
  create schema core;
  create schema companies_v2;
  create schema procurement_v3;
  create function core.normalize_cui(raw text) returns text language sql immutable as $f$
    select case when raw ~ '^[0-9]{1,10}$' then raw end $f$;
  create function core.cui_is_mintable(raw text) returns boolean language sql immutable as $f$
    with p as (select lpad(core.normalize_cui(raw), 10, '0') as p)
    select coalesce(length(core.normalize_cui(raw)) between 2 and 10 and core.normalize_cui(raw) !~ '^0'
      and (case when ((substr(p,1,1)::int*7 + substr(p,2,1)::int*5 + substr(p,3,1)::int*3 + substr(p,4,1)::int*2
        + substr(p,5,1)::int*1 + substr(p,6,1)::int*7 + substr(p,7,1)::int*5 + substr(p,8,1)::int*3
        + substr(p,9,1)::int*2) * 10) % 11 = 10 then 0 else ((substr(p,1,1)::int*7 + substr(p,2,1)::int*5
        + substr(p,3,1)::int*3 + substr(p,4,1)::int*2 + substr(p,5,1)::int*1 + substr(p,6,1)::int*7
        + substr(p,7,1)::int*5 + substr(p,8,1)::int*3 + substr(p,9,1)::int*2) * 10) % 11 end)
        = substr(p, 10, 1)::int, false) from p $f$;
  create table core.organizations (org_id bigint primary key, cui text, name text, display_name text,
    privacy_class text not null);
  create table companies_v2.onrc_current_profiles (cui text primary key, eligibility_reason text);
`;

/** What the API reads beside the four views (shapes as the API reads them). */
const API_SIDE_DDL = `
  create table procurement_v3.da_release (data_as_of timestamptz not null);
  create view procurement_v3.supplier_disclosure with (security_barrier = true) as
    select sp.fiscal_code_clean, sp.supplier_id
    from procurement_v3.supplier_privacy sp
    where sp.public and sp.supplier_kind = 'company';
  create table procurement_v3.supplier_names_public (fiscal_code_clean text primary key, naming text,
    display_name text, code_shown boolean);
  create table procurement_v3.party_public_names (fiscal_code_clean text primary key, registry_name text,
    buyer_name_public boolean, supplier_name_public boolean);
  -- The purchases' parties view, with the columns the award reader takes from it.
  create table procurement_v3.da_parties_public (source_name text, party_kind text, portal_party_id text,
    fiscal_code_clean text, name_as_written text, name_masked boolean);
`;

const GRANTS = `
  create role ca_api login password 'ca_api';
  create role ca_nogrant login password 'ca_nogrant';
  create role ca_nonames login password 'ca_nonames';
  create role ca_nod6 login password 'ca_nod6';
  grant usage on schema procurement_v3 to ca_api, ca_nogrant, ca_nonames, ca_nod6;
  -- As procurement-api-read.sql: the views' SQL functions (core.cui_is_mintable) are parsed as the caller.
  grant usage on schema core to ca_api, ca_nogrant, ca_nonames, ca_nod6;
  -- As procurement-api-read.sql: da_release is granted per column.
  grant select (data_as_of) on procurement_v3.da_release to ca_api, ca_nogrant, ca_nonames, ca_nod6;
  grant select on procurement_v3.ca_records_public, procurement_v3.ca_record_winners_public,
    procurement_v3.ca_record_lots_public, procurement_v3.ca_record_keys_public to ca_api, ca_nonames, ca_nod6;
  grant select on procurement_v3.supplier_names_public, procurement_v3.party_public_names
    to ca_api, ca_nogrant, ca_nod6;
  grant select on procurement_v3.party_public_names to ca_nonames;
  -- The purchases' parties: the API login only.
  grant select on procurement_v3.da_parties_public to ca_api;
  -- The D6 gate (SEC-GRANTS-PROC-2211): every login but ca_nod6.
  grant select on procurement_v3.supplier_disclosure to ca_api, ca_nogrant, ca_nonames;
`;

const AS_OF = '2026-11-24T12:00:00.000000Z';

interface Fact {
  pub: string;
  contract: string;
  matchPub?: string;
  kind?: 'plain_contract' | 'framework_agreement' | 'subsequent_contract';
  status?: 'eligible' | 'identity_review' | 'superseded';
  valueKind?: 'awarded' | 'framework_ceiling' | 'modification_change';
  amount: string | null;
  day: string | null;
  buyer: string;
  evidencePub?: string;
  /** The source; 'seap' when absent. */
  source?: string;
}

const factSql = (f: Fact): RawBuilder<unknown> => {
  const valueKind =
    f.valueKind ?? (f.kind === 'framework_agreement' ? 'framework_ceiling' : 'awarded');
  const status = f.status ?? 'eligible';
  const additive = status === 'eligible' && valueKind !== 'modification_change';
  return sql`insert into procurement_v3.ca_money_facts (source_name, match_id, value_kind, contract_kind,
      current_status, head_status, current_publication_id, current_contract_id, evidence_publication_id,
      evidence_contract_id, native_amount, currency_id, reported_ron, amount_source, additive_ron,
      review_exposure_ron, vat_basis, conclusion_day, publication_day, procedure_id, buyer_code, category_code,
      members, flag_page_value, flag_list_value, flag_foreign_lei_equivalent, flag_zero, flag_negative,
      flag_currency_unknown, flag_rate_unknown, flag_native_ron_disagrees, flag_unverified_head,
      flag_history_incomplete, flag_kind_unknown, flag_change_carried, superseded_at)
    values (${f.source ?? 'seap'}, ${`ca:${f.matchPub ?? f.pub}:${f.contract}`}, ${valueKind}, ${f.kind ?? 'plain_contract'},
      ${status}, 'named_head', ${f.pub}, ${f.contract}, ${f.evidencePub ?? f.pub}, ${f.contract},
      ${f.amount}::numeric, 1, ${f.amount}::numeric,
      ${valueKind === 'modification_change' ? 'view_ron_change' : 'view_ron'},
      ${additive || (status === 'eligible' && valueKind === 'modification_change') ? f.amount : null}::numeric,
      ${status === 'identity_review' ? f.amount : null}::numeric, 'unknown', ${f.day}::date, ${f.day}::date,
      'P1', ${f.buyer}, '45000000-7', 1, false, false, false, false, false, false, false, false, false,
      false, false, false, ${status === 'superseded' ? sql`now()` : null})`;
};

const publicationSql = (
  pub: string,
  title: string | null,
  day: string | null,
  source = 'seap'
): RawBuilder<unknown> =>
  sql`insert into procurement_v3.ca_publications (source_name, publication_id, family, public_id, raw_item_ref,
      raw_item_key, source_url, notice_no, notice_no_status, title, listing_status, publication_at_status,
      publication_day, chain_reference, procedure_id_status, category_code_status, list_value_status,
      list_view_agree, list_view_differences, buyer_fiscal_code_status, expected_rule_version, part_summary,
      list_payload_key)
    values (${source}, ${pub}, 'ca', ${`pub-${pub}`}, ${Number(pub)}, ${`raw-${pub}`},
      ${`https://e-licitatie.example/ca/${pub}`}, ${`CAN${pub}`}, 'valid', ${title}, 'listed', 'valid',
      ${day}::date, ${`chain-${pub}`}, 'valid', 'valid', 'valid', 'agree', '{}', 'valid', 'r1', '{}'::jsonb,
      ${`payload-${pub}`})`;

const winnerSql = (
  pub: string,
  contract: string,
  key: string,
  order: number,
  code: string | null,
  source = 'seap'
) =>
  sql`insert into procurement_v3.ca_contract_winners (source_name, publication_id, contract_id, winner_key,
      page_order, view_order, view_code_clean, view_code_status, page_code_clean, page_code_status,
      link_status, party_eligible)
    values (${source}, ${pub}, ${contract}, ${key}, ${order}, ${order}, ${code},
      ${code === null ? 'missing' : 'valid'}, ${code}, ${code === null ? 'missing' : 'valid'}, 'linked', true)`;

const lotSql = (pub: string, contract: string, lot: string, order: number, title: string) => [
  sql`insert into procurement_v3.ca_lots (source_name, publication_id, lot_id, lot_order, lot_number,
      lot_number_status, title, category_code, category_code_status, estimated_value, currency_id, is_eu_funded,
      ted_uid, ted_uid_status, cancelled_status, cancellation_at_status)
    values ('seap', ${pub}, ${lot}, ${order}, ${String(order)}, 'valid', ${title}, '45000000-7', 'valid', 1000,
      1, false, ${`LOT-${lot}`}, 'valid', 'not_cancelled', 'absent')`,
  sql`insert into procurement_v3.ca_contract_lots (source_name, publication_id, contract_id, lot_id,
      lot_order, lot_no, lot_no_status)
    values ('seap', ${pub}, ${contract}, ${lot}, ${order}, ${String(order)}, 'valid')`,
];

const namingSql = (code: string, naming: string, masked: string | null = null) =>
  sql`insert into procurement_v3.supplier_naming (fiscal_code_clean, lanes, in_onrc, naming, masked_name,
      name_source, policy_version, built_at)
    values (${code}, array['ca'], false, ${naming}, ${masked},
      ${naming === 'named' ? 'registry' : naming === 'masked' ? 'registry_masked' : null}, 'v1', now())`;

const load = async (db: Kysely<ProdDatabase>): Promise<void> => {
  await sql.raw(STUBS_DDL).execute(db);
  await sql.raw(CA_PLATFORM_TABLES).execute(db);
  await sql.raw(CA_NAMING_DDL).execute(db);
  await sql.raw(API_SIDE_DDL).execute(db);
  await sql.raw(CA_PUBLIC_VIEWS_DDL).execute(db);
  await sql.raw(GRANTS).execute(db);
  await sql`insert into procurement_v3.da_release values (${AS_OF}::timestamptz)`.execute(db);

  // Parties.
  await sql`insert into core.organizations values (1, ${BUYER}, ${BUYER_NAME}, null, 'public'),
    (2, ${PERSON_BUYER}, ${PERSON_REGISTRY_NAME}, null, 'public'),
    (3, ${PORTAL_BUYER}, ${PORTAL_BUYER}, null, 'public'),
    (4, ${MASKED_PORTAL_BUYER}, ${MASKED_PORTAL_BUYER}, null, 'public')`.execute(db);
  await sql`insert into procurement_v3.party_public_names values
    (${BUYER}, ${BUYER_NAME}, true, true),
    (${PERSON_BUYER}, ${PERSON_REGISTRY_NAME}, true, true),
    (${PORTAL_BUYER}, ${PORTAL_BUYER}, true, true),
    (${MASKED_PORTAL_BUYER}, ${MASKED_PORTAL_BUYER}, true, true)`.execute(db);
  // The archive's row is stored first; the main portal's must win. The second buyer's preferred row
  // is plain and its archive row masked: any masked buyer row withholds the portal name. A
  // registry-named buyer has a purchase row too, which is never read.
  await sql`insert into procurement_v3.da_parties_public values
    (${ARCHIVE}, 'buyer', 'a1', ${PORTAL_BUYER}, 'ASOCIATIA VECHE A TESTULUI', false),
    (${MAIN_PORTAL}, 'buyer', 'm1', ${PORTAL_BUYER}, ${PORTAL_NAME}, false),
    (${MAIN_PORTAL}, 'supplier', 'm2', ${PORTAL_BUYER}, 'FURNIZOR CU ACELASI COD', false),
    (${MAIN_PORTAL}, 'buyer', 'm3', ${MASKED_PORTAL_BUYER}, 'CABINET NEMASCAT', false),
    (${ARCHIVE}, 'buyer', 'a2', ${MASKED_PORTAL_BUYER}, 'Io*** Po*****', true),
    (${MAIN_PORTAL}, 'buyer', 'm4', ${BUYER}, 'PRIMARIA SCRISA ALTFEL', false)`.execute(db);
  await sql`insert into procurement_v3.supplier_privacy (fiscal_code_clean, supplier_kind, public, method)
    values (${GATE_WINNER}, 'company', true, 'test'), (${PERSON_BUYER}, 'sole_trader', false, 'test'),
      (${GATE_MASKED_WINNER}, 'company', true, 'test'), (${TWO_SOURCE_WINNER}, 'company', true, 'test'),
      (${MIXED_SOURCE_WINNER}, 'company', true, 'test')`.execute(db);
  await sql`insert into procurement_v3.da_buyer_geography values (${BUYER}, '54975', 'CJ', 'Nord-Vest', now())`.execute(
    db
  );
  for (const statement of [
    namingSql(GATE_WINNER, 'named'),
    namingSql(MASKED_WINNER, 'masked', 'Io*** Po*****'),
    namingSql(WITHHELD_WINNER, 'withheld'),
    namingSql(NO_NAMES_ROW_WINNER, 'code_only'),
    namingSql(GATE_MASKED_WINNER, 'masked', 'Ma*** Ga***'),
    namingSql(NAMED_OFF_GATE_WINNER, 'named'),
    namingSql(CODE_ONLY_OFF_GATE_WINNER, 'code_only'),
    namingSql(TWO_SOURCE_WINNER, 'named'),
    namingSql(MIXED_SOURCE_WINNER, 'named'),
  ])
    await statement.execute(db);
  await sql`insert into procurement_v3.supplier_names_public values
    (${GATE_WINNER}, 'named', 'ALFA CONSTRUCT SRL', true),
    (${MASKED_WINNER}, 'masked', 'Io*** Po*****', true),
    (${WITHHELD_WINNER}, 'withheld', ${SECRET_WINNER_NAME}, false),
    (${GATE_MASKED_WINNER}, 'masked', 'Ma*** Ga***', true),
    (${NAMED_OFF_GATE_WINNER}, 'named', 'BETA SERVICII SRL', true),
    (${CODE_ONLY_OFF_GATE_WINNER}, 'code_only', null, true),
    (${TWO_SOURCE_WINNER}, 'named', 'DOUA SURSE SRL', true),
    (${MIXED_SOURCE_WINNER}, 'named', 'SURSE MIXTE SRL', true)`.execute(db);

  // Buyer's records: 1001 awarded 2025 (a change fact, two lots); 1002 a framework 2024 with a joint win;
  // 1003 under identity review 2023; 1004 before the floor (2019); 1005 undated; 1006 superseded;
  // 1007 a withheld, a no-names-row and an unidentified winner (2022).
  const facts: Fact[] = [
    { pub: '1001', contract: '1', amount: '1000.50', day: '2025-03-10', buyer: BUYER },
    {
      pub: '1001',
      contract: '1',
      valueKind: 'modification_change',
      amount: '120.00',
      day: '2025-03-10',
      buyer: BUYER,
      evidencePub: '1008',
    },
    {
      pub: '1002',
      contract: '1',
      kind: 'framework_agreement',
      amount: '5000.00',
      day: '2024-06-01',
      buyer: BUYER,
    },
    {
      pub: '1003',
      contract: '1',
      status: 'identity_review',
      amount: '300.00',
      day: '2023-01-05',
      buyer: BUYER,
    },
    { pub: '1004', contract: '1', amount: '77.00', day: '2019-05-05', buyer: BUYER },
    { pub: '1005', contract: '1', amount: '55.00', day: null, buyer: BUYER },
    {
      pub: '1006',
      contract: '1',
      status: 'superseded',
      amount: '66.00',
      day: '2025-01-01',
      buyer: BUYER,
    },
    { pub: '1007', contract: '1', amount: null, day: '2022-02-02', buyer: BUYER },
    // A person buyer's record.
    { pub: '2001', contract: '1', amount: '10.00', day: '2024-04-04', buyer: PERSON_BUYER },
    // Buyers no registry names, each with one record won by an unidentified party.
    { pub: '5001', contract: '1', amount: '70.00', day: '2024-06-06', buyer: PORTAL_BUYER },
    { pub: '5002', contract: '1', amount: '80.00', day: '2024-07-07', buyer: MASKED_PORTAL_BUYER },
    // Another buyer: 3001 won by the masked gate code alone (2023); 3002 a joint win of both gate codes
    // (2022); 3003 the masked gate code before the floor (2020).
    { pub: '3001', contract: '1', amount: '99.00', day: '2023-03-03', buyer: OTHER_BUYER },
    { pub: '3002', contract: '1', amount: '250.00', day: '2022-02-02', buyer: OTHER_BUYER },
    { pub: '3003', contract: '1', amount: '11.00', day: '2020-02-02', buyer: OTHER_BUYER },
    // 3004 won by the named code outside D6 (2024); 3005 by the code-only code outside D6 (2024).
    { pub: '3004', contract: '1', amount: '400.00', day: '2024-04-04', buyer: OTHER_BUYER },
    { pub: '3005', contract: '1', amount: '500.00', day: '2024-05-05', buyer: OTHER_BUYER },
    // 3006: the named code on two winner rows of one contract (2021).
    { pub: '3006', contract: '1', amount: '600.00', day: '2021-06-06', buyer: OTHER_BUYER },
    // Re-anchored: the identity's earliest appearance (900) is its key; 901 is current.
    {
      pub: '901',
      contract: '1',
      matchPub: '900',
      amount: '42.00',
      day: '2025-05-05',
      buyer: BUYER,
    },
  ];
  for (const fact of facts) await factSql(fact).execute(db);
  for (const [pub, title, day] of [
    ['1001', 'Lucrari de reabilitare', '2025-03-10'],
    ['1002', 'Acord-cadru furnituri', '2024-06-01'],
    ['1003', 'Servicii', '2023-01-05'],
    ['1004', 'Vechi', '2019-05-05'],
    ['1005', 'Fara data', null],
    ['1006', 'Inlocuit', '2025-01-01'],
    ['1007', 'Contact: ion@example.ro', '2022-02-02'],
    ['1008', 'Act aditional', '2025-09-09'],
    ['2001', 'Servicii PFA', '2024-04-04'],
    ['5001', 'Colectare deseuri', '2024-06-06'],
    ['5002', 'Servicii de apa', '2024-07-07'],
    ['900', 'Prima aparitie', '2025-05-05'],
    ['3001', 'Furnituri', '2023-03-03'],
    ['3002', 'Asociere', '2022-02-02'],
    ['3003', 'Inainte de 2021', '2020-02-02'],
    ['3004', 'Servicii de curatenie', '2024-04-04'],
    ['3005', 'Reparatii', '2024-05-05'],
    ['3006', 'Doua randuri', '2021-06-06'],
    ['901', 'Reanuntare', '2025-05-05'],
  ] as const)
    await publicationSql(pub, title, day).execute(db);
  for (const statement of [
    winnerSql('1001', '1', 'w1', 1, GATE_WINNER),
    winnerSql('1002', '1', 'w1', 1, GATE_WINNER),
    winnerSql('1002', '1', 'w2', 2, MASKED_WINNER),
    winnerSql('1003', '1', 'w1', 1, GATE_WINNER),
    winnerSql('1004', '1', 'w1', 1, GATE_WINNER),
    winnerSql('1005', '1', 'w1', 1, GATE_WINNER),
    winnerSql('1007', '1', 'w1', 1, WITHHELD_WINNER),
    winnerSql('1007', '1', 'w2', 2, NO_NAMES_ROW_WINNER),
    winnerSql('1007', '1', 'w3', 3, null),
    winnerSql('2001', '1', 'w1', 1, GATE_WINNER),
    winnerSql('5001', '1', 'w1', 1, null),
    winnerSql('5002', '1', 'w1', 1, null),
    winnerSql('901', '1', 'w1', 1, GATE_WINNER),
    winnerSql('3001', '1', 'w1', 1, GATE_MASKED_WINNER),
    winnerSql('3002', '1', 'w1', 1, GATE_MASKED_WINNER),
    winnerSql('3002', '1', 'w2', 2, GATE_WINNER),
    winnerSql('3003', '1', 'w1', 1, GATE_MASKED_WINNER),
    winnerSql('3004', '1', 'w1', 1, NAMED_OFF_GATE_WINNER),
    winnerSql('3005', '1', 'w1', 1, CODE_ONLY_OFF_GATE_WINNER),
    winnerSql('3006', '1', 'w1', 1, NAMED_OFF_GATE_WINNER),
    winnerSql('3006', '1', 'w2', 2, NAMED_OFF_GATE_WINNER),
  ])
    await statement.execute(db);
  // PROC-4ZMQ: two sources. TWO_SOURCE_WINNER: seap 4001 (2024) and 4002 (2022); archive 4101 (2019) and
  // 4102 (2018), both before the floor, as every archive record on prod (release 2). MIXED_SOURCE_WINNER:
  // seap 4201 (2023-07-07) and 4202 (2021-05-05); archive 4211 keyed ca:4201:1 (the same match id as seap's
  // 4201, on the same day; publication ids are unique), 4203 (2022-09-09, under identity review) and 4204
  // (undated). The archive's 4212 is keyed ca:4202:1, seap 4202's match id, but won by an unidentified party:
  // a read that matched every source against every match id would count it for MIXED_SOURCE_WINNER.
  const sourceRecords: [
    string,
    string,
    string | null,
    string | null,
    string | null,
    (string | undefined)?,
    Fact['status']?,
  ][] = [
    ['seap', '4001', '2024-02-02', '100.00', TWO_SOURCE_WINNER],
    ['seap', '4002', '2022-03-03', '200.00', TWO_SOURCE_WINNER],
    [ARCHIVE, '4101', '2019-04-04', '50.00', TWO_SOURCE_WINNER],
    [ARCHIVE, '4102', '2018-01-01', null, TWO_SOURCE_WINNER],
    ['seap', '4201', '2023-07-07', '10.00', MIXED_SOURCE_WINNER],
    ['seap', '4202', '2021-05-05', '20.00', MIXED_SOURCE_WINNER],
    [ARCHIVE, '4211', '2023-07-07', '30.00', MIXED_SOURCE_WINNER, '4201'],
    [ARCHIVE, '4203', '2022-09-09', null, MIXED_SOURCE_WINNER, undefined, 'identity_review'],
    [ARCHIVE, '4204', null, '40.00', MIXED_SOURCE_WINNER],
    [ARCHIVE, '4212', '2023-08-08', '60.00', null, '4202'],
  ];
  for (const [source, pub, day, amount, code, matchPub, status] of sourceRecords) {
    await factSql({
      pub,
      contract: '1',
      amount,
      day,
      buyer: SOURCES_BUYER,
      source,
      ...(matchPub === undefined ? {} : { matchPub }),
      ...(status === undefined ? {} : { status }),
    }).execute(db);
    await publicationSql(pub, `Doua surse ${pub}`, day, source).execute(db);
    await winnerSql(pub, '1', 'w1', 1, code, source).execute(db);
  }
  for (const statement of [
    ...lotSql('1001', '1', 'L1', 1, 'Lotul 1'),
    ...lotSql('1001', '1', 'L2', 2, 'Lotul 2'),
  ])
    await statement.execute(db);
  await sql`insert into procurement_v3.ca_contract_identity (source_name, publication_id, contract_id,
      contract_kind, match_id, match_status, match_method, identity_status, current_status, is_current,
      review_reasons, members, gap_to_predecessor, chain_history_incomplete, chain_order_unverified)
    values ('seap', '900', '1', 'plain_contract', 'ca:900:1', 'linked', 'anchor', 'eligible', 'superseded',
        false, '{}', 2, false, false, false),
      ('seap', '901', '1', 'plain_contract', 'ca:900:1', 'linked', 'anchor', 'eligible', 'eligible', true, '{}',
        2, false, false, false)`.execute(db);

  // Volume for the plan and timing checks: 20,000 records of one buyer, a winner and a lot each.
  await sql`
    insert into procurement_v3.ca_publications (source_name, publication_id, family, public_id, raw_item_ref,
      raw_item_key, source_url, notice_no_status, title, listing_status, publication_at_status, publication_day,
      chain_reference, procedure_id_status, category_code_status, list_value_status, list_view_agree,
      list_view_differences, buyer_fiscal_code_status, expected_rule_version, part_summary, list_payload_key)
    select 'seap', 'b' || g, 'ca', 'pub-b' || g, 100000 + g, 'raw-b' || g, 'https://e-licitatie.example/ca/b' || g,
      'valid', 'Titlu ' || g, 'listed', 'valid', date '2021-01-01' + (g % 2000), 'chain-b' || g, 'valid', 'valid',
      'valid', 'agree', '{}', 'valid', 'r1', '{}'::jsonb, 'payload-b' || g
    from generate_series(1, 20000) g`.execute(db);
  await sql`
    insert into procurement_v3.ca_money_facts (source_name, match_id, value_kind, contract_kind, current_status,
      head_status, current_publication_id, current_contract_id, evidence_publication_id, evidence_contract_id,
      native_amount, currency_id, reported_ron, amount_source, additive_ron, vat_basis, conclusion_day,
      publication_day, procedure_id, buyer_code, category_code, members, flag_page_value, flag_list_value,
      flag_foreign_lei_equivalent, flag_zero, flag_negative, flag_currency_unknown, flag_rate_unknown,
      flag_native_ron_disagrees, flag_unverified_head, flag_history_incomplete, flag_kind_unknown,
      flag_change_carried)
    select 'seap', 'ca:b' || g || ':1', 'awarded', 'plain_contract', 'eligible', 'named_head', 'b' || g, '1',
      'b' || g, '1', g * 10, 1, g * 10, 'view_ron', g * 10, 'unknown', date '2021-01-01' + (g % 2000),
      date '2021-01-01' + (g % 2000), 'P' || g, ${BIG_BUYER}, '45000000-7', 1, false, false, false, false, false,
      false, false, false, false, false, false, false
    from generate_series(1, 20000) g`.execute(db);
  await sql`
    insert into procurement_v3.ca_contract_winners (source_name, publication_id, contract_id, winner_key,
      page_order, view_order, view_code_clean, view_code_status, page_code_clean, page_code_status, link_status,
      party_eligible)
    select 'seap', 'b' || g, '1', 'w1', 1, 1, ${GATE_WINNER}, 'valid', ${GATE_WINNER}, 'valid', 'linked', true
    from generate_series(1, 20000) g`.execute(db);
  await sql`
    insert into procurement_v3.ca_contract_lots (source_name, publication_id, contract_id, lot_id, lot_order,
      lot_no, lot_no_status)
    select 'seap', 'b' || g, '1', 'L1', 1, '1', 'valid' from generate_series(1, 20000) g`.execute(
    db
  );
  await sql`
    insert into procurement_v3.ca_contract_identity (source_name, publication_id, contract_id, contract_kind,
      match_id, match_status, match_method, identity_status, current_status, is_current, review_reasons, members,
      gap_to_predecessor, chain_history_incomplete, chain_order_unverified)
    select 'seap', 'b' || g, '1', 'plain_contract', 'ca:b' || g || ':1', 'single', 'none', 'eligible', 'eligible',
      true, '{}', 1, false, false, false
    from generate_series(1, 20000) g`.execute(db);
  await sql`analyze`.execute(db);
};

const connect = (uri: string): Kysely<ProdDatabase> =>
  new Kysely<ProdDatabase>({
    dialect: new PostgresDialect({ pool: new pg.Pool({ connectionString: uri, max: 2 }) }),
  });

const asRole = (role: string): string => {
  const uri = new URL(container?.getConnectionUri() ?? '');
  uri.username = role;
  uri.password = role;
  return uri.toString();
};

beforeAll(async () => {
  if (!dockerCliUp()) return;
  try {
    container = await new PostgreSqlContainer('postgres:18-alpine')
      .withDatabase('ca_views')
      .start();
  } catch (error) {
    console.warn(
      `Testcontainers runtime unavailable: ${error instanceof Error ? error.message : String(error)}`
    );
    return;
  }
  dockerAvailable = true;
  owner = connect(container.getConnectionUri());
  await load(owner);
  api = connect(asRole('ca_api'));
  noGrant = connect(asRole('ca_nogrant'));
  noNames = connect(asRole('ca_nonames'));
  noD6 = connect(asRole('ca_nod6'));
  deps = { repo: makeCaRecordsRepo(api, true) };
}, 240_000);

afterAll(async () => {
  await api?.destroy();
  await noGrant?.destroy();
  await noNames?.destroy();
  await noD6?.destroy();
  await owner?.destroy();
  await container?.stop();
});

// ── Plans: the reader rule, measured on the real barrier views ──────────────

const COMPUTED_RELATIONS = [
  'ca_contract_winners',
  'ca_contract_lots',
  'supplier_privacy',
  'onrc_current_profiles',
  'organizations',
  'ca_lots',
  'supplier_naming',
];

/** A node of `explain (format json)`: its keys are PostgreSQL's ("Node Type", "Relation Name", "Plans"). */
type PlanNode = Readonly<Record<string, unknown>>;

interface PlanRelation {
  readonly relation: string;
  readonly type: string;
  /** The node's index or recheck condition, when it has one. */
  readonly condition: string;
  /** Under a SubPlan or InitPlan (a computed column's probe), not the statement's own read. */
  readonly inSubplan: boolean;
}

/** Every relation a plan reads, and a `subplan` entry for each SubPlan or InitPlan node. */
const relationsOf = (node: PlanNode, out: PlanRelation[] = [], underSubplan = false) => {
  const relation = node['Relation Name'];
  const type = node['Node Type'];
  const parent = node['Parent Relationship'];
  const inSubplan = underSubplan || parent === 'SubPlan' || parent === 'InitPlan';
  if (parent === 'SubPlan' || parent === 'InitPlan')
    out.push({ relation: 'subplan', type: parent, condition: '', inSubplan });
  if (typeof relation === 'string') {
    const condition = node['Index Cond'] ?? node['Recheck Cond'];
    out.push({
      relation,
      type: typeof type === 'string' ? type : '',
      condition: typeof condition === 'string' ? condition : '',
      inSubplan,
    });
  }
  const children = node['Plans'];
  if (Array.isArray(children))
    for (const child of children as PlanNode[]) relationsOf(child, out, inSubplan);
  return out;
};

const planOf = async (statement: RawBuilder<unknown>) => {
  if (api === undefined) throw new Error('no database');
  const compiled = statement.compile(api);
  // EXPLAIN with the statement's own parameters (as the API sends them).
  const raw = await api.executeQuery<Record<string, unknown>>(
    CompiledQuery.raw(`explain (format json) ${compiled.sql}`, [...compiled.parameters])
  );
  const document = raw.rows[0]?.['QUERY PLAN'];
  const plan = Array.isArray(document)
    ? (document[0] as { Plan?: PlanNode } | undefined)?.Plan
    : undefined;
  if (plan === undefined) throw new Error('no plan');
  return relationsOf(plan);
};

const WINDOW = { from: '2021-01-01', to: null };

describe('reader rule 1 on the real views', () => {
  it('a keys page reads no computed column, for every sort', async () => {
    for (const sort of ['awardDayDesc', 'awardDayAsc', 'amountDesc'] as const) {
      const relations = await planOf(
        buyerKeysSql({ buyerCode: BIG_BUYER, window: WINDOW, sort, offset: 0, limit: 20 })
      );
      const names = relations.map((r) => r.relation);
      // The facts once (a computed column's subquery would read them again) and no subplan.
      expect(names.filter((name) => name === 'ca_money_facts')).toHaveLength(1);
      expect(names).not.toContain('subplan');
      for (const relation of COMPUTED_RELATIONS) expect(names).not.toContain(relation);
    }
  });

  it('the counts read no computed column', async () => {
    const names = (await planOf(buyerCountsSql(BIG_BUYER, WINDOW))).map((r) => r.relation);
    expect(names.filter((name) => name === 'ca_money_facts')).toHaveLength(1);
    expect(names).not.toContain('subplan');
    for (const relation of COMPUTED_RELATIONS) expect(names).not.toContain(relation);
  });

  it('a winner’s key-set page and counts read no computed column, from one source or two (PROC-4ZMQ)', async () => {
    const seap = {
      sourceName: 'seap',
      matchIds: Array.from({ length: 5000 }, (_v, i) => `ca:b${String(i + 1)}:1`),
    };
    const archive = {
      sourceName: ARCHIVE,
      matchIds: ['ca:4101:1', 'ca:4102:1', 'ca:4201:1', 'ca:4203:1'],
    };
    const statements = [{ sources: [seap] }, { sources: [archive, seap] }].flatMap((keys) => [
      keySetCountsSql(keys, WINDOW),
      ...(['awardDayDesc', 'awardDayAsc', 'amountDesc'] as const).map((sort) =>
        keySetPageSql({ keys, window: WINDOW, sort, offset: 0, limit: 50 })
      ),
    ]);
    for (const statement of statements) {
      const names = (await planOf(statement)).map((r) => r.relation);
      expect(names.filter((name) => name === 'ca_money_facts')).toHaveLength(1);
      expect(names).not.toContain('subplan');
      for (const relation of COMPUTED_RELATIONS) expect(names).not.toContain(relation);
    }
  });

  it('the plan check sees the slow shape (a computed column in the keys statement)', async () => {
    const relations = await planOf(sql`
      select r.source_name, r.match_id, r.winner_count from procurement_v3.ca_records_public r
      where r.buyer_code = ${BIG_BUYER} order by r.award_day desc limit 20`);
    expect(relations.map((r) => r.relation)).toContain('ca_contract_winners');
    // change_lei reads only ca_money_facts, so the check counts the facts and the subplans too.
    const change = (
      await planOf(sql`
      select r.source_name, r.match_id, r.change_lei from procurement_v3.ca_records_public r
      where r.buyer_code = ${BIG_BUYER} order by r.award_day desc limit 20`)
    ).map((r) => r.relation);
    expect(
      change.filter((name) => name === 'ca_money_facts').length > 1 || change.includes('subplan')
    ).toBe(true);
  });

  it('the rows step probes the facts by key, never a scan', async () => {
    const keys = Array.from({ length: 20 }, (_v, i) => `ca:b${String(i + 1)}:1`);
    const relations = await planOf(recordRowsSql('seap', keys));
    const facts = relations.filter((r) => r.relation === 'ca_money_facts');
    expect(facts.length).toBeGreaterThan(0);
    // Every read of the facts (the main row and each computed column's probe) is an index probe.
    for (const fact of facts) expect(fact.type).not.toBe('Seq Scan');
    // The statement's own read of the facts (not a computed column's probe) uses both key columns.
    const main = facts.filter((fact) => !fact.inSubplan);
    expect(main).toHaveLength(1);
    expect(main[0]?.condition).toContain('source_name');
    expect(main[0]?.condition).toContain('match_id');
  });

  it('the other by-key statements probe their tables by key, never a scan', async () => {
    const KEYED = [
      'ca_money_facts',
      'ca_contract_winners',
      'ca_contract_lots',
      'ca_contract_identity',
    ];
    const key = { sourceName: 'seap', matchId: 'ca:b7:1' };
    const keys = Array.from({ length: 20 }, (_v, i) => `ca:b${String(i + 1)}:1`);
    const statements = [
      awardDaySql(key),
      winnerRowsSql('seap', keys),
      lotRowsSql(key),
      currentKeySql({ sourceName: 'seap', publicationId: 'b7', contractId: '1' }),
    ];
    for (const statement of statements) {
      const relations = await planOf(statement);
      const keyed = relations.filter((r) => KEYED.includes(r.relation));
      expect(keyed.length).toBeGreaterThan(0);
      for (const read of keyed) expect(read.type, read.relation).not.toBe('Seq Scan');
    }
  });

  it('serves a large buyer’s pages within bounds', async () => {
    for (const sort of ['awardDayDesc', 'amountDesc'] as const)
      for (const page of [1, 50]) {
        const started = performance.now();
        const answer = (
          await listCaBuyerRecords(deps, { buyerFiscalCode: BIG_BUYER, sort, page, pageSize: 50 })
        )._unsafeUnwrap();
        const elapsed = performance.now() - started;
        expect(answer.items).toHaveLength(50);
        expect(answer.total).toBe(20000);
        expect(answer.depthLimited).toBe(true);
        // Loose: the slow shape evaluates every record's subqueries (seconds at this volume).
        expect(elapsed).toBeLessThan(3000);
      }
    const ordered = (
      await listCaBuyerRecords(deps, {
        buyerFiscalCode: BIG_BUYER,
        sort: 'amountDesc',
        page: 1,
        pageSize: 3,
      })
    )._unsafeUnwrap();
    expect(ordered.items.map((item) => item.amountLei)).toEqual([
      '200000.00',
      '199990.00',
      '199980.00',
    ]);
  });
});

// ── Records ─────────────────────────────────────────────────────────────────

describe('a buyer’s contract awards', () => {
  it('counts dated records from 2021 only, undated ones apart', async () => {
    const summary = (await caBuyerSummary(deps, { buyerFiscalCode: BUYER }))._unsafeUnwrap();
    // 1001, 1002, 1003, 1007, 900 dated from 2021; 1004 (2019) out; 1005 undated; 1006 superseded.
    expect(summary).toMatchObject({
      recordCount: 5,
      valuedCount: 4,
      identityReviewCount: 1,
      undatedCount: 1,
      window: { floor: '2021-01-01', from: '2021-01-01', to: null },
      dataAsOf: AS_OF,
      disclosureKey: AS_OF,
      buyer: { fiscalCode: BUYER, displayKind: 'authority', name: BUYER_NAME },
    });
    // A window asked from 2019 starts at the floor.
    const early = (
      await caBuyerSummary(deps, { buyerFiscalCode: BUYER, from: '2019-01-01', to: '2024-12-31' })
    )._unsafeUnwrap();
    expect(early.window.from).toBe('2021-01-01');
    expect(early.recordCount).toBe(3);
  });

  it('lists newest first, by key, with winners named through the names view', async () => {
    const page = (
      await listCaBuyerRecords(deps, { buyerFiscalCode: BUYER, page: 1, pageSize: 20 })
    )._unsafeUnwrap();
    expect(page.total).toBe(5);
    expect(page.hasMore).toBe(false);
    expect(page.items.map((item) => item.recordId)).toEqual([
      'seap:ca:900:1',
      'seap:ca:1001:1',
      'seap:ca:1002:1',
      'seap:ca:1003:1',
      'seap:ca:1007:1',
    ]);
    const [anchored, award, framework, review, withheld] = page.items;
    expect(award).toMatchObject({
      valueKind: 'awarded',
      contractKind: 'ordinary',
      additive: true,
      amountLei: '1000.50',
      changeLei: '120.00',
      changePublicationDay: '2025-09-09',
      awardDay: '2025-03-10',
      lotCount: 2,
      winnerCount: 1,
      title: 'Lucrari de reabilitare',
      buyer: { displayKind: 'authority', name: BUYER_NAME, countyCode: 'CJ', siruta: '54975' },
      winners: [
        {
          displayKind: 'company',
          fiscalCode: GATE_WINNER,
          name: 'ALFA CONSTRUCT SRL',
          disclosed: true,
        },
      ],
    });
    expect(anchored?.title).toBe('Reanuntare');
    expect(framework).toMatchObject({
      valueKind: 'framework_ceiling',
      contractKind: 'framework_agreement',
      flags: ['joint_win'],
      winners: [
        { displayKind: 'company', fiscalCode: GATE_WINNER, disclosed: true },
        // Outside the gate: masked, never a registry name.
        {
          displayKind: 'person_masked',
          fiscalCode: MASKED_WINNER,
          name: 'Io*** Po*****',
          disclosed: false,
        },
      ],
    });
    expect(review).toMatchObject({ status: 'identity_review', additive: false });
    // A code the names view withholds, a code with no names row and no code: none shows a code.
    expect(withheld?.winners).toEqual([
      { order: 1, displayKind: 'withheld', fiscalCode: null, name: null, disclosed: null },
      { order: 2, displayKind: 'withheld', fiscalCode: null, name: null, disclosed: null },
      { order: 3, displayKind: 'unidentified', fiscalCode: null, name: null, disclosed: null },
    ]);
    // The free-text rule withholds a title with an e-mail address.
    expect(withheld?.title).toBeNull();
    const raw = JSON.stringify(page);
    expect(raw).not.toContain(WITHHELD_WINNER);
    expect(raw).not.toContain(NO_NAMES_ROW_WINNER);
    expect(raw).not.toContain(SECRET_WINNER_NAME);
  });

  it('says when a window holds more than a list reaches, and refuses a page beyond it', async () => {
    const small = (
      await listCaBuyerRecords(deps, { buyerFiscalCode: BUYER, page: 1, pageSize: 5 })
    )._unsafeUnwrap();
    expect(small.depthLimited).toBe(false);
    expect(
      (
        await listCaBuyerRecords(deps, { buyerFiscalCode: BIG_BUYER, page: 201, pageSize: 50 })
      )._unsafeUnwrapErr()
    ).toMatchObject({ type: 'InvalidInput', field: 'page' });
    // The last reachable page, and a narrowed window that reaches the rest.
    const last = (
      await listCaBuyerRecords(deps, { buyerFiscalCode: BIG_BUYER, page: 200, pageSize: 50 })
    )._unsafeUnwrap();
    expect(last.items).toHaveLength(50);
    expect(last.hasMore).toBe(false);
    const narrowed = (
      await listCaBuyerRecords(deps, {
        buyerFiscalCode: BIG_BUYER,
        from: '2021-01-01',
        to: '2021-12-31',
        page: 1,
        pageSize: 5,
      })
    )._unsafeUnwrap();
    expect(narrowed.depthLimited).toBe(false);
    expect(narrowed.total).toBeLessThan(10000);
  });

  it('pages and sorts on plain columns', async () => {
    const asc = (
      await listCaBuyerRecords(deps, {
        buyerFiscalCode: BUYER,
        sort: 'awardDayAsc',
        page: 2,
        pageSize: 2,
      })
    )._unsafeUnwrap();
    expect(asc.items.map((item) => item.recordId)).toEqual(['seap:ca:1002:1', 'seap:ca:1001:1']);
    expect(asc.hasMore).toBe(true);
    const bad = await listCaBuyerRecords(deps, { buyerFiscalCode: BUYER, page: 1, pageSize: 51 });
    expect(bad._unsafeUnwrapErr()).toMatchObject({ type: 'InvalidInput', field: 'pageSize' });
  });

  it('never names a person buyer by code', async () => {
    const summary = (await caBuyerSummary(deps, { buyerFiscalCode: PERSON_BUYER }))._unsafeUnwrap();
    expect(summary.buyer.displayKind).toBe('person_masked');
    expect(summary.buyer.name).not.toBeNull();
    expect(summary.buyer.name).toContain('*');
    const page = (
      await listCaBuyerRecords(deps, { buyerFiscalCode: PERSON_BUYER, page: 1, pageSize: 5 })
    )._unsafeUnwrap();
    expect(page.items[0]?.buyer).toMatchObject({
      displayKind: 'person_masked',
      name: summary.buyer.name,
    });
    const raw = JSON.stringify([summary, page]);
    expect(raw).not.toContain(PERSON_REGISTRY_NAME);
    expect(raw).not.toContain('POPESCU');
  });

  it('names a buyer no registry names as the portal writes it, and says so', async () => {
    const summary = (await caBuyerSummary(deps, { buyerFiscalCode: PORTAL_BUYER }))._unsafeUnwrap();
    // The main portal's buyer row, not the archive's and not a supplier's with the same code.
    expect(summary.buyer).toMatchObject({
      displayKind: 'authority',
      name: PORTAL_NAME,
      nameSource: 'portal',
    });
    const page = (
      await listCaBuyerRecords(deps, { buyerFiscalCode: PORTAL_BUYER, page: 1, pageSize: 5 })
    )._unsafeUnwrap();
    expect(page.items[0]?.buyer).toMatchObject({ name: PORTAL_NAME, nameSource: 'portal' });
    // A registry name stays, whatever the portal writes.
    const named = (await caBuyerSummary(deps, { buyerFiscalCode: BUYER }))._unsafeUnwrap();
    expect(named.buyer).toMatchObject({ name: BUYER_NAME, nameSource: 'registry' });
  });

  it('takes no portal name the parties view masks, and none without its grant', async () => {
    const before = { displayKind: 'authority', name: MASKED_PORTAL_BUYER, nameSource: 'registry' };
    const masked = (
      await caBuyerSummary(deps, { buyerFiscalCode: MASKED_PORTAL_BUYER })
    )._unsafeUnwrap();
    expect(masked.buyer).toMatchObject(before);
    expect(JSON.stringify(masked)).not.toContain('CABINET');
    if (noNames === undefined) throw new Error('no database');
    const withoutGrant = (
      await caBuyerSummary(
        { repo: makeCaRecordsRepo(noNames, true) },
        { buyerFiscalCode: PORTAL_BUYER }
      )
    )._unsafeUnwrap();
    expect(withoutGrant.buyer).toMatchObject({ ...before, name: PORTAL_BUYER });
  });

  it('names no buyer it has no record for', async () => {
    const summary = (
      await caBuyerSummary(deps, { buyerFiscalCode: NO_RECORDS_BUYER })
    )._unsafeUnwrap();
    expect(summary).toMatchObject({
      recordCount: 0,
      undatedCount: 0,
      buyer: { displayKind: 'unknown', name: null },
    });
  });
});

describe('a winner code’s contract awards', () => {
  it('counts and lists a gate code’s records from 2021, a joint win included', async () => {
    const summary = (
      await caWinnerSummary(deps, { winnerFiscalCode: GATE_MASKED_WINNER })
    )._unsafeUnwrap();
    // 3001 and 3002 dated from 2021; 3003 (2020) out.
    expect(summary).toMatchObject({
      recordCount: 2,
      valuedCount: 2,
      identityReviewCount: 0,
      undatedCount: 0,
      dataAsOf: AS_OF,
      disclosureKey: AS_OF,
      winner: {
        order: null,
        displayKind: 'person_masked',
        fiscalCode: GATE_MASKED_WINNER,
        name: 'Ma*** Ga***',
        disclosed: true,
      },
    });
    const page = (
      await listCaWinnerRecords(deps, {
        winnerFiscalCode: GATE_MASKED_WINNER,
        page: 1,
        pageSize: 20,
      })
    )._unsafeUnwrap();
    expect(page.total).toBe(2);
    expect(page.items.map((item) => item.recordId)).toEqual(['seap:ca:3001:1', 'seap:ca:3002:1']);
    // The joint win shows both gate codes, the masked one by its masked name only.
    expect(page.items[1]?.winners).toEqual([
      {
        order: 1,
        displayKind: 'person_masked',
        fiscalCode: GATE_MASKED_WINNER,
        name: 'Ma*** Ga***',
        disclosed: true,
      },
      {
        order: 2,
        displayKind: 'company',
        fiscalCode: GATE_WINNER,
        name: 'ALFA CONSTRUCT SRL',
        disclosed: true,
      },
    ]);
  });

  it('pages a large gate code’s records within bounds, with undated and review records apart', async () => {
    const summary = (
      await caWinnerSummary(deps, { winnerFiscalCode: GATE_WINNER })
    )._unsafeUnwrap();
    // 1001, 1002, 1003 (review), 2001, 900, 3002 and the 20,000 volume records; 1004 (2019) out; 1005 undated.
    expect(summary).toMatchObject({
      recordCount: 20006,
      valuedCount: 20006,
      identityReviewCount: 1,
      undatedCount: 1,
    });
    for (const sort of ['awardDayDesc', 'amountDesc'] as const)
      for (const page of [1, 200]) {
        const started = performance.now();
        const answer = (
          await listCaWinnerRecords(deps, {
            winnerFiscalCode: GATE_WINNER,
            sort,
            page,
            pageSize: 50,
          })
        )._unsafeUnwrap();
        const elapsed = performance.now() - started;
        expect(answer.items).toHaveLength(50);
        expect(answer.total).toBe(20006);
        expect(answer.depthLimited).toBe(true);
        expect(elapsed).toBeLessThan(3000);
      }
    const window = (
      await listCaWinnerRecords(deps, {
        winnerFiscalCode: GATE_WINNER,
        from: '2025-03-10',
        to: '2025-03-10',
        sort: 'awardDayAsc',
        page: 1,
        pageSize: 50,
      })
    )._unsafeUnwrap();
    expect(new Set(window.items.map((item) => item.awardDay))).toEqual(new Set(['2025-03-10']));
    expect(window.items.map((item) => item.recordId)).toContain('seap:ca:1001:1');
    // Offsets are honoured: page 2 of 2 is rows 3-4 of a page of 4, and the last reachable page
    // says no more.
    const ids = async (page: number, pageSize: number) =>
      (
        await listCaWinnerRecords(deps, {
          winnerFiscalCode: GATE_WINNER,
          sort: 'awardDayAsc',
          page,
          pageSize,
        })
      )
        ._unsafeUnwrap()
        .items.map((item) => item.recordId);
    const four = await ids(1, 4);
    expect(await ids(2, 2)).toEqual(four.slice(2));
    expect(new Set([...four, ...(await ids(3, 2))]).size).toBe(6);
    const last = (
      await listCaWinnerRecords(deps, { winnerFiscalCode: GATE_WINNER, page: 200, pageSize: 50 })
    )._unsafeUnwrap();
    expect(last.hasMore).toBe(false);
    expect(
      (
        await listCaWinnerRecords(deps, { winnerFiscalCode: GATE_WINNER, page: 201, pageSize: 50 })
      )._unsafeUnwrapErr()
    ).toMatchObject({ type: 'InvalidInput', field: 'page' });
  });

  it('lists a registry-named code outside D6, shown with its registry name', async () => {
    const summary = (
      await caWinnerSummary(deps, { winnerFiscalCode: NAMED_OFF_GATE_WINNER })
    )._unsafeUnwrap();
    const shown = {
      order: null,
      displayKind: 'company',
      fiscalCode: NAMED_OFF_GATE_WINNER,
      name: 'BETA SERVICII SRL',
      disclosed: false,
    };
    // 3004 and 3006 (two winner rows of the same code: one record, counted once).
    expect(summary).toMatchObject({ recordCount: 2, undatedCount: 0, winner: shown });
    const page = (
      await listCaWinnerRecords(deps, {
        winnerFiscalCode: NAMED_OFF_GATE_WINNER,
        page: 1,
        pageSize: 5,
      })
    )._unsafeUnwrap();
    expect(page.items.map((item) => item.recordId)).toEqual(['seap:ca:3004:1', 'seap:ca:3006:1']);
    expect(page.total).toBe(2);
    expect(page.items[0]?.winners).toEqual([{ ...shown, order: 1 }]);
    expect(page.items[1]?.winners).toEqual([
      { ...shown, order: 1 },
      { ...shown, order: 2 },
    ]);
  });

  it('answers every code outside the gate with the same NotFound', async () => {
    const answers = [];
    // MASKED_WINNER and CODE_ONLY_OFF_GATE_WINNER are shown (code_shown) and have records, but are
    // outside D6 and not named.
    for (const code of [
      MASKED_WINNER,
      CODE_ONLY_OFF_GATE_WINNER,
      WITHHELD_WINNER,
      NO_NAMES_ROW_WINNER,
      UNKNOWN_WINNER,
    ]) {
      answers.push((await caWinnerSummary(deps, { winnerFiscalCode: code }))._unsafeUnwrapErr());
      answers.push(
        (
          await listCaWinnerRecords(deps, { winnerFiscalCode: code, page: 1, pageSize: 5 })
        )._unsafeUnwrapErr()
      );
    }
    for (const answer of answers)
      expect(answer).toEqual({
        type: 'NotFound',
        message: 'No published contract awards for this supplier code.',
        resource: 'contractAwardWinner',
      });
  });

  it('fails closed without the D6 view or the names view', async () => {
    if (noD6 === undefined || noNames === undefined) throw new Error('no database');
    for (const db of [noD6, noNames]) {
      const refused = (
        await caWinnerSummary(
          { repo: makeCaRecordsRepo(db, true) },
          { winnerFiscalCode: GATE_WINNER }
        )
      )._unsafeUnwrapErr();
      expect(refused).toMatchObject({ type: 'NotFound', resource: 'contractAwardWinner' });
    }
  });

  it('serves a code that also wins in the archive host, as release 2 publishes it (PROC-4ZMQ)', async () => {
    // seap 4001 and 4002 in the window; the archive's 4101 (2019) and 4102 (2018) before the floor.
    const summary = (
      await caWinnerSummary(deps, { winnerFiscalCode: TWO_SOURCE_WINNER })
    )._unsafeUnwrap();
    expect(summary).toMatchObject({
      recordCount: 2,
      valuedCount: 2,
      identityReviewCount: 0,
      undatedCount: 0,
      winner: { fiscalCode: TWO_SOURCE_WINNER, name: 'DOUA SURSE SRL', disclosed: true },
    });
    const page = (
      await listCaWinnerRecords(deps, {
        winnerFiscalCode: TWO_SOURCE_WINNER,
        page: 1,
        pageSize: 20,
      })
    )._unsafeUnwrap();
    expect(page.total).toBe(2);
    expect(page.items.map((item) => item.recordId)).toEqual(['seap:ca:4001:1', 'seap:ca:4002:1']);
  });

  it('orders and pages a code’s records across both sources, one total order (PROC-4ZMQ)', async () => {
    const A = `${ARCHIVE}:ca:4201:1`;
    const S = 'seap:ca:4201:1';
    const A3 = `${ARCHIVE}:ca:4203:1`;
    const S2 = 'seap:ca:4202:1';
    // In the window: both 4201s (2023-07-07, one match id in each source), the archive's 4203 (no value,
    // under review) and seap's 4202; the archive's 4204 is undated; the archive's 4212 (ca:4202:1) is not
    // the code's.
    const summary = (
      await caWinnerSummary(deps, { winnerFiscalCode: MIXED_SOURCE_WINNER })
    )._unsafeUnwrap();
    expect(summary).toMatchObject({
      recordCount: 4,
      valuedCount: 3,
      identityReviewCount: 1,
      undatedCount: 1,
    });
    // An explicit window across sources: from and to inclusive, the archive's review record alone in 2022;
    // both 4201s on the window's last day.
    for (const [from, to, ids, review] of [
      ['2022-01-01', '2022-12-31', [A3], 1],
      ['2023-01-01', '2023-07-07', [A, S], 0],
    ] as const) {
      const inWindow = (
        await caWinnerSummary(deps, { winnerFiscalCode: MIXED_SOURCE_WINNER, from, to })
      )._unsafeUnwrap();
      expect(inWindow).toMatchObject({
        recordCount: ids.length,
        identityReviewCount: review,
        undatedCount: 1,
      });
      const listed = (
        await listCaWinnerRecords(deps, {
          winnerFiscalCode: MIXED_SOURCE_WINNER,
          from,
          to,
          page: 1,
          pageSize: 20,
        })
      )._unsafeUnwrap();
      expect(listed.total).toBe(ids.length);
      expect(listed.items.map((item) => item.recordId)).toEqual(ids);
    }
    // A tie on the sort key breaks by (source_name, match_id): the archive host sorts first.
    const expected = {
      awardDayDesc: [A, S, A3, S2],
      awardDayAsc: [S2, A3, A, S],
      amountDesc: [A, S2, S, A3],
    } as const;
    for (const sort of ['awardDayDesc', 'awardDayAsc', 'amountDesc'] as const) {
      const all = (
        await listCaWinnerRecords(deps, {
          winnerFiscalCode: MIXED_SOURCE_WINNER,
          sort,
          page: 1,
          pageSize: 20,
        })
      )._unsafeUnwrap();
      expect(all.total).toBe(4);
      expect(all.hasMore).toBe(false);
      expect(all.items.map((item) => item.recordId)).toEqual(expected[sort]);
      // Every page boundary: one record a page, and three a page (the second page holds the last one).
      const ones: string[] = [];
      for (const page of [1, 2, 3, 4]) {
        const answer = (
          await listCaWinnerRecords(deps, {
            winnerFiscalCode: MIXED_SOURCE_WINNER,
            sort,
            page,
            pageSize: 1,
          })
        )._unsafeUnwrap();
        expect(answer.total).toBe(4);
        expect(answer.hasMore).toBe(page < 4);
        ones.push(...answer.items.map((item) => item.recordId));
      }
      expect(ones).toEqual(expected[sort]);
      const past = (
        await listCaWinnerRecords(deps, {
          winnerFiscalCode: MIXED_SOURCE_WINNER,
          sort,
          page: 5,
          pageSize: 1,
        })
      )._unsafeUnwrap();
      expect(past.items).toEqual([]);
      expect(past.hasMore).toBe(false);
      const threes = await Promise.all(
        [1, 2].map(async (page) =>
          (
            await listCaWinnerRecords(deps, {
              winnerFiscalCode: MIXED_SOURCE_WINNER,
              sort,
              page,
              pageSize: 3,
            })
          )._unsafeUnwrap()
        )
      );
      expect(threes.map((answer) => answer.items.length)).toEqual([3, 1]);
      expect(threes.map((answer) => answer.hasMore)).toEqual([true, false]);
      expect(threes.flatMap((answer) => answer.items.map((item) => item.recordId))).toEqual(
        expected[sort]
      );
    }
    // Each source's record of the shared match id is its own record, with its own winner.
    const page = (
      await listCaWinnerRecords(deps, {
        winnerFiscalCode: MIXED_SOURCE_WINNER,
        page: 1,
        pageSize: 2,
      })
    )._unsafeUnwrap();
    expect(page.items.map((item) => item.winners.map((w) => w.fiscalCode))).toEqual([
      [MIXED_SOURCE_WINNER],
      [MIXED_SOURCE_WINNER],
    ]);
  });

  it('refuses a malformed code before any read', async () => {
    for (const code of ['RO123456', '0123456', '1960101123456', 'x'])
      expect(
        (await caWinnerSummary(deps, { winnerFiscalCode: code }))._unsafeUnwrapErr()
      ).toMatchObject({ type: 'InvalidInput', field: 'winnerFiscalCode' });
  });
});

describe('money-build record details for analysis records (PROC-KB0Z)', () => {
  it('reads each build id by its own key, a re-keyed one through the keys view, a gone one not at all', async () => {
    const ids = [
      'seap:ca:1001:1',
      // A joint award: no supplier is named.
      'seap:ca:3002:1',
      // An earlier appearance's id: the keys view gives today's key (ca:900:1).
      'seap:ca:901:1',
      // Winners withheld, without a names row, or unidentified: no supplier.
      'seap:ca:1007:1',
      // A person buyer: never named by code.
      'seap:ca:2001:1',
      // The archive host's records: one in the window (keyed ca:4201:1), one before the floor (2019).
      `${ARCHIVE}:ca:4201:1`,
      `${ARCHIVE}:ca:4101:1`,
      // Gone from the release, and not an id at all: absent.
      'seap:ca:999999:1',
      'not-an-id',
    ];
    const details = (await caMoneyRecordDetails(deps, ids))._unsafeUnwrap();
    expect([...details.keys()].sort()).toEqual(
      [
        'seap:ca:1001:1',
        'seap:ca:3002:1',
        'seap:ca:901:1',
        'seap:ca:1007:1',
        'seap:ca:2001:1',
        `${ARCHIVE}:ca:4201:1`,
      ].sort()
    );
    expect(details.get('seap:ca:1001:1')).toEqual({
      title: 'Lucrari de reabilitare',
      authorityCui: BUYER,
      authorityName: BUYER_NAME,
      supplierCui: GATE_WINNER,
      supplierName: 'ALFA CONSTRUCT SRL',
      supplierDisplayKind: 'company',
    });
    expect(details.get('seap:ca:3002:1')).toMatchObject({
      supplierCui: null,
      supplierName: null,
      supplierDisplayKind: null,
    });
    expect(details.get('seap:ca:901:1')).toMatchObject({
      title: 'Reanuntare',
      supplierCui: GATE_WINNER,
    });
    expect(details.get('seap:ca:1007:1')).toMatchObject({
      supplierCui: null,
      supplierName: null,
      supplierDisplayKind: null,
    });
    const person = details.get('seap:ca:2001:1');
    expect(person?.authorityCui).toBeNull();
    expect(person?.authorityName).toContain('*');
    expect(JSON.stringify([...details.values()])).not.toContain(PERSON_REGISTRY_NAME);
    expect(JSON.stringify([...details.values()])).not.toContain(SECRET_WINNER_NAME);
    expect(details.get(`${ARCHIVE}:ca:4201:1`)).toMatchObject({
      supplierCui: MIXED_SOURCE_WINNER,
      supplierName: 'SURSE MIXTE SRL',
    });
    // Before the floor: no details, as the single-record read refuses it.
    expect(details.has(`${ARCHIVE}:ca:4101:1`)).toBe(false);
  });

  it('reads many re-keyed appearances in one statement', async () => {
    if (api === undefined) throw new Error('no database');
    const rows = (
      await currentKeysSql([
        { sourceName: 'seap', publicationId: '901', contractId: '1' },
        { sourceName: 'seap', publicationId: '900', contractId: '1' },
        { sourceName: 'seap', publicationId: '999999', contractId: '1' },
      ]).execute(api)
    ).rows;
    expect(rows.map((row) => `${row.publication_id}->${row.match_id}`).sort()).toEqual([
      '900->ca:900:1',
      '901->ca:900:1',
    ]);
  });

  it('answers views that are off as not enabled, so the analysis lists the rows without details', async () => {
    if (api === undefined) throw new Error('no database');
    const off = await caMoneyRecordDetails({ repo: makeCaRecordsRepo(api, false) }, [
      'seap:ca:1001:1',
    ]);
    expect(off._unsafeUnwrapErr()).toMatchObject({
      type: 'ServiceUnavailable',
      reason: 'not_enabled',
    });
    // No id worth reading: no snapshot at all.
    expect((await caMoneyRecordDetails(deps, ['nope']))._unsafeUnwrap().size).toBe(0);
  });
});

describe('one contract award', () => {
  it('serves the record with its lots', async () => {
    const detail = (await getCaRecord(deps, 'seap:ca:1001:1'))._unsafeUnwrap();
    expect(detail.reanchored).toBe(false);
    expect(detail.record.recordId).toBe('seap:ca:1001:1');
    expect(detail.lots.map((lot) => [lot.lotOrder, lot.title])).toEqual([
      [1, 'Lotul 1'],
      [2, 'Lotul 2'],
    ]);
  });

  it('resolves an id from an earlier build through the keys view', async () => {
    const detail = (await getCaRecord(deps, 'seap:ca:901:1'))._unsafeUnwrap();
    expect(detail.reanchored).toBe(true);
    expect(detail.record.recordId).toBe('seap:ca:900:1');
  });

  it('refuses a record before the floor as outside the published window', async () => {
    const refused = (await getCaRecord(deps, 'seap:ca:1004:1'))._unsafeUnwrapErr();
    expect(refused).toMatchObject({ type: 'NotFound', resource: OUTSIDE_WINDOW_RESOURCE });
    // The refusal carries the release's floor, for the GraphQL extension.
    expect(outsideWindowFloor(refused)).toBe('2021-01-01');
    // No other error carries one.
    const absent = (await getCaRecord(deps, 'seap:ca:999999:1'))._unsafeUnwrapErr();
    expect(outsideWindowFloor(absent)).toBeNull();
  });

  it('serves an undated record, and refuses absent, superseded and malformed ids', async () => {
    expect((await getCaRecord(deps, 'seap:ca:1005:1'))._unsafeUnwrap().record.awardDay).toBeNull();
    for (const id of ['seap:ca:1006:1', 'seap:ca:9999:1'])
      expect((await getCaRecord(deps, id))._unsafeUnwrapErr()).toMatchObject({
        type: 'NotFound',
        resource: 'contractAward',
      });
    for (const id of ['seap:1001:1', "seap:ca:1001:1' or 1=1", 'x'])
      expect((await getCaRecord(deps, id))._unsafeUnwrapErr()).toMatchObject({
        type: 'InvalidInput',
      });
  });
});

describe('refusals', () => {
  it('answers unavailable, with no query of the views, without the grant', async () => {
    if (noGrant === undefined) throw new Error('no database');
    const refusedDeps = { repo: makeCaRecordsRepo(noGrant, true) };
    expect(
      (await caBuyerSummary(refusedDeps, { buyerFiscalCode: BUYER }))._unsafeUnwrapErr()
    ).toMatchObject({ type: 'ServiceUnavailable' });
    expect((await getCaRecord(refusedDeps, 'seap:ca:1001:1'))._unsafeUnwrapErr().type).toBe(
      'ServiceUnavailable'
    );
  });

  it('shows no winner code without the names view', async () => {
    if (noNames === undefined) throw new Error('no database');
    const page = (
      await listCaBuyerRecords(
        { repo: makeCaRecordsRepo(noNames, true) },
        { buyerFiscalCode: BUYER, page: 1, pageSize: 20 }
      )
    )._unsafeUnwrap();
    expect(page.disclosureKey).toBe('unavailable');
    const winners = page.items.flatMap((item) => item.winners);
    expect(winners.length).toBeGreaterThan(0);
    for (const winner of winners) expect(winner.fiscalCode).toBeNull();
    expect(JSON.stringify(page)).not.toContain(GATE_WINNER);
    expect(JSON.stringify(page)).not.toContain(MASKED_WINNER);
  });

  it('answers unavailable when switched off', async () => {
    if (api === undefined) throw new Error('no database');
    const off = { repo: makeCaRecordsRepo(api, false) };
    expect((await caBuyerSummary(off, { buyerFiscalCode: BUYER }))._unsafeUnwrapErr().type).toBe(
      'ServiceUnavailable'
    );
  });

  it('the API login cannot read the base tables', async () => {
    if (api === undefined) throw new Error('no database');
    await expect(
      sql`select 1 from procurement_v3.ca_money_facts limit 1`.execute(api)
    ).rejects.toMatchObject({ code: '42501' });
  });
});

// ── The published floor (PROC-ACX6) ─────────────────────────────────────────

describe('foreign contract-award winners (PROC-7MDE)', () => {
  const ownerDb = (): Kysely<ProdDatabase> => {
    if (owner === undefined) throw new Error('no owner connection');
    return owner;
  };
  /** 1007's three winners, as served. */
  const winnersOf1007 = async () =>
    (await getCaRecord(deps, 'seap:ca:1007:1'))._unsafeUnwrap().record.winners;
  // The fixture's own winners view, with the two trailing columns the data side adds (from the
  // winner's own row).
  const start = CA_PUBLIC_VIEWS_DDL.indexOf('create view procurement_v3.ca_record_winners_public');
  const end = CA_PUBLIC_VIEWS_DDL.indexOf(';', start);
  const winnersView = CA_PUBLIC_VIEWS_DDL.slice(start, end)
    .replace('create view', 'create or replace view')
    .replace(
      'end as supplier_disclosed',
      'end as supplier_disclosed, w.foreign_country, w.foreign_name'
    );

  it('serves a code-less winner unidentified while the view has no foreign columns', async () => {
    expect((await winnersOf1007())[2]).toEqual({
      order: 3,
      displayKind: 'unidentified',
      fiscalCode: null,
      name: null,
      disclosed: null,
    });
  });

  it('serves a code-less winner with a foreign country and its published name once the view has them', async () => {
    expect(winnersView).toContain('w.foreign_country, w.foreign_name');
    await sql`alter table procurement_v3.ca_contract_winners add column foreign_country text,
      add column foreign_name text`.execute(ownerDb());
    try {
      // One of the two columns in the view only: the server reads neither (both or none).
      await sql
        .raw(winnersView.replace('w.foreign_country, w.foreign_name', 'w.foreign_country'))
        .execute(ownerDb());
      await sql`update procurement_v3.ca_contract_winners set foreign_country = 'TR',
        foreign_name = 'Anadolu Insaat A.S.' where publication_id = '1007' and winner_key = 'w3'`.execute(
        ownerDb()
      );
      expect((await winnersOf1007())[2]?.displayKind).toBe('unidentified');
      await sql.raw(winnersView).execute(ownerDb());
      await sql`update procurement_v3.ca_contract_winners set foreign_country = null,
        foreign_name = null where publication_id = '1007' and winner_key = 'w3'`.execute(ownerDb());
      const setW3 = (country: string | null, name: string | null) =>
        sql`update procurement_v3.ca_contract_winners set foreign_country = ${country},
          foreign_name = ${name} where publication_id = '1007' and winner_key = 'w3'`.execute(
          ownerDb()
        );
      // Present, but null on this row: still unidentified.
      expect((await winnersOf1007())[2]?.displayKind).toBe('unidentified');
      await setW3('TR', '  Anadolu Insaat A.S.  ');
      const served = await winnersOf1007();
      expect(served[2]).toEqual({
        order: 3,
        displayKind: 'foreign',
        fiscalCode: null,
        name: 'Anadolu Insaat A.S.',
        disclosed: null,
        country: 'TR',
      });
      // The coded winners are unchanged by the columns.
      expect(served.slice(0, 2).map((w) => w.displayKind)).toEqual(['withheld', 'withheld']);
      // A name holding a tax or personal number is not served; the country still is.
      await setW3('PL', 'Jan Kowalski NIP 1234567890');
      expect((await winnersOf1007())[2]).toMatchObject({
        displayKind: 'foreign',
        name: null,
        country: 'PL',
      });
      // No country (or Romania, or not an ISO code): nothing is shown, the name included.
      for (const country of [null, 'RO', 'tr', 'TUR']) {
        await setW3(country, 'Anadolu Insaat A.S.');
        expect((await winnersOf1007())[2]).toEqual({
          order: 3,
          displayKind: 'unidentified',
          fiscalCode: null,
          name: null,
          disclosed: null,
        });
      }
    } finally {
      // The original view without the columns cannot replace one with them: drop and recreate.
      await sql`drop view procurement_v3.ca_record_winners_public`.execute(ownerDb());
      await sql.raw(CA_PUBLIC_VIEWS_DDL.slice(start, end)).execute(ownerDb());
      await sql`grant select on procurement_v3.ca_record_winners_public to ca_api, ca_nonames, ca_nod6`.execute(
        ownerDb()
      );
      await sql`alter table procurement_v3.ca_contract_winners drop column foreign_country,
        drop column foreign_name`.execute(ownerDb());
    }
    expect((await winnersOf1007())[2]?.displayKind).toBe('unidentified');
  });
});

describe('the partners of a joint award (ca_record_winners_public.group_partner)', () => {
  const ownerDb = (): Kysely<ProdDatabase> => {
    if (owner === undefined) throw new Error('no owner connection');
    return owner;
  };
  const start = CA_PUBLIC_VIEWS_DDL.indexOf('create view procurement_v3.ca_record_winners_public');
  const end = CA_PUBLIC_VIEWS_DDL.indexOf(';', start);
  const view = CA_PUBLIC_VIEWS_DDL.slice(start, end);
  // The fixture's own winners view, with the trailing column the data side adds.
  const marked = view
    .replace('create view', 'create or replace view')
    .replace(
      'end as supplier_disclosed',
      "end as supplier_disclosed, w.winner_key = 'w3' as group_partner"
    );
  const query = `query($id: ID!) { procurementContractAward(recordId: $id) {
    record { winners { order displayKind groupPartner } } } }`;
  const read = async () => {
    const schema = makeExecutableSchema({
      typeDefs: ['scalar Date', 'scalar DateTime', 'type Query { _: Boolean }', caRecordsTypeDefs],
      resolvers: makeCaRecordsResolvers(deps),
    });
    const award = (await getCaRecord(deps, 'seap:ca:1007:1'))._unsafeUnwrap();
    const answer = await graphql({
      schema,
      source: query,
      variableValues: { id: 'seap:ca:1007:1' },
    });
    expect(answer.errors).toBeUndefined();
    const tool = makeCaRecordsMcpTools(deps).find(
      (t) => t.name === 'get_procurement_contract_award'
    )!;
    const output = await tool.handler({ recordId: 'seap:ca:1007:1' });
    const data = answer.data as unknown as {
      procurementContractAward: { record: { winners: { groupPartner: boolean | null }[] } };
    };
    const { item } = output as unknown as {
      item: { record: { winners: { groupPartner?: boolean }[] } };
    };
    return {
      winners: award.record.winners,
      graphql: data.procurementContractAward.record.winners.map((w) => w.groupPartner),
      tool: item.record.winners.map((w) => w.groupPartner),
    };
  };

  it('is null while the view has no such column, then true for a partner and false for a winner', async () => {
    const before = await read();
    expect(before.graphql).toEqual([null, null, null]);
    expect(before.tool).toEqual([undefined, undefined, undefined]);
    try {
      expect(marked).toContain('as group_partner');
      await sql.raw(marked).execute(ownerDb());
      const after = await read();
      expect(after.graphql).toEqual([false, false, true]);
      expect(after.tool).toEqual([false, false, true]);
      // Nothing else about a winner changes (`toEqual` passes over an undefined key).
      expect(after.winners.map((w) => ({ ...w, groupPartner: undefined }))).toEqual(before.winners);
    } finally {
      await sql`drop view procurement_v3.ca_record_winners_public`.execute(ownerDb());
      await sql.raw(view).execute(ownerDb());
      await sql`grant select on procurement_v3.ca_record_winners_public to ca_api, ca_nonames, ca_nod6`.execute(
        ownerDb()
      );
    }
    expect((await read()).graphql).toEqual([null, null, null]);
  });
});

describe('the number of offers (ca_records_public.offers_received)', () => {
  const ownerDb = (): Kysely<ProdDatabase> => {
    if (owner === undefined) throw new Error('no owner connection');
    return owner;
  };
  // The fixture's own records view, with the trailing column the data side adds (its 20261224T140000).
  const start = CA_PUBLIC_VIEWS_DDL.indexOf('create view procurement_v3.ca_records_public');
  const end = CA_PUBLIC_VIEWS_DDL.indexOf(';', start);
  const view = CA_PUBLIC_VIEWS_DDL.slice(start, end);
  const withOffers = view.replace('create view', 'create or replace view').replace(
    /::integer as lot_count\n +from procurement_v3\.ca_money_facts f\n/u,
    `::integer as lot_count,
      (select nullif(o.view_offers_received, 0) from procurement_v3.ca_contracts o
        where o.source_name = f.source_name and o.publication_id = f.current_publication_id
          and o.contract_id = f.current_contract_id and o.superseded_at is null) as offers_received
      from procurement_v3.ca_money_facts f\n`
  );
  const RECORD = 'seap:ca:1007:1';
  /** The offers of 1007 in the detail and in the buyer's list, over the API's own login. */
  const served = async () => {
    const detail = (await getCaRecord(deps, RECORD))._unsafeUnwrap().record;
    const page = (
      await listCaBuyerRecords(deps, { buyerFiscalCode: BUYER, page: 1, pageSize: 50 })
    )._unsafeUnwrap();
    const listed = page.items.find((item) => item.recordId === RECORD);
    expect(page.items.length).toBeGreaterThan(1);
    expect(listed).toEqual(detail);
    return [detail.offersReceived, detail.offersReceivedNote];
  };

  it('serves lists and details without the column, and the published number once the view has it', async () => {
    expect(await served()).toEqual([null, null]);
    expect(withOffers).toContain('as offers_received');
    await sql`create table procurement_v3.ca_contracts (source_name text, publication_id text,
      contract_id text, view_offers_received integer, superseded_at timestamptz)`.execute(
      ownerDb()
    );
    try {
      await sql.raw(withOffers).execute(ownerDb());
      // The column is there; the contract has no number.
      expect(await served()).toEqual([null, null]);
      await sql`insert into procurement_v3.ca_contracts values
        ('seap', '1007', '1', 9, now()), ('seap', '1007', '1', 3, null), ('seap', '1007', '2', 7, null)`.execute(
        ownerDb()
      );
      expect(await served()).toEqual([3, null]);
      const setTo = (kind: string, offers: number) =>
        Promise.all([
          sql`update procurement_v3.ca_money_facts set contract_kind = ${kind}
            where match_id = 'ca:1007:1'`.execute(ownerDb()),
          sql`update procurement_v3.ca_contracts set view_offers_received = ${offers}
            where contract_id = '1' and superseded_at is null`.execute(ownerDb()),
        ]);
      await setTo('subsequent_contract', 4);
      expect(await served()).toEqual([4, 'often_framework_number']);
      await setTo('plain_contract', 0);
      expect(await served()).toEqual([null, null]);
    } finally {
      // A view cannot lose a column in place: drop and recreate it, with its rights.
      await sql`drop view procurement_v3.ca_records_public`.execute(ownerDb());
      await sql.raw(view).execute(ownerDb());
      await sql`grant select on procurement_v3.ca_records_public to ca_api, ca_nonames, ca_nod6`.execute(
        ownerDb()
      );
      await sql`drop table procurement_v3.ca_contracts`.execute(ownerDb());
    }
    expect(await served()).toEqual([null, null]);
  });
});

describe('the floor a release publishes (da_release.ca_award_day_from)', () => {
  const ownerDb = (): Kysely<ProdDatabase> => {
    if (owner === undefined) throw new Error('no owner connection');
    return owner;
  };
  const setFloor = async (day: string | null): Promise<void> => {
    await sql`update procurement_v3.da_release set ca_award_day_from = ${day}::date`.execute(
      ownerDb()
    );
  };
  /** The buyer's summary window and count, 1004's by-id answer, and the masked gate code's count. */
  const observe = async () => {
    const summary = (await caBuyerSummary(deps, { buyerFiscalCode: BUYER }))._unsafeUnwrap();
    const byId = await getCaRecord(deps, 'seap:ca:1004:1');
    const winner = (
      await caWinnerSummary(deps, { winnerFiscalCode: GATE_MASKED_WINNER })
    )._unsafeUnwrap();
    return {
      floor: summary.window.floor,
      from: summary.window.from,
      buyerCount: summary.recordCount,
      winnerCount: winner.recordCount,
      winnerFloor: winner.window.floor,
      record1004: byId.isOk() ? 'served' : byId.error.message,
    };
  };
  const RELEASE_1 = {
    floor: '2021-01-01',
    from: '2021-01-01',
    buyerCount: 5,
    winnerCount: 2,
    winnerFloor: '2021-01-01',
    record1004: 'Contract award is outside the published window (award day from 2021-01-01).',
  };

  it('serves 2021-01-01 without the column, without its grant, and while it is null', async () => {
    // No column (release 1 as deployed).
    expect(await observe()).toEqual(RELEASE_1);
    await sql`alter table procurement_v3.da_release add column ca_award_day_from date`.execute(
      ownerDb()
    );
    try {
      // The column, published, but not granted to the API: the read still succeeds.
      await setFloor('2018-01-01');
      expect(await observe()).toEqual(RELEASE_1);
      // Granted, but null (release 1's row).
      await sql`grant select (ca_award_day_from) on procurement_v3.da_release to ca_api`.execute(
        ownerDb()
      );
      await setFloor(null);
      expect(await observe()).toEqual(RELEASE_1);

      // Granted and published: 2018 on. 1004 (2019) and 3003 (2020) are inside the window.
      await setFloor('2018-01-01');
      expect(await observe()).toEqual({
        floor: '2018-01-01',
        from: '2018-01-01',
        buyerCount: 6,
        winnerCount: 3,
        winnerFloor: '2018-01-01',
        record1004: 'served',
      });
      // An asked start after the floor is kept; one before it is raised to it.
      const asked = (
        await caBuyerSummary(deps, { buyerFiscalCode: BUYER, from: '2019-06-01' })
      )._unsafeUnwrap();
      expect([asked.window, asked.recordCount]).toEqual([
        { floor: '2018-01-01', from: '2019-06-01', to: null },
        5,
      ]);
      const early = (
        await caBuyerSummary(deps, { buyerFiscalCode: BUYER, from: '2010-01-01' })
      )._unsafeUnwrap();
      expect(early.window.from).toBe('2018-01-01');
      // A floor after a record's award day: its refusal carries the published floor.
      await setFloor('2019-06-01');
      const refused = (await getCaRecord(deps, 'seap:ca:1004:1'))._unsafeUnwrapErr();
      expect(outsideWindowFloor(refused)).toBe('2019-06-01');
      await setFloor('2018-01-01');
      const list = (
        await listCaBuyerRecords(deps, {
          buyerFiscalCode: BUYER,
          sort: 'awardDayAsc',
          page: 1,
          pageSize: 20,
        })
      )._unsafeUnwrap();
      expect(list.items[0]?.recordId).toBe('seap:ca:1004:1');
      expect(list.window.floor).toBe('2018-01-01');

      // A later floor: 1004 (2019) is outside, refused with that floor's day; 3003 (2020) is in.
      await setFloor('2020-01-01');
      expect(await observe()).toEqual({
        floor: '2020-01-01',
        from: '2020-01-01',
        buyerCount: 5,
        winnerCount: 3,
        winnerFloor: '2020-01-01',
        record1004: 'Contract award is outside the published window (award day from 2020-01-01).',
      });

      // Sol round 1: the winner list and a re-anchored id take the published floor too.
      const won = (
        await listCaWinnerRecords(deps, {
          winnerFiscalCode: GATE_MASKED_WINNER,
          sort: 'awardDayAsc',
          page: 1,
          pageSize: 20,
        })
      )._unsafeUnwrap();
      expect([won.window.floor, won.total, won.items[0]?.recordId]).toEqual([
        '2020-01-01',
        3,
        'seap:ca:3003:1',
      ]);
      await setFloor('2026-01-01');
      const reanchored = (await getCaRecord(deps, 'seap:ca:901:1'))._unsafeUnwrapErr();
      expect(reanchored).toMatchObject({ type: 'NotFound', resource: OUTSIDE_WINDOW_RESOURCE });
      expect(outsideWindowFloor(reanchored)).toBe('2026-01-01');
      expect(reanchored.message).toContain('2026-01-01');
      // A day to_char overflows on (past the timestamp range), one before the era, or an infinite
      // one is no floor: the fallback serves.
      for (const day of ['500000-01-01', '2018-01-01 BC', 'infinity']) {
        await setFloor(day);
        expect(await observe(), day).toEqual(RELEASE_1);
      }

      // REST, GraphQL and MCP show the same floor.
      await setFloor('2018-01-01');
      const rest = fastifyLib();
      await rest.register(makeCaRecordsRestPlugin(deps), {
        prefix: '/api/v1/procurement/contract-awards',
      });
      try {
        const summary = await rest.inject({
          url: `/api/v1/procurement/contract-awards/buyer-summary?buyerFiscalCode=${BUYER}`,
        });
        expect(summary.json()).toMatchObject({
          ok: true,
          data: { recordCount: 6 },
          meta: { window: { floor: '2018-01-01', from: '2018-01-01' } },
        });
        const byId = await rest.inject({
          url: '/api/v1/procurement/contract-awards/records/lookup?recordId=seap:ca:1004:1',
        });
        expect(byId.statusCode).toBe(200);
      } finally {
        await rest.close();
      }
      const { typeDefs } = mergeGraphqlSlices(baseTypeDefs, [
        { source: 'procurement', typeDefs: caRecordsTypeDefs },
      ]);
      const graphql = fastifyLib({ logger: false });
      await graphql.register(
        makeGraphQLPlugin({
          schema: [typeDefs],
          resolvers: [{ ...scalarResolvers, ...makeCaRecordsResolvers(deps) }],
          isProduction: false,
          enableGraphiQL: false,
        })
      );
      try {
        const res = await graphql.inject({
          method: 'POST',
          url: '/graphql',
          headers: { 'content-type': 'application/json' },
          payload: JSON.stringify({
            query: `{ procurementContractAwardSummary(buyerFiscalCode: "${BUYER}") { recordCount window { floor from } } }`,
          }),
        });
        expect(res.json()).toEqual({
          data: {
            procurementContractAwardSummary: {
              recordCount: 6,
              window: { floor: '2018-01-01', from: '2018-01-01' },
            },
          },
        });
      } finally {
        await graphql.close();
      }
      const dispatcher = createMcpHttpDispatcher(() =>
        createKernelMcpServer(makeCaRecordsMcpTools(deps))
      );
      const response = (await dispatcher.dispatch({
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/call',
        params: {
          name: 'get_procurement_contract_award_summary',
          arguments: { buyerFiscalCode: BUYER },
        },
      })) as { result?: { structuredContent?: Record<string, unknown> } };
      await dispatcher.close();
      expect(response.result?.structuredContent).toMatchObject({
        ok: true,
        item: { recordCount: 6, window: { floor: '2018-01-01', from: '2018-01-01' } },
      });

      // A login without the column grant keeps the fallback while the release publishes 2018.
      await sql`revoke select (ca_award_day_from) on procurement_v3.da_release from ca_api`.execute(
        ownerDb()
      );
      expect(await observe()).toEqual(RELEASE_1);
    } finally {
      await sql`alter table procurement_v3.da_release drop column if exists ca_award_day_from`.execute(
        ownerDb()
      );
    }
    // A dropped column reads as no column.
    expect(await observe()).toEqual(RELEASE_1);
  });
});

describe('REST', () => {
  it('serves the same answers under /api/v1/procurement/contract-awards', async () => {
    const app = fastifyLib();
    await app.register(makeCaRecordsRestPlugin(deps), {
      prefix: '/api/v1/procurement/contract-awards',
    });
    try {
      const summary = await app.inject({
        url: `/api/v1/procurement/contract-awards/buyer-summary?buyerFiscalCode=${BUYER}`,
      });
      expect(summary.statusCode).toBe(200);
      expect(summary.headers['cache-control']).toBe('no-store');
      expect(summary.json()).toMatchObject({ ok: true, data: { recordCount: 5 } });
      const records = await app.inject({
        url: `/api/v1/procurement/contract-awards/records?buyerFiscalCode=${BUYER}&pageSize=2`,
      });
      expect(records.json()).toMatchObject({
        ok: true,
        meta: { page: { total: 5 }, hasMore: true },
      });
      const outside = await app.inject({
        url: '/api/v1/procurement/contract-awards/records/lookup?recordId=seap:ca:1004:1',
      });
      expect(outside.statusCode).toBe(404);
      expect(outside.json()).toMatchObject({ resource: OUTSIDE_WINDOW_RESOURCE });
      const unknown = await app.inject({
        url: `/api/v1/procurement/contract-awards/records?buyerFiscalCode=${BUYER}&winnerCount=2`,
      });
      expect(unknown.statusCode).toBe(400);
      const winnerSummary = await app.inject({
        url: `/api/v1/procurement/contract-awards/winner-summary?winnerFiscalCode=${GATE_MASKED_WINNER}`,
      });
      expect(winnerSummary.headers['cache-control']).toBe('no-store');
      expect(winnerSummary.json()).toMatchObject({
        ok: true,
        data: { recordCount: 2, winner: { displayKind: 'person_masked' } },
      });
      const winnerRecords = await app.inject({
        url: `/api/v1/procurement/contract-awards/winner-records?winnerFiscalCode=${GATE_MASKED_WINNER}&pageSize=1`,
      });
      expect(winnerRecords.json()).toMatchObject({
        ok: true,
        meta: { page: { total: 2 }, hasMore: true },
      });
      const outsideGate = await app.inject({
        url: `/api/v1/procurement/contract-awards/winner-records?winnerFiscalCode=${MASKED_WINNER}`,
      });
      expect(outsideGate.statusCode).toBe(404);
      expect(outsideGate.json()).toMatchObject({ resource: 'contractAwardWinner' });
    } finally {
      await app.close();
    }
  });
});

describe('GraphQL', () => {
  it('serves the new root fields over the real views', async () => {
    const { typeDefs } = mergeGraphqlSlices(baseTypeDefs, [
      { source: 'procurement', typeDefs: caRecordsTypeDefs },
    ]);
    const app = fastifyLib({ logger: false });
    await app.register(
      makeGraphQLPlugin({
        schema: [typeDefs],
        resolvers: [{ ...scalarResolvers, ...makeCaRecordsResolvers(deps) }],
        isProduction: false,
        enableGraphiQL: false,
      })
    );
    await app.ready();
    const gql = async (query: string) => {
      const res = await app.inject({
        method: 'POST',
        url: '/graphql',
        headers: { 'content-type': 'application/json' },
        payload: JSON.stringify({ query }),
      });
      return {
        body: res.json<{
          data?: Record<string, unknown> | null;
          errors?: { extensions?: Record<string, unknown> }[];
        }>(),
        cacheControl: res.headers['cache-control'],
      };
    };
    try {
      const summary =
        await gql(`{ procurementContractAwardSummary(buyerFiscalCode: "${BUYER}", from: "2019-01-01") {
        recordCount undatedCount window { floor from } buyer { displayKind name } } }`);
      // Every root is no-store, even with no winner selected.
      expect(summary.cacheControl).toBe('no-store');
      expect(summary.body.data).toEqual({
        procurementContractAwardSummary: {
          recordCount: 5,
          undatedCount: 1,
          window: { floor: '2021-01-01', from: '2021-01-01' },
          buyer: { displayKind: 'authority', name: BUYER_NAME },
        },
      });
      const page =
        await gql(`{ procurementContractAwards(buyerFiscalCode: "${BUYER}", sort: awardDayAsc, pageSize: 5) {
        total items { recordId awardDay flags winners { displayKind fiscalCode name disclosed } } } }`);
      expect(page.body.errors).toBeUndefined();
      // A named winner makes the answer never cacheable.
      expect(page.cacheControl).toBe('no-store');
      expect(JSON.stringify(page.body)).not.toContain(WITHHELD_WINNER);
      const outside = await gql(
        '{ procurementContractAward(recordId: "seap:ca:1004:1") { record { recordId } } }'
      );
      expect(outside.body.errors?.[0]?.extensions).toMatchObject({
        code: 'NOT_FOUND',
        reason: 'OUTSIDE_PUBLISHED_WINDOW',
        floor: '2021-01-01',
      });
      // An absent record's NOT_FOUND carries no reason and no floor.
      const absent = await gql(
        '{ procurementContractAward(recordId: "seap:ca:999999:1") { record { recordId } } }'
      );
      expect(absent.body.errors?.[0]?.extensions?.['floor']).toBeUndefined();
      const detail = await gql(
        '{ procurementContractAward(recordId: "seap:ca:901:1") { reanchored record { recordId lotCount } lots { lotOrder } } }'
      );
      expect(detail.cacheControl).toBe('no-store');
      const keysOnly = await gql(
        `{ procurementContractAwards(buyerFiscalCode: "${BUYER}", pageSize: 1) { total depthLimited } }`
      );
      expect(keysOnly.cacheControl).toBe('no-store');
      expect(keysOnly.body.data).toEqual({
        procurementContractAwards: { total: 5, depthLimited: false },
      });
      const byWinner = await gql(
        `{ procurementContractAwardWinnerSummary(winnerFiscalCode: "${GATE_MASKED_WINNER}") { recordCount winner { displayKind fiscalCode } }
           procurementContractAwardsByWinner(winnerFiscalCode: "${GATE_MASKED_WINNER}", pageSize: 1) { total items { recordId } } }`
      );
      expect(byWinner.cacheControl).toBe('no-store');
      expect(byWinner.body.data).toEqual({
        procurementContractAwardWinnerSummary: {
          recordCount: 2,
          winner: { displayKind: 'person_masked', fiscalCode: GATE_MASKED_WINNER },
        },
        procurementContractAwardsByWinner: { total: 2, items: [{ recordId: 'seap:ca:3001:1' }] },
      });
      const offGate = await gql(
        `{ procurementContractAwardsByWinner(winnerFiscalCode: "${MASKED_WINNER}") { total } }`
      );
      expect(offGate.body.errors?.[0]?.extensions).toMatchObject({ code: 'NOT_FOUND' });
      expect(detail.body.data).toEqual({
        procurementContractAward: {
          reanchored: true,
          record: { recordId: 'seap:ca:900:1', lotCount: 0 },
          lots: [],
        },
      });
    } finally {
      await app.close();
    }
  });
});

describe('the production access record (graphql-access-code-20261210)', () => {
  it('names the winner root and NOT_FOUND on one row', async () => {
    const { typeDefs } = mergeGraphqlSlices(baseTypeDefs, [
      { source: 'procurement', typeDefs: caRecordsTypeDefs },
    ]);
    const lines: string[] = [];
    const stream = new Writable({
      write(chunk: Buffer, _encoding, callback) {
        lines.push(chunk.toString('utf8'));
        callback();
      },
    });
    // Like `buildRedesignApp`, minus paging: the access log, Mercurius with the production
    // formatter, then the access log's GraphQL hooks. The paging guard is left out: this config
    // loads `graphql` twice (vitest.config.ts pins one instance), so its type checks fail on the
    // schema @graphql-tools builds (the CJS copy Mercurius uses);
    // tests/integration/access-log-paging.test.ts covers paging fields beside the code.
    const app = fastifyLib({ logger: { level: 'info', stream }, disableRequestLogging: true });
    const registerGraphqlAccessLog = registerAccessLog(app, 'production', {
      observe: () => Promise.resolve({}),
    });
    const schema = makeExecutableSchema({
      typeDefs,
      resolvers: { ...scalarResolvers, ...makeCaRecordsResolvers(deps) },
    });
    await app.register(mercuriusPlugin, {
      schema,
      path: '/api/v1/graphql',
      errorFormatter: makeGraphQLErrorFormatter(true),
    });
    registerGraphqlAccessLog(schema);
    await app.ready();
    try {
      const gql = (query: string) =>
        app.inject({
          method: 'POST',
          url: '/api/v1/graphql',
          headers: { 'content-type': 'application/json', host: 'api.transparenta.eu' },
          payload: JSON.stringify({ query }),
        });
      // A code outside the D6 gate, page 1: the usecase's NotFound over the real views.
      const offGate = await gql(
        `{ procurementContractAwardsByWinner(winnerFiscalCode: "${MASKED_WINNER}", page: 1) { total } }`
      );
      expect(
        offGate.json<{ errors?: { extensions?: unknown }[] }>().errors?.[0]?.extensions
      ).toMatchObject({ code: 'NOT_FOUND' });
      // A code in the gate: a success, with no code on its row.
      const inGate = await gql(
        `{ procurementContractAwardsByWinner(winnerFiscalCode: "${GATE_MASKED_WINNER}", pageSize: 1) { total } }`
      );
      expect(inGate.json<{ errors?: unknown }>().errors).toBeUndefined();
      const rows = lines
        .filter((line) => line.includes('"msg":"HTTP access"'))
        // eslint-disable-next-line no-restricted-syntax -- the test reads the log lines its own app wrote
        .map((line) => (JSON.parse(line) as { access: Record<string, unknown> }).access);
      expect(rows).toHaveLength(2);
      expect(rows[0]).toMatchObject({
        'http.route': '/api/v1/graphql',
        'http.response.status_code': 200,
        'graphql.outcome': 'error',
        'graphql.root_fields': 'procurementContractAwardsByWinner',
        'graphql.error.code': 'NOT_FOUND',
      });
      expect(rows[1]).toMatchObject({
        'graphql.outcome': 'success',
        'graphql.root_fields': 'procurementContractAwardsByWinner',
      });
      expect(rows[1]).not.toHaveProperty(['graphql.error.code']);
      // No winner code or other caller value on either row.
      for (const code of [MASKED_WINNER, GATE_MASKED_WINNER])
        expect(JSON.stringify(rows)).not.toContain(code);
    } finally {
      await app.close();
    }
  });
});

describe('MCP', () => {
  const callTool = async (name: string, args: Record<string, unknown>) => {
    const dispatcher = createMcpHttpDispatcher(() =>
      createKernelMcpServer(makeCaRecordsMcpTools(deps))
    );
    const response = (await dispatcher.dispatch({
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: { name, arguments: args },
    })) as { result?: { structuredContent?: Record<string, unknown> } };
    await dispatcher.close();
    const content = response.result?.structuredContent;
    if (content === undefined) throw new Error(`no structured content from ${name}`);
    return { raw: JSON.stringify(response), content };
  };

  it('serves the same answers as the usecases, and the same refusals', async () => {
    const summary = await callTool('get_procurement_contract_award_summary', {
      buyerFiscalCode: BUYER,
    });
    expect(summary.content).toMatchObject({
      ok: true,
      item: (await caBuyerSummary(deps, { buyerFiscalCode: BUYER }))._unsafeUnwrap(),
    });
    const list = await callTool('list_procurement_contract_awards', {
      buyerFiscalCode: BUYER,
      pageSize: 5,
    });
    expect(list.content).toMatchObject({ ok: true, meta: { total: 5, depthLimited: false } });
    expect(list.raw).not.toContain(WITHHELD_WINNER);
    expect(list.raw).not.toContain(SECRET_WINNER_NAME);
    const won = await callTool('list_procurement_contract_awards_by_winner', {
      winnerFiscalCode: NAMED_OFF_GATE_WINNER,
    });
    expect(won.content).toMatchObject({ ok: true, meta: { total: 2 } });
    // The asked code is not echoed in the query (only by the records' winners).
    expect(JSON.stringify(won.content['query'])).not.toContain(NAMED_OFF_GATE_WINNER);
    const winnerSummary = await callTool('get_procurement_contract_award_winner_summary', {
      winnerFiscalCode: GATE_MASKED_WINNER,
    });
    expect(winnerSummary.content).toMatchObject({
      ok: true,
      item: { recordCount: 2, winner: { displayKind: 'person_masked' } },
    });
    for (const code of [MASKED_WINNER, UNKNOWN_WINNER]) {
      const refused = await callTool('list_procurement_contract_awards_by_winner', {
        winnerFiscalCode: code,
      });
      expect(refused.content).toEqual({
        ok: false,
        kind: 'procurement_contract_awards_by_winner',
        error: 'No published contract awards for this supplier code.',
        errorType: 'NotFound',
        errorCode: 'NOT_FOUND',
      });
    }
    const detail = await callTool('get_procurement_contract_award', { recordId: 'seap:ca:901:1' });
    expect(detail.content).toMatchObject({ ok: true, meta: { reanchored: true } });
    const outside = await callTool('get_procurement_contract_award', {
      recordId: 'seap:ca:1004:1',
    });
    expect(outside.content).toMatchObject({ ok: false, errorType: 'NotFound' });
  });
});
