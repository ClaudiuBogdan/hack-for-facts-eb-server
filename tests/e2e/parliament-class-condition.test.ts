/** The class condition on the parliament reads that take a key, on a real PostgreSQL with invented rows. */
import { readFileSync } from 'node:fs';
import path from 'node:path';

import { Kysely, PostgresDialect } from 'kysely';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it as vitestIt } from 'vitest';

import { makeParliamentRepo } from '@/modules/parliament/shell/repo/parliament-repo.js';

import { startDisposablePostgres, teardownDisposablePostgres } from './disposable-postgres.js';

import type { ParliamentRepo } from '@/modules/parliament/core/ports.js';
import type { ProdDatabase } from '@/modules/shared/index.js';
import type { StartedPostgreSqlContainer } from '@testcontainers/postgresql';

let container: StartedPostgreSqlContainer | undefined;
let db: Kysely<ProdDatabase> | undefined;
let repo: ParliamentRepo;

const it = (name: string, test: () => Promise<void>): void => {
  vitestIt(name, async ({ skip }) => {
    if (db === undefined) {
      if (process.env['TEST_E2E_REQUIRED'] === '1') throw new Error('container runtime required');
      skip();
    }
    await test();
  });
};

// The serving database's own DDL for bills, members and agendas; the link tables carry the columns read here.
const DDL = readFileSync(
  path.resolve(__dirname, '../fixtures/parliament/parliament-lists-ddl.sql'),
  'utf8'
);

const LINK_TABLES = `
  create table parliament.votes (
    vote_key text primary key, chamber text not null, vote_date date, title text,
    pentru int, impotriva int, abtinere int, nu_a_votat int, present int, outcome text,
    division_number int, bill_key text, law_reference text, source_url text,
    resolution_status text, resolution_method text, resolved_display_bill_key text,
    privacy_class text not null default 'public', attrs jsonb not null default '{}');
  create table parliament.bill_act_links (
    bill_key text not null, target_act_id bigint, resolution_status text not null);
  create table parliament.bill_step_links (
    bill_key text not null, link_kind text not null, target_key text,
    resolution_status text not null);
  create table parliament.committee_documents (
    committee_document_key text primary key, committee_key text, doc_type text, doc_date date,
    title text, document_url text, source_url text not null default 'https://example.invalid/d',
    privacy_class text not null default 'public');
  create table parliament.committee_bill_links (
    committee_document_key text not null, bill_key text, resolution_status text not null,
    privacy_class text not null default 'public');
  create table parliament.bill_sitting_links (
    bill_key text not null, sitting_key text not null, agenda_item_key text not null,
    agenda_key text not null, relationship_kind text not null, resolution_status text not null,
    privacy_class text not null default 'public');`;

const BILLS = `
  insert into parliament.bills
    (bill_key, title, is_canonical, canonical_bill_key, dup_group_id, privacy_class) values
    ('t:open',      'Open',            true,  null,        null,     'public'),
    ('t:closed',    'Closed',          true,  null,        null,     'restricted'),
    -- A pair of two views, both public.
    ('t:pair',      'Pair',            true,  null,        't:g1',   'public'),
    ('t:pair:twin', 'Pair, twin',      false, 't:pair',    't:g1',   'public'),
    -- A pair with one view of the other class, once the twin and once the canonical one.
    ('t:half',      'Half',            true,  null,        't:g2',   'public'),
    ('t:half:twin', 'Half, twin',      false, 't:half',    't:g2',   'restricted'),
    ('t:back',      'Back',            true,  null,        't:g3',   'restricted'),
    ('t:back:twin', 'Back, twin',      false, 't:back',    't:g3',   'public'),
    -- Three views are never blended, whatever their class.
    ('t:three',     'Three',           true,  null,        't:g4',   'public'),
    ('t:three:b',   'Three, second',   false, 't:three',   't:g4',   'public'),
    ('t:three:c',   'Three, third',    false, 't:three',   't:g4',   'restricted');
  insert into parliament.bill_act_links (bill_key, target_act_id, resolution_status) values
    ('t:open', 77, 'linked'), ('t:closed', 77, 'linked');
  insert into parliament.votes (vote_key, chamber, vote_date, bill_key) values
    ('t:vote:open',   'senat', '2026-01-01', 't:open'),
    ('t:vote:closed', 'senat', '2026-01-02', 't:closed'),
    ('t:vote:none',   'senat', '2026-01-03', null);
  insert into parliament.votes (vote_key, chamber, vote_date, bill_key, privacy_class) values
    ('t:vote:own', 'senat', '2026-01-04', 't:open', 'restricted');
  insert into parliament.bill_step_links (bill_key, link_kind, target_key, resolution_status) values
    ('t:open',      'committee', 't:committee', 'linked'),
    ('t:closed',    'committee', 't:committee', 'linked'),
    ('t:half:twin', 'committee', 't:committee', 'linked'),
    ('t:back:twin', 'committee', 't:committee', 'linked');
  insert into parliament.committee_documents (committee_document_key, committee_key, doc_date) values
    ('t:doc:1', 't:committee', '2026-01-04'), ('t:doc:2', 't:committee', '2026-01-03'),
    ('t:doc:3', 't:committee', '2026-01-02'), ('t:doc:4', 't:committee', '2026-01-01');
  insert into parliament.committee_bill_links (committee_document_key, bill_key, resolution_status) values
    ('t:doc:1', 't:open', 'linked'), ('t:doc:2', 't:closed', 'linked'),
    ('t:doc:3', 't:back:twin', 'linked'), ('t:doc:4', 't:pair:twin', 'linked');
  insert into parliament.sittings (sitting_key, chamber, sitting_date, sitting_date_source)
    values ('t:sitting', 'camera_deputatilor', '2026-01-05', 'weekly_agenda');
  insert into parliament.sitting_agendas (agenda_key, oid, title) values ('t:agenda', '1', 'Agenda');
  insert into parliament.sitting_agenda_items
    (agenda_item_key, agenda_key, row_index, item_kind, bill_key, bill_label, resolution_status) values
    ('t:item:open',   't:agenda', 1, 'debate', 't:open',   'PL-x 1/2026', 'linked'),
    ('t:item:closed', 't:agenda', 2, 'debate', 't:closed', 'PL-x 2/2026', 'linked');
  insert into parliament.bill_sitting_links
    (bill_key, sitting_key, agenda_item_key, agenda_key, relationship_kind, resolution_status) values
    ('t:open',   't:sitting', 't:item:open',   't:agenda', 'agenda', 'exact'),
    ('t:closed', 't:sitting', 't:item:closed', 't:agenda', 'agenda', 'exact');`;

beforeAll(async () => {
  container = await startDisposablePostgres('parliament_class_condition');
  if (container === undefined) return;
  const pool = new pg.Pool({ connectionString: container.getConnectionUri(), max: 4 });
  await pool.query(`create schema parliament; ${DDL}; ${LINK_TABLES}; ${BILLS}`);
  db = new Kysely<ProdDatabase>({ dialect: new PostgresDialect({ pool }) });
  repo = makeParliamentRepo(db);
}, 120_000);

afterAll(async () => teardownDisposablePostgres(container, () => db?.destroy()));

describe('bills', () => {
  it('finds a public bill by its key, a twin too', async () => {
    const find = async (key: string) => (await repo.findBill(key))._unsafeUnwrap()?.billKey ?? null;
    expect(await find('t:open')).toBe('t:open');
    expect(await find('t:pair:twin')).toBe('t:pair:twin');
    expect(await find('t:closed')).toBeNull();
    expect(await find('t:unknown')).toBeNull();
  });

  it('joins the two views of a pair when both are public', async () => {
    const views = async (key: string) => (await repo.getBillDossierViewKeys(key))._unsafeUnwrap();
    expect(await views('t:open')).toEqual(['t:open']);
    expect(await views('t:pair:twin')).toEqual(['t:pair:twin', 't:pair']);
    expect(await views('t:half')).toEqual(['t:half']);
    expect(await views('t:back:twin')).toEqual(['t:back:twin']);
    expect(await views('t:three')).toEqual(['t:three']);
    expect(await views('t:closed')).toEqual([]);
    expect(await views('t:half:twin')).toEqual([]);
    expect(await views('t:unknown')).toEqual([]);
  });

  it('gives the public bills of an act', async () => {
    const bills = (await repo.billsForActId('77'))._unsafeUnwrap();
    expect(bills.map((bill) => bill.billKey)).toEqual(['t:open']);
  });

  it('gives the public bills of a committee, and counts the same ones', async () => {
    const { bills, total } = (
      await repo.listCommitteeLinkedBills('t:committee', 10)
    )._unsafeUnwrap();
    expect(bills.map((bill) => bill.billKey).sort()).toEqual(['t:half', 't:open', 't:pair']);
    expect(total).toBe(3);
  });

  it('names the bill of a committee document when that bill is public', async () => {
    const page = (await repo.listCommitteeDocuments('t:committee', { first: 10 }))._unsafeUnwrap();
    expect(page.items.map((doc) => doc.billKey)).toEqual(['t:open', null, null, 't:pair']);
    expect(page.total).toBe(4);
  });

  it('gives the sittings of a public bill', async () => {
    const sittings = async (key: string) => (await repo.getBillScheduling(key))._unsafeUnwrap();
    expect(await sittings('t:open')).toMatchObject([{ agendaItemKey: 't:item:open' }]);
    expect(await sittings('t:closed')).toEqual([]);
  });

  it('asks votes by the key of a public bill', async () => {
    const byKey = async (key: string) => {
      const page = await repo.listVotes({ billKey: { eq: key } }, 'voteDate', 'asc', { first: 10 });
      const { items, total } = page._unsafeUnwrap();
      return { keys: items.map((vote) => vote.voteKey), total };
    };
    expect(await byKey('t:open')).toEqual({ keys: ['t:vote:open'], total: 1 });
    expect(await byKey('t:closed')).toEqual({ keys: [], total: 0 });
    expect((await repo.voteKeysForBill('t:open'))._unsafeUnwrap()).toEqual(['t:vote:open']);
    expect((await repo.voteKeysForBill('t:closed'))._unsafeUnwrap()).toEqual([]);
  });

  it('keeps every public vote in the list and its total when no key is asked', async () => {
    const senat = { chamber: { eq: 'senat' } };
    for (const filter of [senat, { ...senat, billKey: {} }]) {
      const page = await repo.listVotes(filter, 'voteDate', 'asc', { first: 10 });
      const { items, total } = page._unsafeUnwrap();
      expect(items.map((vote) => vote.voteKey)).toEqual([
        't:vote:open',
        't:vote:closed',
        't:vote:none',
      ]);
      expect(total).toBe(3);
    }
  });
});
