import { describe, expect, it } from 'vitest';

import { getElectionResult, listElectionResultScopes } from '@/modules/elections/core/usecases.js';
import { makeElectionsRepo } from '@/modules/elections/shell/repo/elections-repo.js';

import { makeCapturingDb, type CapturedQuery } from '../../fixtures/capturing-db.js';

const occurrenceKey = 'ro:local:2024:2024-06-09';
const scopes = ['uat:1017', 'uat:1026'];
const candidates = [
  { scope: scopes[0], key: 'a', name: 'Ion Exemplu', ballot: 'public', tally: 'public' },
  { scope: scopes[1], key: 'a', name: 'Ana Exemplu', ballot: 'public', tally: 'public' },
  { scope: scopes[0], key: 'b', name: 'Ion Exemplu', ballot: 'public', tally: 'public' },
  { scope: scopes[0], key: 'b', name: 'Ion Exemplu', ballot: 'public', tally: 'public' },
  { scope: scopes[0], key: 'c', name: 'Exemplu C', ballot: 'restricted', tally: 'public' },
  { scope: scopes[0], key: 'd', name: 'Exemplu D', ballot: 'public', tally: 'restricted' },
  { scope: scopes[0], key: 'list', name: 'Exemplu E', ballot: 'public', tally: 'public' },
  { scope: scopes[0], key: 'bucket', name: 'Exemplu F', ballot: 'public', tally: 'public' },
];

const fixture = (
  office: string,
  contestKey: string | null,
  ballots = candidates.map((row) => ({ ...row, contest: contestKey, jurisdiction: 'county:AB' }))
) => {
  const captured: CapturedQuery[] = [];
  const db = makeCapturingDb(captured, {
    respond(query, params) {
      if (query.includes('active_serving_occurrences'))
        return [{ publication_id: '7', event_key: 'ro:local:2024' }];
      const ballot = ballots.find((row) => params.includes(row.contest));
      if (query.includes('active_serving_contests c'))
        return ballot === undefined
          ? []
          : [
              {
                contest_key: ballot.contest,
                jurisdiction_key: ballot.jurisdiction,
                office,
                status: 'held',
              },
            ];
      const requestedContest = ballot?.contest ?? null;
      if (query.includes('count(*)::text as total')) return [{ total: '2' }];
      if (query.includes('order by s.scope_key'))
        return scopes.map((scopeKey) => ({ scope_key: scopeKey }));
      if (query.includes('as s(place_key)'))
        return scopes.map((placeKey) => ({ place_key: placeKey }));
      if (!query.includes('from elections.result_tallies t')) return [];
      const named = query.includes('elections.candidate_tallies');
      if (named) {
        expect(query).toContain(
          'using (publication_id, contest_key, competitor_key, candidacy_key)'
        );
        expect(query).toMatch(/x\.privacy_class = 'public' and b\.privacy_class = 'public'/u);
        for (const column of [
          'publication_id',
          'occurrence_key',
          'office',
          'contest_key',
          'scope_key',
          'competitor_key',
        ])
          expect(query).toContain('x.' + column + ' = t.' + column);
        expect(query).toContain('having count(distinct b.candidacy_key) = 1');
        expect(query).toContain("t.measure = 'votes'");
        expect(query).toContain(
          "k.competitor_kind in ('party', 'minority_org', 'list', 'independent')"
        );
        expect(params).toContain(requestedContest);
      }
      return scopes
        .filter((s) => params.some((p) => Array.isArray(p) && p.includes(s)))
        .flatMap((scopeKey) =>
          ['a', 'b', 'c', 'd', 'missing', 'list', 'bucket', 'award'].map((key) => {
            const competitorKey = key === 'award' ? 'a' : key;
            const matches = ballots.filter(
              (c) =>
                c.contest === requestedContest &&
                c.scope === scopeKey &&
                c.key === competitorKey &&
                c.tally === 'public' &&
                c.ballot === 'public'
            );
            return {
              scope_key: scopeKey,
              contest_key: requestedContest,
              competitor_key: competitorKey,
              competitor_kind:
                key === 'list' ? 'list' : key === 'bucket' ? 'independents_bucket' : 'party',
              display_label: key,
              actor_key: null,
              reported_labels: [],
              reported_label: key,
              measure: key === 'award' ? 'mandates' : 'votes',
              allocation_phase: key === 'award' ? 'final' : 'none',
              value: '1',
              counted_population: 'all',
              construction: 'published',
              source_level: 'published_total',
              finality: 'final',
              geographic_completeness: 'complete',
              includes_diaspora: null,
              status: 'VERIFIED',
              issues: [],
              candidate_label:
                named && !['bucket', 'award'].includes(key) && matches.length === 1
                  ? matches[0]?.name
                  : null,
            };
          })
        );
    },
  });
  return {
    deps: { repo: makeElectionsRepo(db, true) },
    captured,
    request: { occurrenceKey, office, contestKey, includeCandidate: true },
  };
};

describe('printed ballot name on scoped vote tallies', () => {
  it('resolves the same party separately in two mayor contests, keeping an ambiguous vote row', async () => {
    const alba = occurrenceKey + ':mayor:uat:1017';
    const albac = occurrenceKey + ':mayor:uat:1026';
    const publicVote = { key: 'a', ballot: 'public', tally: 'public' };
    const read = fixture('mayor', alba, [
      {
        ...publicVote,
        contest: alba,
        jurisdiction: 'uat:1017',
        scope: 'uat:1017',
        name: 'Ion Exemplu',
      },
      {
        ...publicVote,
        contest: alba,
        jurisdiction: 'uat:1017',
        scope: 'uat:1017',
        name: 'Ion Exemplu',
      },
      {
        ...publicVote,
        contest: albac,
        jurisdiction: 'uat:1026',
        scope: 'uat:1026',
        name: 'Ana Exemplu',
      },
    ]);
    for (const [scopeKey, expected] of [
      ['uat:1017', null],
      ['uat:1026', { label: 'Ana Exemplu' }],
    ] as const) {
      const row = (
        await getElectionResult(read.deps, {
          ...read.request,
          contestKey: occurrenceKey + ':mayor:' + scopeKey,
          scopeKey,
        })
      )._unsafeUnwrap();
      const votes = row?.tallies.filter(
        (t) => t.measure === 'votes' && t.competitor.competitorKey === 'a'
      );
      expect(votes).toMatchObject([{ value: '1', candidate: expected }]);
    }
  });

  it.each(['mayor', 'general_mayor', 'county_council_president', 'president'])(
    'matches a single public candidacy by contest, party and place for %s',
    async (office) => {
      const { deps, request } = fixture(office, occurrenceKey + ':' + office + ':county:AB');
      const page = (
        await listElectionResultScopes(deps, { ...request, scopeType: 'uat', page: 1, pageSize: 2 })
      )._unsafeUnwrap();
      expect(
        page.items.map((row) =>
          row.tallies.filter((t) => t.candidate !== null).map((t) => t.candidate)
        )
      ).toEqual([[{ label: 'Ion Exemplu' }, { label: 'Exemplu E' }], [{ label: 'Ana Exemplu' }]]);
      for (const row of page.items) {
        expect(row.tallies).toHaveLength(8);
        const detail = (
          await getElectionResult(deps, { ...request, scopeKey: row.place.placeKey })
        )._unsafeUnwrap();
        expect(detail?.tallies).toEqual(row.tallies);
      }
    }
  );
  it.each([
    ['local_council', 'list-contest'],
    ['chamber', 'multi-seat'],
    ['mayor', null],
    ['mayor', 'mcp'],
  ] as const)('skips candidacy tables for %s %s', async (office, contestKey) => {
    const { deps, request, captured } = fixture(office, contestKey);
    const detail = (
      await getElectionResult(deps, {
        ...request,
        scopeKey: 'uat:1017',
        includeCandidate: contestKey !== 'mcp',
      })
    )._unsafeUnwrap();
    expect(detail?.tallies.every((t) => t.candidate === null)).toBe(true);
    expect(captured.some((q) => q.sql.includes('elections.candidate_tallies'))).toBe(false);
  });
});
