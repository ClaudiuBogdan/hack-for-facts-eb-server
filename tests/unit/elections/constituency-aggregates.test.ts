import { describe, expect, it } from 'vitest';

import { getElectionResult, listElectionResultScopes } from '@/modules/elections/core/usecases.js';
import { makeElectionsRepo } from '@/modules/elections/shell/repo/elections-repo.js';

import { makeCapturingDb } from '../../fixtures/capturing-db.js';

const COUNTIES =
  'AB AG AR B BC BH BN BR BT BV BZ CJ CL CS CT CV DB DJ GJ GL GR HD HR IF IL IS MH MM MS NT OT PH SB SJ SM SV TL TM TR VL VN VS'.split(
    ' '
  );
const quality = {
  construction: 'published',
  source_level: 'published_total',
  finality: 'final',
  geographic_completeness: 'complete',
  includes_diaspora: null,
  status: 'VERIFIED',
  issues: [],
};
const fixture = (
  occurrenceKey: string,
  office: string,
  counties: readonly string[],
  abroad: boolean,
  aggregate = false
) => {
  const keys = [...counties.map((county) => 'county:' + county), ...(abroad ? ['diaspora'] : [])];
  const contestFor = (key: string) => occurrenceKey + ':' + office + ':' + key;
  // Include a county breakdown from the national minority contest. It is never a constituency.
  const sources = keys.flatMap((scopeKey) => [
    { scope_key: scopeKey, contest_key: contestFor(scopeKey), jurisdiction: scopeKey, value: '10' },
    {
      scope_key: scopeKey,
      contest_key: contestFor('national:minority'),
      jurisdiction: 'national',
      value: '11',
    },
    ...(aggregate && scopeKey === 'county:AB'
      ? [{ scope_key: scopeKey, contest_key: null, jurisdiction: null, value: '0' }]
      : []),
  ]);
  // A minority breakdown alone must not create an office total or its catalogue entry.
  if (!keys.includes('county:AG')) {
    sources.push({
      scope_key: 'county:AG',
      contest_key: contestFor('national:minority'),
      jurisdiction: 'national',
      value: '11',
    });
  }
  const eventKey = occurrenceKey.split(':').slice(0, 3).join(':');
  const event = { event_key: eventKey, publication_id: '7' };
  const db = makeCapturingDb([], {
    respond(query, params) {
      if (query.includes('from elections.serving_active a')) return [event];
      if (query.includes('group by o.occurrence_key having count(*) > 1')) return [];
      if (query.includes('from elections.serving_occurrences o'))
        return [{ ...event, occurrence_key: occurrenceKey }];
      const projected = query.includes('group by c.jurisdiction_key having count(*) = 1');
      if (projected && query.includes('scope_type = $')) {
        // The two existence checks must pin both keys, including on the count and catalogue reads.
        expect(
          query.match(/f\.contest_key = j\.contest_key and f\.scope_key = j\.jurisdiction_key/gu)
        ).toHaveLength(2);
      } else if (projected) {
        expect(query).toMatch(/\("?[tf]"?\."?scope_key"?, "?[tf]"?\."?contest_key"?\) in/u);
      }
      const constituency = projected && (office === 'chamber' || office === 'senate');
      if (query.includes('as first_county_total')) {
        expect(query).toContain('order by s.scope_key collate "C" limit 1');
        expect(query).toContain('k.office = any(');
        expect(params).toContainEqual(['chamber', 'senate']);
        const eligible = sources.filter(
          (s) =>
            s.scope_key.startsWith('county:') &&
            (s.contest_key === null || (constituency && s.jurisdiction === s.scope_key))
        );
        return [
          {
            ...event,
            occurrence_key: occurrenceKey,
            office,
            contests: String(keys.length),
            first_county_total: eligible.map((s) => s.scope_key).sort()[0] ?? null,
          },
        ];
      }
      if (query.includes('active_serving_occurrences')) return [event];
      if (query.includes('active_serving_contests c')) {
        const row = sources.find((s) => params.includes(s.contest_key) && s.contest_key !== null);
        return row === undefined
          ? []
          : [
              {
                ...row,
                occurrence_key: occurrenceKey,
                office,
                status: 'held',
                jurisdiction_key: row.jurisdiction,
                place_name: null,
                place_county_name: null,
                place_county_code: null,
              },
            ];
      }
      if (query.includes('as s(place_key)'))
        return [...new Set(sources.map((s) => s.scope_key))].map((placeKey) => ({
          place_key: placeKey,
          place_name: null,
          place_county_name: null,
          place_county_code: null,
        }));
      if (
        !query.includes('elections.result_tallies') &&
        !query.includes('elections.turnout_figures')
      )
        return [];
      const selected = sources.filter((s) =>
        s.contest_key === null
          ? query.includes('contest_key" is null')
          : params.includes(s.contest_key) || (constituency && s.jurisdiction === s.scope_key)
      );
      if (query.includes('scope_type = $') && !query.includes('value::text')) {
        const items = [...new Set(selected.map((s) => s.scope_key))]
          .filter((k) => params.includes(k.split(':')[0]))
          .map((scopeKey) => ({ scope_key: scopeKey }));
        return query.includes('count(*)::text as total')
          ? [{ total: String(items.length) }]
          : items;
      }
      const scoped = selected.filter((s) =>
        params.some((p) => Array.isArray(p) && p.includes(s.scope_key))
      );
      if (query.includes('elections.result_tallies'))
        return scoped.map((s) => ({
          ...quality,
          ...s,
          competitor_key: 'party',
          competitor_kind: 'party',
          actor_key: 'party',
          display_label: 'Partid Exemplu',
          reported_labels: [],
          reported_label: 'Partid Exemplu',
          measure: 'votes',
          allocation_phase: 'none',
          counted_population: 'all',
        }));
      return scoped
        .filter((s) => s.contest_key !== null)
        .flatMap((s) =>
          ['registered', 'voted', 'valid'].map((measure) => ({ ...s, ...quality, measure }))
        );
    },
  });
  const deps = { repo: makeElectionsRepo(db, true) };
  return {
    catalogue: async () =>
      (await deps.repo.eventByKey(eventKey))._unsafeUnwrap()?.occurrences[0]?.offices[0],
    contestFor,
    detail: async (scopeKey: string, contestKey: string | null = null) =>
      (
        await getElectionResult(deps, {
          occurrenceKey,
          office,
          scopeKey,
          contestKey,
        })
      )._unsafeUnwrap(),
    list: async (scopeType: 'county' | 'diaspora') =>
      (
        await listElectionResultScopes(deps, {
          occurrenceKey,
          office,
          scopeType,
          contestKey: null,
          page: 1,
          pageSize: 100,
        })
      )._unsafeUnwrap(),
  };
};

describe('county and diaspora office aggregates', () => {
  it.each([
    ['2024-12-01', 'chamber', COUNTIES],
    ['2024-12-01', 'senate', COUNTIES],
    ['2004-11-28', 'chamber', ['AB']],
  ] as const)(
    'discovers the first county in the %s %s catalogue',
    async (date, office, counties) => {
      const read = fixture(
        'ro:parliamentary:' + date.slice(0, 4) + ':' + date,
        office,
        counties,
        false
      );
      const first = (await read.list('county')).items[0]?.place.placeKey;
      expect(first).toBe('county:AB');
      expect(await read.catalogue()).toMatchObject({ firstCountyTotal: first });
    }
  );

  it.each(['chamber', 'senate'])(
    'projects only own-jurisdiction %s figures in 2024 and 2012',
    async (office) => {
      for (const date of ['2024-12-01', '2012-12-09']) {
        const read = fixture(
          'ro:parliamentary:' + date.slice(0, 4) + ':' + date,
          office,
          COUNTIES,
          true
        );
        const counties = await read.list('county');
        expect(counties.total).toBe(42);
        expect(counties.items.map((row) => row.place.countyCode)).toEqual(COUNTIES);
        const diaspora = await read.list('diaspora');
        expect(diaspora.total).toBe(1);
        for (const item of [...counties.items, ...diaspora.items]) {
          const key = item.place.placeKey;
          const detail = await read.detail(key, read.contestFor(key));
          expect(item).toMatchObject({
            place: detail?.place,
            tallies: detail?.tallies,
            turnout: detail?.turnout,
            participation: detail?.participation,
            race: null,
          });
          expect(item.tallies.map((t) => t.value)).toEqual(['10']);
          expect(await read.detail(key)).toMatchObject({ ...item, contest: null });
        }
      }
    }
  );
  it('excludes a minority-only county from discovery, the list and the office detail', async () => {
    const read = fixture('ro:parliamentary:2020:2020-12-06', 'chamber', ['CJ'], false);
    expect(await read.detail('county:AG', read.contestFor('national:minority'))).toMatchObject({
      tallies: [{ value: '11' }],
    });
    expect(await read.detail('county:AG')).toBeNull();
    expect(await read.list('county')).toMatchObject({
      total: 1,
      items: [{ place: { placeKey: 'county:CJ' }, tallies: [{ value: '10' }] }],
    });
    expect(await read.catalogue()).toMatchObject({ firstCountyTotal: 'county:CJ' });
  });

  it('lists only Alba in a sparse edition and returns empty for absent figures', async () => {
    const read = fixture('ro:parliamentary:2004:2004-11-28', 'chamber', ['AB'], false);
    expect(await read.list('county')).toMatchObject({
      total: 1,
      items: [{ place: { placeKey: 'county:AB' } }],
    });
    expect(await read.list('diaspora')).toMatchObject({ total: 0, items: [] });
    expect(await read.detail('county:CJ')).toBeNull();
  });
  it.each([
    ['ro:parliamentary:2024:2024-12-01', 'chamber'],
    ['ro:local:2024:2024-06-09', 'mayor'],
  ])(
    'keeps the entire printed office aggregate for %s %s, including its missing turnout',
    async (occurrence, office) => {
      const read = fixture(occurrence, office, ['AB', 'CJ'], false, true);
      expect(await read.detail('county:AB', read.contestFor('county:AB'))).toMatchObject({
        tallies: [{ value: '10' }],
        turnout: [{ value: '10' }, { value: '10' }, { value: '10' }],
      });
      const page = await read.list('county');
      expect(page.total).toBe(office === 'chamber' ? 2 : 1);
      const item = page.items[0];
      expect(item).toMatchObject({ tallies: [{ value: '0' }], turnout: [], participation: null });
      expect(await read.detail('county:AB')).toMatchObject({ ...item, contest: null });
    }
  );
});
