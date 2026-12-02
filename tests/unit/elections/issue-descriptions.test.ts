import { expect, it } from 'vitest';

import { ELECTION_ISSUE_DESCRIPTIONS } from '@/modules/elections/core/issue-descriptions.js';

it.each([
  ['POSTAL_VOTED_ENVELOPES', /plicurile exterioare primite.*procesul-verbal.*întârziere.*nule/iu],
  ['INCOMPLETE_BALLOT_ROSTER', /lipsesc.*identificate.*clasamentul/iu],
  ['UAT_UNMAPPED', /SIRUTA.*codul istoric.*disponibil/iu],
  ['REFERENCE_SECONDARY_SOURCE', /preluată.*sursă secundară.*confirmată/iu],
  [
    'TURNOUT_INCLUDES_SUPPLEMENTARY_VOTERS',
    /listele suplimentare.*comparație.*listele permanente/iu,
  ],
  ['MEASURE_NOT_IN_INPUT', /una sau mai multe surse.*totalul poate fi parțial/iu],
  ['CONTAINS_ANNULLED_CONTEST', /privește un scrutin anulat.*include cifre/iu],
  ['SUPERSEDED_IN_EXPORT', /vot.*repetat.*înlocuit/iu],
] as const)('describes the published qualifications of %s', (code, meaning) => {
  expect(ELECTION_ISSUE_DESCRIPTIONS.find((entry) => entry.code === code)?.description).toMatch(
    meaning
  );
});
