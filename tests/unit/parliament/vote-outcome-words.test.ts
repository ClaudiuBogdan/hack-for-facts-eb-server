import { Kind, parse } from 'graphql';
import { ok } from 'neverthrow';
import { describe, expect, it } from 'vitest';

import { parliamentTypeDefs } from '@/modules/parliament/shell/graphql/typedefs.js';
import { makeParliamentMcpTools } from '@/modules/parliament/shell/mcp/tools.js';

import type { ParliamentRepo } from '@/modules/parliament/core/ports.js';

describe('the words beside our own comparison of the counts', () => {
  const { definitions } = parse(parliamentTypeDefs);
  it.each(['ParliamentVotesOutcomeFilter', 'ParliamentMemberVotesOutcomeFilter'])(
    '%s says the same',
    (type) => {
      const words = definitions.find(
        (d) => d.kind === Kind.INPUT_OBJECT_TYPE_DEFINITION && d.name.value === type
      );
      const text =
        words?.kind === Kind.INPUT_OBJECT_TYPE_DEFINITION ? words.description?.value : '';
      expect(text).toContain("'adoptat' when more members voted pentru than impotriva");
      expect(text).toMatch(/not the result of the vote/iu);
    }
  );
  const wordsOf = (type: string, field: string): string =>
    definitions
      .flatMap((d) =>
        d.kind === Kind.OBJECT_TYPE_DEFINITION && d.name.value === type ? [...(d.fields ?? [])] : []
      )
      .find((f) => f.name.value === field)?.description?.value ?? '';

  it.each([
    ['ParliamentVote', 'outcome', 'pentru greater than impotriva'],
    ['ParliamentMemberVote', 'outcome', "'adoptat' when more members voted pentru than impotriva"],
    ['ParliamentLineageVote', 'outcome', "'adoptat' when more members voted pentru than impotriva"],
    ['ParliamentVoteActivityDay', 'adoptat', 'where more members voted pentru than impotriva'],
    ['ParliamentVoteActivityDay', 'respins', 'with counts where no more members voted pentru than'],
  ])('%s.%s says that it compares two counts and is not the result', (type, field, comparison) => {
    expect(wordsOf(type, field)).toContain(comparison);
    expect(wordsOf(type, field)).toMatch(/not the result of the vote/iu);
  });
});

describe('a vote as the tools give it', () => {
  const tally = { pentru: 70, impotriva: 40, abtinere: 1, nuAVotat: 2, present: 113 };
  const vote = { voteKey: 'senat:1', chamber: 'senat', voteDate: '2026-03-02', outcome: 'adoptat' };
  const repo = {
    billsForActId: async () => ok([]),
    votesForActId: async () =>
      ok([{ vote: { ...vote, tally }, role: 'final_rejection', confidenceLabel: 'high' }]),
    findMember: async () => ok({ mandateKey: '1:2024:21', personId: null }),
    listMemberVotes: async () =>
      ok({ items: [{ ...vote, choice: 'pentru' }], next: null, total: 1 }),
  } as unknown as ParliamentRepo;
  const votesOf = async (name: string, args: Record<string, unknown>) => {
    const tools = makeParliamentMcpTools({ repo, meili: null, clientBaseUrl: 'https://x.test' });
    const result = await tools.find((tool) => tool.name === name)!.handler(args);
    return (result.item as { votes: Record<string, unknown>[] }).votes;
  };

  it('gives the counts and the role in the lineage of a law, and no result of its own', async () => {
    const votes = await votesOf('get_parliament_law_lineage', { actId: '10' });
    expect(votes).toMatchObject([{ voteKey: 'senat:1', role: 'final_rejection', tally }]);
    expect(votes[0]).not.toHaveProperty('outcome');
  });
  it('gives the choice of a member, and no result of the vote', async () => {
    const votes = await votesOf('get_parliament_member_activity', {
      mandateKey: '1:2024:21',
      kinds: ['votes'],
    });
    expect(votes).toMatchObject([{ voteKey: 'senat:1', choice: 'pentru' }]);
    expect(votes[0]).not.toHaveProperty('outcome');
  });
});
