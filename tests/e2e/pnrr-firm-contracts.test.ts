/**
 * PNRR — the purchases that name one firm, against a real PostgreSQL: which rows are listed, in
 * which order, what is counted and which project each is tied to. The relations are stand-ins with
 * the columns the reader names; every row is invented.
 */
import { Kysely, PostgresDialect } from 'kysely';
import pg from 'pg';
import { afterAll, beforeAll, expect, it as vitestIt } from 'vitest';

import { makePnrrRepo, type PnrrRepository } from '@/modules/pnrr/index.js';

import { startDisposablePostgres, teardownDisposablePostgres } from './disposable-postgres.js';

import type { ProdDatabase } from '@/modules/shared/index.js';
import type { StartedPostgreSqlContainer } from '@testcontainers/postgresql';

const RELEASE = 'pnrr-release-v1:pnrr-v2-20261115T090000Z-0a1b2c3d4e5f';
const FIRM = '9921004';
const OTHER_FIRM = '9921005';
const BUYER = '9921010';
const BUYER_OF_TWO = '9921011';

let container: StartedPostgreSqlContainer | undefined;
let pool: pg.Pool | undefined;
let repo: PnrrRepository | undefined;

const it = (name: string, test: () => Promise<void>): void => {
  vitestIt(name, async ({ skip }) => {
    if (repo === undefined) {
      if (process.env['TEST_E2E_REQUIRED'] === '1') throw new Error('container runtime required');
      skip();
    }
    await test();
  });
};

const SETUP = `
  create schema pnrr; create schema etl;
  create table pnrr.api_procurement_announcements (announcement_key text, project_name text);
  create table pnrr.api_procurement_acquisitions (acquisition_key text, announcement_key text,
    beneficiary_cui text, beneficiary_name text, procedure_type text, signed_at date,
    reported_full_contract_value numeric(18,2), currency text, retrieved_at timestamptz);
  create table pnrr.api_procurement_participants (contractor_key text, acquisition_key text,
    role text, contractor_cui text, contractor_name text);
  insert into pnrr.api_procurement_announcements values
    ('n-1', 'Digitalizarea fabricii de pâine'), ('n-2', 'Parc fotovoltaic la marginea satului'),
    ('n-3', 'Proiect 1'), ('n-4', 'Modernizarea atelierului de tâmplărie');
  insert into pnrr.api_procurement_acquisitions values
    ('a-1', 'n-1', '${BUYER}', 'FABRICA EXEMPLU SRL', 'PROCEDURA_COMPETITIVA', '2025-03-10', 1500000.50, 'RON', '2026-05-18 15:00+00'),
    ('a-2', 'n-2', '${BUYER}', 'FABRICA EXEMPLU SRL', 'PROCEDURA_COMPETITIVA', '2025-06-01', 9000000, 'RON', '2026-05-19 04:00+00'),
    ('a-3', 'n-3', '${BUYER}', 'FABRICA EXEMPLU SRL', 'ACHIZITIE_DIRECTA', '2024-01-05', 0, 'RON', '2026-05-18 15:00+00'),
    ('a-4', 'n-4', '${BUYER_OF_TWO}', 'ATELIER EXEMPLU SRL', 'ACHIZITIE_DIRECTA', '2025-03-10', 20000, 'RON', '2026-05-18 15:00+00'),
    ('a-5', 'n-1', '${FIRM}', 'FIRMA EXEMPLU SRL', 'ACHIZITIE_DIRECTA', '2025-09-09', 700, 'RON', '2026-05-18 15:00+00'),
    ('a-6', 'n-1', '${BUYER}', 'FABRICA EXEMPLU SRL', 'ACHIZITIE_DIRECTA', '2025-12-01', 100, 'RON', '2026-05-18 15:00+00');
  insert into pnrr.api_procurement_participants values
    ('c-1', 'a-1', 'winning_bidder', '${FIRM}'),
    ('c-2', 'a-2', 'association_leader', '${FIRM}'),
    ('c-3', 'a-2', 'winning_bidder', '${OTHER_FIRM}'),
    ('c-4', 'a-2', 'foreign_winning_bidder', null),
    ('c-5', 'a-2', 'subcontractor', '9921006'),
    ('c-6', 'a-3', 'subcontractor', '${FIRM}'),
    ('c-7', 'a-3', 'winning_bidder', '${OTHER_FIRM}'),
    ('c-8', 'a-4', 'winning_bidder', '${FIRM}'),
    ('c-9', 'a-5', 'winning_bidder', '${FIRM}'),
    ('c-10', 'a-6', 'winning_bidder', '${OTHER_FIRM}');
  -- Three more firms share purchases and appear more than once in some of them.
  insert into pnrr.api_procurement_acquisitions(acquisition_key, beneficiary_cui) values
    ('b1', '9921010'), ('b2', '9921010'), ('b3', null), ('b4', '9921021');
  insert into pnrr.api_procurement_participants values
    ('x1', 'b1', 'association_leader', '9921021'), ('x2', 'b1', 'winning_bidder', '9921021'),
    ('x3', 'b2', 'subcontractor', '9921021'), ('x4', 'b2', 'subcontractor', '9921021'),
    ('x5', 'b4', 'winning_bidder', '9921021'),
    ('y1', 'b1', 'subcontractor', '9921022'), ('y2', 'b2', 'subcontractor', '9921022'),
    ('y3', 'b3', 'subcontractor', '9921022'),
    ('z1', 'b1', 'unknown', '9921023'), ('z2', 'b2', 'winning_bidder', '9921023'),
    ('z3', 'b3', 'third_party_support', '9921023');
  create table pnrr.api_projects_v1 (release_id text, record_kind text, project_key_v1 text,
    beneficiary_cui text, contract_title text);
  insert into pnrr.api_projects_v1 values
    ('${RELEASE}', 'project_progress', 'p-bread', '${BUYER}', 'DIGITALIZAREA FABRICII DE PAINE'),
    ('${RELEASE}', 'project_progress', 'p-short', '${BUYER}', 'Proiect 1'),
    ('${RELEASE}', 'project_progress', 'p-shop-1', '${BUYER_OF_TWO}', 'Modernizarea atelierului de tâmplărie'),
    ('${RELEASE}', 'project_progress', 'p-shop-2', '${BUYER_OF_TWO}', 'Modernizarea atelierului de tâmplărie'),
    ('${RELEASE}', 'other', 'p-other-kind', '${BUYER}', 'Parc fotovoltaic la marginea satului'),
    ('another', 'project_progress', 'p-other-release', '${BUYER}', 'Parc fotovoltaic la marginea satului');
  create view pnrr.api_release_progress_v1 as select * from pnrr.api_projects_v1;
  create view pnrr.api_release_project_history_v1 as select * from pnrr.api_projects_v1;
  create table pnrr.project_membership_generations_v1 (generation_id text);
  insert into pnrr.project_membership_generations_v1 values ('run-1');
  create table etl.pnrr_releases (release_id text, source_run_id text, release_kind text,
    release_state text, source_snapshot_at timestamptz, activated_at timestamptz, warnings text[]);
  create table etl.pnrr_release_lanes (release_id text, lane text, capability_state text,
    as_of timestamptz, suspended boolean, warnings text[], lane_epoch text, row_count bigint);
  insert into etl.pnrr_release_lanes values
    ('${RELEASE}', 'mipe_projects', 'served', '2026-10-15', false, '{}', 'mipe:1', 4),
    ('${RELEASE}', 'mipe_indicators', 'served', '2026-10-15', false, '{}', 'mipe:1', 1),
    ('${RELEASE}', 'ords_payments_capture', 'abstained', '2026-10-15', false, '{}',
      'ords-payment-snapshot:1', 0);`;
const activate = `insert into etl.pnrr_releases values ('${RELEASE}', 'run-1',
  'operational_snapshot', 'active', '2026-10-15', '2026-11-15', '{}')`;

beforeAll(async () => {
  container = await startDisposablePostgres('pnrr_firm_contracts');
  if (container === undefined) return;
  pool = new pg.Pool({ connectionString: container.getConnectionUri(), max: 2 });
  await pool.query(SETUP);
  repo = makePnrrRepo(new Kysely<ProdDatabase>({ dialect: new PostgresDialect({ pool }) }));
}, 120_000);
afterAll(async () => {
  await teardownDisposablePostgres(container, () => pool?.end());
});

const read = async (cui: string, first: number, after?: string) =>
  (
    await repo!.listFirmContracts(cui, { first, ...(after !== undefined && { after }) })
  )._unsafeUnwrap();

let cursorBeforeTheRelease = '';

it('orders the same eligible rows by either metric and counts shared acquisitions once', async () => {
  const filter = { contractorCui: { in: ['9921021', '9921022', '9921023'] } };
  for (const by of ['relationships', 'awards', 'value'] as const) {
    const top = (await repo!.rankContractors(filter, by, 1))._unsafeUnwrap();
    expect(top).toMatchObject([
      {
        contractorCui: '9921021',
        participantRelationCount: 4,
        roles: expect.arrayContaining(['winning_bidder', 'subcontractor']),
        awardCount: 4,
        distinctAcquisitionCount: 2,
        totalValue: null,
        tiedContractorCount: 1,
        selection: { contractorCount: 3, distinctAcquisitionCount: 3 },
      },
    ]);
  }
  const first = (await repo!.rankContractors(filter, 'acquisitions', 1))._unsafeUnwrap();
  expect(first).toMatchObject([
    {
      contractorCui: '9921022',
      distinctAcquisitionCount: 3,
      tiedContractorCount: 2,
      selection: { contractorCount: 3, distinctAcquisitionCount: 3 },
    },
  ]);
  const subset = (
    await repo!.rankContractors({ ...filter, role: { eq: 'subcontractor' } }, 'acquisitions', 2)
  )._unsafeUnwrap();
  expect(subset).toMatchObject([
    {
      contractorCui: '9921022',
      distinctAcquisitionCount: 3,
      tiedContractorCount: 1,
      selection: { contractorCount: 2, distinctAcquisitionCount: 3 },
    },
    {
      contractorCui: '9921021',
      roles: ['subcontractor'],
      participantRelationCount: 2,
      distinctAcquisitionCount: 1,
    },
  ]);
  const unknown = (
    await repo!.rankContractors({ ...filter, role: { eq: 'unknown' } }, 'acquisitions', 1)
  )._unsafeUnwrap();
  expect(unknown).toMatchObject([
    {
      contractorCui: '9921023',
      unknownRelationshipCount: 1,
      distinctAcquisitionCount: 1,
      selection: { contractorCount: 1, distinctAcquisitionCount: 1 },
    },
  ]);
});

it('lists the purchases of a firm without a project while no scoped release is served', async () => {
  cursorBeforeTheRelease = (await read(FIRM, 1)).next ?? '';
  const page = await read(FIRM, 10);
  expect(page.items.map((row) => [row.acquisitionKey, row.projectKey])).toEqual([
    ['a-2', null],
    ['a-4', null],
    ['a-1', null],
    ['a-3', null],
  ]);
});

it('lists them newest first with the part, the counts, the whole value and the project', async () => {
  await pool!.query(activate);
  expect((await repo!.rankContractors({}, 'acquisitions', 1)).isErr()).toBe(true);
  const page = await read(`RO${FIRM}`, 10);
  expect(page.next).toBeNull();
  expect(page.totalCount).toBe(4);
  expect(page.capturedAt).toBe('2026-05-19');
  expect(page.items).toEqual([
    {
      contractorKey: 'c-2',
      acquisitionKey: 'a-2',
      role: 'association_leader',
      signedAt: '2025-06-01',
      procedureType: 'PROCEDURA_COMPETITIVA',
      beneficiaryCui: BUYER,
      beneficiaryName: 'FABRICA EXEMPLU SRL',
      fullContractValue: '9000000.00',
      currency: 'RON',
      winnerCount: 3,
      helperCount: 1,
      // Two rows have that title; neither is a project of the served release.
      projectKey: null,
    },
    {
      contractorKey: 'c-8',
      acquisitionKey: 'a-4',
      role: 'winning_bidder',
      signedAt: '2025-03-10',
      procedureType: 'ACHIZITIE_DIRECTA',
      beneficiaryCui: BUYER_OF_TWO,
      beneficiaryName: 'ATELIER EXEMPLU SRL',
      fullContractValue: '20000.00',
      currency: 'RON',
      winnerCount: 1,
      helperCount: 0,
      // Two projects of the buyer share the title.
      projectKey: null,
    },
    {
      contractorKey: 'c-1',
      acquisitionKey: 'a-1',
      role: 'winning_bidder',
      signedAt: '2025-03-10',
      procedureType: 'PROCEDURA_COMPETITIVA',
      beneficiaryCui: BUYER,
      beneficiaryName: 'FABRICA EXEMPLU SRL',
      fullContractValue: '1500000.50',
      currency: 'RON',
      winnerCount: 1,
      helperCount: 0,
      projectKey: 'p-bread',
    },
    {
      contractorKey: 'c-6',
      acquisitionKey: 'a-3',
      role: 'subcontractor',
      signedAt: '2024-01-05',
      procedureType: 'ACHIZITIE_DIRECTA',
      beneficiaryCui: BUYER,
      beneficiaryName: 'FABRICA EXEMPLU SRL',
      fullContractValue: '0.00',
      currency: 'RON',
      winnerCount: 1,
      helperCount: 1,
      // The title is too short to tell projects apart.
      projectKey: null,
    },
  ]);
});

it('gives the same rows page by page, with the count of all on every page', async () => {
  const whole = (await read(FIRM, 10)).items;
  const paged = [];
  let after: string | undefined;
  for (let pages = 0; pages < 10; pages += 1) {
    const page = await read(FIRM, 1, after);
    expect(page.totalCount).toBe(4);
    expect(page.items).toHaveLength(1);
    paged.push(...page.items);
    if (page.next === null) break;
    after = page.next;
  }
  expect(paged).toEqual(whole);
});

it('keeps participation pagination separate from the distinct purchase count', async () => {
  const first = await read('9921021', 1);
  expect(first).toMatchObject({ totalCount: 4, distinctAcquisitionCount: 2 });
  const second = await read('9921021', 1, first.next!);
  expect(second).toMatchObject({ totalCount: 4, distinctAcquisitionCount: 2 });
  expect(first.items[0]?.contractorKey).not.toBe(second.items[0]?.contractorKey);
  expect(first.items[0]?.acquisitionKey).toBe(second.items[0]?.acquisitionKey);
});

it('gives an empty list for a firm on no purchase and refuses what is not a fiscal code', async () => {
  expect(await read('9921099', 10)).toEqual({
    items: [],
    next: null,
    totalCount: 0,
    distinctAcquisitionCount: 0,
    capturedAt: null,
  });
  const refused = await repo!.listFirmContracts('1234567890123', { first: 10 });
  expect(refused._unsafeUnwrapErr().type).toBe('InvalidInput');
  // A cursor does not outlive the release whose project keys its pages carried.
  const stale = await repo!.listFirmContracts(FIRM, { first: 1, after: cursorBeforeTheRelease });
  expect(stale._unsafeUnwrapErr().type).toBe('InvalidInput');
  // A cursor of one firm is not a cursor of another.
  const cursor = (await read(FIRM, 1)).next!;
  const other = await repo!.listFirmContracts(OTHER_FIRM, { first: 1, after: cursor });
  expect(other._unsafeUnwrapErr().type).toBe('InvalidInput');
});
