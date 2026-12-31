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
const DDL = ['parliament-lists-ddl.sql', 'parliament-links-ddl.sql']
  .map((file) => readFileSync(path.resolve(__dirname, '../fixtures/parliament', file), 'utf8'))
  .join(';\n');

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
  insert into parliament.votes
    (vote_key, chamber, vote_date, title, pentru, bill_key, law_reference, resolution_status,
     resolution_method, resolved_display_bill_key) values
    ('t:vote:open',   'senat', '2026-01-01', 'First',  5, 't:open',   'L1/2026', 'resolved', 'key', 't:open'),
    ('t:vote:closed', 'senat', '2026-01-02', 'Second', 6, 't:closed', 'L2/2026', 'resolved', 'key', 't:closed'),
    ('t:vote:none',   'senat', '2026-01-03', 'Third',  7, null,       'L3/2026', 'no_bill',  null,  null);
  -- Votes that name two bills, one of each class.
  insert into parliament.votes
    (vote_key, chamber, bill_key, law_reference, resolution_status, resolved_display_bill_key) values
    ('t:vote:mixed:1', 'comun', 't:half',      'L4/2026', 'resolved', 't:half:twin'),
    ('t:vote:mixed:2', 'comun', 't:half:twin', 'L4/2026', 'resolved', 't:half'),
    -- Votes with the resolved bill only.
    ('t:vote:only:1',  'comun', null,          'L1/2026', 'resolved', 't:open'),
    ('t:vote:only:2',  'comun', null,          'L2/2026', 'resolved', 't:closed');
  update parliament.votes set attrs = '{"source_title": "PL-x 1/2026, final vote"}' where vote_key = 't:vote:open';
  update parliament.votes set attrs = '{"source_title": "PL-x 2/2026, final vote"}' where vote_key = 't:vote:closed';
  update parliament.votes set attrs = '{"source_title": "PL-x 4/2026, whole text, final vote", "vote_action": "FINAL vóte"}'
    where vote_key = 't:vote:mixed:1';
  update parliament.votes set vote_date = '2026-03-01',
    attrs = '{"source_title": "PL-x 5/2026", "vote_action": "Own motion"}' where vote_key = 't:vote:mixed:2';
  update parliament.votes set attrs = '{"source_title": "PL-x 1/2026, final vote", "vote_action": "final vote"}'
    where vote_key = 't:vote:only:1';
  update parliament.votes set attrs = '{"source_title": "PL-x 2/2026, final vote"}' where vote_key = 't:vote:only:2';
  -- Two more for the order: the newest has the first key, the other one shares its date with t:vote:open.
  insert into parliament.votes (vote_key, chamber, vote_date, attrs) values
    ('t:vote:a',   'comun', '2026-02-01', '{"source_title": "PL-x 8/2026, final vote"}'),
    ('t:vote:tie', 'comun', '2026-01-01', '{"source_title": "PL-x 9/2026, final vote"}');
  insert into parliament.bill_vote_links (vote_key, bill_key, role, resolution_status) values
    ('t:vote:open',   't:open',   'final_adoption', 'linked'),
    ('t:vote:closed', 't:closed', 'final_adoption', 'linked'),
    ('t:vote:none',   null,       'final_adoption', 'unresolved');
  insert into parliament.vote_observations (observation_key, vote_key, member_name) values
    ('t:o:1', 't:vote:open', 'Invented One'), ('t:o:2', 't:vote:closed', 'Invented One'),
    ('t:o:3', 't:vote:none', 'Invented One');
  insert into parliament.vote_positions
    (position_key, vote_key, representative_observation_key, mandate_key, effective_choice) values
    ('t:p:1', 't:vote:open', 't:o:1', 't:m:1', 'pentru'),
    ('t:p:2', 't:vote:closed', 't:o:2', 't:m:1', 'pentru'),
    ('t:p:3', 't:vote:none', 't:o:3', 't:m:1', 'pentru');
  insert into parliament.member_initiatives
    (initiative_key, mandate_key, bill_key, title, registration_date_text) values
    ('t:i:1', 't:m:1', 't:open', 'First', '03.01.2026'),
    ('t:i:2', 't:m:1', 't:closed', 'Second', '02.01.2026'),
    ('t:i:3', 't:m:1', null, 'Third', '01.01.2026');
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
    ('t:item:closed', 't:agenda', 2, 'debate', 't:closed', 'PL-x 2/2026', 'linked'),
    ('t:item:none',   't:agenda', 3, 'debate', null,       'PL-x 3/2026', 'unresolved');
  insert into parliament.sitting_agenda_item_documents
    (agenda_item_document_key, agenda_item_key, ozitm, document_url, label, manifest_side) values
    ('t:file:1', 't:item:open',   '1', 'https://example.invalid/f1', 'Report', 'project_file'),
    ('t:file:2', 't:item:closed', '2', 'https://example.invalid/f2', 'Report', 'project_file');
  insert into parliament.sitting_agenda_item_documents
    (agenda_item_document_key, agenda_item_key, bill_key, ozitm, document_url, label, manifest_side) values
    ('t:file:3', 't:item:none', 't:open',   '3', 'https://example.invalid/f3', 'Opinion', 'project_file'),
    ('t:file:4', 't:item:none', 't:closed', '4', 'https://example.invalid/f4', 'Report',  'project_file');
  insert into parliament.bill_sitting_links
    (bill_key, sitting_key, agenda_item_key, agenda_key, relationship_kind, resolution_status) values
    ('t:open',   't:sitting', 't:item:open',   't:agenda', 'agenda', 'exact'),
    ('t:closed', 't:sitting', 't:item:closed', 't:agenda', 'agenda', 'exact');`;

const MEMBERS = `
  insert into parliament.persons (person_id, canonical_name, normalized_name, privacy_class) values
    (11, 'Invented One', 'invented one', 'public'), (12, 'Invented Two', 'invented two', 'restricted');
  insert into parliament.members
    (mandate_key, chamber, legislature, full_name, group_id, group_name, constituency_name, person_id,
     is_current, attrs, privacy_class) values
    ('t:m:1', 'camera_deputatilor', '2024', 'Invented One', 'g-a', 'Group A', 'County A', 11, false, '{}', 'public'),
    ('t:m:0', 'camera_deputatilor', '2020', 'Invented One', 'g-a', 'Group A', 'County A', 11, false, '{}', 'restricted'),
    ('t:m:2', 'camera_deputatilor', '2024', 'Invented Two', 'g-a', 'Group A', 'County B', 12, true, '{}', 'restricted'),
    ('t:m:3', 'senat', '2024', 'Invented Three', 'g-s', 'Group S', 'County A', null, true,
      '{"senate_current_roster_parlamentar_id": "903"}', 'public'),
    ('t:m:4', 'senat', '2024', 'Invented Four', 'g-t', 'Group T', 'County B', null, true,
      '{"senate_current_roster_parlamentar_id": "904"}', 'restricted');
  insert into parliament.group_membership_intervals (mandate_key, group_id, valid_from) values
    ('t:m:1', 'g-a', '2024-12-20'), ('t:m:0', 'g-a', '2020-12-20');
  insert into parliament.parliamentary_groups (group_id, chamber, name) values
    ('g-a', 'camera_deputatilor', 'Group A');
  insert into parliament.member_declarations
    (declaration_id, mandate_key, declaration_type, declaration_date, label, privacy_class) values
    (3, 't:m:1', 'assets', '2025-06-01', 'Earlier, second', 'public'),
    (2, 't:m:1', 'assets', '2025-06-01', 'Earlier, first', 'public'),
    (4, 't:m:1', 'assets', '2026-06-01', 'Later', 'public'),
    (5, 't:m:1', 'assets', '2026-07-01', 'Not public', 'restricted');
  insert into parliament.member_initiatives (initiative_key, mandate_key, bill_key, title) values
    ('t:i:4', 't:m:2', 't:open', 'First'), ('t:i:5', 't:m:3', 't:open', 'First');
  insert into parliament.vote_observations
    (observation_key, vote_key, source_row_index, member_name, group_name) values
    ('t:o:4', 't:vote:none', 1, 'INVENTED Two', 'Group A');
  insert into parliament.vote_positions
    (position_key, vote_key, representative_observation_key, mandate_key, effective_choice) values
    ('t:p:4', 't:vote:none', 't:o:4', 't:m:2', 'impotriva');
  insert into parliament.committee_memberships
    (membership_key, membership_source, committee_key, mandate_key, senate_parlamentar_id, joined_date) values
    ('t:s:1', 'cdep_committee',   't:committee', 't:m:1', null,  '2024-12-24'),
    ('t:s:2', 'cdep_committee',   't:committee', 't:m:2', null,  '2024-12-23'),
    ('t:s:3', 'senate_committee', 't:committee', null,    '903', '2024-12-22'),
    ('t:s:4', 'senate_committee', 't:committee', null,    '904', '2024-12-21');`;

beforeAll(async () => {
  container = await startDisposablePostgres('parliament_class_condition');
  if (container === undefined) return;
  const pool = new pg.Pool({ connectionString: container.getConnectionUri(), max: 4 });
  await pool.query(`create schema parliament; ${DDL}; ${BILLS}; ${MEMBERS}`);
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

describe('the key of a bill on other rows', () => {
  const withoutBill = {
    billKey: null,
    resolvedDisplayBillKey: null,
    lawReference: null,
    resolutionStatus: null,
    resolutionMethod: null,
  };
  const withBill = {
    billKey: 't:open',
    resolvedDisplayBillKey: 't:open',
    lawReference: 'L1/2026',
    resolutionStatus: 'resolved',
    resolutionMethod: 'key',
  };

  it('stands on a vote when the bill is public; the vote itself stays the same', async () => {
    const page = await repo.listVotes({ chamber: { eq: 'senat' } }, 'voteDate', 'asc', {
      first: 10,
    });
    expect(page._unsafeUnwrap().items).toMatchObject([
      { ...withBill, title: 'First', kind: 'legislative', tally: { pentru: 5 } },
      { ...withoutBill, title: 'Second', kind: 'legislative', tally: { pentru: 6 } },
      // A vote that never had a bill keeps what the chamber printed.
      { ...withoutBill, title: 'Third', lawReference: 'L3/2026', resolutionStatus: 'no_bill' },
    ]);
    const one = async (key: string) => (await repo.findVote(key))._unsafeUnwrap();
    expect(await one('t:vote:open')).toMatchObject(withBill);
    expect(await one('t:vote:closed')).toMatchObject({ ...withoutBill, title: 'Second' });
    expect(await one('t:vote:mixed:1')).toMatchObject(withoutBill);
    expect(await one('t:vote:mixed:2')).toMatchObject(withoutBill);
    expect(await one('t:vote:only:1')).toMatchObject({
      resolvedDisplayBillKey: 't:open',
      lawReference: 'L1/2026',
      resolutionStatus: 'resolved',
    });
    expect(await one('t:vote:only:2')).toMatchObject(withoutBill);
    const legislative = await repo.listVotes({ kind: { eq: 'legislative' } }, 'voteDate', 'asc', {
      first: 10,
    });
    expect(legislative._unsafeUnwrap().total).toBe(4);
  });

  it('stands in the printed label of a vote when the bill is public, and in the search', async () => {
    const label = async (key: string) => (await repo.findVote(key))._unsafeUnwrap()?.voteSubject;
    expect(await label('t:vote:open')).toBe('PL-x 1/2026, final vote');
    expect(await label('t:vote:closed')).toBeNull();
    expect(await label('t:vote:mixed:1')).toBe('FINAL vóte');
    const search = async (text: string) => {
      const page = await repo.listVotes({ q: { contains: text } }, 'voteKey', 'asc', { first: 10 });
      const { items, total } = page._unsafeUnwrap();
      return { keys: items.map((vote) => vote.voteKey), total };
    };
    expect(await search('1/2026')).toEqual({ keys: ['t:vote:only:1', 't:vote:open'], total: 2 });
    expect(await search('2/2026')).toEqual({ keys: [], total: 0 });
    // Its short label is shown, so the search finds it by that one, whatever the capitals and accents.
    const byShortLabel = await search('final vote');
    expect(byShortLabel.keys).toContain('t:vote:mixed:1');
    expect(byShortLabel).toMatchObject({ total: byShortLabel.keys.length });
    expect(await search('4/2026')).toEqual({ keys: [], total: 0 });
    expect(await search('whole text')).toEqual({ keys: [], total: 0 });
    expect(await search('own motion')).toEqual({ keys: ['t:vote:mixed:2'], total: 1 });
    expect(await search('5/2026')).toEqual({ keys: [], total: 0 });
    expect(await search('Second')).toEqual({ keys: ['t:vote:closed'], total: 1 });
  });

  it('counts the days of a search like the list does', async () => {
    const days = async (text: string) => {
      const activity = await repo.voteActivity(2026, { q: { contains: text } });
      return activity._unsafeUnwrap().days.map((day) => day.date);
    };
    expect(await days('1/2026')).toEqual(['2026-01-01']);
    expect(await days('2/2026')).toEqual([]);
    expect(await days('own motion')).toEqual(['2026-03-01']);
    expect(await days('5/2026')).toEqual([]);
    expect(await days('Second')).toEqual(['2026-01-02']);
  });

  it('walks a search page by page, each vote once, with one total', async () => {
    const read = async (sort: string, dir: 'asc' | 'desc', after?: string) => {
      const page = await repo.listVotes({ q: { contains: 'final vote' } }, sort, dir, {
        first: 1,
        ...(after === undefined ? {} : { after }),
      });
      const { items, next, total } = page._unsafeUnwrap();
      return { keys: items.map((vote) => vote.voteKey), next, total };
    };
    const [a, tie, open] = ['t:vote:a', 't:vote:tie', 't:vote:open'];
    // Without a date.
    const [mixed, only] = ['t:vote:mixed:1', 't:vote:only:1'];
    for (const [sort, dir, keys] of [
      ['voteDate', 'desc', [a, tie, open, only, mixed]],
      ['voteDate', 'asc', [mixed, only, open, tie, a]],
      ['voteKey', 'desc', [tie, open, only, mixed, a]],
      ['voteKey', 'asc', [a, mixed, only, open, tie]],
    ] as const) {
      let after: string | undefined;
      for (const [index, key] of keys.entries()) {
        const page = await read(sort, dir, after);
        expect(page).toMatchObject({ keys: [key], total: 5 });
        expect(page.next === null).toBe(index === keys.length - 1);
        after = page.next ?? undefined;
      }
    }
  });

  it('stands on the links of a vote when the bill is public', async () => {
    const links = async (key: string) =>
      ((await repo.getVoteLinks([key]))._unsafeUnwrap().get(key) ?? []).map((link) => link.billKey);
    expect(await links('t:vote:open')).toEqual(['t:open']);
    expect(await links('t:vote:closed')).toEqual([]);
    expect(await links('t:vote:none')).toEqual([null]);
  });

  it('stands on the votes of an act when the bill is public', async () => {
    const votes = (await repo.votesForActId('77', []))._unsafeUnwrap();
    expect(votes.map((row) => [row.vote.voteKey, row.vote.billKey, row.billKey])).toEqual([
      ['t:vote:open', 't:open', 't:open'],
      ['t:vote:closed', null, null],
    ]);
  });

  it("stands on a member's votes and initiatives when the bill is public", async () => {
    const votes = (await repo.listMemberVotes('t:m:1', { first: 10 }))._unsafeUnwrap();
    expect(votes.items.map((vote) => [vote.voteKey, vote.billKey])).toEqual([
      ['t:vote:none', null],
      ['t:vote:closed', null],
      ['t:vote:open', 't:open'],
    ]);
    expect(votes.total).toBe(3);
    const initiatives = await repo.listMemberInitiatives('t:m:1', { page: 1, pageSize: 10 });
    const { rows, total } = initiatives._unsafeUnwrap();
    expect(rows.map((row) => [row.title, row.billKey])).toEqual([
      ['First', 't:open'],
      ['Second', null],
      ['Third', null],
    ]);
    expect(total).toBe(3);
  });

  it('stands on an agenda item when the bill is public, and the counts agree', async () => {
    const agenda = (await repo.getAgenda('t:agenda'))._unsafeUnwrap();
    expect(agenda).toMatchObject({
      itemCount: 3,
      billCount: 1,
      namedBillCount: 2,
      items: [
        {
          agendaItemKey: 't:item:open',
          billKey: 't:open',
          billLabel: 'PL-x 1/2026',
          documents: [{ label: 'Report' }],
        },
        { agendaItemKey: 't:item:closed', billKey: null, billLabel: null, documents: [] },
        {
          agendaItemKey: 't:item:none',
          billLabel: 'PL-x 3/2026',
          documents: [{ label: 'Opinion' }],
        },
      ],
    });
  });

  it('stands on a twin when the canonical bill is public', async () => {
    const twin = async (key: string) => (await repo.findBill(key))._unsafeUnwrap();
    expect(await twin('t:pair:twin')).toMatchObject({ canonicalBillKey: 't:pair' });
    expect(await twin('t:back:twin')).toMatchObject({ isCanonical: false, canonicalBillKey: null });
  });
});

describe('members and persons', () => {
  const names = (rows: readonly { readonly mandateKey: string }[]) =>
    rows.map((row) => row.mandateKey);

  it('finds a public member and a public person by key', async () => {
    const member = async (key: string) => (await repo.findMember(key))._unsafeUnwrap();
    expect(await member('t:m:1')).toMatchObject({ mandateKey: 't:m:1' });
    expect(await member('t:m:2')).toBeNull();
    const person = async (key: string) => (await repo.findPerson(key))._unsafeUnwrap();
    expect(await person('11')).toMatchObject({ personId: '11' });
    expect(await person('12')).toBeNull();
    const found = (await repo.searchPersonsByName('invented', 10))._unsafeUnwrap();
    expect(found.map((row) => row.personId)).toEqual(['11']);
  });

  it('gives the public mandates of a person, and the groups of those mandates', async () => {
    expect(names((await repo.listPersonMandates('11'))._unsafeUnwrap())).toEqual(['t:m:1']);
    const intervals = (await repo.listGroupIntervalsForPerson('11'))._unsafeUnwrap();
    expect(intervals.map((row) => row.validFrom)).toEqual(['2024-12-20']);
  });

  it('lists and counts the same members, in the list and in each group', async () => {
    const list = await repo.listMembers({}, 'mandateKey', { page: 1, pageSize: 10 });
    const { rows, total } = list._unsafeUnwrap();
    expect(names(rows)).toEqual(['t:m:1', 't:m:3']);
    expect(total).toBe(2);
    const counts = async (chamber?: string) =>
      (await repo.listGroupCounts('2024', chamber))
        ._unsafeUnwrap()
        .map((group) => [group.name, group.memberCount])
        .sort();
    expect(await counts()).toEqual([
      ['Group A', 1],
      ['Group S', 1],
    ]);
    expect(await counts('camera_deputatilor')).toEqual([['Group A', 1]]);
    expect(names((await repo.listGroupMembers('g-a', '2024'))._unsafeUnwrap())).toEqual(['t:m:1']);
  });

  it('offers the groups and constituencies of public members', async () => {
    const groups = (await repo.resolveGroups('group', '2024', 10))._unsafeUnwrap();
    expect(groups.map((group) => group.value)).toEqual(['Group A', 'Group S']);
    expect((await repo.resolveConstituencies('county', 10))._unsafeUnwrap()).toEqual(['County A']);
  });

  it('gives the public initiators of a bill', async () => {
    const initiators = (await repo.getBillInitiators(['t:open']))._unsafeUnwrap();
    expect(names(initiators)).toEqual(['t:m:1', 't:m:3']);
  });

  it('keeps every ballot with its printed name, and names the member when public', async () => {
    const ballots = (await repo.listVoteRecords('t:vote:none', { first: 10 }))._unsafeUnwrap();
    expect(ballots.items).toMatchObject([
      { mandateKey: 't:m:1', constituencyName: 'County A', memberName: 'Invented One' },
      {
        mandateKey: null,
        constituencyName: null,
        memberName: 'INVENTED Two',
        groupName: 'Group A',
        choice: 'impotriva',
      },
    ]);
    const groups = (await repo.voteGroupBreakdown('t:vote:none'))._unsafeUnwrap();
    expect(groups.find((group) => group.groupName === 'Group A')).toMatchObject({ impotriva: 1 });
  });

  it('keeps every seat of a committee, and names the member when public', async () => {
    const seats = (await repo.listCommitteeRoster('t:committee'))._unsafeUnwrap();
    expect(seats).toMatchObject([
      { membershipKey: 't:s:1', member: { mandateKey: 't:m:1' } },
      { membershipKey: 't:s:2', member: null },
      { membershipKey: 't:s:3', member: { mandateKey: 't:m:3' } },
      { membershipKey: 't:s:4', member: null },
    ]);
    const seatsOf = async (key: string) =>
      ((await repo.listMemberCommitteeMemberships([key]))._unsafeUnwrap().get(key) ?? []).map(
        (row) => row.membershipKey
      );
    expect(await seatsOf('t:m:1')).toEqual(['t:s:1']);
    expect(await seatsOf('t:m:3')).toEqual(['t:s:3']);
    expect(await seatsOf('t:m:2')).toEqual([]);
    expect(await seatsOf('t:m:4')).toEqual([]);
  });
});

describe('one read for a whole list', () => {
  /** One key twice, one that is not public and one that nobody has. */
  const votes = ['t:vote:closed', 't:vote:open', 't:vote:own', 't:vote:unknown', 't:vote:open'];
  const members = ['t:m:3', 't:m:2', 't:m:1', 't:m:unknown', 't:m:1'];

  it('finds votes, bills, members, persons and groups by their keys', async () => {
    const voteOf = (await repo.findVotes(votes))._unsafeUnwrap();
    expect([...voteOf.keys()].sort()).toEqual(['t:vote:closed', 't:vote:open']);
    expect(voteOf.get('t:vote:open')).toMatchObject({ billKey: 't:open', title: 'First' });
    expect(voteOf.get('t:vote:closed')).toMatchObject({ billKey: null, title: 'Second' });
    const billOf = (await repo.findBills(['t:closed', 't:open', 't:pair:twin']))._unsafeUnwrap();
    expect([...billOf.keys()].sort()).toEqual(['t:open', 't:pair:twin']);
    expect(billOf.get('t:open')?.title).toBe('Open');
    const memberOf = (await repo.findMembers(members))._unsafeUnwrap();
    expect([...memberOf.keys()].sort()).toEqual(['t:m:1', 't:m:3']);
    expect(memberOf.get('t:m:3')?.fullName).toBe('Invented Three');
    const personOf = (await repo.findPersons(['12', '11', 'no number', '99']))._unsafeUnwrap();
    expect([...personOf]).toMatchObject([['11', { canonicalName: 'Invented One' }]]);
    // The number decides, not how it is written.
    const sameNumber = (await repo.findPersons(['11', '011']))._unsafeUnwrap();
    expect([...sameNumber.keys()].sort()).toEqual(['011', '11']);
    expect((await repo.findPerson('011'))._unsafeUnwrap()?.personId).toBe('11');
    // A group is found whatever the capitals of the key that asks for it.
    const groupOf = (await repo.findGroups(['G-A', 'g-a', 'g-none']))._unsafeUnwrap();
    expect([...groupOf.keys()].sort()).toEqual(['G-A', 'g-a']);
    expect(groupOf.get('G-A')).toMatchObject({ groupId: 'g-a', name: 'Group A' });
  });

  it('gives each vote its own bills and its own group results', async () => {
    const links = (await repo.getVoteLinks(votes))._unsafeUnwrap();
    expect([...links].map(([key, rows]) => [key, rows.map((row) => row.billKey)])).toEqual([
      ['t:vote:open', ['t:open']],
    ]);
    const groups = (
      await repo.voteGroupBreakdowns(['t:vote:none', 't:vote:open', 't:vote:unknown'])
    )._unsafeUnwrap();
    expect([...groups.keys()].sort()).toEqual(['t:vote:none', 't:vote:open']);
    expect(groups.get('t:vote:none')).toMatchObject([
      { groupName: 'Group A', impotriva: 1, pentru: 0 },
      { groupName: null, impotriva: 0, pentru: 1 },
    ]);
    expect(groups.get('t:vote:open')).toMatchObject([{ groupName: null, pentru: 1 }]);
  });

  it('gives each member what is theirs, in a fixed order', async () => {
    const intervals = (await repo.listGroupIntervals(members))._unsafeUnwrap();
    expect(intervals.get('t:m:1')).toMatchObject([{ groupId: 'g-a', validFrom: '2024-12-20' }]);
    const seats = (await repo.listMemberCommitteeMemberships(members))._unsafeUnwrap();
    expect(
      [...seats].map(([key, rows]) => [key, rows.map((row) => row.membershipKey)]).sort()
    ).toEqual([
      ['t:m:1', ['t:s:1']],
      ['t:m:3', ['t:s:3']],
    ]);
    const declarations = (await repo.listMemberDeclarations(members))._unsafeUnwrap();
    expect([...declarations].map(([key, rows]) => [key, rows.map((row) => row.label)])).toEqual([
      ['t:m:1', ['Later', 'Earlier, first', 'Earlier, second']],
    ]);
  });
});
