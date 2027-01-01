import { describe, expect, it } from 'vitest';

import { makeElectionsRepo } from '@/modules/elections/shell/repo/elections-repo.js';
import { makeElectionsSitemapSources } from '@/modules/elections/shell/repo/sitemap-keys.js';

import { makeCapturingDb, type CapturedQuery } from '../../fixtures/capturing-db.js';

const territories = [
  { privacy_class: 'restricted', name: 'Loc restricționat', county_name: 'Județ restricționat' },
  { privacy_class: 'public', name: 'Loc public', county_name: 'Județ public' },
];
const request = {
  occurrenceKey: 'ro:presidential:2004:2004-11-28',
  contestKey: null,
  office: 'president',
};
const fixture = (historicalName?: string) => {
  const captured: CapturedQuery[] = [];
  const db = makeCapturingDb(captured, {
    respond(sql) {
      if (sql.includes('active_serving_occurrences'))
        return [{ publication_id: '7', event_key: 'ro:presidential:2004' }];
      if (sql.includes('count(*)::text as total')) return [{ total: '1' }];
      if (sql.includes('order by s.scope_key')) return [{ scope_key: 'uat:1017' }];
      if (sql.includes('from elections.turnout_figures'))
        return [{ scope_key: 'uat:1017', contest_key: null }];
      if (historicalName !== undefined && sql.includes('as reported_place_name')) {
        return [
          {
            scope_key: 'uat:1017',
            contest_key: null,
            competitor_key: 'party',
            competitor_kind: 'party',
            display_label: 'Partid Exemplu',
            reported_labels: [],
            reported_place_name: historicalName,
            issues: ['HISTORICAL_UAT_BOUNDARIES'],
          },
        ];
      }
      if (!sql.includes('as s(place_key)')) return [];
      const rows =
        sql.match(/t\.privacy_class = 'public'/gu)?.length === 2
          ? territories.filter((row) => row.privacy_class === 'public')
          : territories;
      return [
        {
          place_key: 'uat:1017',
          place_name: rows[0]?.name,
          place_county_name: rows[0]?.county_name,
          place_county_code: 'AB',
        },
      ];
    },
  });
  return { db, repo: makeElectionsRepo(db, true), captured };
};

describe('public election territories', () => {
  it('selects public UAT and county labels when a lower-id restricted row shares their keys', async () => {
    const { repo } = fixture();
    const read = (await repo.result({ ...request, scopeKey: 'uat:1017' }))._unsafeUnwrap();
    expect(read?.place).toMatchObject({ name: 'Loc public', countyName: 'Județ public' });
  });
  it('restricts both reference search alternatives before counting and paging and keeps the historical return search', async () => {
    const { repo, captured } = fixture();
    const page = await repo.listResultScopes({
      ...request,
      scopeType: 'uat',
      placeSearch: 'loc',
      page: 1,
      pageSize: 1,
    });
    expect(page.isOk()).toBe(true);
    const searches = captured.filter((q) => q.sql.includes('from core.territories r'));
    expect(searches).toHaveLength(2);
    for (const { sql } of searches) {
      expect(sql).toMatch(
        /from core\.territories r\s+where r\.privacy_class = 'public'\s+and \(\(/u
      );
      expect(sql).toContain("'HISTORICAL_UAT_BOUNDARIES'=any(t.issues)");
      expect(sql).toContain("to_jsonb(t)->>'reported_place_name'");
    }
  });
  it.each([
    ['1017', "lower(regexp_replace(s.scope_key, '^(county|uat):', ''))"],
    ['uat:1017', 'lower(s.scope_key)'],
  ])(
    'searches the kind in a place key only for a term that begins with one: %s',
    async (placeSearch, key) => {
      const { repo, captured } = fixture();
      await repo.listResultScopes({
        ...request,
        scopeType: 'uat',
        placeSearch,
        page: 1,
        pageSize: 1,
      });
      const searches = captured.filter((q) => q.sql.includes('from core.territories r'));
      expect(searches).toHaveLength(2);
      for (const { sql, parameters } of searches) {
        expect(sql).toContain(key);
        expect(parameters).toContain(placeSearch);
      }
    }
  );
  it('retains the printed historical UAT name alongside public county metadata on both reads', async () => {
    const historicalName = 'Comuna din anul votului';
    const { repo } = fixture(historicalName);
    const expected = { placeKey: 'uat:1017', name: historicalName, countyName: 'Județ public' };
    const detail = (await repo.result({ ...request, scopeKey: 'uat:1017' }))._unsafeUnwrap();
    expect(detail?.place).toMatchObject(expected);
    const list = (
      await repo.listResultScopes({
        ...request,
        scopeType: 'uat',
        placeSearch: historicalName,
        page: 1,
        pageSize: 1,
      })
    )._unsafeUnwrap();
    expect(list?.items[0]?.place).toMatchObject(expected);
  });
  it('requires a public reference before listing a place in the sitemap', async () => {
    const { db, captured } = fixture();
    await makeElectionsSitemapSources(db)[1]?.listKeys(new AbortController().signal);
    expect(captured[0]?.sql).toContain("t.privacy_class = 'public'");
  });
});
