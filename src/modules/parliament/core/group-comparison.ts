import { Decimal } from 'decimal.js';
import { err, type Result } from 'neverthrow';

import { invalidInput, type ApiError } from '@/modules/shared/index.js';

import { utcEpochDay } from './speech-input.js';
import { VOTE_CHAMBERS_OK, type ParliamentVoteGroupBreakdown } from './types.js';

export interface GroupComparisonInput {
  readonly groups: readonly string[];
  readonly chamber: string;
  readonly from: string;
  readonly to: string;
}

export interface RecordedDivision {
  readonly voteKey: string;
  readonly day: string;
  readonly tallyMismatch: boolean;
  readonly unattributed: number;
  readonly unattributedConflict: boolean;
  readonly positions: readonly ParliamentVoteGroupBreakdown[];
}

export interface GroupComparisonReader {
  comparisonDivisions(
    input: GroupComparisonInput
  ): Promise<Result<readonly RecordedDivision[], ApiError>>;
}

// The unique leading recorded choice, as in votes.groupVote. Only for/against
// can establish direction. A non-vote is not evidence of physical absence.
function position(row: ParliamentVoteGroupBreakdown, unattributed: number) {
  const { pentru, impotriva, abtinere, nuAVotat } = row;
  if (pentru + impotriva === 0) return 'noDirection';
  const lead = Math.max(pentru, impotriva);
  const next = Math.max(Math.min(pentru, impotriva), abtinere, nuAVotat);
  if (lead < next) return 'noDirection';
  if (lead === next) return 'tie';
  // Worst case for this group. Do not assign any of these positions to a
  // group, even when every possible assignment leaves the same direction.
  if (lead - next <= unattributed) return 'uncertainAttribution';
  return pentru > impotriva ? 'for' : 'against';
}

function classify(v: RecordedDivision, names: readonly string[]) {
  if (v.tallyMismatch) return 'tallyMismatch';
  const [a, b] = names.map((name) => v.positions.find((row) => row.groupName === name));
  if (a === undefined || b === undefined) return 'missingGroup';
  if (v.unattributedConflict || a.conflicting + a.unknown + b.conflicting + b.unknown > 0)
    return 'unresolved';
  const left = position(a, v.unattributed);
  const right = position(b, v.unattributed);
  if (left === 'tie' || right === 'tie') return 'tie';
  if (left === 'noDirection' || right === 'noDirection') return 'noDirection';
  if (left === 'uncertainAttribution' || right === 'uncertainAttribution')
    return 'uncertainAttribution';
  return { voteKey: v.voteKey, day: v.day, same: left === right, positions: [a, b] };
}

function compare(divisions: readonly RecordedDivision[], query: GroupComparisonInput) {
  const excluded = {
    tallyMismatch: 0,
    missingGroup: 0,
    unresolved: 0,
    tie: 0,
    noDirection: 0,
    uncertainAttribution: 0,
  };
  let firstExcluded: { voteKey: string; day: string; reason: keyof typeof excluded } | null = null;
  const comparable = [];
  for (const division of divisions) {
    const row = classify(division, query.groups);
    if (typeof row === 'string') {
      excluded[row]++;
      firstExcluded ??= { voteKey: division.voteKey, day: division.day, reason: row };
    } else comparable.push(row);
  }
  const aligned = comparable.filter((v) => v.same);
  const opposed = comparable.filter((v) => !v.same);
  const n = comparable.length;
  const examples = [...opposed.slice(0, 2), ...aligned.slice(0, 2)];
  return {
    ...query,
    publicDivisions: divisions.length,
    comparable: n,
    same: aligned.length,
    opposite: opposed.length,
    samePercent: n === 0 ? null : new Decimal(aligned.length).times(100).div(n).toFixed(2),
    excluded,
    firstExcluded,
    examples,
    examplesOnly: examples.length < n,
  };
}

export const compareParliamentGroups = async (
  repo: GroupComparisonReader,
  input: GroupComparisonInput
): Promise<Result<ReturnType<typeof compare>, ApiError>> => {
  const groups = input.groups.map((name) => name.trim());
  if (
    groups.length !== 2 ||
    groups[0] === groups[1] ||
    groups.some((g) => g.length === 0 || g.length > 100)
  )
    return err(
      invalidInput('Expected two distinct group labels as recorded on the votes.', 'groups')
    );
  if (!VOTE_CHAMBERS_OK.some((c) => c === input.chamber))
    return err(invalidInput('Expected camera_deputatilor, senat or comun.', 'chamber'));
  const start = utcEpochDay(input.from);
  const end = utcEpochDay(input.to);
  if (start === null || end === null || start > end)
    return err(invalidInput('Expected inclusive YYYY-MM-DD dates with from <= to.', 'from'));
  const query = { ...input, groups };
  return (await repo.comparisonDivisions(query)).map((divisions) => compare(divisions, query));
};
