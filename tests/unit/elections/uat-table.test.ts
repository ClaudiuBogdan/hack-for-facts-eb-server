import { ok } from 'neverthrow';
import { describe, expect, it } from 'vitest';

import { getElectionResult, getElectionUatTable } from '@/modules/elections/core/usecases.js';

import { makeFakeElectionsRepo } from '../../fixtures/elections/results.js';

import type {
  ElectionTallyRecord,
  ElectionUatRowRecord,
  ElectionCoverageRecord,
} from '@/modules/elections/core/types.js';

const request = {
  occurrenceKey: 'ro:local:2016:2016-06-05',
  office: 'mayor',
  actorKeys: ['a', 'b', 'c'],
};
const tally = (actorKey: string | null, value: string): ElectionTallyRecord => ({
  measure: 'votes',
  allocationPhase: 'none',
  value,
  competitor: {
    competitorKey: 'private-' + String(actorKey),
    kind: actorKey === null ? 'independent' : 'party',
    actorKey,
    label: actorKey ?? 'Ion Exemplu',
    reportedLabels: ['raw-label'],
  },
  reportedLabel: 'raw-label',
  construction: 'published',
  sourceLevel: 'published_total',
  finality: 'final',
  geographicCompleteness: 'complete',
  includesDiaspora: null,
  status: 'VERIFIED',
  issues: [],
  countedPopulation: 'all',
});
const first = tally(null, '9');
const second = tally('a', '0');
const award = { ...second, measure: 'mandates', allocationPhase: 'final', value: '1' };
const row = (siruta: string, tallies: ElectionTallyRecord[]): ElectionUatRowRecord => ({
  place: {
    placeKey: 'uat:' + siruta,
    name: 'Place ' + siruta,
    countyCode: 'AB',
    countyName: 'Alba',
  },
  jurisdictionKey: 'uat:' + siruta,
  annulled: false,
  tallies,
  turnout: [],
});
const read = (
  rows: ElectionUatRowRecord[],
  office = 'mayor',
  coverage: ElectionCoverageRecord[] = [],
  unmatchedPlaceKeys: string[] = []
) =>
  getElectionUatTable(
    {
      repo: {
        ...makeFakeElectionsRepo(),
        uatTable: () =>
          Promise.resolve(ok({ publicationId: '5', rows, coverage, unmatchedPlaceKeys })),
      },
    },
    { ...request, office }
  );

describe('columnar UAT figures', () => {
  it('aligns every column, preserves exact counts, actor zero and missing cells, and projects only ballot labels', async () => {
    const populated = {
      ...row('1017', [first, second, award]),
      turnout: [
        { ...first, measure: 'registered', value: '20' },
        { ...first, measure: 'voted', value: '10' },
        { ...first, measure: 'valid', value: '9' },
      ],
    };
    const table = (await read([populated, row('1026', [])]))._unsafeUnwrap();
    expect(table).toMatchObject({
      publicationId: '5',
      siruta: ['1017', '1026'],
      name: ['Place 1017', 'Place 1026'],
      countyCode: ['AB', 'AB'],
      registered: ['20', null],
      voted: ['10', null],
      valid: ['9', null],
      participationPercent: ['50.00', null],
      leaderVotes: ['9', null],
      runnerUpVotes: ['0', null],
      marginVotes: ['9', null],
      marginPoints: ['100.00', null],
      tied: [false, null],
      competitorCount: [2, null],
      leader: [0, null],
      runnerUp: [1, null],
      awarded: [1, null],
      competitors: [
        { kind: 'independent', actorKey: null, label: 'Ion Exemplu' },
        { kind: 'party', actorKey: 'a', label: 'a' },
      ],
      actorVotes: [
        { actorKey: 'a', votes: ['0', null], share: ['0.00', null] },
        { actorKey: 'b', votes: [null, null] },
        { actorKey: 'c', votes: [null, null] },
      ],
      optionVotes: [],
    });
    expect(JSON.stringify(table)).not.toMatch(/private-|reportedLabel|competitorKey|raw-label/);
    const column = 'registered';
    const quality = (i: number) =>
      table.qualityExceptions.find((e) => e.placeIndex === i && e.quality.column === column)
        ?.quality ?? table.qualityDefaults.find((q) => q.column === column);
    expect(quality(0)).toMatchObject({
      status: 'VERIFIED',
      completeness: 'complete',
      finality: 'final',
      issues: [],
    });
    expect(quality(1)).toMatchObject({
      status: null,
      completeness: null,
      finality: null,
      issues: [],
    });
  });

  it('serves the detail share only where the actor and valid votes cover the same voters', async () => {
    const votes = [tally('a', '30'), tally(null, '20')];
    const valid = { ...first, measure: 'valid', value: '55' };
    const places = [
      { ...row('1001', votes), turnout: [valid] },
      { ...row('1002', votes), turnout: [{ ...valid, geographicCompleteness: 'partial' }] },
    ];
    const shares = [];
    for (const place of places) {
      const detail = await getElectionResult(
        {
          repo: {
            ...makeFakeElectionsRepo(),
            result: () =>
              Promise.resolve(
                ok({
                  ...request,
                  ...place,
                  eventKey: 'ro:local:2016',
                  contest: null,
                  coverage: [],
                })
              ),
          },
        },
        { ...request, scopeKey: place.place.placeKey, contestKey: null }
      );
      shares.push(
        detail._unsafeUnwrap()?.tallies.find((t) => t.competitor.actorKey === 'a')?.share
      );
    }
    expect(shares).toEqual([expect.objectContaining({ percent: '54.55' }), null]);
    const table = (await read(places))._unsafeUnwrap();
    expect(table.actorVotes[0]?.share).toEqual(shares.map((share) => share?.percent ?? null));
    expect(table.reportedVotes).toEqual(['50', '50']);
  });

  it('sums only comparable votes/none, preserving missing, zero, and exact linked-only totals', async () => {
    const linked = { ...second, countedPopulation: 'linked_only' };
    const table = (
      await read([
        row('1001', [first, linked]),
        row('1002', [award]),
        row('1003', [linked, award]),
        row('1004', [
          linked,
          { ...first, countedPopulation: 'linked_only', value: '9007199254740993' },
        ]),
        row('1005', [first, { ...second, includesDiaspora: true }]),
      ])
    )._unsafeUnwrap();
    expect(table.reportedVotes).toEqual([null, null, '0', '9007199254740993', null]);
  });

  it('serves tied display slots and the detail margin with and without valid votes', async () => {
    const votes = [first, { ...second, value: '9' }];
    const table = (
      await read([
        { ...row('1001', votes), turnout: [{ ...first, measure: 'valid', value: '18' }] },
        row('1002', votes),
      ])
    )._unsafeUnwrap();
    expect(table).toMatchObject({
      tied: [true, true],
      competitors: [{ actorKey: 'a' }, { label: 'Ion Exemplu' }],
      leader: [0, 0],
      runnerUp: [1, 1],
      leaderVotes: ['9', '9'],
      runnerUpVotes: ['9', '9'],
      marginVotes: ['0', '0'],
      marginPoints: ['0.00', null],
      competitorCount: [2, 2],
      awarded: [null, null],
    });
  });

  it('suppresses empty, incomplete, and suspect races; keeps an independent final award on an unrankable ballot', async () => {
    const table = (
      await read([
        row('1001', []),
        row('1002', [{ ...first, issues: ['INCOMPLETE_BALLOT_ROSTER:internal'] }, award]),
        row('1003', [
          { ...first, status: 'SUSPECT' },
          { ...award, allocationPhase: 'man_1' },
        ]),
      ])
    )._unsafeUnwrap();
    for (const column of [
      'leader',
      'runnerUp',
      'leaderVotes',
      'runnerUpVotes',
      'marginVotes',
      'marginPoints',
      'tied',
      'competitorCount',
    ] as const)
      expect(table[column]).toEqual([null, null, null]);
    expect(table.awarded).toEqual([null, 0, null]);
    expect(JSON.stringify(table)).toContain('INCOMPLETE_BALLOT_ROSTER');
    expect(JSON.stringify(table)).not.toContain(':internal');
  });

  it('matches detail race cells for a counted annulled contest and withholds its award', async () => {
    const counted = {
      ...row('1004', [first, second, award]),
      turnout: [{ ...first, measure: 'valid', value: '9' }],
      annulled: true,
    };
    const contest = {
      ...request,
      eventKey: 'ro:local:2016',
      contestKey: 'annulled-contest',
      jurisdiction: counted.place,
      status: 'annulled',
      replacedBy: null,
    };
    const detail = (
      await getElectionResult(
        {
          repo: {
            ...makeFakeElectionsRepo(),
            result: () =>
              Promise.resolve(
                ok({
                  ...contest,
                  ...counted,
                  contest,
                  coverage: [],
                })
              ),
          },
        },
        { ...request, contestKey: contest.contestKey, scopeKey: counted.place.placeKey }
      )
    )._unsafeUnwrap();
    const race = detail?.race;
    if (race?.runnerUp == null) throw new Error('Expected counted detail race');
    const table = (await read([counted]))._unsafeUnwrap();
    expect(table).toMatchObject({
      leader: [0],
      runnerUp: [1],
      competitors: [
        { label: race.leader.competitor.label },
        { label: race.runnerUp.competitor.label },
      ],
      leaderVotes: [race.leader.votes],
      runnerUpVotes: [race.runnerUp.votes],
      tied: [race.tied],
      competitorCount: [race.competitorCount],
      marginVotes: [race.marginVotes],
      marginPoints: [race.marginPoints],
      awarded: [null],
    });
    expect(table.qualityDefaults.every((q) => q.issues.includes('CONTAINS_ANNULLED_CONTEST'))).toBe(
      true
    );
  });

  it('requires a single-seat UAT contest and a unique published final award', async () => {
    const table = (
      await read([
        row('1001', [first]),
        row('1002', [{ ...award, value: '0' }]),
        row('1003', [award, { ...award, competitor: first.competitor }]),
        { ...row('1004', [award]), jurisdictionKey: 'county:AB' },
      ])
    )._unsafeUnwrap();
    expect(table.awarded).toEqual([null, null, null, null]);
    expect((await read([row('1001', [award])], 'local_council'))._unsafeUnwrap().awarded).toEqual([
      null,
    ]);
  });

  it('retains the source coverage default and the UAT-specific caveat behind a missing award', async () => {
    const coverage = {
      measure: 'mandates',
      allocationPhase: 'final',
      scopeKey: null,
      state: 'absent',
      issues: ['NO_ALLOCATION_EVIDENCE:private-ref'],
    };
    const table = (
      await read([row('1001', []), row('1002', [award]), row('1003', [])], 'mayor', [
        coverage,
        { ...coverage, scopeKey: 'uat:1002', state: 'usable', issues: [] },
      ])
    )._unsafeUnwrap();
    expect(table.qualityDefaults.find((q) => q.column === 'awarded')).toMatchObject({
      coverageState: 'absent',
      status: null,
      issues: ['NO_ALLOCATION_EVIDENCE'],
    });
    expect(table.qualityExceptions.filter((e) => e.quality.column === 'awarded')).toEqual([
      {
        placeIndex: 1,
        quality: {
          column: 'awarded',
          coverageState: 'usable',
          status: 'VERIFIED',
          completeness: 'complete',
          finality: 'final',
          issues: [],
        },
      },
    ]);
  });

  it.each(['county:AB', 'uat:private-label', 'uat:12345678901'])(
    'refuses a malformed historical UAT key (%s) before serving it',
    async (key) => {
      expect((await read([], 'mayor', [], [key])).isErr()).toBe(true);
    }
  );

  it.each([
    'ro:local:2016:2016-06-05:mayor:uat:1017:ind:ion-exemplu',
    'list:ro:local:2016:test',
    'Uppercase',
    'two--words',
    'two words',
    'partid-12345678901',
    'partidul-a\n',
  ])('refuses an actor key outside the public slug namespace before reading (%j)', async (key) => {
    const repo = makeFakeElectionsRepo();
    const result = await getElectionUatTable({ repo }, { ...request, actorKeys: [key] });
    expect(result._unsafeUnwrapErr()).toMatchObject({ type: 'InvalidInput', field: 'actorKeys' });
    expect(repo.calls).toEqual([]);
  });

  it('refuses excess actors before reading', async () => {
    const repo = makeFakeElectionsRepo();
    expect(
      (
        await getElectionUatTable({ repo }, { ...request, actorKeys: Array<string>(13).fill('a') })
      )._unsafeUnwrapErr()
    ).toMatchObject({ type: 'InvalidInput', field: 'actorKeys' });
    expect(repo.calls).toEqual([]);
  });
});
