import { Kysely, PostgresDialect } from 'kysely';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it as vitestIt } from 'vitest';

import { makeNgoFinderRepo } from '@/modules/ngos/shell/repo/finder-repo.js';

import { startDisposablePostgres, teardownDisposablePostgres } from './disposable-postgres.js';
import {
  COMPLETE_ROW,
  createFinderTables,
  setFinderRows,
  SIGNALS,
} from '../fixtures/ngo-finder-tables.js';

import type { NgoFinderRequest } from '@/modules/ngos/core/finder.js';
import type { ProdDatabase } from '@/modules/shared/index.js';
import type { StartedPostgreSqlContainer } from '@testcontainers/postgresql';

let container: StartedPostgreSqlContainer | undefined;
let pool: pg.Pool;
let db: Kysely<ProdDatabase> | undefined;

const it = (name: string, test: () => Promise<void>): void => {
  vitestIt(name, async ({ skip }) => {
    if (db === undefined) {
      if (process.env['TEST_E2E_REQUIRED'] === '1') throw new Error('container runtime required');
      skip();
    }
    await test();
  });
};

beforeAll(async () => {
  container = await startDisposablePostgres('ngo_finder');
  if (container === undefined) return;
  pool = new pg.Pool({ connectionString: container.getConnectionUri(), max: 2 });
  await createFinderTables(pool);
  db = new Kysely<ProdDatabase>({ dialect: new PostgresDialect({ pool }) });
}, 120_000);
afterAll(async () => teardownDisposablePostgres(container, async () => db?.destroy()));

const rows = (list: Parameters<typeof setFinderRows>[1]) => setFinderRows(pool, list);
const finder = () => {
  if (db === undefined) throw new Error('no database');
  return makeNgoFinderRepo(db);
};
const EVERYTHING = { filter: {}, includeNeighbours: false, hideOutOfFocus: false };
const ask = (request: Partial<NgoFinderRequest> = {}) =>
  finder().page({
    ...EVERYTHING,
    first: 20,
    ...request,
  });
const page = async (request: Partial<NgoFinderRequest> = {}) => {
  const { edges, hasNext, ...rest } = (await ask(request))._unsafeUnwrap();
  const items = edges.map((edge) => edge.node);
  return { ...rest, items, next: hasNext ? edges.at(-1)?.cursor : undefined };
};
/** The places in the order of the rows a filter finds. */
const found = async (
  filter: NgoFinderRequest['filter'],
  includeNeighbours = false
): Promise<number[]> => {
  const { items, totalCount } = await page({ filter, includeNeighbours });
  expect(totalCount).toBe(items.length);
  return items.map((item) => item.sortNumber);
};

describe('the list of the NGO finder', () => {
  it('serves a row with every field, amounts as text', async () => {
    await rows([{}]);
    expect((await page()).items).toEqual([
      {
        id: 'org-1',
        sortNumber: 1,
        registryNumber: '1/A/2001',
        registrationDate: '2001-02-03',
        name: 'ASOCIAȚIA EXEMPLU',
        nameWithheld: false,
        category: 'association',
        status: 'Inregistrat',
        publicUtility: false,
        countyCode: 'CJ',
        county: 'CLUJ',
        locality: 'Cluj-Napoca',
        cui: '1000001',
        entryCount: 1,
        conflicts: [],
        statementState: 'filed',
        income: [
          {
            fiscalYear: 2025,
            amount: '90071992547409931',
            suspected: false,
            sourceUrl: null,
            sourceRowNumber: 12,
          },
        ],
        incomeTrend: null,
        activity: 'active',
        activityReason: null,
        signals: SIGNALS,
        relation: null,
        outOfFocus: null,
      },
    ]);
  });

  it("says how each row stands to the user's own list, and filters and counts by it", async () => {
    await rows([
      { organization_cui: '2000002' },
      {},
      { organization_cui: null },
      { organization_cui: '4000004', county_code: 'BH' },
      { organization_cui: null, county_code: 'BH' },
    ]);
    const ownList = [['1000001'], [], ['2000002', '9000009']];
    const listed = await page({ ownList });
    expect(listed.items.map((item) => item.relation)).toEqual([
      'group_3',
      'group_1',
      'none',
      'none',
      'none',
    ]);
    expect(listed.counts.relation).toEqual([
      { value: 'none', count: 3 },
      { value: 'group_1', count: 1 },
      { value: 'group_3', count: 1 },
    ]);
    const without = { relation: { in: ['none', 'group_3'] }, countyCode: { eq: 'CJ' } };
    const some = await page({ ownList, filter: without });
    expect(some.items.map((item) => item.sortNumber)).toEqual([1, 3]);
    expect(some).toMatchObject({ totalCount: 2, withoutCodeCount: 1 });
    expect(some.counts.relation).toEqual([
      { value: 'group_3', count: 1 },
      { value: 'none', count: 1 },
    ]);
    const unmatched = await page({ ownList: [['9000009']] });
    expect(unmatched.items.every((item) => item.relation === 'none')).toBe(true);
    expect(unmatched.counts.relation).toEqual([{ value: 'none', count: 5 }]);
    const plain = await page();
    expect(plain.items.every((item) => item.relation === null)).toBe(true);
    expect([plain.counts.relation, plain.withoutCodeCount]).toEqual([null, 2]);
    const file = (await finder().all({ ...EVERYTHING, filter: without, ownList }, 9))
      ._unsafeUnwrap()
      .rows.map((row) => row.relation);
    expect(file).toEqual(['group_3', 'none']);
  });

  it('finds no code of a withheld name', async () => {
    await rows([{}, { organization_cui: '3000003', name_withheld: true }]);
    expect((await finder().approvedCodes())._unsafeUnwrap()).toEqual(new Set(['1000001']));
  });

  it('pages on with another list, because the cursor holds nothing of it', async () => {
    await rows([{}, { organization_cui: '2000002' }]);
    const after = (await page({ first: 1, ownList: [['1000001']] })).next ?? '';
    expect(after).toBe((await page({ first: 1 })).next);
    const next = await page({ first: 1, after, ownList: [['2000002']] });
    expect(next.items.map((item) => [item.sortNumber, item.relation])).toEqual([[2, 'group_1']]);
  });

  it('gives a statement only the codes that stand in the finder, as values', async () => {
    await rows([{}, { organization_cui: '3000003', privacy_class: 'restricted' }]);
    const statements: { sql: string; parameters: readonly unknown[] }[] = [];
    const watched = makeNgoFinderRepo(
      new Kysely<ProdDatabase>({
        dialect: new PostgresDialect({ pool }),
        log: ({ query: { sql, parameters } }) => {
          statements.push({ sql, parameters });
        },
      })
    );
    const ownList = [['1000001', '3000003', '9000009']];
    const question = { ...EVERYTHING, ownList };
    expect((await watched.page({ ...question, first: 5 }))._unsafeUnwrap().totalCount).toBe(1);
    expect((await watched.all(question, 5))._unsafeUnwrap().totalCount).toBe(1);
    expect((await watched.approvedCodes())._unsafeUnwrap()).toEqual(new Set(['1000001']));
    const bound = JSON.stringify(statements.map(({ parameters }) => parameters));
    expect(bound).toContain('1000001');
    expect(bound).not.toMatch(/3000003|9000009/u);
    expect(statements.map(({ sql }) => sql).join()).not.toMatch(/1000001|3000003|9000009/u);
  });

  it('shows marked rows with their group, hides them when asked, and always counts them', async () => {
    await rows([
      {},
      { out_of_focus: 'mutual_aid', entity_kind: 'foundation' },
      { out_of_focus: 'religious', county_code: null },
      { out_of_focus: 'religious', county_code: 'BH' },
      { county_code: null },
    ]);
    const filter = { countyCode: { eq: 'CJ' } };
    const without = await page({ filter, hideOutOfFocus: true });
    expect(without.items.map(({ sortNumber }) => sortNumber)).toEqual([1]);
    expect(without).toMatchObject({ totalCount: 1, unclearCountyCount: 1, outOfFocusCount: 1 });
    expect(without.counts.category).toEqual([{ value: 'association', count: 1 }]);
    const all = await page({ filter });
    expect(all.items.map((item) => [item.sortNumber, item.outOfFocus])).toEqual([
      [1, null],
      [2, 'mutual_aid'],
    ]);
    expect(all).toMatchObject({ totalCount: 2, unclearCountyCount: 2, outOfFocusCount: 1 });
    expect(all.counts.category).toHaveLength(2);
    expect((await page()).outOfFocusCount).toBe(3);
    expect((await page({ hideOutOfFocus: true })).items).toHaveLength(2);
  });

  it("hides marked rows together with the filter on the user's own list", async () => {
    await rows([
      {},
      { out_of_focus: 'religious' },
      { organization_cui: null, out_of_focus: 'mutual_aid' },
      { organization_cui: null },
      { organization_cui: '2000002', out_of_focus: 'religious' },
    ]);
    const question = {
      ...EVERYTHING,
      filter: { relation: { in: ['group_1', 'none'] } },
      hideOutOfFocus: true,
      ownList: [['1000001'], ['2000002']],
    };
    const hidden = await page(question);
    expect(hidden.items.map((item) => [item.sortNumber, item.relation])).toEqual([
      [1, 'group_1'],
      [4, 'none'],
    ]);
    expect(hidden).toMatchObject({ totalCount: 2, withoutCodeCount: 1, outOfFocusCount: 2 });
    expect(hidden.counts.relation).toEqual([
      { value: 'group_1', count: 1 },
      { value: 'none', count: 1 },
    ]);
    expect((await finder().all(question, 9))._unsafeUnwrap().rows).toEqual(hidden.items);
    const shown = await page({ ...question, hideOutOfFocus: false });
    expect(shown).toMatchObject({ totalCount: 4, withoutCodeCount: 2, outOfFocusCount: 2 });
  });

  it('does not use a mark that is not public', async () => {
    await rows([{ out_of_focus: 'religious' }]);
    await pool.query(`update ngo.registry_out_of_focus set privacy_class = 'restricted'`);
    const { items, outOfFocusCount } = await page({ hideOutOfFocus: true });
    expect([items.map((item) => item.outOfFocus), outOfFocusCount]).toEqual([[null], 0]);
  });

  it('is unavailable while the marks cannot be read', async () => {
    await rows([{}]);
    const { host, port, database } = new pg.Client(container?.getConnectionUri());
    await pool.query(`create role finder_reader login password 'reader';
      grant usage on schema ngo, core to finder_reader;
      grant select on ngo.registry_activity, ngo.rnong_public_snapshots, core.county_neighbours
        to finder_reader`);
    const reader = new Kysely<ProdDatabase>({
      dialect: new PostgresDialect({
        pool: new pg.Pool({ host, port, database, user: 'finder_reader', password: 'reader' }),
      }),
    });
    const question = {
      filter: { countyCode: { eq: 'CJ' } },
      includeNeighbours: true,
      hideOutOfFocus: false,
      first: 1,
    };
    const answer = () => makeNgoFinderRepo(reader).page(question);
    try {
      expect((await answer())._unsafeUnwrapErr().type).toBe('ServiceUnavailable');
      await pool.query('grant select on ngo.registry_out_of_focus to finder_reader');
      expect((await answer())._unsafeUnwrap().totalCount).toBe(1);
      // As the data repository creates it, before its first refresh.
      await pool.query(`alter table ngo.registry_out_of_focus rename to marks;
        create materialized view ngo.registry_out_of_focus as select * from ngo.marks with no data;
        grant select on ngo.registry_out_of_focus to finder_reader`);
      expect((await answer())._unsafeUnwrapErr().type).toBe('ServiceUnavailable');
      await pool.query('drop materialized view ngo.registry_out_of_focus');
      expect((await answer())._unsafeUnwrapErr().type).toBe('ServiceUnavailable');
    } finally {
      await pool.query(`drop materialized view if exists ngo.registry_out_of_focus;
        alter table if exists ngo.marks rename to registry_out_of_focus`);
      await reader.destroy();
    }
  });

  it('filters by county, with its neighbours when asked, and counts unclear counties', async () => {
    await rows([
      { county_code: 'CJ' },
      { county_code: 'BH' },
      { county_code: 'SJ', entity_kind: 'foundation' },
      { county_code: 'B' },
      { county_code: null, county: 'NEDETERMINAT' },
      { county_code: null, entity_kind: 'foundation' },
    ]);
    const county = { countyCode: { eq: 'CJ' } };
    expect(await found(county)).toEqual([1]);
    expect(await found(county, true)).toEqual([1, 2, 3]);
    expect((await page({ filter: county })).unclearCountyCount).toBe(2);
    expect(
      (await page({ filter: { ...county, category: { eq: 'foundation' } } })).unclearCountyCount
    ).toBe(1);
    expect((await page()).unclearCountyCount).toBeNull();
  });

  it('filters by each of the other fields', async () => {
    await rows([
      { normalized_name: 'fundatia_unu', band_income: '0', income_trend: 'rising' },
      { registry_number: '2/B/2002', band_income: '-5', source_reports_public_utility: true },
      {
        organization_cui: '2000002',
        band_income: null,
        normalized_locality: 'huedin',
        activity: 'unclear',
      },
      { source_registry_status: 'Radiat', activity: 'inactive', band_income: '100.50' },
    ]);
    expect(await found({ name: { contains: 'fundatia' } })).toEqual([1]);
    expect(await found({ registryNumber: { eq: '2/B/2002' } })).toEqual([2]);
    expect(await found({ cui: { eq: '2000002' } })).toEqual([3]);
    expect(await found({ locality: { contains: 'hued' } })).toEqual([3]);
    expect(await found({ publicUtility: { eq: true } })).toEqual([2]);
    expect(await found({ status: { in: ['Radiat', 'Dizolvata'] } })).toEqual([4]);
    expect(await found({ incomeTrend: { eq: 'rising' } })).toEqual([1]);
    expect(await found({ activity: { in: ['inactive', 'unclear'] } })).toEqual([3, 4]);
    expect(await found({ activity: { eq: 'inactive' } })).toEqual([4]);
    expect(await found({ income: { gte: '0', lte: '0' } })).toEqual([1]);
    expect(await found({ income: { lte: '100.5' } })).toEqual([1, 2, 4]);
  });

  it('pages in the register order, with the same total on every page', async () => {
    await rows([{ sort_number: 30 }, { sort_number: 10 }, { sort_number: 20 }]);
    const request = { filter: { category: { eq: 'association' } }, first: 2 };
    const first = await page(request);
    expect(first.items.map((item) => item.sortNumber)).toEqual([10, 20]);
    expect(first.next).toBeDefined();
    const second = await page({ ...request, after: first.next ?? '' });
    expect(second.items.map((item) => item.sortNumber)).toEqual([30]);
    expect([second.next, first.totalCount, second.totalCount]).toEqual([undefined, 3, 3]);
  });

  it("refuses another list's cursor", async () => {
    await rows([{}, { county_code: 'BH' }, { county_code: 'BH' }]);
    const filter = { countyCode: { eq: 'CJ' } };
    const near = { filter, includeNeighbours: true, first: 1 };
    const after = (await page(near)).next ?? '';
    expect((await page({ ...near, after })).items).toHaveLength(1);
    const other = { ...near, filter: { countyCode: { eq: 'BH' } } };
    for (const request of [
      other,
      { ...near, includeNeighbours: false },
      { ...near, hideOutOfFocus: true },
      { first: 1 },
    ])
      expect((await ask({ ...request, after }))._unsafeUnwrapErr().type).toBe('InvalidInput');
    // The same filter over the next edition of the register.
    await rows([{ source_snapshot_id: 'edition-3' }]);
    expect((await ask({ ...near, after }))._unsafeUnwrapErr().type).toBe('InvalidInput');
  });

  it('counts the matching rows by county, category, status and activity', async () => {
    await rows([
      {},
      { county_code: 'BH', entity_kind: 'foundation' },
      { county_code: null, source_registry_status: null, activity: 'unclear' },
      { entity_kind: 'union' },
    ]);
    const { counts, totalCount } = await page({
      first: 1,
      filter: { category: { eq: 'association' } },
    });
    expect(totalCount).toBe(2);
    expect(counts).toEqual({
      county: [
        { value: 'CJ', count: 1 },
        { value: null, count: 1 },
      ],
      category: [{ value: 'association', count: 2 }],
      status: [
        { value: 'Inregistrat', count: 1 },
        { value: null, count: 1 },
      ],
      activity: [
        { value: 'active', count: 1 },
        { value: 'unclear', count: 1 },
      ],
      relation: null,
    });
  });

  it("names the rows' own edition and loaded years, also when nothing matches", async () => {
    await rows([{}]);
    const { items, totalCount, snapshot, loadedYears } = await page({
      filter: { cui: { eq: '99' } },
    });
    expect([items, totalCount, loadedYears]).toEqual([[], 0, [2025, 2024, 2023]]);
    expect([snapshot.id, snapshot.isCurrent]).toEqual(['edition-2', false]);
  });

  it('never reads a row that is not public', async () => {
    await rows([{}, { privacy_class: 'restricted', organization_cui: '3000003' }]);
    expect(await found({})).toEqual([1]);
    expect(await found({ cui: { eq: '3000003' } })).toEqual([]);
  });

  it('serves a withheld name only without a fiscal code and statements', async () => {
    const withheld = { name_withheld: true, organization_name: 'neutral text' };
    const cleared = {
      organization_cui: null,
      statement_state: 'no_approved_cui',
      income: [],
      band_income: null,
      normalized_name: null,
    };
    await rows([{ ...withheld, ...cleared }]);
    expect((await page()).items).toMatchObject([{ name: 'neutral text', cui: null, income: [] }]);
    // Also when the row is not on the page itself.
    const { income } = COMPLETE_ROW;
    for (const kept of [
      { organization_cui: '1000001' },
      { income },
      { band_income: '500' },
      { income_trend: 'rising' },
      { normalized_name: 'asociatia_exemplu' },
    ]) {
      await rows([{}, { ...withheld, ...cleared, ...kept }]);
      expect((await ask({ first: 1 }))._unsafeUnwrapErr().type).toBe('Database');
    }
  });

  it('reads the same rows for the file as for the list, or none above the limit', async () => {
    await rows([
      { sort_number: 3 },
      { sort_number: 1 },
      { sort_number: 4, county_code: 'B' },
      { sort_number: 2, out_of_focus: 'religious' },
    ]);
    const question = {
      filter: { countyCode: { eq: 'CJ' } },
      includeNeighbours: true,
      hideOutOfFocus: true,
    };
    const file = async (limit: number) => (await finder().all(question, limit))._unsafeUnwrap();
    const { items, totalCount, outOfFocusCount, snapshot, loadedYears } = await page(question);
    expect(items.map((item) => item.sortNumber)).toEqual([1, 3]);
    expect(await file(2)).toEqual({
      rows: items,
      totalCount,
      outOfFocusCount: 1,
      snapshot,
      loadedYears,
    });
    expect(outOfFocusCount).toBe(1);
    expect(await file(1)).toMatchObject({ rows: [], totalCount: 2 });
    await rows([]);
    expect((await finder().all(question, 2))._unsafeUnwrapErr().type).toBe('ServiceUnavailable');
  });

  it('is unavailable without rows, and fails on a word it does not know', async () => {
    await rows([]);
    expect((await ask())._unsafeUnwrapErr().type).toBe('ServiceUnavailable');
    for (const bad of [
      { activity: 'sleeping' },
      { signals: SIGNALS.slice(1) },
      { out_of_focus: 'new_group' },
      { signals: SIGNALS.map((signal) => ({ ...signal, value: 'new_word' })) },
      {
        income: [
          { fiscalYear: 2025, amount: 12, suspected: false, sourceUrl: null, sourceRowNumber: 1 },
        ],
      },
    ]) {
      await rows([bad]);
      expect((await ask())._unsafeUnwrapErr().type).toBe('Database');
    }
    await rows([{}, { activity: 'sleeping' }]);
    expect((await ask({ first: 1 }))._unsafeUnwrapErr().type).toBe('Database');
  });
});
