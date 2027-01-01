/**
 * Parliament list pages, server PR 1 (2026-12-09): the compiled SQL and the
 * use-case rules of the eight approved items, pinned without a database (the
 * capturing driver records every statement and answers with canned rows).
 * Execution against real DDL is the Testcontainers suite
 * `tests/e2e/parliament-lists-pr1.test.ts`.
 */
import { describe, expect, it, vi } from 'vitest';

import {
  getAgenda,
  listConstituencies,
  listSeats,
  type ParliamentUsecaseDeps,
  promulgatedLaws,
} from '@/modules/parliament/core/usecases.js';
import {
  committeeCursor,
  committeesFhash,
  normalizeCommitteeQ,
} from '@/modules/parliament/shell/filters/specs.js';
import { makeParliamentResolvers } from '@/modules/parliament/shell/graphql/resolvers.js';
import { makeParliamentRepo } from '@/modules/parliament/shell/repo/parliament-repo.js';
import { makeParliamentStenogramRepo } from '@/modules/parliament/shell/repo/stenogram-repo.js';
import {
  decodeCursor,
  filterHash,
  foldedPattern,
  type FilterInput,
} from '@/modules/shared/index.js';

import { makeCapturingDb, type CapturedQuery } from '../../fixtures/capturing-db.js';

const flat = (s: string): string => s.replace(/\s+/gu, ' ').trim();
const count = (haystack: string, needle: string): number => haystack.split(needle).length - 1;

type Respond = (sql: string, parameters: readonly unknown[]) => readonly unknown[];

const repoOver = (captured: CapturedQuery[], respond: Respond = () => []) =>
  makeParliamentRepo(makeCapturingDb(captured, { respond }));

const depsOver = (
  captured: CapturedQuery[],
  respond: Respond = () => []
): ParliamentUsecaseDeps => ({
  repo: repoOver(captured, respond),
  meili: null,
});

const resolversOver = (captured: CapturedQuery[], respond: Respond = () => []) =>
  makeParliamentResolvers({
    repo: repoOver(captured, respond),
    meili: null,
    legalActLoader: undefined,
    searchEngineUp: false,
    isApiKeyAuthorized: (): boolean => false,
  }) as Record<string, Record<string, (p: unknown, a: unknown) => Promise<unknown>>>;

// ── 1 + 2: bill stage from the lifecycle projection, and its counts ───────────

const LIFECYCLE = 'from parliament.bill_lifecycle_current l';

describe('bill stage — row, filter and counts read ONE expression', () => {
  it('serves status from the public lifecycle row, enacted shown as promulgated, unknown when absent', async () => {
    const captured: CapturedQuery[] = [];
    await repoOver(captured).listBills({}, 'updated_desc', { page: 1, pageSize: 20 });
    const rows = flat(captured[0]!.sql);
    expect(rows).toContain(LIFECYCLE);
    expect(rows).toContain("l.privacy_class = 'public'");
    expect(rows).toContain("when 'enacted' then 'promulgated'");
    expect(rows).toContain('\'unknown\') as "status"');
    // initiative kind: the public projection row only
    expect(rows).toContain("b.privacy_class = 'public'");
    expect(rows).toContain('from parliament.bill_initiative_kind k');
    expect(rows).toContain("k.privacy_class = 'public'");
  });

  it('filters on the public projection row, as semi-joins (no status_text rule left)', async () => {
    const captured: CapturedQuery[] = [];
    await repoOver(captured).listBills(
      { status: { in: ['promulgated', 'rejected'] } },
      'updated_desc',
      { page: 1, pageSize: 20 }
    );
    for (const q of captured) {
      const text = flat(q.sql);
      expect(text).not.toContain("like 'lege %'");
      expect(text).not.toContain("like 'respins%'");
      expect(text).toContain(
        "exists (select 1 from parliament.bill_lifecycle_current l where l.bill_key = b.bill_key and l.privacy_class = 'public' and l.lifecycle_status in ($"
      );
      // promulgated is the projection's enacted
      expect(q.parameters).toEqual(expect.arrayContaining(['enacted', 'rejected']));
      expect(q.parameters).not.toContain('promulgated');
    }
  });

  it('unknown = no public projection row with a known status, so no bill is dropped', async () => {
    const captured: CapturedQuery[] = [];
    await repoOver(captured).listBills({ status: { eq: 'unknown' } }, 'updated_desc', {
      page: 1,
      pageSize: 20,
    });
    const where = flat(captured[1]!.sql);
    expect(where).toContain('not exists (select 1 from parliament.bill_lifecycle_current l');
    expect(captured[1]!.parameters).toEqual(
      expect.arrayContaining(['enacted', 'rejected', 'withdrawn', 'lapsed', 'in_progress'])
    );
  });

  it('counts in ONE grouped statement, canonical only, ignoring a status in the filter', async () => {
    const captured: CapturedQuery[] = [];
    const repo = repoOver(captured, () => [
      { status: 'in_progress', cnt: '5' },
      { status: 'promulgated', cnt: '7' },
      { status: 'rejected', cnt: '3' },
      { status: 'unknown', cnt: '2' },
      // A value this server does not know yet is counted as unknown, not lost.
      { status: 'suspended', cnt: '1' },
    ]);
    const res = await repo.billStatusCounts({
      status: { eq: 'rejected' },
      billType: { eq: 'government' },
    });
    expect(captured).toHaveLength(1);
    const text = flat(captured[0]!.sql);
    expect(text).toContain('group by 1');
    expect(text).toContain("b.privacy_class = 'public'");
    expect(text).toContain('b.is_canonical');
    expect(captured[0]!.parameters).not.toContain('rejected');
    expect(res._unsafeUnwrap()).toEqual({
      total: 18,
      inProgress: 5,
      promulgated: 7,
      rejected: 3,
      withdrawn: 0,
      lapsed: 0,
      unknown: 3,
    });
  });
});

// ── who initiated a bill: the filter reads the value the row serves ───────────

describe('billType filter — the public projection row, no words of the source', () => {
  const statements = async (filter: FilterInput): Promise<CapturedQuery[]> => {
    const captured: CapturedQuery[] = [];
    const repo = repoOver(captured);
    await repo.listBills(filter, 'updated_desc', { page: 1, pageSize: 20 });
    await repo.billStatusCounts(filter);
    await repo.billActivity(2026, filter);
    return captured;
  };
  const FILTER =
    "exists (select 1 from parliament.bill_initiative_kind k where k.bill_key = b.bill_key and k.privacy_class = 'public' and k.initiative_kind in ($";

  it('is one condition in the list, its total, the stage counts and the calendar', async () => {
    const filtered = (
      await statements({ billType: { in: ['government', 'parliamentary'] } })
    ).filter((q) => flat(q.sql).includes(FILTER));
    // The calendar's year picker is not filtered, by design: everything else is.
    expect(filtered).toHaveLength(4);
    for (const q of filtered) {
      expect(q.parameters).toEqual(expect.arrayContaining(['government', 'parliamentary']));
      expect(flat(q.sql).toLowerCase()).not.toContain('ilike');
    }
  });

  it('asks for nothing but the kind that was asked', async () => {
    const [rows] = await statements({ billType: { eq: 'parliamentary' } });
    expect(rows!.parameters).toContain('parliamentary');
    expect(rows!.parameters).not.toContain('government');
  });
});

describe('bill stage counts — input', () => {
  it('refuses an invalid status the way the list does, without touching the database', async () => {
    const captured: CapturedQuery[] = [];
    const res = await repoOver(captured).billStatusCounts({ status: { eq: 'passed' } });
    expect(res._unsafeUnwrapErr().type).toBe('InvalidInput');
    expect(captured).toHaveLength(0);
  });
});

// ── 7: bill-number prefix forms ───────────────────────────────────────────────

describe('bill q — register references as people type them', () => {
  const refPredicates = async (q: string): Promise<string> => {
    const captured: CapturedQuery[] = [];
    await repoOver(captured).listBills({ q: { contains: q } }, 'updated_desc', {
      page: 1,
      pageSize: 20,
    });
    return flat(captured[1]!.sql);
  };

  it.each(['PL 785/2026', 'PL-785/2026', 'PL785/2026', '785/2026'])(
    '%s matches either register (the number alone does not say which)',
    async (q) => {
      const where = await refPredicates(q);
      expect(where).toContain('b.plx_number =');
      expect(where).toContain('upper(b.senate_number) in');
    }
  );

  it.each(['PL-x 785/2026', 'PLx 785/2026', 'pl x 785/2026'])(
    '%s is the Camera register only',
    async (q) => {
      const where = await refPredicates(q);
      expect(where).toContain('b.plx_number =');
      expect(where).not.toContain('upper(b.senate_number) in');
    }
  );

  it('L 609/2026 is the Senate register only', async () => {
    const where = await refPredicates('L 609/2026');
    expect(where).toContain('upper(b.senate_number) in');
    expect(where).not.toContain('b.plx_number =');
  });
});

// ── 3 + 4: seats and constituencies ───────────────────────────────────────────

const LEAN_SEAT_KEYS = [
  'chamber',
  'constituencyName',
  'fullName',
  'groupId',
  'groupName',
  'legislature',
  'mandateKey',
];

const seatRow = (i: number) => ({
  mandate_key: `t:2024:${String(i)}`,
  chamber: i < 330 ? 'camera_deputatilor' : 'senat',
  legislature: '2024',
  full_name: `Synthetic Member ${String(i)}`,
  group_id: 'g-synthetic',
  group_name: 'Synthetic group',
  constituency_name: 'Synthetic constituency',
});

const withLatest =
  (rows: readonly unknown[]): Respond =>
  (sql) =>
    sql.includes('max(legislature)') ? [{ leg: '2024' }] : rows;

describe('parliamentSeats — the owner-approved exception to the 100-row page', () => {
  it('returns EVERY current seat in one read (464 > 100), lean and public-only', async () => {
    const captured: CapturedQuery[] = [];
    const seats = Array.from({ length: 464 }, (_, i) => seatRow(i));
    const res = await listSeats(depsOver(captured, withLatest(seats)), undefined, undefined);

    const served = res._unsafeUnwrap();
    expect(served).toHaveLength(464);
    expect(Object.keys(served[0]!).sort()).toEqual(LEAN_SEAT_KEYS);

    const read = captured.find((q) => q.sql.includes('"m"."mandate_key"'))!;
    const text = flat(read.sql);
    expect(text).toContain('"m"."is_current" = $');
    expect(text).toContain("m.privacy_class = 'public'");
    expect(text).not.toContain('birth');
    expect(text).not.toContain('end_date');
    expect(text).toContain('limit $');
    // 1,000 is a defensive ceiling, not a page: the whole roster fits under it.
    expect(read.parameters).toContain(1000);
    expect(read.parameters).toContain('2024'); // defaulted to the latest legislature
  });

  it('refuses a chamber members never have, without touching the database', async () => {
    const captured: CapturedQuery[] = [];
    const res = await listSeats(depsOver(captured), '2024', 'comun');
    expect(res._unsafeUnwrapErr().type).toBe('InvalidInput');
    expect(captured).toHaveLength(0);
  });
});

describe('parliamentConstituencies', () => {
  it('groups public members by constituency with current seats and all mandates', async () => {
    const captured: CapturedQuery[] = [];
    const res = await listConstituencies(
      depsOver(
        captured,
        withLatest([
          { constituency_name: 'Synthetic A', chamber: 'senat', seats: '2', mandates: '3' },
        ])
      ),
      undefined,
      'senat'
    );
    expect(res._unsafeUnwrap()).toEqual([
      { name: 'Synthetic A', chamber: 'senat', seats: 2, mandates: 3 },
    ]);
    const text = flat(captured.find((q) => q.sql.includes('group by'))!.sql);
    expect(text).toContain('count(*) filter (where m.is_current)');
    expect(text).toContain("m.privacy_class = 'public'");
    expect(text).toContain('group by "m"."constituency_name", "m"."chamber"');
  });
});

// ── 5: one copy per joint sitting ─────────────────────────────────────────────

const PREFERRED = 'coalesce(ss.is_preferred_capture, true)';

describe('stenogram sittings — one copy per joint sitting', () => {
  const stenoRepo = (captured: CapturedQuery[]) =>
    makeParliamentStenogramRepo(makeCapturingDb(captured));
  const reads = (captured: readonly CapturedQuery[]) =>
    captured.filter((q) => !/\blimit 0\b/u.test(q.sql));

  it('lists the preferred capture by default, in the rows AND the total', async () => {
    const captured: CapturedQuery[] = [];
    await stenoRepo(captured).listStenogramSessions({ first: 20 }, {});
    const r = reads(captured);
    expect(r.length).toBeGreaterThanOrEqual(2);
    for (const q of r) expect(flat(q.sql)).toContain(PREFERRED);
  });

  it('includeAlternateCaptures lists every capture', async () => {
    const captured: CapturedQuery[] = [];
    await stenoRepo(captured).listStenogramSessions(
      { first: 20 },
      { includeAlternateCaptures: { eq: true } }
    );
    for (const q of reads(captured)) expect(flat(q.sql)).not.toContain(PREFERRED);
  });

  it('lists a second capture when no public preferred capture passes the SAME filters', async () => {
    // A source/availability/speaker filter only the other capture meets,
    // or a restricted or missing preferred capture, must never make the sitting
    // vanish: the preferred capture is re-tested under the caller's filters.
    const captured: CapturedQuery[] = [];
    await stenoRepo(captured).listStenogramSessions(
      { first: 20 },
      { sourceSystem: { eq: 'senat_stenogram' }, availability: { eq: 'COMPLETE' } }
    );
    for (const q of reads(captured)) {
      const text = flat(q.sql);
      expect(text).toContain(
        `(${PREFERRED} or not exists ( select 1 from parliament.stenogram_sessions p`
      );
      expect(text).toContain('"p"."source_system" = $');
      expect(text).toContain('"p"."availability" = $');
      expect(text).toContain("p.privacy_class = 'public'");
    }
  });

  it('under a speaker filter also keeps a capture holding a listed speaker its preferred lacks', async () => {
    // Measured 2026-12-09 (read-only): 254 (sitting, speaker) pairs in 126 joint
    // sittings exist ONLY in the non-preferred capture — the two houses identify
    // speakers independently. Hiding the twin there would hide those speeches.
    const captured: CapturedQuery[] = [];
    await stenoRepo(captured).listStenogramSessions(
      { first: 20 },
      { mandateKey: { in: ['t:2024:1', 't:2024:2'] } }
    );
    for (const q of reads(captured)) {
      const text = flat(q.sql);
      expect(text).toContain('ps.mandate_key = sg.mandate_key');
      expect(text).toContain("ps.privacy_class = 'public'");
      expect(text).toContain('where sg.session_key = p.session_key'); // the speaker filter, re-tested on p
    }
  });

  it('serves the alternate capture keys from public rows only', async () => {
    const captured: CapturedQuery[] = [];
    await stenoRepo(captured).listStenogramSessions({ first: 20 }, {});
    const page = flat(reads(captured)[0]!.sql);
    expect(page).toContain('o.duplicate_group_key = ss.duplicate_group_key');
    expect(page).toContain("o.privacy_class = 'public'");
  });

  it('prev/next never steps onto a second copy of the same sitting', async () => {
    const captured: CapturedQuery[] = [];
    await stenoRepo(captured).adjacentSessions({
      sessionKey: 'cdep:9043',
      sessionDate: '2003-09-29',
      chamber: 'camera_deputatilor',
    });
    const r = reads(captured);
    expect(r.length).toBeGreaterThan(0);
    for (const q of r) expect(flat(q.sql)).toContain(PREFERRED);
  });

  it('prev/next from a capture never steps onto another capture of the same sitting', async () => {
    const captured: CapturedQuery[] = [];
    await stenoRepo(captured).adjacentSessions({
      sessionKey: 't:s:j2',
      sessionDate: '2025-03-01',
      chamber: 'comun',
      duplicateGroupKey: 'joint:2025-03-01',
    });
    const r = reads(captured);
    expect(r).toHaveLength(2);
    for (const q of r) {
      expect(flat(q.sql)).toContain('ss.duplicate_group_key is distinct from $');
      expect(q.parameters).toContain('joint:2025-03-01');
    }
  });
});

// ── 8: agenda item limit ──────────────────────────────────────────────────────

const agendaRow = {
  agenda_key: 'cdep_agenda_ordinezi:oid:1',
  chamber: 'camera_deputatilor',
  title: null,
  approved_date: null,
  approved_date_text: null,
  pdf_url: null,
  sittings: [],
  item_count: 86,
  bill_count: 0,
  named_bill_count: 0,
};

describe('parliamentAgenda — item limit and kind', () => {
  // The header statement reads `sitting_agendas as a` (its counts subqueries also
  // mention the items table); the points statement reads `sitting_agenda_items as i`.
  const respond: Respond = (sql) =>
    sql.includes('"parliament"."sitting_agendas" as "a"') ? [agendaRow] : [];

  it('limits and filters the points in SQL; the agenda counts stay full', async () => {
    const captured: CapturedQuery[] = [];
    const res = await getAgenda(depsOver(captured, respond), agendaRow.agenda_key, 5, 'debate');
    const detail = res._unsafeUnwrap();
    expect(detail?.itemCount).toBe(86);
    const items = captured.find((q) => q.sql.includes('"sitting_agenda_items" as "i"'))!;
    const text = flat(items.sql);
    expect(text).toContain('"i"."item_kind" = $');
    expect(text).toContain('order by "i"."row_index" asc, "i"."agenda_item_key" asc limit $');
    expect(items.parameters).toEqual(expect.arrayContaining(['debate', 5]));
  });

  it('reads every point when no limit is given', async () => {
    const captured: CapturedQuery[] = [];
    await getAgenda(depsOver(captured, respond), agendaRow.agenda_key, undefined, undefined);
    const items = captured.find((q) => q.sql.includes('"sitting_agenda_items" as "i"'))!;
    expect(flat(items.sql)).not.toMatch(/ limit \$/u);
  });

  it.each([0, 501, 2.5])('refuses itemsFirst=%s instead of clamping it', async (n) => {
    const captured: CapturedQuery[] = [];
    const res = await getAgenda(depsOver(captured), agendaRow.agenda_key, n, undefined);
    expect(res._unsafeUnwrapErr().type).toBe('InvalidInput');
    expect(captured).toHaveLength(0);
  });

  it('refuses an unknown itemKind', async () => {
    const captured: CapturedQuery[] = [];
    const res = await getAgenda(depsOver(captured), agendaRow.agenda_key, undefined, 'vote');
    expect(res._unsafeUnwrapErr().type).toBe('InvalidInput');
    expect(captured).toHaveLength(0);
  });
});

// ── 9: committees q, sort, page size ──────────────────────────────────────────

const committeeRow = (key: string, name: string, legislature: string | null) => ({
  committee_key: key,
  chamber: 'cdep',
  name,
  legislature,
  committee_type: 'permanent',
  source_url: 'https://example.invalid/committee',
});

describe('parliamentCommittees — q, sort and page size', () => {
  it('gates on public rows', async () => {
    const captured: CapturedQuery[] = [];
    await repoOver(captured).listCommittees(undefined, undefined, { first: 10 });
    expect(flat(captured[0]!.sql)).toContain("co.privacy_class = 'public'");
  });

  it('matches every folded name word', async () => {
    const captured: CapturedQuery[] = [];
    await repoOver(captured).listCommittees(
      undefined,
      undefined,
      { first: 10 },
      {
        q: '  Comisia   pentru Învățământ ',
      }
    );
    const text = flat(captured[0]!.sql);
    expect(count(text, 'co.name ~ $')).toBe(3);
    expect(captured[0]!.parameters).toEqual(
      expect.arrayContaining(['comisia', 'pentru', 'invatamant'].map(foldedPattern))
    );
  });

  it('keeps the pre-existing cursor identity when no q or sort is given', () => {
    expect(committeesFhash({ sort: 'NAME' })).toBe(filterHash('committees::'));
    expect(committeesFhash({ chamber: 'senat', sort: 'NAME' })).toBe(
      filterHash('committees:senat:')
    );
    expect(normalizeCommitteeQ('   ')).toBeUndefined();
  });

  it('LEGISLATURE_DESC orders newest first and pages on a 3-key mixed-direction keyset', async () => {
    const captured: CapturedQuery[] = [];
    const repo = repoOver(captured, () => [
      committeeRow('cdep:a', 'Comisia A', '2024'),
      committeeRow('cdep:b', 'Comisia B', '2020'),
    ]);
    const first = await repo.listCommittees(
      undefined,
      undefined,
      { first: 1 },
      {
        sort: 'LEGISLATURE_DESC',
      }
    );
    expect(flat(captured[0]!.sql)).toContain(
      `order by coalesce(co.legislature, '') desc, "co"."name" asc, "co"."committee_key" asc`
    );
    const next = first._unsafeUnwrap().next!;
    const dec = decodeCursor(next, {
      sort: 'committeeLegislatureDesc',
      dir: 'asc',
      fhash: committeesFhash({ sort: 'LEGISLATURE_DESC' }),
    });
    expect(dec._unsafeUnwrap().keys).toEqual(['2024', 'Comisia A', 'cdep:a']);

    captured.length = 0;
    const second = await repo.listCommittees(
      undefined,
      undefined,
      { first: 1, after: next },
      {
        sort: 'LEGISLATURE_DESC',
      }
    );
    expect(second.isOk()).toBe(true);
    expect(flat(captured[0]!.sql)).toContain(
      `(coalesce(co.legislature, '') < $1 or (coalesce(co.legislature, '') = $2 and (co.name, co.committee_key) > ($3, $4)))`
    );
  });

  it('refuses a cursor replayed under another sort or q', async () => {
    const captured: CapturedQuery[] = [];
    const nameCursor = committeeCursor(
      { sort: 'NAME' },
      { name: 'Comisia A', committeeKey: 'cdep:a', legislature: '2024' }
    );
    const repo = repoOver(captured);
    const otherSort = await repo.listCommittees(
      undefined,
      undefined,
      { first: 1, after: nameCursor },
      {
        sort: 'LEGISLATURE_DESC',
      }
    );
    expect(otherSort._unsafeUnwrapErr().type).toBe('InvalidInput');
    const otherQ = await repo.listCommittees(
      undefined,
      undefined,
      { first: 1, after: nameCursor },
      {
        q: 'buget',
      }
    );
    expect(otherQ._unsafeUnwrapErr().type).toBe('InvalidInput');
    expect(captured).toHaveLength(0);
  });

  it('GraphQL: first up to 1000, and every edge cursor replays under q + sort', async () => {
    const captured: CapturedQuery[] = [];
    const rows = [
      committeeRow('cdep:a', 'Comisia A', '2024'),
      committeeRow('cdep:b', 'Comisia B', '2024'),
    ];
    const resolvers = resolversOver(captured, () => rows);
    const args = { q: 'comisia', sort: 'LEGISLATURE_DESC' };

    await resolvers['Query']!['parliamentCommittees']!(null, { ...args, first: 5000 });
    expect(captured[0]!.parameters.at(-1)).toBe(1001); // limit + 1 under the 1,000 bound

    captured.length = 0;
    const conn = (await resolvers['Query']!['parliamentCommittees']!(null, {
      ...args,
      first: 1,
    })) as { edges: readonly { cursor: string }[] };
    const edgeCursor = conn.edges[0]!.cursor;

    captured.length = 0;
    await resolvers['Query']!['parliamentCommittees']!(null, {
      ...args,
      first: 1,
      after: edgeCursor,
    });
    expect(captured).toHaveLength(1);
    expect(captured[0]!.parameters).toEqual(
      expect.arrayContaining(['2024', 'Comisia A', 'cdep:a'])
    );
  });
});

// ── names and titles with any accent ──────────────────────────────────────────

describe('every name and title search', () => {
  type Repo = ReturnType<typeof repoOver>;
  const offset = { page: 1, pageSize: 5 };
  const window = { itemDate: { gte: '2026-01-01', lte: '2026-01-31' } };
  const searches: readonly [column: string, run: (repo: Repo, q: string) => Promise<unknown>][] = [
    ['m.full_name', (r, q) => r.listMembers({ q: { contains: q } }, 'name', offset)],
    ['m.group_name', (r, q) => r.resolveGroups(q, null, 5)],
    ['m.constituency_name', (r, q) => r.resolveConstituencies(q, 5)],
    ['c.recipient', (r, q) => r.resolveRecipients(q, 5)],
    ['b.title', (r, q) => r.listBills({ q: { contains: q } }, 'title_asc', offset)],
    ['a.title', (r, q) => r.listAgendas({ q }, 0, 5)],
    ['v.title', (r, q) => r.listVotes({ q: { contains: q } }, 'voteDate', 'desc', { first: 5 })],
    [
      "(v.attrs->>'source_title')",
      (r, q) => r.listVotes({ q: { contains: q } }, 'voteDate', 'desc', { first: 5 }),
    ],
    [
      'c.recipient',
      (r, q) => r.listControlItems({ ...window, recipient: { contains: q } }, { first: 5 }),
    ],
    [
      'c.author_name',
      (r, q) => r.listControlItems({ ...window, author: { contains: q } }, { first: 5 }),
    ],
    ['c.title', (r, q) => r.listControlItems({ ...window, q: { contains: q } }, { first: 5 })],
    ['co.name', (r, q) => r.listCommittees(undefined, undefined, { first: 5 }, { q })],
  ];

  it.each(searches)('matches %s with every accent spelled out', async (column, run) => {
    const captured: CapturedQuery[] = [];
    await run(repoOver(captured), 'zoo');
    const query = captured.find((c) => flat(c.sql).includes(`${column} ~ $`));
    expect(query, column).toBeDefined();
    const at = Number(/^\d+/u.exec(flat(query!.sql).split(`${column} ~ $`)[1]!)![0]);
    expect(String(query!.parameters[at - 1])).toMatch(/^\[zZ.*ž.*\]\[oO.*ő.*\]\[oO.*ő.*\]$/u);
  });

  it('matches at most twenty words of a name', async () => {
    const q = Array.from({ length: 500 }, (_, i) => `w${String(i)}`).join(' ');
    const captured: CapturedQuery[] = [];
    await repoOver(captured).listMembers({ q: { contains: q } }, 'name', offset);
    await repoOver(captured).listCommittees(undefined, undefined, { first: 5 }, { q });
    for (const column of ['m.full_name', 'co.name']) {
      const query = captured.find((c) => c.sql.includes(`${column} ~ `));
      expect(count(query!.sql, `${column} ~ `), column).toBe(20);
    }
  });

  it.each(['', ' ', '´'])('an author or recipient of %j keeps the items without one', async (q) => {
    const captured: CapturedQuery[] = [];
    await repoOver(captured).listControlItems(
      { ...window, author: { contains: q }, recipient: { contains: q } },
      { first: 5 }
    );
    expect(captured).not.toHaveLength(0);
    for (const query of captured) expect(query.sql).not.toContain(' ~ ');
  });
});

// ── person ids ────────────────────────────────────────────────────────────────

describe('person ids', () => {
  it.each(['abc', 'p-12', '', '-1', '1.5', ' 12', '1'.repeat(19)])(
    'answers %j as an unknown person, without a query',
    async (id) => {
      const captured: CapturedQuery[] = [];
      const repo = repoOver(captured);
      expect((await repo.findPerson(id))._unsafeUnwrap()).toBeNull();
      expect((await repo.listPersonMandates(id))._unsafeUnwrap()).toEqual([]);
      expect((await repo.listGroupIntervalsForPerson(id))._unsafeUnwrap()).toEqual([]);
      expect(captured).toHaveLength(0);
    }
  );

  it.each(['7', '1'.repeat(18)])('still reads %s', async (id) => {
    const captured: CapturedQuery[] = [];
    const repo = repoOver(captured);
    await repo.findPerson(id);
    await repo.listPersonMandates(id);
    await repo.listGroupIntervalsForPerson(id);
    expect(captured).toHaveLength(3);
    for (const query of captured) expect(query.parameters.flat()).toContain(id);
  });
});

// ── promulgation dates ────────────────────────────────────────────────────────

describe('promulgation dates', () => {
  const answering =
    (ready: boolean): Respond =>
    (sql) =>
      sql.includes('as ready') ? [{ ready }] : [];
  const offset = { page: 1, pageSize: 5 };
  const filter = { promulgatedAt: { gte: '2025-01-01', lte: '2025-12-31' } };

  it('reads the columns by name from the row, so a database without them still serves bills', async () => {
    const captured: CapturedQuery[] = [];
    await repoOver(captured).listBills({}, 'title_asc', offset);
    const text = flat(captured[0]!.sql);
    expect(text).toContain("select to_jsonb(l)->>'promulgated_on' from");
    expect(text).not.toMatch(/l\.promulgated_on/u);
    // Without a date filter nothing asks whether the dates are there.
    expect(captured.some((q) => q.sql.includes('as ready'))).toBe(false);
  });

  it('refuses the count, not answers zero, when the dates are gone since the check', async () => {
    const counted =
      (anyDate: boolean): Respond =>
      (sql) =>
        sql.includes('as ready')
          ? [{ ready: true }]
          : [{ laws: anyDate ? 3 : 0, without_date: 1, any_date: anyDate }];
    const read = (respond: Respond) =>
      promulgatedLaws(depsOver([], respond), '2025-01-01', '2025-12-31');
    expect((await read(counted(true)))._unsafeUnwrap()).toEqual({ laws: 3, withoutDate: 1 });
    expect((await read(counted(false)))._unsafeUnwrapErr().type).toBe('ServiceUnavailable');
  });

  it('asks again: a no after a minute, a yes after five, and a failed check at once', async () => {
    vi.useFakeTimers();
    try {
      let answer: boolean | Error = new Error('test');
      let asked = 0;
      const repo = repoOver([], (sql) => {
        if (!sql.includes('as ready')) return [];
        asked += 1;
        if (answer instanceof Error) throw answer;
        return [{ ready: answer }];
      });
      const read = async () => {
        const result = await repo.listBills(filter, 'title_asc', offset);
        return result.isOk() ? 'ok' : result.error.type;
      };
      expect(await read()).toBe('Database');
      answer = false;
      expect(await read()).toBe('ServiceUnavailable');
      answer = true;
      vi.advanceTimersByTime(59_999);
      expect(await read()).toBe('ServiceUnavailable');
      vi.advanceTimersByTime(1);
      expect(await read()).toBe('ok');
      answer = false;
      vi.advanceTimersByTime(299_999);
      expect(await read()).toBe('ok');
      vi.advanceTimersByTime(1);
      expect(await read()).toBe('ServiceUnavailable');
      expect(asked).toBe(4);
    } finally {
      vi.useRealTimers();
    }
  });

  it.each([[{}], [{ gte: null, lte: null }]])(
    'treats the empty range %j as no filter',
    async (range) => {
      const captured: CapturedQuery[] = [];
      const empty = { promulgatedAt: range } as unknown as FilterInput;
      const listed = await repoOver(captured, answering(false)).listBills(
        empty,
        'title_asc',
        offset
      );
      expect(listed.isOk()).toBe(true);
      expect(captured.some((q) => q.sql.includes('as ready'))).toBe(false);
    }
  );

  it.each(['0000-01-01', '2025-02-30', 'x'])('refuses the date %j', async (gte) => {
    const captured: CapturedQuery[] = [];
    const refused = await repoOver(captured).listBills(
      { promulgatedAt: { gte } },
      'title_asc',
      offset
    );
    expect(refused._unsafeUnwrapErr().type).toBe('InvalidInput');
    expect(captured).toHaveLength(0);
  });

  it('refuses a date filter until the dates are loaded, and asks once a minute at most', async () => {
    const captured: CapturedQuery[] = [];
    const repo = repoOver(captured, answering(false));
    for (let i = 0; i < 2; i += 1) {
      const refused = await repo.listBills(filter, 'title_asc', offset);
      expect(refused._unsafeUnwrapErr().type).toBe('ServiceUnavailable');
    }
    expect(captured).toHaveLength(1);
  });

  it('filters by the date on a public row, and asks only once when the dates are there', async () => {
    const captured: CapturedQuery[] = [];
    const repo = repoOver(captured, answering(true));
    await Promise.all([
      repo.listBills(filter, 'title_asc', offset),
      repo.listBills(filter, 'title_asc', offset),
    ]);
    await repo.listBills(filter, 'title_asc', offset);
    expect(captured.filter((q) => q.sql.includes('as ready'))).toHaveLength(1);
    const read = captured.find((q) => q.sql.includes('l.promulgated_on >='))!;
    expect(flat(read.sql)).toContain(
      "l.bill_key = b.bill_key and l.privacy_class = 'public' and l.lifecycle_status = 'enacted' and l.promulgated_on >= $"
    );
    expect(read.parameters).toEqual(expect.arrayContaining(['2025-01-01', '2025-12-31']));
  });

  it.each([
    [{ from: '2025-02-30', to: '2025-03-01' }],
    [{ from: '2025-03-01', to: 'x' }],
    [{ from: '2025-03-02', to: '2025-03-01' }],
  ])('refuses the period %j before any query', async ({ from, to }) => {
    const captured: CapturedQuery[] = [];
    const refused = await promulgatedLaws(depsOver(captured), from, to);
    expect(refused._unsafeUnwrapErr().type).toBe('InvalidInput');
    expect(captured).toHaveLength(0);
  });
});
