/**
 * The Elections repository's compiled SQL, over a capturing driver: disabled
 * reads run no query; each read is one read-only, repeatable-read transaction
 * with a statement timeout; every generation read is bound to the active
 * publication; no read names attrs, decision ids, source pointers or the
 * candidate tables; and driver faults map to typed errors. The real-DDL proof
 * is tests/e2e/elections-results.test.ts.
 */
import { describe, expect, it } from 'vitest';

import { buildUatTable } from '@/modules/elections/core/uat-table.js';
import { getElectionResult, getElectionUatTable } from '@/modules/elections/core/usecases.js';
import { makeElectionsRepo } from '@/modules/elections/shell/repo/elections-repo.js';

import { makeCapturingDb, type CapturedQuery } from '../../fixtures/capturing-db.js';

const OCCURRENCE = 'ro:local:2024:2024-06-09';
const CONTEST = `${OCCURRENCE}:mayor:uat:1017`;
const PAGE = { page: 2, pageSize: 10 };

/** Rows that let every read run to its end: one active occurrence/contest, zero counts. */
const respond = (text: string): readonly unknown[] => {
  if (text.includes('count(*)::text as total')) return [{ total: '0' }];
  if (text.includes('from elections.active_serving_occurrences o') && text.includes('limit 2'))
    return [{ publication_id: '7', event_key: 'ro:local:2024' }];
  if (text.includes('select a.publication_id::text as publication_id'))
    return [{ publication_id: '7' }];
  if (text.includes('from elections.serving_contests where'))
    return [{ contest_key: CONTEST, jurisdiction_key: 'uat:1017', status: 'held' }];
  if (text.includes('from elections.active_serving_contests c'))
    return [
      {
        publication_id: '7',
        contest_key: CONTEST,
        occurrence_key: OCCURRENCE,
        event_key: 'ro:local:2024',
        office: 'mayor',
        status: 'held',
        replaced_by: null,
        jurisdiction_key: 'uat:1017',
        place_name: 'MUNICIPIUL ALBA IULIA',
        place_county_code: 'AB',
        place_county_name: 'ALBA',
      },
    ];
  if (text.includes('from unnest(')) return [{ place_key: 'uat:1017', place_name: null }];
  return [];
};

const run = async (read: (repo: ReturnType<typeof makeElectionsRepo>) => Promise<unknown>) => {
  const captured: CapturedQuery[] = [];
  const isolation: unknown[] = [];
  const db = makeCapturingDb(captured, {
    respond,
    onBeginTransaction: (settings) => isolation.push(settings.isolationLevel),
  });
  const result = await read(makeElectionsRepo(db, true));
  return { captured, isolation, result };
};

const READS: [string, (repo: ReturnType<typeof makeElectionsRepo>) => Promise<unknown>][] = [
  ['listEvents', (repo) => repo.listEvents(PAGE)],
  ['eventByKey', (repo) => repo.eventByKey('ro:local:2024')],
  [
    'listContests',
    (repo) =>
      repo.listContests({
        occurrenceKey: OCCURRENCE,
        filter: {
          offices: { in: ['mayor'] },
          statuses: { in: ['held'] },
          jurisdictionTypes: { in: ['uat'] },
          countyCodes: { in: ['AB'] },
        },
        ...PAGE,
      }),
  ],
  ['contestByKey', (repo) => repo.contestByKey(CONTEST)],
  [
    'result',
    (repo) =>
      repo.result({
        occurrenceKey: OCCURRENCE,
        office: 'mayor',
        scopeKey: 'uat:1017',
        contestKey: CONTEST,
      }),
  ],
  [
    'result (aggregate)',
    (repo) =>
      repo.result({
        occurrenceKey: OCCURRENCE,
        office: 'mayor',
        scopeKey: 'county:AB',
        contestKey: null,
      }),
  ],
  [
    'listResultScopes',
    (repo) =>
      repo.listResultScopes({
        occurrenceKey: OCCURRENCE,
        office: 'mayor',
        scopeType: 'uat',
        contestKey: CONTEST,
        ...PAGE,
      }),
  ],
  [
    'listCompetitors',
    (repo) =>
      repo.listCompetitors({
        eventKey: 'ro:local:2024',
        filter: { kinds: { in: ['party'] } },
        ...PAGE,
      }),
  ],
  ['uatTable', (repo) => repo.uatTable({ occurrenceKey: OCCURRENCE, office: 'mayor' })],
];

describe('elections repository SQL', () => {
  it.each(READS)('%s refuses without a query while disabled', async (_name, read) => {
    const captured: CapturedQuery[] = [];
    const result = (await read(makeElectionsRepo(makeCapturingDb(captured)))) as {
      isErr: () => boolean;
      _unsafeUnwrapErr: () => unknown;
    };
    expect(result.isErr()).toBe(true);
    expect(result._unsafeUnwrapErr()).toMatchObject({ type: 'ServiceUnavailable' });
    expect(captured).toEqual([]);
  });

  it.each(READS)('%s reads in one read-only, repeatable-read transaction', async (_name, read) => {
    const { captured, isolation, result } = await run(read);
    expect((result as { isOk: () => boolean }).isOk()).toBe(true);
    expect(isolation).toEqual(['repeatable read']);
    expect(captured[0]?.sql).toBe('set transaction read only');
    expect(captured[1]?.sql).toBe('set local statement_timeout = 5000');
  });

  it.each(READS)(
    '%s names no attrs, decisions, source pointers or candidates',
    async (_name, read) => {
      const { captured } = await run(read);
      for (const query of captured) {
        expect(query.sql).not.toMatch(
          /attrs|decision_ids|source_pointer|candida|raw_rows|manifest/u
        );
        // Generation tables are read only for the resolved publication.
        if (
          /elections\.(result_tallies|turnout_figures|figure_coverage|serving_competitors|serving_source_selections)\b/u.test(
            query.sql
          )
        )
          expect(query.sql).toMatch(
            /publication_id = (\$\d+::bigint|any\(\$\d+::bigint\[\]\))|on k\.publication_id = t\.publication_id/u
          );
      }
    }
  );

  it('binds every filter value as a parameter, never into the text', async () => {
    const { captured } = await run(READS[2]?.[1] ?? (() => Promise.resolve()));
    const listing = captured.find((query) =>
      query.sql.includes('order by c.contest_key collate "C"')
    );
    expect(listing?.sql).toContain('c.office = any($');
    expect(listing?.sql).toContain('c.status = any($');
    expect(listing?.sql).toContain("split_part(c.jurisdiction_key, ':', 1) = any($");
    expect(listing?.sql).toContain('p.place_county_code = any($');
    expect(listing?.parameters).toEqual(
      expect.arrayContaining([['mayor'], ['held'], ['uat'], ['AB'], 10, 10])
    );
    expect(listing?.sql).not.toContain('AB');
  });

  it('reads the office aggregate by a null contest, and a contest by its key', async () => {
    const aggregate = await run(READS[5]?.[1] ?? (() => Promise.resolve()));
    expect(
      aggregate.captured.some((query) => query.sql.includes('"t"."contest_key" is null'))
    ).toBe(true);
    const contest = await run(READS[4]?.[1] ?? (() => Promise.resolve()));
    expect(
      contest.captured.some(
        (query) => query.sql.includes('"t"."contest_key" = $') && query.parameters.includes(CONTEST)
      )
    ).toBe(true);
  });

  it('keeps the annulled day even on an empty page without a contest', async () => {
    const db = makeCapturingDb([], {
      respond: (query) =>
        query.includes('active_serving_occurrences')
          ? [{ publication_id: '7', event_key: 'ro:presidential:2024', status: 'annulled' }]
          : respond(query),
    });
    const page = await makeElectionsRepo(db, true).listResultScopes({
      occurrenceKey: 'ro:presidential:2024:2024-11-24',
      office: 'president',
      scopeType: 'county',
      contestKey: null,
      ...PAGE,
    });
    expect(page._unsafeUnwrap()).toMatchObject({
      items: [],
      occurrenceStatus: 'annulled',
      contestStatus: null,
    });
  });

  it('answers an inactive occurrence or event with null after the anchor read', async () => {
    const captured: CapturedQuery[] = [];
    const repo = makeElectionsRepo(makeCapturingDb(captured), true);
    expect(
      (await repo.listContests({ occurrenceKey: 'x', filter: {}, ...PAGE }))._unsafeUnwrap()
    ).toBeNull();
    expect(
      (await repo.listCompetitors({ eventKey: 'x', filter: {}, ...PAGE }))._unsafeUnwrap()
    ).toBeNull();
    expect((await repo.eventByKey('x'))._unsafeUnwrap()).toBeNull();
  });

  it.each([
    ['42P01', 'ServiceUnavailable'],
    ['42703', 'ServiceUnavailable'],
    ['57014', 'Timeout'],
    ['XX000', 'Database'],
  ])('maps driver code %s to %s', async (code, type) => {
    const db = makeCapturingDb([], {
      respond: (text) => {
        if (text.includes('serving_active')) throw Object.assign(new Error('boom'), { code });
        return [];
      },
    });
    const result = await makeElectionsRepo(db, true).listEvents(PAGE);
    expect(result._unsafeUnwrapErr()).toMatchObject({ type });
  });

  it('refuses an occurrence active in two publications', async () => {
    const db = makeCapturingDb([], {
      respond: (text) =>
        text.includes('from elections.active_serving_occurrences o')
          ? [
              { publication_id: '7', event_key: 'a' },
              { publication_id: '8', event_key: 'b' },
            ]
          : [],
    });
    const result = await makeElectionsRepo(db, true).listContests({
      occurrenceKey: OCCURRENCE,
      filter: {},
      ...PAGE,
    });
    expect(result._unsafeUnwrapErr()).toMatchObject({ type: 'Database' });
  });

  it('refuses an occurrence active in two event listings', async () => {
    const db = makeCapturingDb([], {
      respond: (text) => {
        if (text.includes('count(*)::text as total')) return [{ total: '2' }];
        if (text.includes('from elections.serving_active a'))
          return [
            { event_key: 'ro:local:2024', publication_id: '7', activated_at: 'x' },
            { event_key: 'ro:local:2024:2024-06-09', publication_id: '8', activated_at: 'x' },
          ];
        if (text.includes('group by o.occurrence_key having count(*) > 1'))
          return [{ occurrence_key: OCCURRENCE }];
        return [];
      },
    });
    const result = await makeElectionsRepo(db, true).listEvents(PAGE);
    expect(result._unsafeUnwrapErr()).toMatchObject({ type: 'Database' });
  });

  it('counts contests per publication and occurrence, never across publications', async () => {
    const db = makeCapturingDb([], {
      respond: (text) => {
        if (text.includes('count(*)::text as total')) return [{ total: '2' }];
        if (text.includes('from elections.serving_active a'))
          return [
            { event_key: 'ro:a:2024', publication_id: '7', activated_at: 'x' },
            { event_key: 'ro:b:2024', publication_id: '8', activated_at: 'x' },
          ];
        if (text.includes('from elections.serving_occurrences o'))
          return [
            {
              publication_id: '7',
              occurrence_key: 'occ',
              event_key: 'ro:a:2024',
              ballot_date: '2024-06-09',
              round_label: 'r1',
              occurrence_kind: 'general',
              status: 'held',
            },
            {
              publication_id: '8',
              occurrence_key: 'occ',
              event_key: 'ro:b:2024',
              ballot_date: '2024-06-09',
              round_label: 'r1',
              occurrence_kind: 'general',
              status: 'held',
            },
          ];
        if (text.includes('group by c.publication_id, c.occurrence_key, c.office'))
          return [
            { publication_id: '7', occurrence_key: 'occ', office: 'mayor', contests: '3' },
            { publication_id: '8', occurrence_key: 'occ', office: 'mayor', contests: '5' },
          ];
        return [];
      },
    });
    const events = (await makeElectionsRepo(db, true).listEvents(PAGE))._unsafeUnwrap();
    expect(events.items.map((event) => event.occurrences[0]?.offices)).toEqual([
      [{ office: 'mayor', contests: 3 }],
      [{ office: 'mayor', contests: 5 }],
    ]);
  });
});

describe('UAT table scope targets', () => {
  it.each([
    ['mayor', 'uat:1017'],
    ['chamber', 'county:AB'],
    ['senate', 'county:AB'],
    ['president', 'national'],
    ['european_parliament', 'national'],
    ['referendum:q1', 'national'],
    ['general_mayor', 'uat:179132'],
  ])('reads %s at the UAT inside its applicable contest', async (office, jurisdiction) => {
    const capital = office === 'general_mayor';
    const siruta = capital ? '179132' : '1017';
    const countyCode = capital ? 'B' : 'AB';
    const contest = 'opaque-contest';
    const captured: CapturedQuery[] = [];
    const db = makeCapturingDb(captured, {
      respond: (query) => {
        if (query.includes('active_serving_occurrences'))
          return [{ publication_id: '7', status: 'held' }];
        if (query.includes('from elections.serving_contests'))
          return [{ contest_key: contest, jurisdiction_key: jurisdiction, status: 'held' }];
        if (query.includes('with figure_scopes')) return [];
        if (query.includes('select distinct on (r.siruta_code)'))
          return [{ siruta_code: siruta, name: 'Public UAT', county_code: countyCode }];
        if (query.includes('from elections.turnout_figures'))
          return [
            {
              scope_key: 'uat:' + siruta,
              contest_key: contest,
              measure: 'valid',
              value: '77',
              construction: 'summed_leaves',
              source_level: 'pv_lines',
              finality: 'final',
              geographic_completeness: 'complete',
              includes_diaspora: null,
              status: 'UNCHECKED',
              issues: [],
            },
          ];
        return [];
      },
    });
    const result = await makeElectionsRepo(db, true).uatTable({
      occurrenceKey: OCCURRENCE,
      office,
      countyCode,
    });
    expect(result._unsafeUnwrap()?.rows[0]).toMatchObject({
      jurisdictionKey: jurisdiction,
      place: { placeKey: 'uat:' + siruta },
      turnout: [{ measure: 'valid', value: '77' }],
    });
    const record = result._unsafeUnwrap();
    if (record === null) throw new Error('Missing UAT table');
    const table = buildUatTable({ occurrenceKey: OCCURRENCE, office, countyCode }, record);
    expect(table._unsafeUnwrap()).toMatchObject({ siruta: [siruta], valid: ['77'] });
    const roster = captured.find((q) => q.sql.includes('from core.territories'));
    expect(roster?.sql).toContain("privacy_class = 'public'");
    expect(roster?.sql).toContain("'sector'");
    expect(roster?.parameters).toContain(countyCode);
    expect(captured.filter((q) => q.sql.includes('active_serving_occurrences'))).toHaveLength(1);
    const facts = captured.filter((q) => q.sql.includes('value::text as value'));
    const singleSeat = office === 'mayor' || office === 'general_mayor';
    expect(facts).toHaveLength(singleSeat ? 3 : 2);
    expect(
      facts.some((q) => q.sql.includes("t.measure = 'votes' and t.allocation_phase = 'none'"))
    ).toBe(true);
    expect(
      facts.some((q) => q.sql.includes("t.measure = 'mandates' and t.allocation_phase = 'final'"))
    ).toBe(singleSeat);
    for (const q of facts) {
      expect(q.parameters).toEqual(expect.arrayContaining(['7', OCCURRENCE, office, [contest]]));
      expect(q.sql).toMatch(/\b[tf]\.contest_key = any\(\$\d+::text\[\]\)/u);
      expect(q.sql).toMatch(/\b[tf]\.scope_key = any\(\$\d+::text\[\]\)/u);
      expect(q.parameters.filter(Array.isArray)).toEqual([[contest], ['uat:' + siruta]]);
      expect(q.sql).not.toMatch(/reported_labels|source_pointer|to_jsonb/);
      expect(
        q.sql.includes('elections.result_tallies') && q.sql.includes('elections.turnout_figures')
      ).toBe(false);
    }
  });
  it.each([
    { occurrenceKey: 'ro:referendum:2018:2018-10-06', sirutas: ['1017'], jurisdiction: 'national' },
    {
      occurrenceKey: 'ro:referendum:2026:2026-06-14:2026-06-14',
      sirutas: ['119386'],
      jurisdiction: 'uat:119386',
    },
    {
      occurrenceKey: 'ro:referendum:2024:2024-11-24',
      sirutas: ['179132', '179141', '179150', '179169', '179178', '179187', '179196'],
      jurisdiction: 'uat:179132',
    },
  ])(
    'reads the city, sector or commune scope of the published $occurrenceKey contest',
    async ({ occurrenceKey, sirutas, jurisdiction }) => {
      const contest = 'published-question';
      const places = sirutas.map((siruta, index) => ({
        siruta_code: siruta,
        name: 'Place ' + siruta,
        county_code: siruta === '119386' ? 'MS' : siruta === '1017' ? 'AB' : 'B',
        parent_uat_siruta: index === 0 ? null : '179132',
      }));
      const db = makeCapturingDb([], {
        respond: (query) => {
          if (query.includes('active_serving_occurrences'))
            return [{ publication_id: '7', status: 'held' }];
          if (query.includes('from elections.serving_contests'))
            return [
              {
                contest_key: contest,
                jurisdiction_key: jurisdiction,
                status: 'held',
                replaced_by: null,
              },
            ];
          if (query.includes('select distinct on (r.siruta_code)')) {
            expect(query).toMatch(/parent\.siruta_code as parent_uat_siruta/u);
            expect(query).toMatch(
              /parent\.id = r\.parent_id.*parent\.level = 'uat'.*parent\.privacy_class = 'public'/u
            );
            return places;
          }
          if (
            !query.includes('with figure_scopes') &&
            query.includes('from elections.turnout_figures')
          )
            return sirutas.map((siruta, i) => ({
              scope_key: 'uat:' + siruta,
              contest_key: contest,
              measure: 'valid',
              value: String(100 + i),
            }));
          return [];
        },
      });
      const read = await makeElectionsRepo(db, true).uatTable({
        occurrenceKey,
        office: 'referendum:q1',
      });
      expect(read._unsafeUnwrap()?.rows).toMatchObject(
        sirutas.map((siruta, i) => ({
          place: { placeKey: 'uat:' + siruta },
          jurisdictionKey: jurisdiction,
          turnout: [{ measure: 'valid', value: String(100 + i) }],
        }))
      );
    }
  );

  it('uses the sector, then the county, then the national contest for a county-constituency office', async () => {
    const siruta = '179141';
    const parent = '179132';
    const jurisdictions = ['uat:' + siruta, 'county:B', 'national'];
    for (const [i, expected] of jurisdictions.entries()) {
      const db = makeCapturingDb([], {
        respond: (query) => {
          if (query.includes('active_serving_occurrences'))
            return [{ publication_id: '7', status: 'held' }];
          if (query.includes('from elections.serving_contests'))
            return ['uat:' + parent, ...jurisdictions.slice(i)].map((key) => ({
              contest_key: 'contest:' + key,
              jurisdiction_key: key,
              status: 'held',
              replaced_by: null,
            }));
          if (query.includes('select distinct on (r.siruta_code)'))
            return [
              {
                siruta_code: siruta,
                name: 'Sector 1',
                county_code: 'B',
                parent_uat_siruta: parent,
              },
            ];
          return [];
        },
      });
      const read = await makeElectionsRepo(db, true).uatTable({
        occurrenceKey: OCCURRENCE,
        office: 'chamber',
      });
      expect(read._unsafeUnwrap()?.rows[0]?.jurisdictionKey).toBe(expected);
    }
  });

  it('resolves a replacement or a sole held contest and confines ambiguity to the affected UAT', async () => {
    const contest = (
      key: string,
      jurisdiction: string,
      status = 'held',
      replacedBy: string | null = null
    ) => ({ contest_key: key, jurisdiction_key: jurisdiction, status, replaced_by: replacedBy });
    const contests = [
      contest('one', 'uat:1017'),
      contest('two', 'uat:1017'),
      contest('old', 'uat:1026', 'held', 'new'),
      contest('new', 'uat:1026'),
      contest('void', 'uat:1035', 'annulled'),
      contest('held', 'uat:1035'),
      contest('county', 'county:AB'),
      contest('country', 'national'),
    ];
    const sirutas = ['1017', '1026', '1035', '1044', '1053'];
    const db = makeCapturingDb([], {
      respond: (query) => {
        if (query.includes('active_serving_occurrences'))
          return [{ publication_id: '7', status: 'held' }];
        if (query.includes('from elections.serving_contests')) {
          expect(query).toContain('replaced_by');
          return contests;
        }
        if (query.includes('select distinct on (r.siruta_code)'))
          return sirutas.map((siruta) => ({
            siruta_code: siruta,
            name: 'Place ' + siruta,
            county_code: siruta === '1053' ? 'CJ' : 'AB',
          }));
        if (
          !query.includes('with figure_scopes') &&
          query.includes('from elections.turnout_figures')
        )
          return sirutas.flatMap((siruta) =>
            contests.map((c, i) => ({
              contest_key: c.contest_key,
              scope_key: 'uat:' + siruta,
              measure: 'valid',
              value: String(i),
              construction: 'published',
              source_level: 'published_total',
              finality: 'final',
              geographic_completeness: 'complete',
              includes_diaspora: null,
              status: 'VERIFIED',
              issues: [],
            }))
          );
        return [];
      },
    });
    const table = (
      await getElectionUatTable(
        { repo: makeElectionsRepo(db, true) },
        {
          occurrenceKey: OCCURRENCE,
          office: 'chamber',
        }
      )
    )._unsafeUnwrap();
    expect(table.valid).toEqual([null, '3', '5', '6', '7']);
    expect(table.qualityExceptions.filter((e) => e.quality.column === 'valid')).toEqual([
      {
        placeIndex: 0,
        quality: expect.objectContaining({ issues: ['MISSING_SCOPE:uat:1017'] }) as unknown,
      },
    ]);
  });

  it('binds distinct Chamber contests and matches detail shares despite competing turnout at the same UAT', async () => {
    const request = { occurrenceKey: 'ro:parliamentary:2024:2024-12-01', office: 'chamber' };
    const contests = ['AB', 'CJ'].map((county) => ({
      contest_key: county,
      jurisdiction_key: 'county:' + county,
      occurrence_key: request.occurrenceKey,
      event_key: 'ro:parliamentary:2024',
      office: request.office,
      status: 'held',
      replaced_by: null,
    }));
    const figure = {
      scope_key: 'uat:1017',
      contest_key: 'AB',
      construction: 'published',
      source_level: 'published_total',
      finality: 'final',
      geographic_completeness: 'complete',
      includes_diaspora: null,
      status: 'VERIFIED',
      issues: [],
    };
    const partyVote = (key: string, value: string) => ({
      ...figure,
      competitor_key: key,
      competitor_kind: 'party',
      actor_key: key,
      display_label: key,
      reported_labels: [key],
      reported_label: key,
      measure: 'votes',
      allocation_phase: 'none',
      counted_population: 'all',
      value,
    });
    const votes = [
      { ...partyVote('party-a', '9'), contest_key: 'CJ', competitor_kind: null },
      partyVote('party-a', '30'),
      { ...partyVote('party-b', '20'), geographic_completeness: 'partial' },
    ];
    const valid = { ...figure, measure: 'valid', value: '55' };
    const turnout = [
      { ...valid, contest_key: 'CJ', geographic_completeness: 'partial', value: '80' },
      valid,
    ];
    const captured: CapturedQuery[] = [];
    const db = makeCapturingDb(captured, {
      respond: (query, parameters) => {
        if (query.includes('active_serving_occurrences'))
          return [{ publication_id: '7', status: 'held', event_key: 'ro:parliamentary:2024' }];
        if (query.includes('from elections.serving_contests')) return contests;
        if (query.includes('from elections.active_serving_contests'))
          return contests.filter((c) => parameters.includes(c.contest_key));
        if (query.includes('with figure_scopes')) return [];
        if (query.includes('select distinct on (r.siruta_code)'))
          return [
            { siruta_code: '1017', name: 'Place A', county_code: 'AB' },
            { siruta_code: '1026', name: 'Place B', county_code: 'AB' },
            { siruta_code: '54975', name: 'Place C', county_code: 'CJ' },
          ];
        if (
          query.includes('from elections.result_tallies') ||
          query.includes('from elections.turnout_figures')
        ) {
          const rows = query.includes('from elections.result_tallies') ? votes : turnout;
          if (query.includes('contest_key = any(')) return rows;
          expect(query).toMatch(/"[tf]"\."contest_key" = \$\d+/u);
          expect(parameters).toContainEqual(['uat:1017']);
          return rows.filter((row) => parameters.includes(row.contest_key));
        }
        return respond(query);
      },
    });
    const repo = makeElectionsRepo(db, true);
    const table = (
      await getElectionUatTable({ repo }, { ...request, actorKeys: ['party-a', 'party-b'] })
    )._unsafeUnwrap();
    const facts = captured.filter((q) => q.sql.includes('value::text as value'));
    for (const q of facts) {
      expect(q.parameters.filter(Array.isArray)).toEqual([['AB', 'CJ']]);
      expect(q.sql).not.toContain('scope_key = any(');
    }
    expect(facts).toHaveLength(2);
    const detail = (
      await getElectionResult({ repo }, { ...request, contestKey: 'AB', scopeKey: 'uat:1017' })
    )._unsafeUnwrap();
    const tallies = detail?.tallies;
    expect(tallies).toMatchObject([
      {
        competitor: { actorKey: 'party-a' },
        value: '30',
        share: { denominator: '55', percent: '54.55' },
      },
      { competitor: { actorKey: 'party-b' }, value: '20', share: null },
    ]);
    expect(table.siruta).toEqual(['1017', '1026', '54975']);
    expect(table.valid).toEqual(['55', null, null]);
    expect(table.actorVotes).toEqual(
      tallies?.map((tally) => ({
        actorKey: tally.competitor.actorKey,
        votes: [tally.value, null, null],
        share: [tally.share?.percent ?? null, null, null],
      }))
    );
  });

  it.each([undefined, 'AB'])(
    'excludes a restricted UAT and reports only the retired turnout scope (county %s)',
    async (countyCode) => {
      const territories = [
        { siruta_code: '1017', name: 'Public UAT', county_code: 'AB', privacy_class: 'public' },
        {
          siruta_code: '9020',
          name: 'Restricted UAT',
          county_code: 'AB',
          privacy_class: 'restricted',
        },
      ];
      const turnoutScopes = ['1017', '9010', '9020'];
      const captured: CapturedQuery[] = [];
      const db = makeCapturingDb(captured, {
        respond: (query) => {
          if (query.includes('active_serving_occurrences'))
            return [{ publication_id: '7', status: 'held' }];
          if (query.includes('from elections.serving_contests'))
            return [
              {
                contest_key: 'county-contest',
                jurisdiction_key: 'county:AB',
                status: 'held',
                replaced_by: null,
              },
            ];
          if (query.includes('select distinct on (r.siruta_code)')) {
            expect(query).toContain("where r.privacy_class = 'public'");
            return territories.filter((row) => row.privacy_class === 'public');
          }
          if (query.includes('with figure_scopes')) {
            // Pin the SQL predicate before supplying its fixture result. Both territory rows veto a scope.
            expect(query).toMatch(
              /not exists \(select 1 from core\.territories r\s+where r\.siruta_code = substr\(s\.scope_key, 5\)\)/u
            );
            return turnoutScopes
              .filter((siruta) => !territories.some((row) => row.siruta_code === siruta))
              .map((siruta) => ({ scope_key: 'uat:' + siruta }));
          }
          return [];
        },
      });
      const read = await getElectionUatTable(
        { repo: makeElectionsRepo(db, true) },
        {
          occurrenceKey: OCCURRENCE,
          office: 'chamber',
          countyCode: countyCode ?? null,
        }
      );
      expect(read._unsafeUnwrap()).toMatchObject({
        siruta: ['1017'],
        unmatched: { count: 1, placeKeys: ['uat:9010'] },
      });
      const inventory = captured.find((q) => q.sql.includes('with figure_scopes'));
      expect(inventory?.sql).toMatch(
        /from elections\.result_tallies[\s\S]+union[\s\S]+from elections\.turnout_figures/u
      );
      expect(inventory?.sql).toContain('select distinct s.scope_key');
      if (countyCode !== undefined) {
        expect(inventory?.sql).toMatch(/s\.contest_key = any\(/u);
        expect(inventory?.parameters).toContainEqual(['county-contest']);
      }
    }
  );

  it.each(['office', 'countyCode'])(
    'rejects unknown %s before reading any figures',
    async (field) => {
      const captured: CapturedQuery[] = [];
      const db = makeCapturingDb(captured, {
        respond: (query) => {
          if (query.includes('active_serving_occurrences'))
            return [{ publication_id: '7', status: 'held' }];
          if (field === 'countyCode' && query.includes('from elections.serving_contests'))
            return [{ contest_key: CONTEST, jurisdiction_key: 'uat:1017', status: 'held' }];
          return [];
        },
      });
      const result = await makeElectionsRepo(db, true).uatTable({
        occurrenceKey: OCCURRENCE,
        office: field === 'office' ? 'missing' : 'mayor',
        countyCode: 'ZZ',
      });
      expect(result._unsafeUnwrapErr()).toMatchObject({ type: 'InvalidInput', field });
      expect(captured.some((q) => /elections\.(result_tallies|turnout_figures)/u.test(q.sql))).toBe(
        false
      );
    }
  );
});
