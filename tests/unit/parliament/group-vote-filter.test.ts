/**
 * `parliamentVotes(filter.groupVote)` — votes seen through one group's ballots.
 *
 * The field compiles TWO predicates, and `choice` picks which:
 *
 *   (A) NO `choice` — PARTICIPATION: every vote the group cast at least one ballot
 *       on.
 *   (B) WITH `choice` — the group's derived PLURALITY stance. "PSD voted pentru" is
 *       not a fact at group grain: members each hold a logical position. The rules
 *       that make that derivation honest are what this file pins:
 *         1. PLURALITY over ALL FOUR choices — nu_a_votat included: it is a recorded
 *            choice, and the stance when it is the most frequent one.
 *         2. A TIE matches NEITHER tied choice — the group did not take that
 *            position, and sort order must not invent one. This is also why (B) is a
 *            STRICT subset of (A).
 *         3. EXACT group_name matching — source observations and parliamentGroups
 *            nomenclator disagree on vocabulary, and fuzzy-bridging would silently
 *            answer a different question.
 *
 * The SQL is compiled by the REAL Kysely query against a capturing driver, so the
 * predicate asserted here is the predicate that ships. What it answers is tested on a
 * real database in tests/e2e/parliament-group-votes.test.ts.
 */

import { ok } from 'neverthrow';
import { describe, expect, it } from 'vitest';

import { listVotes } from '@/modules/parliament/core/usecases.js';
import { votesFilterSpec } from '@/modules/parliament/shell/filters/specs.js';
import {
  buildGroupVoteCondition,
  makeParliamentRepo,
} from '@/modules/parliament/shell/repo/parliament-repo.js';
import {
  fhashFor,
  toConditionBuilders,
  toGraphQLInput,
  type FilterInput,
} from '@/modules/shared/index.js';

import { makeCapturingDb } from '../../fixtures/capturing-db.js';

import type { ParliamentRepo } from '@/modules/parliament/core/ports.js';

interface Captured {
  readonly sql: string;
  readonly parameters: readonly unknown[];
}

/** Collapse whitespace so the multi-line raw predicate can be asserted on substrings. */
const flat = (s: string): string => s.replace(/\s+/gu, ' ').trim();

/**
 * Compile the real listVotes PAGE query and return the flattened SQL + parameters.
 * listVotes issues two queries CONCURRENTLY (the page + the capped total), so the
 * page is picked by its `order by` rather than by arrival order.
 */
const compileVotes = async (filter: FilterInput): Promise<Captured> => {
  const captured: Captured[] = [];
  const repo = makeParliamentRepo(makeCapturingDb(captured));
  const res = await repo.listVotes(filter, 'voteDate', 'desc', { first: 20 });
  expect(res.isOk()).toBe(true);
  const query = captured.find((c) => c.sql.includes('order by'));
  if (query === undefined) throw new Error('no page query captured');
  return { sql: flat(query.sql), parameters: query.parameters };
};

const CHOICES = ['pentru', 'impotriva', 'abtinere', 'nu_a_votat'] as const;

describe('groupVote — the composite input shape', () => {
  it('is declared virtual, so the kernel composer emits NO SQL for it', () => {
    const r = toConditionBuilders(votesFilterSpec, {
      groupVote: { group: 'PSD', choice: 'pentru' },
    });
    expect(r.isOk()).toBe(true);
    if (r.isOk()) expect(r.value).toHaveLength(0);
  });

  it('renders `group` REQUIRED and `choice` OPTIONAL in the derived SDL', () => {
    const sdl = toGraphQLInput(votesFilterSpec);
    expect(sdl).toContain('input ParliamentVotesGroupVoteFilter');
    // `group` keeps its `!`: a bare `choice` is "any vote with a pentru ballot",
    // which is nearly the whole corpus, not a subset.
    expect(sdl).toContain('group: String!');
    // `choice` drops its `!`: omitting it is the PARTICIPATION reading, a narrower
    // question in its own right. Still reuses the module enum rather than growing a
    // second copy of the domain.
    expect(sdl).toContain('choice: ParliamentVoteChoice\n');
    expect(sdl).not.toContain('choice: ParliamentVoteChoice!');
    expect(sdl).toContain('groupVote: ParliamentVotesGroupVoteFilter');
    // The two-number caveat must reach the client that links from the cohesion bar.
    expect(sdl).toContain('BALLOT SLOTS');
    // Both readings must be stated where the client actually reads them.
    expect(sdl).toContain('PARTICIPATION');
  });

  it('binds a cursor to BOTH members (group, choice, and choice-vs-no-choice differ)', () => {
    const base = fhashFor(votesFilterSpec, { groupVote: { group: 'PSD', choice: 'pentru' } });
    const otherChoice = fhashFor(votesFilterSpec, {
      groupVote: { group: 'PSD', choice: 'impotriva' },
    });
    const otherGroup = fhashFor(votesFilterSpec, { groupVote: { group: 'AUR', choice: 'pentru' } });
    // The participation reading returns a DIFFERENT (wider) set, so it must not
    // share a cursor with any stance — else a page-2 cursor would replay across it.
    const participation = fhashFor(votesFilterSpec, { groupVote: { group: 'PSD' } });
    expect(base).not.toBe(otherChoice);
    expect(base).not.toBe(otherGroup);
    expect(participation).not.toBe(base);
    expect(participation).not.toBe(fhashFor(votesFilterSpec, { groupVote: { group: 'AUR' } }));
  });
});

describe('groupVote — input validation (never a silently dropped predicate)', () => {
  it('is a no-op when absent or empty', () => {
    expect(
      buildGroupVoteCondition(undefined).isOk() &&
        buildGroupVoteCondition(undefined)._unsafeUnwrap()
    ).toBeNull();
    expect(buildGroupVoteCondition({})._unsafeUnwrap()).toBeNull();
  });

  it('rejects a `choice` with no `group` — that is not a subset of the votes', () => {
    const noGroup = buildGroupVoteCondition({ choice: 'pentru' });
    expect(noGroup.isErr()).toBe(true);
    if (noGroup.isErr()) {
      expect(noGroup.error.type).toBe('InvalidInput');
      expect(noGroup.error.message).toContain('group');
    }
  });

  it('ACCEPTS a `group` with no `choice` — the participation reading, not half a predicate', () => {
    const r = buildGroupVoteCondition({ group: 'PSD' });
    expect(r.isOk()).toBe(true);
    if (r.isOk()) expect(r.value).not.toBeNull();
    // A runtime null choice reads as absent (the GraphQL arg is nullable), so it
    // takes the same participation path rather than erroring.
    expect(buildGroupVoteCondition({ group: 'PSD', choice: null })._unsafeUnwrap()).not.toBeNull();
  });

  it('rejects an unknown choice and a blank group', () => {
    expect(buildGroupVoteCondition({ group: 'PSD', choice: 'maybe' }).isErr()).toBe(true);
    expect(buildGroupVoteCondition({ group: '   ', choice: 'pentru' }).isErr()).toBe(true);
    // A blank group is blank under BOTH readings — the participation path must not
    // become a back door to an unnamed group.
    expect(buildGroupVoteCondition({ group: '   ' }).isErr()).toBe(true);
    // A runtime null on either member reads as absent, not as a crash.
    expect(buildGroupVoteCondition({ group: null, choice: null })._unsafeUnwrap()).toBeNull();
  });
});

describe('groupVote — the predicate that ships', () => {
  const chamber = { eq: 'camera_deputatilor' };
  const FROM_COUNTS =
    'v.vote_key in (select c.vote_key from parliament.vote_group_counts c where c.group_name = $2';

  it.each(CHOICES)('%s must STRICTLY beat the other three, nu_a_votat included', async (choice) => {
    const { sql, parameters } = await compileVotes({
      chamber,
      groupVote: { group: 'PSD', choice },
    });
    const others = CHOICES.filter((c) => c !== choice).map((c) => `sum("c"."${c}")`);
    // A joint vote has one row per member chamber, hence the sums. `>` and not `>=`: a
    // tied group took neither side (real case: cdep:37014, PSD 38 pentru / 38 nu_a_votat).
    expect(sql).toContain(
      `${FROM_COUNTS} group by c.vote_key having sum("c"."${choice}") > greatest(${others.join(', ')}))`
    );
    expect(parameters.slice(1, -1)).toEqual(['PSD']);
  });

  it('without a choice asks only whether the group was there, conflicts included', async () => {
    const { sql, parameters } = await compileVotes({ chamber, groupVote: { group: 'PSD' } });
    expect(sql).toContain(`${FROM_COUNTS} and c.positions > 0)`);
    expect(sql).not.toContain('having');
    expect(parameters.slice(1, -1)).toEqual(['PSD']);
  });

  it('passes the group name through untouched, diacritics and all', async () => {
    const { sql, parameters } = await compileVotes({
      chamber,
      groupVote: { group: 'Senatori neafiliați', choice: 'pentru' },
    });
    expect(sql).toContain(FROM_COUNTS);
    expect(parameters).toContain('Senatori neafiliați');
  });

  it('emits no predicate when groupVote is absent', async () => {
    const { sql } = await compileVotes({ chamber });
    expect(sql).not.toContain('vote_group_counts');
  });

  it.each([{ group: 'PSD' }, { group: 'PSD', choice: 'pentru' }])(
    'needs no other bound: %j',
    async (groupVote) => {
      const asked: FilterInput[] = [];
      const repo = {
        listVotes: (filter: FilterInput) => {
          asked.push(filter);
          return Promise.resolve(ok({ items: [], next: null, total: 0, totalEstimated: false }));
        },
      } as unknown as ParliamentRepo;
      const listed = await listVotes(
        { repo, meili: null },
        {
          filter: { groupVote },
          sort: 'voteDate',
          dir: 'desc',
          page: { first: 20 },
          searchEngineUp: false,
        }
      );
      expect(listed.isOk()).toBe(true);
      expect(asked).toEqual([{ groupVote }]);
    }
  );
});
