/**
 * The CUI→territory lookup on a list: the rows of one page ask at the same
 * moment and share one statement; each keeps its own answer, and nothing is
 * kept for the next page.
 */
import { describe, expect, it } from 'vitest';

import { makeIdentityRepo } from '@/modules/shared/shell/repo/identity-repo.js';

import { makeCapturingDb, type CapturedQuery } from '../../fixtures/capturing-db.js';

const WITHHELD_13 = '9999999999999';
// Not tax codes: any short text is a key here.
const NO_TERRITORY = 'none';

const row = (cui: unknown) => ({
  cui,
  id: `t-${String(cui)}`,
  level: 'uat',
  kind: 'commune',
  territory_key: `key-${String(cui)}`,
  parent_id: null,
  nuts_code: null,
  territorial_siruta_code: null,
  siruta_code: null,
  county_siruta_code: null,
  uat_code: null,
  name: `PLACE ${String(cui)}`,
  county_code: 'XX',
  county_name: 'EXAMPLE',
  region: null,
  population: null,
});

const page = (
  respond: (parameters: readonly unknown[]) => readonly unknown[] = (parameters) =>
    parameters.filter((cui) => cui !== NO_TERRITORY).map(row)
) => {
  const captured: CapturedQuery[] = [];
  const db = makeCapturingDb(captured, { respond: (_sql, parameters) => respond(parameters) });
  const repo = makeIdentityRepo(db);
  return {
    captured,
    names: async (cuis: readonly string[]) =>
      (await Promise.all(cuis.map((cui) => repo.territoryForCui(cui)))).map(
        (result) => result._unsafeUnwrap()?.name ?? null
      ),
    ask: (cui: string) => repo.territoryForCui(cui),
  };
};

describe('territoryForCui on a list', () => {
  it('reads a page in one statement, each row its own place, a withheld one none', async () => {
    const { captured, names } = page();
    const shown = Array.from({ length: 20 }, (_, i) => `p${String(i)}`);
    const asked = [...shown.slice(0, 5), WITHHELD_13, NO_TERRITORY, ...shown.slice(5), 'p0'];

    expect(await names(asked)).toEqual(
      asked.map((cui) => (cui === WITHHELD_13 || cui === NO_TERRITORY ? null : `PLACE ${cui}`))
    );
    expect(captured).toHaveLength(1);
    // The withheld code never reaches the statement; a code asked twice is read once.
    expect([...(captured[0]?.parameters ?? [])].sort()).toEqual([NO_TERRITORY, ...shown].sort());
  });

  it('keeps nothing: a later page reads again', async () => {
    const { captured, names } = page();
    await names(['p0']);
    await names(['p0']);
    expect(captured).toHaveLength(2);
  });

  it('bounds each statement and drops no code', async () => {
    const { captured, names } = page();
    const many = Array.from({ length: 600 }, (_, i) => `p${String(i)}`);
    expect(await names(many)).toEqual(many.map((cui) => `PLACE ${cui}`));
    expect(captured.map((query) => query.parameters.length)).toEqual([250, 250, 100]);
  });

  it('answers an error, never "no place", when the statement fails', async () => {
    const { ask } = page(() => {
      throw new Error('connection lost');
    });
    const results = await Promise.all([ask('p0'), ask('p1')]);
    for (const result of results)
      expect(result._unsafeUnwrapErr()).toMatchObject({ message: 'territoryForCui failed' });
  });
});
