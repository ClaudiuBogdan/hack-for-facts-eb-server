import { err, ok, type Result } from 'neverthrow';

import { databaseError, type ApiError } from '@/modules/shared/index.js';

import { reportedVoteTotal, toCoverageCell, toScopeFigures } from './figures.js';

import type {
  ElectionCompetitor,
  ElectionCoverageCell,
  ElectionColumnQuality,
  ElectionTally,
  ElectionTurnoutFigure,
  ElectionUatTable,
  ElectionUatCells,
  ElectionUatCompetitor,
  ElectionUatRowRecord,
  ElectionUatTableRecord,
  ElectionUatTableRequest,
} from './types.js';

export const MAX_UAT_ACTORS = 12;
const RACE_COLUMNS = [
  'leader',
  'runnerUp',
  'leaderVotes',
  'runnerUpVotes',
  'marginVotes',
  'tied',
  'competitorCount',
] as const;
const COUNT_COLUMNS = ['registered', 'voted', 'valid'] as const;
// All published referendum questions use these two reviewed choices, in ballot order.
const REFERENDUM_OPTIONS = [
  { key: 'option:yes', label: 'Da' },
  { key: 'option:no', label: 'Nu' },
] as const;

type Quality = Omit<ElectionColumnQuality, 'column'>;
type Evidence = Pick<
  ElectionTurnoutFigure,
  'status' | 'geographicCompleteness' | 'finality' | 'issues'
>;

interface ProjectedRow extends ElectionUatCells {
  readonly ambiguousContest: boolean;
  readonly votesByKey: ReadonlyMap<string, ElectionTally>;
  readonly qualities: Readonly<Record<string, Quality>>;
}

const qualityOf = (
  figures: readonly Evidence[],
  issues: readonly string[],
  coverageState: Quality['coverageState']
): Quality => {
  const first = figures[0];
  const publicIssues = [
    ...new Set([...issues, ...figures.flatMap((figure) => figure.issues)]),
  ].sort();
  if (first === undefined)
    return {
      coverageState,
      status: null,
      completeness: null,
      finality: null,
      issues: publicIssues,
    };
  let status: Evidence['status'] = 'VERIFIED';
  if (figures.some((figure) => figure.status === 'SUSPECT')) status = 'SUSPECT';
  else if (figures.some((figure) => figure.status === 'UNCHECKED')) status = 'UNCHECKED';
  return {
    coverageState,
    status,
    completeness: figures.some((figure) => figure.geographicCompleteness === 'partial')
      ? 'partial'
      : 'complete',
    finality: figures.every((figure) => figure.finality === first.finality)
      ? first.finality
      : 'unknown',
    issues: publicIssues,
  };
};

// Overrides replace the default for the same measure and phase, as on result detail.
const coverageIndex = (records: ElectionUatTableRecord['coverage']) => {
  const index = new Map<string | null, Map<string, ElectionCoverageCell>>();
  for (const record of records) {
    const checked = toCoverageCell(record);
    if (checked.isErr()) return err(checked.error);
    const bucket = index.get(record.scopeKey) ?? new Map<string, ElectionCoverageCell>();
    bucket.set(record.measure, checked.value);
    index.set(record.scopeKey, bucket);
  }
  return ok(index);
};

const projectRow = (
  row: ElectionUatRowRecord,
  request: ElectionUatTableRequest,
  actorKeys: readonly string[],
  competitorIndex: (competitor: ElectionCompetitor) => number,
  coverage: ReadonlyMap<string | null, ReadonlyMap<string, ElectionCoverageCell>>
): Result<ProjectedRow, ApiError> => {
  const mapped = toScopeFigures(row, row.jurisdictionKey !== null, request.occurrenceKey);
  if (mapped.isErr()) return err(mapped.error);
  const { place, turnout, tallies, participation, race } = mapped.value;
  if (place.sirutaCode === null || place.name === null)
    return err(databaseError('Invalid UAT roster row.'));
  const votes = tallies.filter((t) => t.measure === 'votes' && t.allocationPhase === 'none');
  const mandates = tallies.filter((t) => t.measure === 'mandates' && t.allocationPhase === 'final');
  const positive = mandates.filter((t) => t.value !== '0');
  const award = positive.length === 1 ? positive[0] : undefined;
  const quality = (figures: readonly Evidence[], ...measures: string[]): Quality => {
    const cells = measures.map(
      (measure) => coverage.get(place.placeKey)?.get(measure) ?? coverage.get(null)?.get(measure)
    );
    const state = cells[0]?.state ?? null;
    const issues = cells.flatMap((cell) => cell?.issues ?? []);
    if (row.ambiguousContest === true) issues.push('MISSING_SCOPE:' + place.placeKey);
    if (row.annulled) issues.push('CONTAINS_ANNULLED_CONTEST');
    return qualityOf(figures, issues, cells.every((cell) => cell?.state === state) ? state : null);
  };
  const count = (measure: (typeof COUNT_COLUMNS)[number]) =>
    turnout.find((f) => f.measure === measure)?.value ?? null;
  const qualities: Record<string, Quality> = {};
  for (const measure of COUNT_COLUMNS)
    qualities[measure] = quality(
      turnout.filter((f) => f.measure === measure),
      'turnout:' + measure
    );
  qualities['participationPercent'] = quality(
    turnout.filter((f) => f.measure === 'registered' || f.measure === 'voted'),
    'turnout:registered',
    'turnout:voted'
  );
  const raceQuality = quality(votes, 'votes');
  for (const column of RACE_COLUMNS) qualities[column] = raceQuality;
  qualities['marginPoints'] = quality(
    [...votes, ...turnout.filter((f) => f.measure === 'valid')],
    'votes',
    'turnout:valid'
  );
  qualities['awarded'] = quality(mandates, 'mandates');
  const votesByKey = new Map<string, ElectionTally>();
  for (const actorKey of actorKeys) {
    const rows = votes.filter((t) => t.competitor.actorKey === actorKey);
    // Election-local lists have no reviewed actor link. Ambiguous links cannot stand for a single tally.
    if (rows.length > 1) return err(databaseError('Ambiguous UAT actor vote.'));
    if (rows[0] !== undefined) votesByKey.set(actorKey, rows[0]);
    qualities['actorVotes:' + actorKey] = quality(rows, 'votes');
  }
  if (request.office.startsWith('referendum:')) {
    for (const vote of votes)
      if (vote.competitor.kind === 'ballot_option')
        votesByKey.set(vote.competitor.competitorKey, vote);
  }
  return ok({
    ambiguousContest: row.ambiguousContest === true,
    siruta: place.sirutaCode,
    name: place.name,
    countyCode: place.countyCode,
    registered: count('registered'),
    voted: count('voted'),
    valid: count('valid'),
    reportedVotes: reportedVoteTotal(votes),
    participationPercent: participation?.percent ?? null,
    leader: race === null ? null : competitorIndex(race.leader.competitor),
    runnerUp: race?.runnerUp == null ? null : competitorIndex(race.runnerUp.competitor),
    leaderVotes: race?.leader.votes ?? null,
    runnerUpVotes: race?.runnerUp?.votes ?? null,
    marginVotes: race?.marginVotes ?? null,
    marginPoints: race?.marginPoints ?? null,
    tied: race?.tied ?? null,
    competitorCount: race?.competitorCount ?? null,
    awarded:
      !row.annulled &&
      row.jurisdictionKey === place.placeKey &&
      (request.office === 'mayor' || request.office === 'general_mayor') &&
      award?.value === '1' &&
      award.construction === 'published' &&
      award.finality === 'final' &&
      award.status !== 'SUSPECT'
        ? competitorIndex(award.competitor)
        : null,
    votesByKey,
    qualities,
  });
};

// A modal default keeps sparse historical tables compact too. A tie uses the first SIRUTA's quality.
const compressQuality = (columns: readonly string[], rows: readonly ProjectedRow[]) => {
  const qualityDefaults: ElectionColumnQuality[] = [];
  const qualityExceptions: { placeIndex: number; quality: ElectionColumnQuality }[] = [];
  for (const column of columns) {
    const groups = new Map<string, { quality: ElectionColumnQuality; places: number[] }>();
    let common: { quality: ElectionColumnQuality; places: number[] } | undefined;
    for (const [i, row] of rows.entries()) {
      const quality = row.qualities[column];
      if (quality === undefined) continue;
      if (row.ambiguousContest) {
        qualityExceptions.push({ placeIndex: i, quality: { column, ...quality } });
        continue;
      }
      const key = JSON.stringify(quality);
      let group = groups.get(key);
      if (group === undefined) {
        group = { quality: { column, ...quality }, places: [] };
        groups.set(key, group);
      }
      group.places.push(i);
    }
    for (const group of groups.values())
      if (common === undefined || group.places.length > common.places.length) common = group;
    qualityDefaults.push(common?.quality ?? { column, ...qualityOf([], [], null) });
    for (const group of groups.values()) {
      if (group === common) continue;
      for (const placeIndex of group.places)
        qualityExceptions.push({ placeIndex, quality: group.quality });
    }
  }
  return { qualityDefaults, qualityExceptions };
};

export const buildUatTable = (
  request: ElectionUatTableRequest,
  record: ElectionUatTableRecord
): Result<ElectionUatTable, ApiError> => {
  // Off-map keys have no territory row to vouch for them. Use the same SIRUTA
  // width as the public election place pages before exposing a raw figure key.
  if (record.unmatchedPlaceKeys.some((key) => !/^uat:[1-9][0-9]{0,6}$/u.test(key)))
    return err(databaseError('Invalid historical UAT place key.'));
  const actorKeys = [...new Set(request.actorKeys ?? [])];
  const competitors: ElectionUatCompetitor[] = [];
  const indices = new Map<string, number>();
  const index = ({ competitorKey, kind, actorKey, label }: ElectionCompetitor) => {
    const existing = indices.get(competitorKey);
    if (existing !== undefined) return existing;
    const next = competitors.length;
    competitors.push({ kind, actorKey, label });
    indices.set(competitorKey, next);
    return next;
  };
  const coverage = coverageIndex(record.coverage);
  if (coverage.isErr()) return err(coverage.error);
  const rows: ProjectedRow[] = [];
  for (const recordRow of record.rows) {
    const result = projectRow(recordRow, request, actorKeys, index, coverage.value);
    if (result.isErr()) return err(result.error);
    rows.push(result.value);
  }
  const column = <K extends keyof ElectionUatCells>(key: K) => rows.map((row) => row[key]);
  const voteColumn = (key: string) => ({
    votes: rows.map((row) => row.votesByKey.get(key)?.value ?? null),
    share: rows.map((row) => row.votesByKey.get(key)?.share?.percent ?? null),
  });
  return ok({
    publicationId: record.publicationId,
    occurrenceKey: request.occurrenceKey,
    office: request.office,
    requestedCountyCode: request.countyCode ?? null,
    unmatched: { count: record.unmatchedPlaceKeys.length, placeKeys: record.unmatchedPlaceKeys },
    siruta: column('siruta'),
    name: column('name'),
    countyCode: column('countyCode'),
    registered: column('registered'),
    voted: column('voted'),
    valid: column('valid'),
    reportedVotes: column('reportedVotes'),
    participationPercent: column('participationPercent'),
    leader: column('leader'),
    runnerUp: column('runnerUp'),
    leaderVotes: column('leaderVotes'),
    runnerUpVotes: column('runnerUpVotes'),
    marginVotes: column('marginVotes'),
    marginPoints: column('marginPoints'),
    tied: column('tied'),
    competitorCount: column('competitorCount'),
    awarded: column('awarded'),
    competitors,
    actorVotes: actorKeys.map((actorKey) => ({ actorKey, ...voteColumn(actorKey) })),
    optionVotes: request.office.startsWith('referendum:')
      ? REFERENDUM_OPTIONS.map(({ key, label }) => ({ label, ...voteColumn(key) }))
      : [],
    ...compressQuality(
      [
        ...COUNT_COLUMNS,
        'participationPercent',
        ...RACE_COLUMNS,
        'marginPoints',
        'awarded',
        ...actorKeys.map((k) => 'actorVotes:' + k),
      ],
      rows
    ),
  });
};
