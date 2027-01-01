import { Kind, parse } from 'graphql';
import { describe, expect, it } from 'vitest';

import { parliamentTypeDefs } from '@/modules/parliament/shell/graphql/typedefs.js';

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
