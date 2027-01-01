/**
 * E2E — the parliament list reads of server PR 1 (2026-12-09) against a REAL
 * Postgres carrying the serving DB's REAL DDL
 * (`tests/fixtures/parliament/parliament-lists-ddl.sql`, dumped from the data
 * repo's own migrations), with synthetic rows built to discriminate:
 *
 * - stage PARITY: a bill's served `status`, the `status` filter and
 *   `billStatusCounts` agree for every bucket, and a bill with no (public)
 *   lifecycle row lands in `unknown` instead of vanishing;
 * - seats / constituencies: current, public only, the latest legislature;
 * - one copy per joint sitting: rows AND total, the opt-out, the speaker
 *   exception, the alternate keys, and prev/next;
 * - committees: public only, folded `q`, both keysets walked page by page;
 * - agenda: the item limit and kind, with the full counts kept.
 *
 * Docker-guarded: skips when no container runtime is reachable (fails under
 * TEST_E2E_REQUIRED=1, as the other disposable-Postgres suites).
 */
import { readFileSync } from 'node:fs';
import path from 'node:path';

import { Kysely, PostgresDialect, sql } from 'kysely';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it as vitestIt } from 'vitest';

import {
  countedChambers,
  speechActivityFromCounts,
} from '@/modules/parliament/core/speech-day-counts.js';
import {
  getAgenda,
  listConstituencies,
  listSeats,
  type ParliamentUsecaseDeps,
} from '@/modules/parliament/core/usecases.js';
import { makeParliamentRepo } from '@/modules/parliament/shell/repo/parliament-repo.js';
import { makeParliamentStenogramRepo } from '@/modules/parliament/shell/repo/stenogram-repo.js';

import { startDisposablePostgres, teardownDisposablePostgres } from './disposable-postgres.js';
import { syntheticCnp } from '../fixtures/parliament/synthetic-cnp.js';

import type { ParliamentRepo } from '@/modules/parliament/core/ports.js';
import type { FilterInput } from '@/modules/shared/index.js';
import type { ProdDatabase } from '@/modules/shared/shell/db/types.js';
import type { StartedPostgreSqlContainer } from '@testcontainers/postgresql';

const DDL = readFileSync(
  path.resolve(__dirname, '../fixtures/parliament/parliament-lists-ddl.sql'),
  'utf8'
);

let container: StartedPostgreSqlContainer | undefined;
let db: Kysely<ProdDatabase> | undefined;
let repo: ParliamentRepo | undefined;

const it = (name: string, test: () => unknown): void => {
  vitestIt(name, async ({ skip }) => {
    if (repo === undefined) {
      if (process.env['TEST_E2E_REQUIRED'] === '1') throw new Error('container runtime required');
      skip();
    }
    await test();
  });
};

const deps = (): ParliamentUsecaseDeps => ({ repo: repo!, meili: null });

// ── synthetic rows (no real identifiers) ──────────────────────────────────────

const SEED = `
  -- members: legislature 2024 (latest) + 2020
  insert into parliament.members
    (mandate_key, chamber, legislature, full_name, group_id, group_name, constituency_name, is_current, privacy_class, birth_date)
  values
    ('t:2024:1', 'camera_deputatilor', '2024', 'Synthetic Bravo', 'g-a', 'Group A', 'County One', true,  'public', '1970-01-01'),
    ('t:2024:2', 'camera_deputatilor', '2024', 'Synthetic Alpha', 'g-a', 'Group A', 'County One', true,  'public', null),
    ('t:2024:3', 'senat',              '2024', 'Synthetic Charlie','g-b', 'Group B', 'County Two', true,  'public', null),
    ('t:2024:4', 'senat',              '2024', 'Synthetic Hidden', 'g-b', 'Group B', 'County Two', true,  'restricted', null),
    ('t:2024:5', 'camera_deputatilor', '2024', 'Synthetic Ended',  'g-a', 'Group A', 'County One', false, 'public', null),
    ('t:2020:1', 'camera_deputatilor', '2020', 'Synthetic Old',    'g-a', 'Group A', 'County One', false, 'public', null);

  -- bills: canonical b1..b4, non-canonical twin of b1
  insert into parliament.bills (bill_key, plx_number, plx_year, senate_number, senate_year, title, is_canonical, canonical_bill_key, dup_group_id)
  values
    ('t:bill:1', '12',  2026, null,  null, 'Synthetic one',   true,  null,       null),
    ('t:bill:2', null,  null, 'L12', 2026, 'Synthetic two',   true,  null,       null),
    ('t:bill:3', '13',  2026, null,  null, 'Synthetic three', true,  null,       null),
    ('t:bill:4', '14',  2026, null,  null, 'Synthetic four',  true,  null,       null),
    ('t:bill:5', '15',  2026, null,  null, 'Synthetic twin',  false, 't:bill:1', 900001),
    ('t:bill:6', null,  null, null,  null, 'Synthetic six',   true,  null,       null),
    ('t:bill:7', null,  null, null,  null, 'Synthetic seven', true,  null,       null),
    ('t:bill:8', null,  null, null,  null, 'Synthetic eight', true,  null,       null);
  -- a RESTRICTED bill carrying a matching number and an enacted stage: never served or counted
  insert into parliament.bills (bill_key, plx_number, plx_year, title, is_canonical, privacy_class)
  values ('t:bill:9', '12', 2026, 'Synthetic hidden', true, 'restricted');
  insert into parliament.bill_lifecycle_current
    (bill_key, lifecycle_phase, lifecycle_status, classification_method, classification_version, review_required, source_url, privacy_class)
  values
    ('t:bill:1', 'terminal', 'enacted',  'synthetic', 'v1', false, 'https://example.invalid/1', 'public'),
    ('t:bill:2', 'terminal', 'rejected', 'synthetic', 'v1', false, 'https://example.invalid/2', 'public'),
    -- t:bill:3 has NO lifecycle row (a bill the projection has not reached)
    ('t:bill:4', 'active', 'in_progress', 'synthetic', 'v1', false, 'https://example.invalid/4', 'restricted'),
    ('t:bill:5', 'terminal', 'enacted',  'synthetic', 'v1', false, 'https://example.invalid/5', 'public'),
    ('t:bill:6', 'terminal', 'withdrawn', 'synthetic', 'v1', false, 'https://example.invalid/6', 'public'),
    ('t:bill:7', 'terminal', 'lapsed', 'synthetic', 'v1', false, 'https://example.invalid/7', 'public'),
    ('t:bill:8', 'active', 'in_progress', 'synthetic', 'v1', false, 'https://example.invalid/8', 'public'),
    ('t:bill:9', 'terminal', 'enacted',  'synthetic', 'v1', false, 'https://example.invalid/9', 'public');
  insert into parliament.bill_initiative_kind
    (bill_key, initiative_kind, classification_method, classification_version, review_required, source_url, privacy_class)
  values
    ('t:bill:1', 'government',    'synthetic_rule', 'v1', false, 'https://example.invalid/1', 'public'),
    ('t:bill:2', 'parliamentary', 'synthetic_rule', 'v1', false, 'https://example.invalid/2', 'restricted'),
    -- t:bill:3 has NO row; t:bill:4 is a member's bill whose source words say otherwise (below)
    ('t:bill:4', 'parliamentary', 'synthetic_rule', 'v1', false, 'https://example.invalid/4', 'public'),
    ('t:bill:5', 'government',    'synthetic_rule', 'v1', false, 'https://example.invalid/5', 'public'),
    ('t:bill:6', 'unknown',       'synthetic_rule', 'v1', false, 'https://example.invalid/6', 'public'),
    ('t:bill:7', 'parliamentary', 'synthetic_rule', 'v1', false, 'https://example.invalid/7', 'public'),
    ('t:bill:9', 'government',    'synthetic_rule', 'v1', false, 'https://example.invalid/9', 'public');
  update parliament.bills
     set attrs = attrs || '{"procedure": {"tip_initiativa": "Proiect de Lege"},
           "initiator_classification": {"value": "government"}, "last_event_date": "2026-03-04"}'::jsonb
   where bill_key in ('t:bill:3', 't:bill:4', 't:bill:6');

  -- stenogram: a joint sitting held three times (preferred, public twin, restricted
  -- twin), single sittings either side, and one in another chamber.
  insert into parliament.stenogram_sessions
    (session_key, chamber, session_date, session_date_source, source_system, availability, source_url, source_url_kind,
     segment_count, speech_count, speaker_count, canonical_digest, privacy_class, duplicate_group_key, is_preferred_capture)
  values
    ('t:s:before', 'comun', '2025-02-01', 'stenogram_title', 'cdep_stenogram',  'COMPLETE', 'https://example.invalid/s0', 'exact', 1, 1, 1, 'd0', 'public', null, null),
    ('t:s:j1',     'comun', '2025-03-01', 'stenogram_title', 'cdep_stenogram',  'COMPLETE', 'https://example.invalid/j1', 'exact', 1, 1, 1, 'd1', 'public', 'joint:2025-03-01', true),
    ('t:s:j2',     'comun', '2025-03-01', 'session_date',    'senat_stenogram', 'COMPLETE', 'https://example.invalid/j2', 'lossy_root', 2, 2, 2, 'd2', 'public', 'joint:2025-03-01', false),
    ('t:s:j3',     'comun', '2025-03-01', 'session_date',    'senat_stenogram', 'COMPLETE', 'https://example.invalid/j3', 'lossy_root', 1, 1, 1, 'd3', 'restricted', 'joint:2025-03-01', false),
    ('t:s:after',  'comun', '2025-04-01', 'stenogram_title', 'cdep_stenogram',  'COMPLETE', 'https://example.invalid/s4', 'exact', 1, 1, 1, 'd4', 'public', null, null),
    ('t:s:senat',  'senat', '2025-03-02', 'session_date',    'senat_stenogram', 'COMPLETE', 'https://example.invalid/s5', 'lossy_root', 1, 1, 1, 'd5', 'public', null, null),
    -- a sitting whose PREFERRED capture is restricted: its public twin must stand in
    ('t:s:k1',     'senat', '2025-05-01', 'session_date',    'senat_stenogram', 'COMPLETE', 'https://example.invalid/k1', 'lossy_root', 1, 1, 1, 'd6', 'restricted', 'joint:2025-05-01', true),
    ('t:s:k2',     'senat', '2025-05-01', 'session_date',    'senat_stenogram', 'COMPLETE', 'https://example.invalid/k2', 'lossy_root', 1, 1, 1, 'd7', 'public', 'joint:2025-05-01', false);
  insert into parliament.stenogram_segments
    (segment_key, session_key, position, segment_kind, text, text_chars, mandate_key, speech_key, source_url, source_url_kind,
     speaker_resolution, speaker_method, speaker_confidence)
  values
    -- t:2024:1 speaks in the preferred capture AND the twin
    ('t:s:j1#00000', 't:s:j1', 0, 'SPEECH', 'x', 1, 't:2024:1', 't:sp:1', 'https://example.invalid/j1', 'exact', 'resolved', 'synthetic', 'exact'),
    ('t:s:j2#00000', 't:s:j2', 0, 'SPEECH', 'x', 1, 't:2024:1', 't:sp:2', 'https://example.invalid/j2', 'lossy_root', 'resolved', 'synthetic', 'exact'),
    -- t:2024:2 is identified ONLY in the twin
    ('t:s:j2#00001', 't:s:j2', 1, 'SPEECH', 'x', 1, 't:2024:2', 't:sp:3', 'https://example.invalid/j2', 'lossy_root', 'resolved', 'synthetic', 'exact'),
    -- t:2024:3 is identified ONLY in the RESTRICTED twin: must never surface it
    ('t:s:j3#00000', 't:s:j3', 0, 'SPEECH', 'x', 1, 't:2024:3', 't:sp:4', 'https://example.invalid/j3', 'lossy_root', 'resolved', 'synthetic', 'exact'),
    ('t:s:before#00000', 't:s:before', 0, 'SPEECH', 'x', 1, 't:2024:1', 't:sp:5', 'https://example.invalid/s0', 'exact', 'resolved', 'synthetic', 'exact'),
    ('t:s:after#00000',  't:s:after',  0, 'SPEECH', 'x', 1, 't:2024:1', 't:sp:6', 'https://example.invalid/s4', 'exact', 'resolved', 'synthetic', 'exact'),
    ('t:s:senat#00000',  't:s:senat',  0, 'SPEECH', 'x', 1, 't:2024:3', 't:sp:7', 'https://example.invalid/s5', 'lossy_root', 'resolved', 'synthetic', 'exact'),
    -- t:2024:5 is in the preferred capture only as a RESTRICTED block, and public in the twin
    ('t:s:j2#00002', 't:s:j2', 2, 'SPEECH', 'x', 1, 't:2024:5', 't:sp:9', 'https://example.invalid/j2', 'lossy_root', 'resolved', 'synthetic', 'exact');
  insert into parliament.stenogram_segments
    (segment_key, session_key, position, segment_kind, text, text_chars, mandate_key, speech_key, source_url, source_url_kind,
     speaker_resolution, speaker_method, speaker_confidence, privacy_class)
  values
    ('t:s:j1#00001', 't:s:j1', 1, 'SPEECH', 'x', 1, 't:2024:5', 't:sp:8', 'https://example.invalid/j1', 'exact', 'resolved', 'synthetic', 'exact', 'restricted');

  -- committees
  insert into parliament.committees (committee_key, chamber, native_id, legislature, committee_type, name, source_url, privacy_class)
  values
    ('t:c:1', 'cdep',   '1', '2024', 'permanent', 'Comisia pentru buget',        'https://example.invalid/c1', 'public'),
    ('t:c:2', 'cdep',   '1', '2020', 'permanent', 'Comisia pentru buget',        'https://example.invalid/c2', 'public'),
    ('t:c:3', 'senate', '3', '2024', 'permanent', 'Comisia pentru învățământ',   'https://example.invalid/c3', 'public'),
    ('t:c:4', 'senate', '4', null,   'permanent', 'Comisia juridică',            'https://example.invalid/c4', 'public'),
    ('t:c:5', 'cdep',   '5', '2024', 'special',   'Comisia restrânsă',           'https://example.invalid/c5', 'restricted'),
    ('t:c:6', 'cdep',   '6', '2024', 'permanent', 'Comisia pentru agricultură',  'https://example.invalid/c6', 'public');

  -- agenda: 4 current public points, one superseded, one restricted
  insert into parliament.sitting_agendas (agenda_key, oid, chamber, privacy_class)
  values ('t:agenda:1', 't-oid-1', 'camera_deputatilor', 'public');
  insert into parliament.sitting_agenda_items
    (agenda_item_key, agenda_key, row_index, item_kind, resolution_status, privacy_class, is_current)
  values
    ('t:ai:1', 't:agenda:1', 1, 'administrative', 'not_applicable', 'public', true),
    ('t:ai:7', 't:agenda:1', 7, 'debate',         'not_applicable', 'restricted', true),
    ('t:ai:2', 't:agenda:1', 2, 'debate',         'not_applicable', 'public', true),
    ('t:ai:3', 't:agenda:1', 3, 'debate',         'not_applicable', 'public', true),
    ('t:ai:4', 't:agenda:1', 4, 'administrative', 'not_applicable', 'public', true),
    ('t:ai:5', 't:agenda:1', 5, 'debate',         'not_applicable', 'public', false),
    ('t:ai:6', 't:agenda:1', 6, 'debate',         'not_applicable', 'restricted', true);
  update parliament.sitting_agenda_items set bill_label = 'PL-x 2/2025' where agenda_item_key = 't:ai:1';
  update parliament.sitting_agenda_items set bill_label = 'PL-x 3/2025' where agenda_item_key = 't:ai:7';
`;

beforeAll(async () => {
  container = await startDisposablePostgres('parliament_lists');
  if (container === undefined) return;
  const client = new pg.Client({ connectionString: container.getConnectionUri() });
  await client.connect();
  try {
    await client.query('create schema parliament;');
    await client.query(DDL);
    await client.query(SEED);
    const code = syntheticCnp();
    await client.query(
      `insert into parliament.speeches
        (speech_key, mandate_key, chamber, spoken_at, title, summary, privacy_class)
       values
        ('fixture-private-digits', 't:2024:1', 'senat', '2026-01-02', $1, $2, 'public'),
        ('fixture-year', 't:2024:1', 'senat', '2026-01-03', 'Buget 2026', null, 'public')`,
      [`Titlu ${code}`, `Rezumat ${code}`]
    );
    await client.query(
      `insert into parliament.speech_texts (speech_key, full_text, privacy_class)
       values ('fixture-private-digits', $1, 'public')`,
      [`Discurs ${code} final`]
    );
  } finally {
    await client.end();
  }
  db = new Kysely<ProdDatabase>({
    dialect: new PostgresDialect({
      pool: new pg.Pool({ connectionString: container.getConnectionUri(), max: 2 }),
    }),
  });
  repo = makeParliamentRepo(db);
}, 120_000);

afterAll(async () => {
  await teardownDisposablePostgres(container, () => db?.destroy());
});

describe('kept speech counts on Postgres', () => {
  it('give the same calendar as the database read, for several years and chamber choices', async () => {
    const keys = sql`('count-a', 'count-b', 'count-c', 'count-d', 'count-hidden', 'count-quarantined', 'count-undated', 'count-nochamber', 'count-replaced')`;
    await sql`insert into parliament.speeches
        (speech_key, chamber, spoken_at, title, privacy_class, quarantined)
      values
        ('count-a', 'senat', '2026-01-02', 'a', 'public', false),
        ('count-b', 'comun', '2026-01-02', 'b', 'public', false),
        ('count-c', 'camera_deputatilor', '2026-02-05', 'c', 'public', false),
        ('count-d', 'comun', '1997-03-04', 'd', 'public', false),
        ('count-hidden', 'senat', '1998-01-01', 'e', 'restricted', false),
        ('count-quarantined', 'senat', '1999-01-01', 'f', 'public', true),
        ('count-undated', 'senat', null, 'g', 'public', false),
        ('count-nochamber', null, '2026-03-01', 'h', 'public', false),
        ('count-replaced', 'senat', '2000-01-01', 'i', 'public', false)`.execute(db!);
    // An older row that a canonical one replaced: neither read may count it.
    const session = sql`(select session_key from parliament.stenogram_sessions
      where privacy_class = 'public' order by session_key limit 1)`;
    await sql`update parliament.speeches set is_canonical = false where speech_key = 'count-replaced'`.execute(
      db!
    );
    await sql`insert into parliament.speech_redirects values ('count-replaced', ${session}, 'public')`.execute(
      db!
    );
    try {
      const counts = (await repo!.speechDayCounts())._unsafeUnwrap();
      const filters: readonly FilterInput[] = [
        {},
        { chamber: { eq: 'senat' } },
        { chamber: { eq: 'comun' } },
        { chamber: { in: ['camera_deputatilor', 'comun'] } },
      ];
      for (const filter of filters) {
        const chambers = countedChambers(filter);
        if (chambers === undefined) throw new Error('the kept counts must answer this filter');
        for (const year of [1997, 1998, 1999, 2000, 2026, 2027]) {
          expect(
            speechActivityFromCounts(year, chambers, counts),
            `${String(year)} ${JSON.stringify(filter)}`
          ).toEqual((await repo!.speechActivity(year, filter, undefined, false))._unsafeUnwrap());
        }
      }
      const all = speechActivityFromCounts(2026, 'all', counts);
      expect(all.availableYears).toContain(1997);
      expect(all.availableYears).not.toContain(1998);
      expect(all.availableYears).not.toContain(1999);
      expect(all.availableYears).not.toContain(2000);
      expect(all.days.length).toBeGreaterThan(1);
    } finally {
      await sql`delete from parliament.speech_redirects where legacy_speech_key = 'count-replaced'`.execute(
        db!
      );
      await sql`delete from parliament.speeches where speech_key in ${keys}`.execute(db!);
    }
  });
});

describe('speech search privacy on Postgres', () => {
  it('hides CNP digits in global and member results, totals, days and years', async () => {
    const code = syntheticCnp();
    const mandate = 't:2024:1';
    const filter = { mandateKey: { eq: mandate } };
    const check = async (q: string, expectedDate: string | null) => {
      const expected = expectedDate === null ? [] : [expectedDate];
      const global = (await repo!.listSpeeches({ first: 10 }, filter, q, true))._unsafeUnwrap();
      expect(global.searchDepth).toBe('FULL_TEXT');
      const member = (
        await repo!.listMemberSpeechesCursor(mandate, { first: 10 }, {}, q)
      )._unsafeUnwrap();
      for (const page of [global, member]) {
        expect(page.items.map((item) => item.spokenAt)).toEqual(expected);
        expect(page.total).toBe(expected.length);
      }
      const activity = (await repo!.speechActivity(2026, filter, q, true))._unsafeUnwrap();
      const memberActivity = (
        await repo!.memberSpeechActivity(mandate, 2026, {}, q)
      )._unsafeUnwrap();
      for (const result of [activity, memberActivity]) {
        expect(result.days.map((day) => day.date)).toEqual(expected);
        expect(result.days.map((day) => day.total)).toEqual(expected.map(() => 1));
        expect(result.availableYears).toEqual(expectedDate === null ? [] : [2026]);
      }
    };
    await check(code.slice(0, 12), null);
    await check(code.slice(1), null);
    for (const context of ['Titlu', 'Rezumat', 'Discurs']) {
      await check(`${context} ${code.slice(0, 2)}`, null);
      await check(context, '2026-01-02');
    }
    await check(code, null);
    await check('2026', '2026-01-03');
  });
});

// ── stage ─────────────────────────────────────────────────────────────────────

const STAGES = [
  'in_progress',
  'promulgated',
  'rejected',
  'withdrawn',
  'lapsed',
  'unknown',
] as const;
const COUNT_FIELD = {
  in_progress: 'inProgress',
  promulgated: 'promulgated',
  rejected: 'rejected',
  withdrawn: 'withdrawn',
  lapsed: 'lapsed',
  unknown: 'unknown',
} as const;

const keysOf = (rows: readonly { billKey: string }[]): string[] =>
  rows.map((r) => r.billKey).sort();

describe('bill stage on real DDL', () => {
  it('serves the projection value, and unknown for a missing or restricted row', async () => {
    const page = (
      await repo!.listBills({}, 'updated_desc', { page: 1, pageSize: 50 })
    )._unsafeUnwrap();
    const byKey = Object.fromEntries(page.rows.map((b) => [b.billKey, b]));
    // t:bill:9 is restricted: never served.
    expect(Object.keys(byKey).sort()).toEqual([
      't:bill:1',
      't:bill:2',
      't:bill:3',
      't:bill:4',
      't:bill:6',
      't:bill:7',
      't:bill:8',
    ]);
    expect(byKey['t:bill:6']!.status).toBe('withdrawn');
    expect(byKey['t:bill:7']!.status).toBe('lapsed');
    expect(byKey['t:bill:8']!.status).toBe('in_progress');
    expect(byKey['t:bill:1']!.status).toBe('promulgated');
    expect(byKey['t:bill:2']!.status).toBe('rejected');
    expect(byKey['t:bill:3']!.status).toBe('unknown'); // no projection row
    expect(byKey['t:bill:4']!.status).toBe('unknown'); // restricted projection row
    expect(byKey['t:bill:1']!.initiativeKind).toBe('government');
    expect(byKey['t:bill:1']!.initiativeKindMethod).toBe('synthetic_rule');
    expect(byKey['t:bill:2']!.initiativeKind).toBeNull(); // restricted projection row
    expect(byKey['t:bill:2']!.initiativeKindMethod).toBeNull();
  });

  it('row, filter and counts agree on every stage; the counts sum to the list', async () => {
    const counts = (await repo!.billStatusCounts({ status: { eq: 'rejected' } }))._unsafeUnwrap();
    const all = (
      await repo!.listBills({}, 'updated_desc', { page: 1, pageSize: 50 })
    )._unsafeUnwrap();
    expect(counts.total).toBe(all.total);
    for (const stage of STAGES) {
      const page = (
        await repo!.listBills({ status: { eq: stage } }, 'updated_desc', { page: 1, pageSize: 50 })
      )._unsafeUnwrap();
      expect(page.total, stage).toBe(counts[COUNT_FIELD[stage]]);
      for (const row of page.rows) expect(row.status).toBe(stage);
    }
    // Every stage holds exactly one public bill but unknown (two); the
    // restricted t:bill:9 (enacted) is in none of them.
    expect(counts).toEqual({
      total: 7,
      inProgress: 1,
      promulgated: 1,
      rejected: 1,
      withdrawn: 1,
      lapsed: 1,
      unknown: 2,
    });
  });

  it('row, filter, counts and calendar agree on who initiated a bill', async () => {
    const expected = {
      government: ['t:bill:1'], // not the twin t:bill:5, not the restricted t:bill:9
      parliamentary: ['t:bill:4', 't:bill:7'], // t:bill:2 has a restricted row
    } as const;
    const all = (
      await repo!.listBills({}, 'updated_desc', { page: 1, pageSize: 50 })
    )._unsafeUnwrap().rows;
    for (const kind of ['government', 'parliamentary'] as const) {
      const filter: FilterInput = { billType: { eq: kind } };
      const page = (
        await repo!.listBills(filter, 'updated_desc', { page: 1, pageSize: 50 })
      )._unsafeUnwrap();
      expect(keysOf(page.rows), kind).toEqual(expected[kind]);
      expect(page.total, kind).toBe(expected[kind].length);
      expect(keysOf(all.filter((b) => b.initiativeKind === kind))).toEqual(expected[kind]);
      const counts = (await repo!.billStatusCounts(filter))._unsafeUnwrap();
      expect(counts.total, kind).toBe(expected[kind].length);
    }
    // What the bill's own JSON says stays on the row and decides nothing: t:bill:3 has no row in
    // the projection and t:bill:6 is unknown there, so neither kind holds them.
    expect(all.find((b) => b.billKey === 't:bill:4')).toMatchObject({
      billType: 'Proiect de Lege',
      initiatorType: 'government',
      initiativeKind: 'parliamentary',
    });
    const both = (
      await repo!.listBills({ billType: { in: ['government', 'parliamentary'] } }, 'updated_desc', {
        page: 1,
        pageSize: 50,
      })
    )._unsafeUnwrap();
    expect(keysOf(both.rows)).toEqual(['t:bill:1', 't:bill:4', 't:bill:7']);
    const days = async (kind: string): Promise<unknown> =>
      (await repo!.billActivity(2026, { billType: { eq: kind } }))._unsafeUnwrap().days;
    expect(await days('parliamentary')).toEqual([{ date: '2026-03-04', total: 1 }]);
    expect(await days('government')).toEqual([]);
  });

  it('reads register references with and without a prefix', async () => {
    const find = async (q: string) =>
      keysOf(
        (
          await repo!.listBills({ q: { contains: q } }, 'updated_desc', { page: 1, pageSize: 50 })
        )._unsafeUnwrap().rows
      );
    expect(await find('PL 12/2026')).toEqual(['t:bill:1', 't:bill:2']);
    expect(await find('12/2026')).toEqual(['t:bill:1', 't:bill:2']);
    expect(await find('PL-x 12/2026')).toEqual(['t:bill:1']);
    expect(await find('L 12/2026')).toEqual(['t:bill:2']);
  });
});

// ── seats + constituencies ────────────────────────────────────────────────────

describe('seats and constituencies on real DDL', () => {
  it('serves the current public seats of the latest legislature, ordered, lean', async () => {
    const seats = (await listSeats(deps(), undefined, undefined))._unsafeUnwrap();
    expect(seats.map((s) => s.mandateKey)).toEqual(['t:2024:2', 't:2024:1', 't:2024:3']);
    for (const s of seats) expect(Object.keys(s)).not.toContain('birthDate');
    const senat = (await listSeats(deps(), '2024', 'senat'))._unsafeUnwrap();
    expect(senat.map((s) => s.mandateKey)).toEqual(['t:2024:3']);
  });

  it('counts seats and mandates per constituency, public only', async () => {
    const rows = (await listConstituencies(deps(), undefined, undefined))._unsafeUnwrap();
    expect(rows).toEqual([
      { name: 'County One', chamber: 'camera_deputatilor', seats: 2, mandates: 3 },
      { name: 'County Two', chamber: 'senat', seats: 1, mandates: 1 },
    ]);
  });
});

// ── one copy per joint sitting ────────────────────────────────────────────────

describe('joint sittings on real DDL', () => {
  const steno = () => makeParliamentStenogramRepo(db!);
  const list = async (filter: FilterInput) =>
    (await steno().listStenogramSessions({ first: 50 }, filter))._unsafeUnwrap();

  it('lists one copy per sitting by default, rows and total', async () => {
    const page = await list({ chamber: { eq: 'comun' } });
    expect(page.items.map((s) => s.sessionKey)).toEqual(['t:s:after', 't:s:j1', 't:s:before']);
    expect(page.total).toBe(3);
    const j1 = page.items.find((s) => s.sessionKey === 't:s:j1')!;
    expect(j1.isPreferredCapture).toBe(true);
    expect(j1.duplicateGroupKey).toBe('joint:2025-03-01');
    expect(j1.alternateCaptureKeys).toEqual(['t:s:j2']); // never the restricted twin
  });

  it('includeAlternateCaptures lists every public capture', async () => {
    const page = await list({ chamber: { eq: 'comun' }, includeAlternateCaptures: { eq: true } });
    expect(page.items.map((s) => s.sessionKey).sort()).toEqual([
      't:s:after',
      't:s:before',
      't:s:j1',
      't:s:j2',
    ]);
    expect(page.total).toBe(4);
  });

  it('a speaker filter keeps the twin only where it alone holds that speaker', async () => {
    const both = await list({ mandateKey: { eq: 't:2024:1' }, chamber: { eq: 'comun' } });
    expect(both.items.map((s) => s.sessionKey)).toEqual(['t:s:after', 't:s:j1', 't:s:before']);
    const twinOnly = await list({ mandateKey: { eq: 't:2024:2' } });
    expect(twinOnly.items.map((s) => s.sessionKey)).toEqual(['t:s:j2']);
    expect(twinOnly.total).toBe(1);
    // A speaker present only in a RESTRICTED capture never surfaces it.
    const restricted = await list({ mandateKey: { eq: 't:2024:3' }, chamber: { eq: 'comun' } });
    expect(restricted.items).toEqual([]);
  });

  it('prev/next steps over the joint sitting once, never onto the twin', async () => {
    const fromBefore = (
      await steno().adjacentSessions({
        sessionKey: 't:s:before',
        sessionDate: '2025-02-01',
        chamber: 'comun',
      })
    )._unsafeUnwrap();
    expect(fromBefore.next?.sessionKey).toBe('t:s:j1');
    const fromAfter = (
      await steno().adjacentSessions({
        sessionKey: 't:s:after',
        sessionDate: '2025-04-01',
        chamber: 'comun',
      })
    )._unsafeUnwrap();
    expect(fromAfter.previous?.sessionKey).toBe('t:s:j1');
    // From the second capture, prev/next moves to the NEIGHBOURING sittings,
    // never to the preferred capture of the same sitting.
    const fromTwin = (
      await steno().adjacentSessions({
        sessionKey: 't:s:j2',
        sessionDate: '2025-03-01',
        chamber: 'comun',
        duplicateGroupKey: 'joint:2025-03-01',
      })
    )._unsafeUnwrap();
    expect(fromTwin.previous?.sessionKey).toBe('t:s:before');
    expect(fromTwin.next?.sessionKey).toBe('t:s:after');
    const twin = (await steno().findStenogramSession('t:s:j2'))._unsafeUnwrap();
    expect(twin?.isPreferredCapture).toBe(false);
  });

  it('another filter only the second capture meets never makes the sitting vanish', async () => {
    const bySource = await list({
      chamber: { eq: 'comun' },
      sourceSystem: { eq: 'senat_stenogram' },
    });
    expect(bySource.items.map((s) => s.sessionKey)).toEqual(['t:s:j2']);
    expect(bySource.total).toBe(1);
    // speaker + source: the speaker is in both captures, only j2 meets the source
    const speakerAndSource = await list({
      mandateKey: { eq: 't:2024:1' },
      sourceSystem: { eq: 'senat_stenogram' },
    });
    expect(speakerAndSource.items.map((s) => s.sessionKey)).toEqual(['t:s:j2']);
  });

  it('a sitting whose preferred capture is restricted is served through its public twin', async () => {
    const page = await list({ chamber: { eq: 'senat' } });
    expect(page.items.map((s) => s.sessionKey)).toEqual(['t:s:k2', 't:s:senat']);
    const fromSenat = (
      await steno().adjacentSessions({
        sessionKey: 't:s:senat',
        sessionDate: '2025-03-02',
        chamber: 'senat',
      })
    )._unsafeUnwrap();
    expect(fromSenat.next?.sessionKey).toBe('t:s:k2');
  });

  it('with several speakers, a capture holding one its preferred holds only privately still lists', async () => {
    // t:2024:5 is in j1 only as a RESTRICTED block and public in j2; j1 passes the
    // filter through t:2024:1, so j2 lists only because the preferred capture's
    // restricted block does not count as holding t:2024:5.
    const page = await list({
      chamber: { eq: 'comun' },
      mandateKey: { in: ['t:2024:1', 't:2024:5'] },
    });
    expect(page.items.map((s) => s.sessionKey)).toEqual([
      't:s:after',
      't:s:j2',
      't:s:j1',
      't:s:before',
    ]);
  });
});

// ── committees ────────────────────────────────────────────────────────────────

describe('committees on real DDL', () => {
  const walk = async (opts: { q?: string; sort?: 'NAME' | 'LEGISLATURE_DESC' }) => {
    const keys: string[] = [];
    let after: string | undefined;
    for (let i = 0; i < 20; i += 1) {
      const page = (
        await repo!.listCommittees(
          undefined,
          undefined,
          { first: 1, ...(after !== undefined && { after }) },
          opts
        )
      )._unsafeUnwrap();
      keys.push(...page.items.map((c) => c.committeeKey));
      if (page.next === null) return keys;
      after = page.next;
    }
    throw new Error('did not terminate');
  };

  it('NAME pages the public rows in byte order, one at a time', async () => {
    const all = (await repo!.listCommittees(undefined, undefined, { first: 1000 }))._unsafeUnwrap();
    expect(all.items.map((c) => c.committeeKey)).not.toContain('t:c:5');
    expect(await walk({})).toEqual(all.items.map((c) => c.committeeKey));
  });

  it('LEGISLATURE_DESC pages newest first, then name; a missing legislature last', async () => {
    expect(await walk({ sort: 'LEGISLATURE_DESC' })).toEqual([
      't:c:6', // 2024 Comisia pentru agricultură
      't:c:1', // 2024 Comisia pentru buget
      't:c:3', // 2024 Comisia pentru învățământ
      't:c:2', // 2020
      't:c:4', // no legislature
    ]);
  });

  it('q is diacritic-insensitive and requires every word', async () => {
    expect(await walk({ q: 'invatamant' })).toEqual(['t:c:3']);
    expect(await walk({ q: 'JURIDICA' })).toEqual(['t:c:4']);
    expect(await walk({ q: 'comisia buget', sort: 'LEGISLATURE_DESC' })).toEqual([
      't:c:1',
      't:c:2',
    ]);
    expect(await walk({ q: 'restransa' })).toEqual([]);
  });
});

// ── agenda ────────────────────────────────────────────────────────────────────

describe('agenda points on real DDL', () => {
  it('limits and filters the current public points; the counts stay full', async () => {
    const first2 = (await getAgenda(deps(), 't:agenda:1', 2, undefined))._unsafeUnwrap()!;
    expect(first2.items.map((i) => i.agendaItemKey)).toEqual(['t:ai:1', 't:ai:2']);
    expect(first2.itemCount).toBe(4);
    // labels of current PUBLIC points only (t:ai:7 is restricted)
    expect(first2.namedBillCount).toBe(1);
    const debate = (await getAgenda(deps(), 't:agenda:1', undefined, 'debate'))._unsafeUnwrap()!;
    expect(debate.items.map((i) => i.agendaItemKey)).toEqual(['t:ai:2', 't:ai:3']);
    const all = (await getAgenda(deps(), 't:agenda:1', undefined, undefined))._unsafeUnwrap()!;
    expect(all.items).toHaveLength(4);
  });
});

// ── names and titles with any accent ──────────────────────────────────────────

describe('accents in names and titles on real DDL', () => {
  beforeAll(async () => {
    if (db === undefined) return;
    await sql`insert into parliament.members
        (mandate_key, chamber, legislature, full_name, constituency_name, is_current, privacy_class)
      values
        ('t:1990:1', 'senat', '1990', 'Synthetic Sándor', 'Mureș',    false, 'public'),
        ('t:1990:2', 'senat', '1990', 'SYNTHETIC SZŐKE',  'MUREŞ',    false, 'public'),
        ('t:1990:3', 'senat', '1990', 'Synthetic Sandru', 'Mureșeni', false, 'public')`.execute(db);
    await sql`insert into parliament.bills (bill_key, title, is_canonical)
      values ('t:bill:a1', 'Obiecţie sesizatã (art. 5)', true),
             ('t:bill:a2', 'Obiecție sesizată [art. 6]', true)`.execute(db);
  });

  const members = async (filter: FilterInput) =>
    (await repo!.listMembers(filter, 'name', { page: 1, pageSize: 50 }))
      ._unsafeUnwrap()
      .rows.map((m) => m.mandateKey)
      .sort();
  const bills = async (q: string) =>
    (await repo!.listBills({ q: { contains: q } }, 'title_asc', { page: 1, pageSize: 50 }))
      ._unsafeUnwrap()
      .rows.map((b) => b.billKey)
      .sort();

  it('finds a member by name, typed with or without the accent', async () => {
    for (const q of ['sandor', 'Sándor', 'SÁNDOR synthetic']) {
      expect(await members({ q: { contains: q } }), q).toEqual(['t:1990:1']);
    }
    expect(await members({ q: { contains: 'szoke' } })).toEqual(['t:1990:2']);
  });

  it('keeps the county filter an exact, accent-blind match', async () => {
    expect(await members({ judet: { eq: 'mures' } })).toEqual(['t:1990:1', 't:1990:2']);
    expect(await members({ judet: { in: ['Mureșeni', 'none'] } })).toEqual(['t:1990:3']);
  });

  it('finds a title in either spelling and takes punctuation literally', async () => {
    for (const q of ['sesizata', 'sesizată', 'sesizatã']) {
      expect(await bills(q), q).toEqual(['t:bill:a1', 't:bill:a2']);
    }
    expect(await bills('(art. 5)')).toEqual(['t:bill:a1']);
    expect(await bills('[art. 6]')).toEqual(['t:bill:a2']);
    expect(await bills('art. .')).toEqual([]);
  });
});
