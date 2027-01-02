/**
 * Parliament unit tests — usecases over a MOCKED port (no DB). Covers the
 * cross-field guards (cohesion mode/cap, votes q-only bound, control bound), the
 * marquee lineage assembly, the dangling-loader tolerance, and graceful degrade.
 */

import { err, ok, type Result } from 'neverthrow';
import { describe, expect, it, vi } from 'vitest';

import {
  COHESION_VOTE_CAP,
  type ParliamentMember,
  type ParliamentMemberVote,
  type ParliamentPerson,
} from '@/modules/parliament/core/types.js';
import {
  COMMITTEE_LINKED_BILLS_CAP,
  getCommittee,
  getCommitteeLinkedBills,
  getCommitteeRoster,
  getDataFreshness,
  getLineageForAct,
  getMemberSpeechActivity,
  getMemberSpeechesConnection,
  getMemberVoteActivity,
  getMemberVotes,
  listControlItems,
  listVotes,
  normalizeSpeechQ,
  rankVoteCohesion,
  type ParliamentUsecaseDeps,
} from '@/modules/parliament/core/usecases.js';
import { memberSpeechesFhash } from '@/modules/parliament/index.js';
import { makeParliamentResolvers } from '@/modules/parliament/shell/graphql/resolvers.js';
import { makeParliamentMcpTools } from '@/modules/parliament/shell/mcp/tools.js';

import type { LineageVoteRow, ParliamentRepo } from '@/modules/parliament/core/ports.js';
import type { ApiError } from '@/modules/shared/index.js';

const okp = <T>(v: T): Promise<Result<T, ApiError>> => Promise.resolve(ok(v));

/** A repo stub: every method rejects unless explicitly overridden (so a test that
 * hits an unexpected method fails loudly). */
const makeRepo = (over: Partial<ParliamentRepo>): ParliamentRepo => {
  const notImpl = (name: string) => (): never => {
    throw new Error(`unexpected repo call: ${name}`);
  };
  const base = new Proxy({} as ParliamentRepo, {
    get(_t, prop: string) {
      return over[prop as keyof ParliamentRepo] ?? notImpl(prop);
    },
  });
  return base;
};

const deps = (repo: ParliamentRepo): ParliamentUsecaseDeps => ({ repo, meili: null });

const fakeVote = (voteKey: string) => ({
  voteKey,
  chamber: 'camera_deputatilor',
  voteDate: '2022-05-04',
  title: null,
  tally: { pentru: 275, impotriva: 0, abtinere: 1, nuAVotat: 1, present: 277 },
  outcome: 'adoptat',
  divisionNumber: null,
  billKey: '12760',
  lawReference: null,
  sourceUrl: null,
  tallyMismatch: false,
  kind: 'legislative',
  voteSubject: null,
  voteDateTimeText: null,
  // W1.3: mirror the legacy billKey so `bill` still resolves for these
  // fixtures — they exercise dossier/child wiring, not resolution.
  resolutionStatus: 'resolved',
  resolutionMethod: 'agree',
  resolvedDisplayBillKey: '12760',
});

describe('Parliament MCP scope', () => {
  const tools = makeParliamentMcpTools({
    ...deps(
      makeRepo({
        resolveGroups: (q, legislature, limit) => {
          expect([q, legislature, limit]).toEqual(['nordica', '2024', 1]);
          return okp([{ value: 'G31', label: 'Nordica' }]);
        },
      })
    ),
    clientBaseUrl: 'https://example.test',
  });
  const resolve = tools.find((t) => t.name === 'resolve_parliament_filters')!;
  const activity = tools.find((t) => t.name === 'get_parliament_member_activity')!;

  it('keeps the division separate from any bill and omits the legacy key even on conflict', async () => {
    const source = 'https://www.cdep.ro/pls/steno/eVot.Nominal?idv=14';
    const group = {
      groupName: null,
      pentru: 2,
      impotriva: 0,
      abtinere: 1,
      nuAVotat: 2,
      unknown: 3,
      conflicting: 1,
    };
    const vote = makeParliamentMcpTools({
      ...deps(
        makeRepo({
          findVote: async (key) =>
            ok({
              ...fakeVote(key),
              voteSubject: 'Amendment',
              resolutionStatus: 'conflict',
              resolvedDisplayBillKey: 'unconfirmed',
              sourceUrl: source,
              tallyMismatch: true,
            }),
          voteGroupBreakdown: async () => ok([group]),
        })
      ),
      clientBaseUrl: 'https://example.test',
    }).find((t) => t.name === 'get_parliament_vote')!;
    const out = await vote.handler({ voteKey: ' cdep:14 ' });
    expect(out).toMatchObject({
      ok: true,
      link: 'https://example.test/parlament/voturi/camera/cdep%3A14',
      item: {
        voteKey: 'cdep:14',
        resolutionStatus: 'conflict',
        resolvedDisplayBillKey: null,
        sourceUrl: source,
        tallyMismatch: true,
        groupBreakdown: [group],
      },
    });
    expect(out.item).not.toHaveProperty('billKey');
    expect(out.item).not.toHaveProperty('ballots');
    expect(out.item).not.toHaveProperty('outcome');
    expect(out.item).toMatchObject({ tally: { pentru: 275, impotriva: 0 } });
    expect(out.summary).toContain('official count disagrees with the recorded individual votes');
    expect(out.summary).toContain('does not compare group subtotals');
    expect(out.summary).toContain('The counts alone do not say whether the motion carried');
  });

  it('requires an exact vote key and never reads a group for a missing public division', async () => {
    let calls = 0;
    const vote = makeParliamentMcpTools({
      ...deps(
        makeRepo({
          findVote: async () => {
            calls++;
            return ok(null);
          },
        })
      ),
      clientBaseUrl: 'https://example.test',
    }).find((t) => t.name === 'get_parliament_vote')!;
    for (const input of [
      {},
      { voteKey: '1253' },
      { voteKey: 'cdep:1/2' },
      { voteKey: 'cdep:3', chamber: 'senat' },
    ]) {
      expect(await vote.handler(input)).toMatchObject({ ok: false, errorCode: 'INVALID_INPUT' });
    }
    expect(calls).toBe(0);
    const out = await vote.handler({ voteKey: 'senat:AAAA-51' });
    expect(out).toMatchObject({ ok: true, item: null });
    expect(out).not.toHaveProperty('link');
    expect(calls).toBe(1);
  });

  it.each([
    null,
    'https://senat.ro.example.org/vote',
    'https://user@senat.ro/list',
    'javascript:void(0)',
  ])('does not invent a chamber source (%s)', async (sourceUrl) => {
    const vote = makeParliamentMcpTools({
      ...deps(
        makeRepo({
          findVote: async (key) =>
            ok({ ...fakeVote(key), chamber: 'senat', voteSubject: null, outcome: null, sourceUrl }),
          voteGroupBreakdown: async () => ok([]),
        })
      ),
      clientBaseUrl: 'https://example.test',
    }).find((t) => t.name === 'get_parliament_vote')!;
    const out = await vote.handler({ voteKey: 'senat:10-AB' });
    expect(out.summary).not.toContain('official count disagrees');
    expect(out.summary).not.toContain('group subtotals');
    expect(out).toMatchObject({
      ok: true,
      link: 'https://example.test/parlament/voturi/senat/senat%3A10-AB',
      item: {
        sourceUrl: null,
        groupBreakdown: [],
      },
    });
    expect(out.item).not.toHaveProperty('outcome');
  });

  it('applies legislature to groups and rejects it for person lookup before reading', async () => {
    const args = { q: 'Nordica', legislature: '2024', limit: 1 };
    expect(await resolve.handler({ ...args, dim: 'group' })).toMatchObject({
      ok: true,
      query: args,
      items: [{ value: 'G31' }],
    });
    expect(await resolve.handler({ ...args, dim: 'person' })).toMatchObject({
      ok: false,
      errorCode: 'INVALID_INPUT',
    });
  });

  it('keeps votes tied to the term that supplied them and exposes both links', async () => {
    const repo = makeRepo({
      findPerson: () =>
        okp({ personId: '704', canonicalName: 'Vera Dorneanu' } as ParliamentPerson),
      listPersonMandates: () =>
        okp([
          { mandateKey: '1:2024:21', legislature: '2024' },
          { mandateKey: '1:2016:42', legislature: '2016' },
        ] as ParliamentMember[]),
      listMemberVotes: (key) => {
        const items = key === '1:2016:42' ? [{ voteKey: 'V28' } as ParliamentMemberVote] : [];
        return okp({ items, next: null, total: items.length });
      },
    });
    const tool = makeParliamentMcpTools({
      ...deps(repo),
      clientBaseUrl: 'https://example.test',
    }).find((t) => t.name === 'get_parliament_member_activity')!;
    const result = await tool.handler({ personId: '704', kinds: ['votes'], limit: 1 });
    expect(result).toMatchObject({
      ok: true,
      meta: { sampled: true },
      link: 'https://example.test/parlament/membri/1%3A2024%3A21',
      item: {
        mandates: [
          { mandateKey: '1:2024:21', link: result.link },
          { mandateKey: '1:2016:42', link: 'https://example.test/parlament/membri/1%3A2016%3A42' },
        ],
        votes: [{ voteKey: 'V28', mandateKey: '1:2016:42' }],
      },
    });
    expect(result.summary).toContain('one mandate only');
  });

  it('gives the choice of a member in each vote, and no result of the vote', async () => {
    const row = { voteKey: 'V29', choice: 'pentru', outcome: 'adoptat' } as ParliamentMemberVote;
    const tool = makeParliamentMcpTools({
      ...deps(
        makeRepo({
          findMember: () => okp({ mandateKey: '1:2024:21', personId: null } as ParliamentMember),
          listMemberVotes: () => okp({ items: [row], next: null, total: 1 }),
        })
      ),
      clientBaseUrl: 'https://example.test',
    }).find((t) => t.name === 'get_parliament_member_activity')!;
    const result = await tool.handler({ mandateKey: '1:2024:21', kinds: ['votes'] });
    const { votes } = result.item as { votes: Record<string, unknown>[] };
    expect(votes).toHaveLength(1);
    expect(votes[0]).toMatchObject({ voteKey: 'V29', choice: 'pentru' });
    expect(votes[0]).not.toHaveProperty('outcome');
  });

  it('rejects conflicting and missing scopes before reading', async () => {
    for (const args of [{ personId: '703', mandateKey: '2:2020:78' }, {}]) {
      expect(await activity.handler(args)).toMatchObject({
        ok: false,
        errorCode: 'INVALID_INPUT',
      });
    }
  });
});

describe('rankVoteCohesion — mode + cap guards (Codex BLOCKER #1)', () => {
  it('rejects when neither mode is provided', async () => {
    const r = await rankVoteCohesion(deps(makeRepo({})), {});
    expect(r.isErr()).toBe(true);
    if (r.isErr()) expect(r.error.type).toBe('InvalidInput');
  });

  it('rejects when BOTH billKey and window are provided', async () => {
    const r = await rankVoteCohesion(deps(makeRepo({})), {
      billKey: '1',
      chamber: 'senat',
      from: '2020-01-01',
      to: '2020-12-31',
    });
    expect(r.isErr()).toBe(true);
  });

  it.each([
    { billKey: '1', chamber: 'senat' },
    { billKey: '1', from: '2024-01-01' },
    { billKey: '1', to: '2024-01-01' },
    { chamber: 'senat', from: '2024-01-01' },
    { chamber: 'senat', from: '2023-02-29', to: '2023-03-01' },
    { chamber: 'senat', from: '2024-03-01', to: '2024-02-29' },
    { chamber: 'other', from: '2024-02-29', to: '2024-02-29' },
  ])('rejects an invalid scope before lookup: %o', async (input) => {
    const result = await rankVoteCohesion(deps(makeRepo({})), input);
    expect(result.isErr()).toBe(true);
    if (result.isErr()) expect(result.error.type).toBe('InvalidInput');
  });

  it('treats explicit GraphQL nulls as omitted scope fields', async () => {
    const repo = makeRepo({ voteKeysForBill: () => okp([]) });
    const query = makeParliamentResolvers({
      repo,
      meili: null,
      legalActLoader: undefined,
      searchEngineUp: false,
      isApiKeyAuthorized: () => false,
    })['Query'] as { parliamentVoteCohesion: (parent: unknown, args: unknown) => Promise<unknown> };
    await expect(
      query.parliamentVoteCohesion(null, { billKey: '1', chamber: null, from: null })
    ).resolves.toEqual([]);
    await expect(
      query.parliamentVoteCohesion(null, { billKey: '1', chamber: 'senat' })
    ).rejects.toThrow('cannot be combined');
  });

  it('keeps the exact group at the inclusive vote cap', async () => {
    const keys = Array.from({ length: COHESION_VOTE_CAP }, (_, i) => String(i));
    const cohesionForVoteKeys = vi.fn(() => okp([]));
    const repo = makeRepo({ voteKeysForBill: () => okp(keys), cohesionForVoteKeys });
    const result = await rankVoteCohesion(deps(repo), { billKey: '1', group: 'Est' });
    expect(result.isOk()).toBe(true);
    expect(cohesionForVoteKeys).toHaveBeenCalledWith(keys, 'Est');
  });

  it('rejects a window whose vote set OVERFLOWS the cap before any vote_records fan-in', async () => {
    const voteKeysForWindow = vi.fn(() => okp({ voteKeys: [], overflow: true }));
    const cohesionForVoteKeys = vi.fn(() => okp([]));
    const r = await rankVoteCohesion(deps(makeRepo({ voteKeysForWindow, cohesionForVoteKeys })), {
      chamber: 'camera_deputatilor',
      from: '2020-01-01',
      to: '2024-12-31',
    });
    expect(r.isErr()).toBe(true);
    expect(voteKeysForWindow).toHaveBeenCalledOnce();
    // CRITICAL: cohesion (the vote_records fan-in) is NEVER reached on overflow.
    expect(cohesionForVoteKeys).not.toHaveBeenCalled();
  });

  it('passes the cap value to voteKeysForWindow', async () => {
    const voteKeysForWindow = vi.fn(() => okp({ voteKeys: ['cdep:1'], overflow: false }));
    const cohesionForVoteKeys = vi.fn(() => okp([]));
    await rankVoteCohesion(deps(makeRepo({ voteKeysForWindow, cohesionForVoteKeys })), {
      chamber: 'senat',
      from: '2020-01-01',
      to: '2020-12-31',
    });
    expect(voteKeysForWindow).toHaveBeenCalledWith(
      'senat',
      '2020-01-01',
      '2020-12-31',
      COHESION_VOTE_CAP
    );
  });

  it('rejects a bill whose vote set exceeds the cap', async () => {
    const many = Array.from({ length: COHESION_VOTE_CAP + 1 }, (_, i) => `cdep:${String(i)}`);
    const voteKeysForBill = vi.fn(() => okp(many as readonly string[]));
    const cohesionForVoteKeys = vi.fn(() => okp([]));
    const r = await rankVoteCohesion(deps(makeRepo({ voteKeysForBill, cohesionForVoteKeys })), {
      billKey: 'b1',
    });
    expect(r.isErr()).toBe(true);
    expect(cohesionForVoteKeys).not.toHaveBeenCalled();
  });
});

describe('listVotes — q-only bound guard', () => {
  it('rejects a q-only query when the search engine is down and no bound is given', async () => {
    const r = await listVotes(deps(makeRepo({})), {
      filter: { q: { contains: 'lege' } },
      sort: 'voteDate',
      dir: 'desc',
      page: { first: 20 },
      searchEngineUp: false,
    });
    expect(r.isErr()).toBe(true);
    if (r.isErr()) expect(r.error.type).toBe('InvalidInput');
  });

  it('allows a q query WITH a chamber bound', async () => {
    const listVotesFn = vi.fn(() =>
      okp({ items: [], next: null, total: 0, totalEstimated: false })
    );
    const r = await listVotes(deps(makeRepo({ listVotes: listVotesFn })), {
      filter: { q: { contains: 'lege' }, chamber: { eq: 'senat' } },
      sort: 'voteDate',
      dir: 'desc',
      page: { first: 20 },
      searchEngineUp: false,
    });
    expect(r.isOk()).toBe(true);
    expect(listVotesFn).toHaveBeenCalledOnce();
  });

  it('an EMPTY chamber object does NOT count as a bound (Codex BLOCKER #1)', async () => {
    const r = await listVotes(deps(makeRepo({})), {
      filter: { q: { contains: 'lege' }, chamber: {} },
      sort: 'voteDate',
      dir: 'desc',
      page: { first: 20 },
      searchEngineUp: false,
    });
    expect(r.isErr()).toBe(true);
  });

  it('allows a q-only query when the search engine is UP', async () => {
    const listVotesFn = vi.fn(() =>
      okp({ items: [], next: null, total: 0, totalEstimated: false })
    );
    const r = await listVotes(deps(makeRepo({ listVotes: listVotesFn })), {
      filter: { q: { contains: 'lege' } },
      sort: 'voteDate',
      dir: 'desc',
      page: { first: 20 },
      searchEngineUp: true,
    });
    expect(r.isOk()).toBe(true);
  });
});

describe('listControlItems — bound guard (§3.2)', () => {
  it('rejects an unbounded control-items list', async () => {
    const r = await listControlItems(
      deps(makeRepo({})),
      { controlType: { eq: 'question' } },
      { first: 20 }
    );
    expect(r.isErr()).toBe(true);
  });

  it('rejects an EMPTY-object bound (Codex BLOCKER #1): {recipient:{}} / {itemDate:{}} is not a real bound', async () => {
    const r1 = await listControlItems(deps(makeRepo({})), { recipient: {} }, { first: 20 });
    expect(r1.isErr()).toBe(true);
    const r2 = await listControlItems(deps(makeRepo({})), { itemDate: {} }, { first: 20 });
    expect(r2.isErr()).toBe(true);
    // An empty contains string is also not a bound (would compile to LIKE '%%').
    const r3 = await listControlItems(
      deps(makeRepo({})),
      { author: { contains: '' } },
      { first: 20 }
    );
    expect(r3.isErr()).toBe(true);
  });

  it('allows a control list bounded by a date window', async () => {
    const listControlItemsFn = vi.fn(() => okp({ items: [], next: null }));
    const r = await listControlItems(
      deps(makeRepo({ listControlItems: listControlItemsFn })),
      { itemDate: { between: { from: '2024-01-01', to: '2024-12-31' } } },
      { first: 20 }
    );
    expect(r.isOk()).toBe(true);
  });

  it('allows a control list bounded by recipient', async () => {
    const listControlItemsFn = vi.fn(() => okp({ items: [], next: null }));
    const r = await listControlItems(
      deps(makeRepo({ listControlItems: listControlItemsFn })),
      { recipient: { eq: 'Ministerul Sănătății' } },
      { first: 20 }
    );
    expect(r.isOk()).toBe(true);
  });
});

describe('getMemberVotes — forwards the filter to the repo', () => {
  it('threads the filter through to listMemberVotes', async () => {
    const listMemberVotes = vi.fn(() => okp({ items: [], next: null, total: 0 }));
    const filter = { choice: { eq: 'pentru' } };
    const r = await getMemberVotes(
      deps(makeRepo({ listMemberVotes })),
      '1:2024:1',
      { first: 20 },
      filter
    );
    expect(r.isOk()).toBe(true);
    expect(listMemberVotes).toHaveBeenCalledWith('1:2024:1', { first: 20 }, filter);
  });
});

describe('getMemberVoteActivity — voteDate + year guards (never hits the repo on a guard error)', () => {
  it('rejects a filter carrying a voteDate value and NEVER calls the repo', async () => {
    const memberVoteActivity = vi.fn(() => okp({ year: 2026, days: [], availableYears: [] }));
    const r = await getMemberVoteActivity(
      deps(makeRepo({ memberVoteActivity })),
      '1:2024:1',
      2026,
      {
        voteDate: { gte: '2026-01-01' },
      }
    );
    expect(r.isErr()).toBe(true);
    if (r.isErr()) expect(r.error.type).toBe('InvalidInput');
    expect(memberVoteActivity).not.toHaveBeenCalled();
  });

  it('rejects an out-of-range year (123) BEFORE the repo', async () => {
    const memberVoteActivity = vi.fn(() => okp({ year: 123, days: [], availableYears: [] }));
    const r = await getMemberVoteActivity(
      deps(makeRepo({ memberVoteActivity })),
      '1:2024:1',
      123,
      {}
    );
    expect(r.isErr()).toBe(true);
    if (r.isErr()) expect(r.error.type).toBe('InvalidInput');
    expect(memberVoteActivity).not.toHaveBeenCalled();
  });

  it('passes a valid (mandate, year, filter) through to the repo', async () => {
    const memberVoteActivity = vi.fn(() => okp({ year: 2026, days: [], availableYears: [2026] }));
    const filter = { choice: { eq: 'pentru' } };
    const r = await getMemberVoteActivity(
      deps(makeRepo({ memberVoteActivity })),
      '1:2024:1',
      2026,
      filter
    );
    expect(r.isOk()).toBe(true);
    expect(memberVoteActivity).toHaveBeenCalledWith('1:2024:1', 2026, filter);
  });
});

describe('normalizeSpeechQ — trim + lower-case + empty→undefined (idempotent)', () => {
  it('trims, maps empty/whitespace to undefined, and is idempotent', () => {
    expect(normalizeSpeechQ('  lege  ')).toBe('lege');
    expect(normalizeSpeechQ('')).toBeUndefined();
    expect(normalizeSpeechQ('   ')).toBeUndefined();
    expect(normalizeSpeechQ(null)).toBeUndefined();
    expect(normalizeSpeechQ(undefined)).toBeUndefined();
    // idempotent: normalizing an already-normalized value is a no-op.
    expect(normalizeSpeechQ(normalizeSpeechQ('  lege  '))).toBe('lege');
  });

  it('lower-cases so case variants collapse to ONE cursor identity (ILIKE is case-insensitive)', () => {
    expect(normalizeSpeechQ('Lege')).toBe('lege');
    expect(normalizeSpeechQ('  LEGE ')).toBe('lege');
    expect(normalizeSpeechQ('Lege')).toBe(normalizeSpeechQ('lege'));
    // diacritics are preserved (the predicate is diacritic-sensitive); only case folds.
    expect(normalizeSpeechQ('Întrebare')).toBe('întrebare');
  });
});

describe('memberSpeechesFhash — case-insensitivity of q (shared cursor identity)', () => {
  it("'Lege' and 'lege' produce the SAME fhash via the normalized token", () => {
    // The fhash consumes the normalized value, so case variants must not fork cursors.
    expect(memberSpeechesFhash('1:2024:79', {}, normalizeSpeechQ('Lege'), 'LEGACY')).toEqual(
      memberSpeechesFhash('1:2024:79', {}, normalizeSpeechQ('lege'), 'LEGACY')
    );
  });
});

describe('getMemberSpeechesConnection — forwards filter + normalized q; length guard', () => {
  it('threads mandate/page/filter and the NORMALIZED q to the repo', async () => {
    // `population` is what the repo reports back so the shell can fold the APPLIED
    // served population into per-edge cursors; pre-migration that is 'LEGACY'.
    const listMemberSpeechesCursor = vi.fn(() =>
      okp({ items: [], next: null, total: 0, population: 'LEGACY' as const })
    );
    const filter = { chamber: { eq: 'senat' } };
    const r = await getMemberSpeechesConnection(
      deps(makeRepo({ listMemberSpeechesCursor })),
      '1:2024:79',
      { first: 20 },
      filter,
      '  lege  '
    );
    expect(r.isOk()).toBe(true);
    expect(listMemberSpeechesCursor).toHaveBeenCalledWith(
      '1:2024:79',
      { first: 20 },
      filter,
      'lege'
    );
  });

  it('rejects a q longer than the max BEFORE the repo', async () => {
    // `population` is what the repo reports back so the shell can fold the APPLIED
    // served population into per-edge cursors; pre-migration that is 'LEGACY'.
    const listMemberSpeechesCursor = vi.fn(() =>
      okp({ items: [], next: null, total: 0, population: 'LEGACY' as const })
    );
    const r = await getMemberSpeechesConnection(
      deps(makeRepo({ listMemberSpeechesCursor })),
      '1:2024:79',
      { first: 20 },
      {},
      'x'.repeat(201)
    );
    expect(r.isErr()).toBe(true);
    if (r.isErr()) expect(r.error.type).toBe('InvalidInput');
    expect(listMemberSpeechesCursor).not.toHaveBeenCalled();
  });

  it('passes q=undefined when the token normalizes to empty', async () => {
    // `population` is what the repo reports back so the shell can fold the APPLIED
    // served population into per-edge cursors; pre-migration that is 'LEGACY'.
    const listMemberSpeechesCursor = vi.fn(() =>
      okp({ items: [], next: null, total: 0, population: 'LEGACY' as const })
    );
    await getMemberSpeechesConnection(
      deps(makeRepo({ listMemberSpeechesCursor })),
      '1:2024:79',
      { first: 20 },
      {},
      '   '
    );
    expect(listMemberSpeechesCursor).toHaveBeenCalledWith(
      '1:2024:79',
      { first: 20 },
      {},
      undefined
    );
  });
});

describe('getMemberSpeechActivity — spokenAt + year guards (never hits the repo on a guard error)', () => {
  it('rejects a filter carrying a spokenAt value and NEVER calls the repo', async () => {
    const memberSpeechActivity = vi.fn(() => okp({ year: 2025, days: [], availableYears: [] }));
    const r = await getMemberSpeechActivity(
      deps(makeRepo({ memberSpeechActivity })),
      '1:2024:79',
      2025,
      { spokenAt: { gte: '2025-01-01' } }
    );
    expect(r.isErr()).toBe(true);
    if (r.isErr()) expect(r.error.type).toBe('InvalidInput');
    expect(memberSpeechActivity).not.toHaveBeenCalled();
  });

  it('rejects an out-of-range year (123) BEFORE the repo', async () => {
    const memberSpeechActivity = vi.fn(() => okp({ year: 123, days: [], availableYears: [] }));
    const r = await getMemberSpeechActivity(
      deps(makeRepo({ memberSpeechActivity })),
      '1:2024:79',
      123,
      {}
    );
    expect(r.isErr()).toBe(true);
    if (r.isErr()) expect(r.error.type).toBe('InvalidInput');
    expect(memberSpeechActivity).not.toHaveBeenCalled();
  });

  it('passes a valid (mandate, year, filter, normalized q) through to the repo', async () => {
    const memberSpeechActivity = vi.fn(() => okp({ year: 2025, days: [], availableYears: [2025] }));
    const filter = { chamber: { eq: 'senat' } };
    const r = await getMemberSpeechActivity(
      deps(makeRepo({ memberSpeechActivity })),
      '1:2024:79',
      2025,
      filter,
      ' întrebare '
    );
    expect(r.isOk()).toBe(true);
    expect(memberSpeechActivity).toHaveBeenCalledWith('1:2024:79', 2025, filter, 'întrebare');
  });
});

describe('getLineageForAct — marquee assembly + ballots gate', () => {
  const lineageRow = (voteKey: string, role = 'final_adoption'): LineageVoteRow => ({
    vote: fakeVote(voteKey),
    billKey: '12760',
    role,
    resolutionStatus: 'linked',
    confidenceLabel: 'high',
  });

  it('preserves absent tallies separately from recorded zero and non-votes in MCP summaries', async () => {
    const row = lineageRow('cdep:1');
    const tally = { pentru: null, impotriva: 0, abtinere: null, nuAVotat: 2, present: null };
    const repo = makeRepo({
      billsForActId: () => okp([]),
      votesForActId: () => okp([{ ...row, vote: { ...row.vote, tally } }]),
    });
    const tool = makeParliamentMcpTools({
      ...deps(repo),
      clientBaseUrl: 'https://example.test',
    }).find((entry) => entry.name === 'get_parliament_law_lineage')!;
    const result = await tool.handler({ actId: '10' });
    expect(result.summary).toContain(
      'unreported for / 0 against / unreported abstained / 2 did not vote'
    );
    expect(result.link).toBe('https://example.test/legislation/acts/10');
  });

  it('gives the counts and the role of a vote, and no result of its own', async () => {
    const repo = makeRepo({
      billsForActId: () => okp([]),
      votesForActId: () => okp([lineageRow('senat:1', 'final_rejection')]),
    });
    const tool = makeParliamentMcpTools({
      ...deps(repo),
      clientBaseUrl: 'https://example.test',
    }).find((entry) => entry.name === 'get_parliament_law_lineage')!;
    const result = await tool.handler({ actId: '10' });
    const { votes } = result.item as { votes: Record<string, unknown>[] };
    expect(votes).toHaveLength(1);
    expect(votes[0]).toMatchObject({ role: 'final_rejection', tally: { pentru: 275 } });
    expect(votes[0]).not.toHaveProperty('outcome');
    expect(tool.description).toContain('The counts alone do not say whether a vote carried');
  });

  it.each([
    ['senat', 'senat:812', 'senat:73-2023', 'senat/senat%3A812'],
    ['comun', 'cdep:817', null, 'camera/cdep%3A817'],
  ] as const)(
    'keeps the %s vote attached to its bill and page',
    async (chamber, voteKey, billKey, path) => {
      const row = lineageRow(voteKey);
      const repo = makeRepo({
        billsForActId: () => okp([{ billKey: '99999' } as never, { billKey: '12760' } as never]),
        votesForActId: () => okp([{ ...row, vote: { ...row.vote, chamber, billKey } }]),
      });
      const tool = makeParliamentMcpTools({
        ...deps(repo),
        clientBaseUrl: 'https://example.test',
      }).find((entry) => entry.name === 'get_parliament_law_lineage')!;
      const result = await tool.handler({ actId: '10' });
      // The linked bill is the fallback only when the vote itself has no key.
      expect(result.summary).toContain(`bill ${billKey ?? '12760'}`);
      expect(result.item).toMatchObject({
        votes: [
          {
            voteKey,
            billKey: billKey ?? '12760',
            link: `https://example.test/parlament/voturi/${path}`,
          },
        ],
      });
    }
  );

  it('assembles act → bills → votes and includes ballot counts only when requested', async () => {
    const billsForActId = vi.fn(() => okp([{ billKey: '12760' } as never]));
    const votesForActId = vi.fn(() => okp([lineageRow('cdep:29892')]));
    const ballotResolution = vi.fn(() => okp({ total: 277, resolved: 277 }));
    const r = await getLineageForAct(
      deps(makeRepo({ billsForActId, votesForActId, ballotResolution })),
      {
        actId: '145905',
        includeBallots: true,
      }
    );
    expect(r.isOk()).toBe(true);
    if (r.isOk() && r.value !== null) {
      expect(r.value.actId).toBe('145905');
      expect(r.value.bills).toHaveLength(1);
      expect(r.value.votes[0]?.voteKey).toBe('cdep:29892');
      expect(r.value.votes[0]?.ballotsTotal).toBe(277);
      expect(r.value.votes[0]?.ballotsResolved).toBe(277);
    }
    expect(ballotResolution).toHaveBeenCalledOnce();
  });

  it('does NOT call ballotResolution when includeBallots is false', async () => {
    const billsForActId = vi.fn(() => okp([{ billKey: '12760' } as never]));
    const votesForActId = vi.fn(() => okp([lineageRow('cdep:29892')]));
    const ballotResolution = vi.fn(() => okp({ total: 0, resolved: 0 }));
    await getLineageForAct(deps(makeRepo({ billsForActId, votesForActId, ballotResolution })), {
      actId: '145905',
    });
    expect(ballotResolution).not.toHaveBeenCalled();
  });

  it('returns null (not an empty object) when the act has no parliamentary mapping', async () => {
    const billsForActId = vi.fn(() => okp([]));
    const votesForActId = vi.fn(() => okp([]));
    const r = await getLineageForAct(deps(makeRepo({ billsForActId, votesForActId })), {
      actId: '999999999',
    });
    expect(r.isOk()).toBe(true);
    if (r.isOk()) expect(r.value).toBeNull();
  });

  it('fetches ALL linked votes and filters to final roles by default, reporting the omitted ones (H14/M15)', async () => {
    const billsForActId = vi.fn(() => okp([{ billKey: '12760' } as never]));
    const votesForActId = vi.fn(() =>
      okp([
        lineageRow('cdep:1', 'final_adoption'),
        lineageRow('cdep:2', 'amendment'),
        lineageRow('cdep:3', 'procedural'),
      ])
    );
    const r = await getLineageForAct(deps(makeRepo({ billsForActId, votesForActId })), {
      actId: '145905',
    });
    // The repo is called WITHOUT a role filter — filtering happens in TS so the omitted
    // non-default-role votes can be reported in caveats (instead of vanishing in SQL).
    expect(votesForActId).toHaveBeenCalledWith('145905', []);
    expect(r.isOk()).toBe(true);
    if (r.isOk() && r.value !== null) {
      expect(r.value.votes.map((v) => v.role)).toEqual(['final_adoption']); // default = final only
      expect(r.value.caveats.some((c) => c.includes('omitted'))).toBe(true);
    }
  });

  it('roles:["all"] widens lineage to every linked vote', async () => {
    const billsForActId = vi.fn(() => okp([{ billKey: '12760' } as never]));
    const votesForActId = vi.fn(() =>
      okp([lineageRow('cdep:1', 'final_adoption'), lineageRow('cdep:2', 'amendment')])
    );
    const r = await getLineageForAct(deps(makeRepo({ billsForActId, votesForActId })), {
      actId: '145905',
      roles: ['all'],
    });
    expect(r.isOk()).toBe(true);
    if (r.isOk() && r.value !== null) expect(r.value.votes).toHaveLength(2);
  });

  it('propagates a repo error', async () => {
    const billsForActId = vi.fn(() =>
      Promise.resolve(err<never, ApiError>({ type: 'Database', message: 'boom' }))
    );
    const votesForActId = vi.fn(() => okp([]));
    const r = await getLineageForAct(deps(makeRepo({ billsForActId, votesForActId })), {
      actId: '1',
    });
    expect(r.isErr()).toBe(true);
  });

  it('rejects a non-numeric actId with InvalidInput BEFORE hitting the repo (Codex SF)', async () => {
    const billsForActId = vi.fn(() => okp([]));
    const r = await getLineageForAct(deps(makeRepo({ billsForActId })), { actId: '1; drop table' });
    expect(r.isErr()).toBe(true);
    if (r.isErr()) expect(r.error.type).toBe('InvalidInput');
    expect(billsForActId).not.toHaveBeenCalled();
  });
});

describe('getCommittee — the detail ROOT is the committee row alone (B2)', () => {
  /**
   * This used to assemble roster + bills + meetings eagerly. `documents` made the
   * page one a reader PAGES, and every "load more" re-entered this root — so each
   * click re-paid a roster, up to 500 bills and 3 statements the client already
   * held. The children are field resolvers now, and what this pins is the NEGATIVE:
   * resolving the root must touch nothing but `findCommittee`.
   */
  const committee = {
    committeeKey: 'cdep:2:2024:1',
    chamber: 'camera_deputatilor',
    name: 'Comisia pentru buget',
    legislature: '2024',
    committeeType: 'permanent',
    sourceUrl: 'https://cdep.ro/comisii/buget',
  };
  const membership = {
    membershipKey: 'm1',
    role: 'membru',
    joinedDate: '2024-02-01',
    leftDate: null,
    isBureau: false,
    sourceUrl: 'https://cdep.ro/comisii/buget',
    committee: null,
    member: null,
  };

  it('returns null when the committee does not exist (never an empty object)', async () => {
    const findCommittee = vi.fn(() => okp(null));
    const r = await getCommittee(deps(makeRepo({ findCommittee })), 'nope');
    expect(r.isOk()).toBe(true);
    if (r.isOk()) expect(r.value).toBeNull();
  });

  it('reads ONLY the committee row — no roster, no bills, no counts', async () => {
    const findCommittee = vi.fn(() => okp(committee));
    const listCommitteeRoster = vi.fn(() => okp([membership]));
    const listCommitteeLinkedBills = vi.fn(() =>
      okp({ bills: [{ billKey: '12760' } as never], total: 3 })
    );
    const committeeMeetingsCount = vi.fn(() => okp(42));
    const listCommitteeDocuments = vi.fn(() =>
      okp({ items: [], cursors: [], next: null, total: 0 })
    );
    const r = await getCommittee(
      deps(
        makeRepo({
          findCommittee,
          listCommitteeRoster,
          listCommitteeLinkedBills,
          committeeMeetingsCount,
          listCommitteeDocuments,
        })
      ),
      'cdep:2:2024:1'
    );
    expect(r.isOk()).toBe(true);
    if (r.isOk() && r.value !== null) expect(r.value.committeeKey).toBe('cdep:2:2024:1');

    expect(findCommittee).toHaveBeenCalledTimes(1);
    for (const child of [
      listCommitteeRoster,
      listCommitteeLinkedBills,
      committeeMeetingsCount,
      listCommitteeDocuments,
    ]) {
      expect(child).not.toHaveBeenCalled();
    }
  });

  it('fetches the linked bills with the bounded cap when that field IS selected', async () => {
    const listCommitteeLinkedBills = vi.fn(() => okp({ bills: [], total: 0 }));
    const r = await getCommitteeLinkedBills(
      deps(makeRepo({ listCommitteeLinkedBills })),
      'cdep:2:2024:1'
    );
    expect(r.isOk()).toBe(true);
    expect(listCommitteeLinkedBills).toHaveBeenCalledWith(
      'cdep:2:2024:1',
      COMMITTEE_LINKED_BILLS_CAP
    );
  });

  it('propagates a repo error from a child read', async () => {
    const listCommitteeRoster = vi.fn(() =>
      Promise.resolve(err<never, ApiError>({ type: 'Database', message: 'boom' }))
    );
    const r = await getCommitteeRoster(deps(makeRepo({ listCommitteeRoster })), 'cdep:2:2024:1');
    expect(r.isErr()).toBe(true);
  });
});

describe('getDataFreshness — passthrough (B4)', () => {
  it('returns the repo freshness signals', async () => {
    const dataFreshness = vi.fn(() =>
      okp({ latestVoteDate: '2026-06-30', lastLoadedAt: '2026-07-01T00:00:00Z' })
    );
    const r = await getDataFreshness(deps(makeRepo({ dataFreshness })));
    expect(r.isOk()).toBe(true);
    if (r.isOk()) {
      expect(r.value.latestVoteDate).toBe('2026-06-30');
      expect(r.value.lastLoadedAt).toBe('2026-07-01T00:00:00Z');
    }
  });
});
