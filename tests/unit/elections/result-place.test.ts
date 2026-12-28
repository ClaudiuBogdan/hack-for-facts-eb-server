/** One result names its place: the contest's own place comes with the contest, any other is looked up. */
import { describe, expect, it } from 'vitest';

import { makeElectionsRepo } from '@/modules/elections/shell/repo/elections-repo.js';

import { makeCapturingDb, type CapturedQuery } from '../../fixtures/capturing-db.js';

const OCCURRENCE = 'ro:presidential:2004:2004-11-28';
const HISTORICAL = 'Comuna din anul votului';

/** An active contest at `jurisdiction`; every place is named after its key, national has no name. */
const read = async (jurisdiction: string, scopeKey: string, options = { contest: true }) => {
  const captured: CapturedQuery[] = [];
  const place = (key: string) => ({
    place_name: key === 'national' ? null : `Loc ${key}`,
    place_county_code: key === 'national' ? null : 'AB',
    place_county_name: key === 'national' ? null : 'ALBA',
  });
  const db = makeCapturingDb(captured, {
    respond: (text, parameters) => {
      if (text.includes('active_serving_occurrences'))
        return [{ publication_id: '7', event_key: 'ro:presidential:2004', status: 'held' }];
      if (text.includes('active_serving_contests'))
        return [{ contest_key: 'c', jurisdiction_key: jurisdiction, ...place(jurisdiction) }];
      if (text.includes('as reported_place_name'))
        return [
          {
            scope_key: scopeKey,
            contest_key: options.contest ? 'c' : null,
            competitor_kind: 'party',
            display_label: 'Partid Exemplu',
            reported_labels: [],
            reported_place_name: scopeKey === 'uat:1' ? HISTORICAL : null,
          },
        ];
      if (!text.includes('as s(place_key)')) return [];
      expect(parameters).toEqual([[scopeKey]]);
      return [{ place_key: scopeKey, ...place(scopeKey) }];
    },
  });
  const result = await makeElectionsRepo(db, true).result({
    occurrenceKey: OCCURRENCE,
    office: 'president',
    contestKey: options.contest ? 'c' : null,
    scopeKey,
  });
  const lookups = captured.filter((query) => query.sql.includes('as s(place_key)')).length;
  return { record: result._unsafeUnwrap(), lookups };
};

describe('the place of one result', () => {
  it('comes with the contest at its own jurisdiction', async () => {
    const { record, lookups } = await read('county:AB', 'county:AB');
    expect(record?.place).toEqual({
      placeKey: 'county:AB',
      name: 'Loc county:AB',
      countyCode: 'AB',
      countyName: 'ALBA',
    });
    expect(lookups).toBe(0);
  });

  it('may have no name, as the national contest has none', async () => {
    const { record, lookups } = await read('national', 'national');
    expect(record?.place).toMatchObject({ placeKey: 'national', name: null, countyCode: null });
    expect(lookups).toBe(0);
  });

  it('is looked up below the jurisdiction', async () => {
    const { record, lookups } = await read('county:AB', 'uat:2');
    expect(record?.place).toMatchObject({ placeKey: 'uat:2', name: 'Loc uat:2' });
    expect(record?.contest?.jurisdiction).toMatchObject({ placeKey: 'county:AB' });
    expect(lookups).toBe(1);
  });

  it('is looked up without a contest', async () => {
    const { record, lookups } = await read('county:AB', 'county:AB', { contest: false });
    expect(record).toMatchObject({ contest: null, place: { name: 'Loc county:AB' } });
    expect(lookups).toBe(1);
  });

  it('takes a printed historical name without renaming the jurisdiction', async () => {
    const { record, lookups } = await read('uat:1', 'uat:1');
    expect(record?.place.name).toBe(HISTORICAL);
    expect(record?.contest?.jurisdiction.name).toBe('Loc uat:1');
    expect(lookups).toBe(0);
  });
});
