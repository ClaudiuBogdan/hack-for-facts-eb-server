/**
 * A list reads the facts of its rows in one go: the same question takes as many connections for a
 * bill with forty initiators and votes as for one with three. The whole app on a real PostgreSQL.
 */
import { readFileSync } from 'node:fs';
import path from 'node:path';

import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it as vitestIt, vi } from 'vitest';

import { buildRedesignApp } from '@/app/build-redesign-app.js';

import { startDisposablePostgres, teardownDisposablePostgres } from './disposable-postgres.js';

import type { StartedPostgreSqlContainer } from '@testcontainers/postgresql';
import type { FastifyInstance } from 'fastify';

let container: StartedPostgreSqlContainer | undefined;
let app: FastifyInstance | undefined;
/** The connections the last question took. */
let taken = 0;
const connect = vi.spyOn(pg.Pool.prototype, 'connect');

const it = (name: string, test: () => Promise<void>): void => {
  vitestIt(name, async ({ skip }) => {
    if (app === undefined) {
      if (process.env['TEST_E2E_REQUIRED'] === '1') throw new Error('container runtime required');
      skip();
    }
    await test();
  });
};

const DDL = ['parliament-lists-ddl.sql', 'parliament-links-ddl.sql']
  .map((file) => readFileSync(path.resolve(__dirname, '../fixtures/parliament', file), 'utf8'))
  .join(';\n');

/** Bills with 3, 40 and 120 members who initiated them, and as many votes; every member has facts. */
const ROWS = `
  insert into parliament.bills (bill_key, title, is_canonical)
    select 'b:' || n, 'Bill ' || n, true from unnest(array[3, 40, 120]) n;
  insert into parliament.persons (person_id, canonical_name, normalized_name)
    select i, 'Invented ' || i, 'invented ' || i from generate_series(1, 120) i;
  insert into parliament.parliamentary_groups (group_id, chamber, name)
    select 'g:' || g, 'senat', 'Group ' || g from generate_series(0, 4) g;
  insert into parliament.members (mandate_key, chamber, legislature, full_name, person_id, is_current, attrs)
    select 'm:' || i, 'senat', '2024', 'Invented ' || i, i, true, '{}' from generate_series(1, 120) i;
  insert into parliament.group_membership_intervals (mandate_key, group_id, valid_from)
    select 'm:' || i, 'g:' || (i + k) % 5, date '2024-12-20' + k from generate_series(1, 120) i, generate_series(0, 1) k;
  insert into parliament.member_declarations (declaration_id, mandate_key, declaration_type, label)
    select i * 10 + k, 'm:' || i, 'assets', i || '/' || k from generate_series(1, 120) i, generate_series(1, 2) k;
  insert into parliament.committee_memberships (membership_key, membership_source, committee_key, mandate_key)
    select 's:' || i, 'cdep_committee', 'c:1', 'm:' || i from generate_series(1, 120) i;
  insert into parliament.member_initiatives (initiative_key, mandate_key, bill_key, title)
    select 'i:' || n || ':' || i, 'm:' || i, 'b:' || n, 'Bill' from unnest(array[3, 40, 120]) n, generate_series(1, n) i;
  -- Every other vote is resolved to its bill.
  insert into parliament.votes
    (vote_key, chamber, vote_date, title, bill_key, resolved_display_bill_key, resolution_status, attrs)
    select 'v:' || n || ':' || i, 'senat', date '2025-01-01' + i, 'Vote ' || i, 'b:' || n,
           case when i % 2 = 0 then 'b:' || n end, case when i % 2 = 0 then 'resolved' else 'unresolved' end,
           jsonb_build_object('vote_action', 'Subject ' || i)
      from unnest(array[3, 40, 120]) n, generate_series(1, n) i;
  insert into parliament.bill_vote_links (vote_key, bill_key, role, resolution_status)
    select 'v:' || n || ':' || i, 'b:' || n, 'final_adoption', 'linked' from unnest(array[3, 40, 120]) n, generate_series(1, n) i;
  insert into parliament.vote_observations (observation_key, vote_key, member_name, group_name)
    select 'o:' || n || ':' || i, 'v:' || n || ':' || i, 'Invented ' || i, 'Group ' || i % 5
      from unnest(array[3, 40, 120]) n, generate_series(1, n) i;
  insert into parliament.vote_positions
    (position_key, vote_key, representative_observation_key, mandate_key, effective_choice)
    select 'p:' || n || ':' || i, 'v:' || n || ':' || i, 'o:' || n || ':' || i, 'm:' || i, 'pentru'
      from unnest(array[3, 40, 120]) n, generate_series(1, n) i;
  insert into parliament.speeches (speech_key, mandate_key, chamber, spoken_at, title, privacy_class, is_canonical)
    select 'sp:' || i, 'm:' || (i % 7 + 1), 'senat', date '2025-02-01' + i, 'Speech ' || i, 'public', false
      from generate_series(1, 100) i;`;

beforeAll(async () => {
  container = await startDisposablePostgres('parliament_list_reads');
  if (container === undefined) return;
  const pool = new pg.Pool({ connectionString: container.getConnectionUri(), max: 1 });
  await pool.query(`create schema parliament; ${DDL}; ${ROWS}`);
  await pool.end();
  ({ app } = await buildRedesignApp({
    logLevel: 'silent',
    modules: ['parliament'],
    kernelConfig: {
      loadHiddenNames: () => Promise.resolve([]),
      prodDatabaseUrl: container.getConnectionUri(),
      meiliHost: '',
      meiliApiKey: '',
      opensearchUrl: '',
    },
  }));
  await app.ready();
}, 180_000);

afterAll(async () => teardownDisposablePostgres(container, async () => app?.close()));

const ask = async <T>(query: string): Promise<T> => {
  if (app === undefined) throw new Error('the app did not start');
  connect.mockClear();
  const response = await app.inject({
    method: 'POST',
    url: '/api/v1/graphql',
    payload: { query },
  });
  taken = connect.mock.calls.length;
  const answer: { data: T; errors?: unknown } = response.json();
  expect(answer.errors).toBeUndefined();
  return answer.data;
};

describe('the reads of a list', () => {
  interface Bill {
    parliamentBill: {
      initiators: Record<string, unknown>[];
      voteLinks: { voteKey: string; vote: Record<string, unknown> }[];
    };
  }
  const bill = async (size: number, fields: string): Promise<Bill['parliamentBill']> =>
    (await ask<Bill>(`{ parliamentBill(billKey: "b:${String(size)}") { ${fields} } }`))
      .parliamentBill;

  it('are the same for three initiators and for a hundred and twenty', async () => {
    const facts = `initiators { mandateKey person { canonicalName } groupIntervals { validFrom group { name } }
      declarations { label } committeeMemberships { membershipKey } }`;
    // Once before counting: what the server looks up once and keeps.
    await bill(3, facts);
    await bill(3, facts);
    const few = taken;
    for (const size of [40, 120]) {
      const { initiators } = await bill(size, facts);
      expect(taken).toBe(few);
      expect(initiators).toHaveLength(size);
      // Everyone has their own facts, not a neighbour's.
      for (const member of initiators) {
        const n = String(member['mandateKey']).slice(2);
        expect(member).toMatchObject({
          person: { canonicalName: `Invented ${n}` },
          groupIntervals: [
            { validFrom: '2024-12-20', group: { name: `Group ${String(Number(n) % 5)}` } },
            { validFrom: '2024-12-21', group: { name: `Group ${String((Number(n) + 1) % 5)}` } },
          ],
          committeeMemberships: [{ membershipKey: `s:${n}` }],
        });
        expect(member['declarations']).toEqual([{ label: `${n}/1` }, { label: `${n}/2` }]);
      }
    }
    expect(few).toBeLessThan(20);
  });

  it('grow in parts where ballots are added up: ten members, fifty votes', async () => {
    const reads = async (size: number, fields: string): Promise<number> => {
      const { initiators } = await bill(size, fields);
      // Member 3 voted on all three bills, member 40 on two, member 120 on one.
      for (const { mandateKey, activityCounts } of initiators as {
        mandateKey: string;
        activityCounts: { votes: number };
      }[]) {
        const n = Number(mandateKey.slice(2));
        expect(activityCounts).toEqual({ votes: n <= 3 ? 3 : n <= 40 ? 2 : 1 });
      }
      return taken;
    };
    const counts = 'initiators { mandateKey activityCounts { votes } }';
    await reads(3, counts);
    const one = await reads(3, counts);
    expect(await reads(40, counts)).toBe(one + 3);
    expect(await reads(120, counts)).toBe(one + 11);
    const groups = 'voteLinks { vote { groupBreakdown { groupName pentru } } }';
    const groupReads = async (size: number): Promise<number> => {
      await bill(size, groups);
      return taken;
    };
    const few = await groupReads(3);
    expect(await groupReads(40)).toBe(few);
    expect(await groupReads(120)).toBe(few + 2);
    // The part begins anew after exactly fifty votes.
    const page = async (first: number): Promise<number> => {
      await ask(
        `{ parliamentVotes(first: ${String(first)}) { edges { node { groupBreakdown { groupName } } } } }`
      );
      return taken;
    };
    await page(1);
    const single = await page(1);
    expect(await page(50)).toBe(single);
    expect(await page(51)).toBe(single + 1);
  });

  it('are few for the votes of a bill, each vote with its own subject and groups', async () => {
    const fields =
      'voteLinks { voteKey vote { voteKey voteSubject bill { title } voteLinks { voteKey } groupBreakdown { groupName pentru } } }';
    const { voteLinks } = await bill(120, fields);
    expect(voteLinks).toHaveLength(120);
    expect(taken).toBeLessThan(20);
    for (const { voteKey, vote } of voteLinks) {
      const n = voteKey.split(':')[2] ?? '';
      expect(vote).toMatchObject({
        voteKey,
        voteSubject: `Subject ${n}`,
        bill: Number(n) % 2 === 0 ? { title: 'Bill 120' } : null,
        voteLinks: [{ voteKey }],
        groupBreakdown: [{ groupName: `Group ${String(Number(n) % 5)}`, pentru: 1 }],
      });
    }
  });

  it('are one more for the members behind a page of speeches', async () => {
    const speeches = async (fields: string) =>
      ask<{
        parliamentSpeeches: { edges: { node: { member: { fullName: string }; title: string } }[] };
      }>(
        `{ parliamentSpeeches(first: 100, filter: { spokenAt: { gte: "2025-01-01", lte: "2025-12-31" } }) { edges { node { ${fields} } } } }`
      );
    await speeches('title');
    await speeches('title');
    const without = taken;
    const page = await speeches('title member { fullName }');
    expect(taken).toBe(without + 1);
    expect(page.parliamentSpeeches.edges).toHaveLength(100);
    for (const { node } of page.parliamentSpeeches.edges) {
      const n = Number(node.title.slice('Speech '.length));
      expect(node.member.fullName).toBe(`Invented ${String((n % 7) + 1)}`);
    }
  });
});
