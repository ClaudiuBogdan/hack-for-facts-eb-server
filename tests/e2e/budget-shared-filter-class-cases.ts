/** Every read over the shared budget filter asks a named organisation's class; real DDL, invented codes. */
import { sql, type Kysely } from 'kysely';
import { expect } from 'vitest';

import { cleanFilter } from '@/modules/budget/core/legacy-analytics/clean.js';
import { legacyDecimal } from '@/modules/budget/core/legacy-analytics/decimal.js';
import {
  resolveGroupedPopulationScope,
  resolvePopulationScope,
} from '@/modules/budget/core/legacy-analytics/population.js';
import { makeCommitmentsMapRepo } from '@/modules/budget/shell/repo/commitments-map-repo.js';
import { makeGroupedAnalyticsRepo } from '@/modules/budget/shell/repo/grouped-analytics-repo.js';
import { readGroupedPopulationAnchors } from '@/modules/budget/shell/repo/grouped-population-anchors.js';
import { makeLegacyAnalyticsRepo } from '@/modules/budget/shell/repo/legacy-analytics-repo.js';
import { makeLegacyPopulationRepo } from '@/modules/budget/shell/repo/legacy-population-repo.js';
import { makeBudgetMapRepo } from '@/modules/budget/shell/repo/map-analytics-repo.js';

import type { LegacyAnalyticsFilter } from '@/modules/budget/core/legacy-analytics/types.js';
import type { ProdDatabase } from '@/modules/shared/index.js';

type Db = Kysely<ProdDatabase>;
type Named = Partial<LegacyAnalyticsFilter>;

const NOBODY = '999999';
const COMMITMENTS = 'Executie - Angajamente bugetare agregat principal';

/** The fixture's transaction for a repository that opens one of its own. */
const openable = (trx: Db): Db => {
  const inPlace = {
    setIsolationLevel: () => inPlace,
    setAccessMode: () => inPlace,
    execute: <T>(run: (db: Db) => Promise<T>) => run(trx),
  };
  return new Proxy(trx, {
    get(target, key) {
      if (key === 'transaction') return () => inPlace;
      const value: unknown = Reflect.get(target, key, target);
      return typeof value === 'function' ? (value.bind(target) as unknown) : value;
    },
  });
};

const queryOf = (named: Named) =>
  cleanFilter({
    account_category: 'ch',
    report_period: { type: 'YEAR', selection: { interval: { start: '2023', end: '2024' } } },
    ...named,
  })._unsafeUnwrap();

const grouped = (named: Named) => ({
  filter: queryOf(named),
  moneyMultipliers: new Map([2023, 2024].map((year) => [year, legacyDecimal(1)])),
  mode: 'total' as const,
  requirePopulation: false,
  limit: 50,
  offset: 0,
  sort: { by: 'AMOUNT' as const, order: 'DESC' as const },
});

/** What the figures of a filter are read with. */
const FIGURES: Readonly<Record<string, (db: Db, named: Named) => Promise<unknown>>> = {
  chart: async (db, named) =>
    (await makeLegacyAnalyticsRepo(db).legacyExecutionAggregate(queryOf(named)))._unsafeUnwrap()
      .rows,
  reportedPeriods: async (db, named) =>
    (
      await makeLegacyAnalyticsRepo(db).reportedPeriods([
        {
          query: queryOf(named),
          periods: [2023, 2024].map((year) => ({ x: String(year), year, sub: 0 })),
        },
      ])
    )
      ._unsafeUnwrap()
      .map((periods) => [...periods].sort()),
  executionMap: async (db, named) =>
    (await makeBudgetMapRepo(openable(db)).yearlyAmounts([queryOf(named)], 'UAT'))._unsafeUnwrap(),
  commitmentMap: async (db, named) =>
    (
      await makeCommitmentsMapRepo(openable(db)).yearlyAmounts(
        { ...queryOf(named), reportType: COMMITMENTS },
        'UAT',
        'CREDITE_ANGAJAMENT',
        false
      )
    )._unsafeUnwrap(),
  classifications: async (db, named) =>
    (await makeGroupedAnalyticsRepo(db).classifications(grouped(named)))._unsafeUnwrap(),
};

/** What the per-capita divisor of a filter is read with. */
const POPULATIONS: Readonly<Record<string, (db: Db, named: Named) => Promise<unknown>>> = {
  filterPopulation: async (db, named) =>
    String(
      (
        await makeLegacyPopulationRepo(db).scopedPopulation(resolvePopulationScope(queryOf(named)))
      )._unsafeUnwrap()
    ),
  unionPopulation: async (db, named) =>
    String(
      (
        await makeLegacyPopulationRepo(db).scopedPopulation(
          resolveGroupedPopulationScope(queryOf(named))
        )
      )._unsafeUnwrap()
    ),
  populationAnchors: async (db, named) => [
    await readGroupedPopulationAnchors(db, resolvePopulationScope(queryOf(named))),
    await readGroupedPopulationAnchors(db, resolveGroupedPopulationScope(queryOf(named))),
  ],
};

/** The ways to name an institution, for `code` and its reports. */
const institution = (code: string): Readonly<Record<string, Named>> => ({
  'one institution': { entity_cuis: [code] },
  'one of several': { entity_cuis: [code, '444'] },
  'an exclusion': { is_territorial_executive: true, exclude: { entity_cuis: [code] } },
});
const others = (code: string, reports: string[]): Readonly<Record<string, Named>> => ({
  'a main creditor': { main_creditor_cui: code },
  'an excluded main creditor': { exclude: { main_creditor_cui: code } },
  'a report': { report_ids: reports },
  'an excluded report': { exclude: { report_ids: reports } },
});

/** Seeds the figures; answers the reports of institution 111. */
const seed = async (db: Db): Promise<string[]> => {
  // Two executives in two counties, so that leaving one out changes the population too.
  await sql`update core.public_entities set is_territorial_executive = true,
      territory_id = (select territory_id from core.public_entities
        where cui = case e.cui when '444' then '222' else e.cui end)
    from (values ('111'),('444')) e(cui) where public_entities.cui = e.cui`.execute(db);
  // Institution 444 has lines of its own; 111 is its main creditor and that of its own lines.
  await sql`update budget.execution_line_items set entity_cui = '444' where entity_cui = '222'`.execute(
    db
  );
  await sql`refresh materialized view budget.mv_execution_reported_annual`.execute(db);
  for (const cui of ['111', '444'])
    await sql`insert into budget.commitment_line_items
      (report_id,line_key,line_order,reporting_year,reporting_month,quarter,entity_cui,main_creditor_cui,report_type,budget_sector_id,
       functional_code,economic_code,ytd_credite_angajament,ytd_limita_credit_angajament,ytd_credite_bugetare,
       ytd_credite_angajament_initiale,ytd_credite_bugetare_initiale,ytd_credite_angajament_definitive,
       ytd_credite_bugetare_definitive,ytd_credite_angajament_disponibile,ytd_credite_bugetare_disponibile,
       ytd_receptii_totale,ytd_plati_trezor,ytd_plati_non_trezor,ytd_receptii_neplatite,credite_angajament,is_yearly)
      values (${'commitment-' + cui},'line',1,2024,12,4,${cui},${cui},${COMMITMENTS},2,'65.02','10',
       10,0,0,0,0,0,0,0,0,0,0,0,0,10,true)`.execute(db);
  const { rows } = await sql<{ id: string }>`
    select distinct report_id as id from budget.execution_line_items where entity_cui = '111'`.execute(
    db
  );
  return ['commitment-111', ...rows.map((row) => row.id)];
};
const setClass = (db: Db, privacyClass: string) =>
  sql`insert into core.organizations(cui,name,first_seen_source,privacy_class)
    values('111','Example','test',${privacyClass})
    on conflict (cui) where cui is not null do update set privacy_class=excluded.privacy_class`.execute(
    db
  );

export function registerBudgetSharedFilterClassCases(
  it: (name: string, run: () => Promise<void>) => void,
  fixture: (run: (db: Db) => Promise<void>) => Promise<void>
): void {
  const cases = [
    ...Object.entries(FIGURES).flatMap(([reader, read]) =>
      Object.keys({ ...institution(''), ...others('', []) }).map((form) => [reader, read, form])
    ),
    ...Object.entries(POPULATIONS).flatMap(([reader, read]) =>
      Object.keys(institution('')).map((form) => [reader, read, form])
    ),
  ] as [string, (db: Db, named: Named) => Promise<unknown>, string][];
  for (const [reader, read, form] of cases) {
    it(`shared filter: ${reader}, ${form}`, async () =>
      fixture(async (db) => {
        const reports = await seed(db);
        const of = (code: string) =>
          ({
            ...institution(code),
            ...others(code, code === NOBODY ? ['report-of-nobody'] : reports),
          })[form]!;
        const unknown = await read(db, of(NOBODY));
        const named = await read(db, of('111'));
        // The reported periods look at no report, and 444 has a figure in every period.
        const same = reader === 'reportedPeriods' && !/^(one institution|a main)/.test(form);
        if (!same) expect(named).not.toEqual(unknown);
        await setClass(db, 'public');
        expect(await read(db, of('111'))).toEqual(named);
        for (const privacyClass of ['restricted', 'personal_moderate']) {
          await setClass(db, privacyClass);
          expect(await read(db, of('111'))).toEqual(unknown);
        }
      }));
  }

  it('shared filter: a read that names nobody keeps every amount', async () =>
    fixture(async (db) => {
      await seed(db);
      const readAll = async () => {
        const answers: unknown[] = [];
        for (const read of Object.values(FIGURES)) answers.push(await read(db, {}));
        return answers;
      };
      const before = await readAll();
      await setClass(db, 'restricted');
      expect(await readAll()).toEqual(before);
    }));

  it('shared filter: a code written as a number is the same code', async () =>
    fixture(async (db) => {
      await seed(db);
      // The map routes pass a number on as they get it.
      const written = (code: unknown): Named[] => [
        { entity_cuis: [code as string] },
        { exclude: { entity_cuis: [code as string] } },
        { main_creditor_cui: code as string },
      ];
      for (const privacyClass of ['public', 'restricted']) {
        await setClass(db, privacyClass);
        for (const [index, named] of written(111).entries())
          expect(await FIGURES['executionMap']!(db, named)).toEqual(
            await FIGURES['executionMap']!(db, written('111')[index]!)
          );
      }
    }));

  for (const [reader, read] of Object.entries({ ...FIGURES, ...POPULATIONS })) {
    it(`shared filter: an organisation record that cannot be read is an error: ${reader}`, async () =>
      fixture(async (db) => {
        await seed(db);
        await read(db, { entity_cuis: ['111'] });
        await sql`alter table core.organizations rename to organizations_moved`.execute(db);
        await expect(read(db, { entity_cuis: ['111'] })).rejects.toThrow();
      }));
  }
}
