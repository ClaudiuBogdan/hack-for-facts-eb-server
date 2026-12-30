/** The remaining budget reads by institution ask the organisation's class; real DDL, invented codes. */
import { sql, type Kysely } from 'kysely';
import { expect } from 'vitest';

import { makeBudgetRepo } from '@/modules/budget/shell/repo/budget-repo.js';

import type { ProdDatabase } from '@/modules/shared/index.js';

type Db = Kysely<ProdDatabase>;

const NOBODY = '999999';
const COMMITMENTS = 'Executie - Angajamente bugetare agregat principal';
const VIEWS = [
  'mv_execution_reported_annual',
  'mv_execution_reported_monthly',
  'mv_commitment_summary_annual',
  'mv_commitment_summary_monthly',
  'mv_commitment_summary_quarterly',
];

const seed = async (db: Db): Promise<void> => {
  // Institution 222 is under main creditor 111; 111 is its own.
  for (const [line, cui, amount] of [
    ['a', '111', '10'],
    ['b', '222', '20'],
    ['c', '111', '30'],
    ['d', '222', '40'],
    ['e', '111', '50'],
    ['f', '222', '60'],
  ])
    await sql`insert into budget.commitment_line_items
      (report_id,line_key,line_order,reporting_year,reporting_month,quarter,entity_cui,main_creditor_cui,report_type,budget_sector_id,
       functional_code,economic_code,ytd_credite_angajament,ytd_limita_credit_angajament,ytd_credite_bugetare,
       ytd_credite_angajament_initiale,ytd_credite_bugetare_initiale,ytd_credite_angajament_definitive,
       ytd_credite_bugetare_definitive,ytd_credite_angajament_disponibile,ytd_credite_bugetare_disponibile,
       ytd_receptii_totale,ytd_plati_trezor,ytd_plati_non_trezor,ytd_receptii_neplatite,
       plati_trezor,monthly_plati_trezor,quarterly_plati_trezor,is_yearly,is_monthly,is_quarterly)
      values (${'commitment-' + cui!},${line},1,2024,12,4,${cui},'111',${COMMITMENTS},2,'65.02','10',
       0,0,0,0,0,0,0,0,0,0,${amount}::numeric,0,0,${amount}::numeric,${amount}::numeric,${amount}::numeric,true,true,true)`.execute(
      db
    );
  // The town hall map finds a town hall by the code of its territory.
  await sql`update core.territories t set privacy_class = 'public', uat_code = e.cui
    from core.public_entities e where e.territory_id = t.id and e.cui in ('111','222')`.execute(db);
  for (const view of VIEWS)
    await sql`refresh materialized view ${sql.table(`budget.${view}`)}`.execute(db);
};
const setClass = (db: Db, privacyClass: string) =>
  sql`insert into core.organizations(cui,name,first_seen_source,privacy_class)
    values('111','Example','test',${privacyClass})
    on conflict (cui) where cui is not null do update set privacy_class=excluded.privacy_class`.execute(
    db
  );

const year = { reportingYear: { eq: 2024 } };
const commitmentLines = async (db: Db, filter: Record<string, unknown>, first = 50) =>
  (
    await makeBudgetRepo(db).listCommitmentLineItems({
      filter: { ...year, ...filter },
      metric: 'plati_trezor',
      sort: 'AMOUNT_DESC',
      page: { first },
    })
  )._unsafeUnwrap();
const heatmap = async (db: Db) =>
  (
    await makeBudgetRepo(db).uatHeatmap({
      year: 2024,
      reportType: 'EXECUTION_DETAILED',
      metric: 'EXPENSE',
      normalization: 'TOTAL',
    })
  )._unsafeUnwrap();

/** The answer for one institution, read by its code. */
const BY_CODE: Readonly<Record<string, (db: Db, cui: string) => Promise<unknown>>> = {
  commitmentSummary: async (db, cui) =>
    (
      await makeBudgetRepo(db).getCommitmentSummary(cui, { frequency: 'YEAR', yearFrom: 2023 })
    )._unsafeUnwrap(),
  commitmentSeries: async (db, cui) =>
    (
      await makeBudgetRepo(db).commitmentTimeseries({
        entityCui: cui,
        reportType: 'COMMITMENT_AGG_PRINCIPAL',
        metric: 'plati_trezor',
        frequency: 'YEAR',
      })
    )._unsafeUnwrap(),
  commitmentSeriesWithoutTransfers: async (db, cui) =>
    (
      await makeBudgetRepo(db).commitmentTimeseries({
        entityCui: cui,
        reportType: 'COMMITMENT_AGG_PRINCIPAL',
        metric: 'plati_trezor',
        frequency: 'YEAR',
        excludeTransfers: true,
      })
    )._unsafeUnwrap(),
  commitmentLines: (db, cui) => commitmentLines(db, { entityCuis: { in: [cui] } }),
  commitmentLinesOfCreditor: (db, cui) => commitmentLines(db, { mainCreditorCui: { eq: cui } }),
  profile: async (db, cui) => (await makeBudgetRepo(db).profileSlice(cui))._unsafeUnwrap(),
  presence: async (db, cui) => (await makeBudgetRepo(db).presenceFor(cui))._unsafeUnwrap(),
};

export function registerBudgetSingleInstitutionClassCases(
  it: (name: string, run: () => Promise<void>) => void,
  empty: (run: (db: Db) => Promise<void>) => Promise<void>
): void {
  const fixture = (run: (db: Db) => Promise<void>) =>
    empty(async (db) => {
      await seed(db);
      await run(db);
    });

  for (const [reader, read] of Object.entries(BY_CODE))
    it(`single institution: ${reader} reads as a code without figures`, async () =>
      fixture(async (db) => {
        const named = await read(db, '111');
        const unknown = await read(db, NOBODY);
        expect(named).not.toEqual(unknown);
        await setClass(db, 'public');
        expect(await read(db, '111')).toEqual(named);
        for (const privacyClass of ['restricted', 'personal_moderate']) {
          await setClass(db, privacyClass);
          expect(await read(db, '111')).toEqual(unknown);
        }
      }));

  it('single institution: a line by its number', async () =>
    fixture(async (db) => {
      const { rows } = await sql<{ id: string; cui: string }>`
        select execution_line_item_id::text as id, entity_cui as cui from budget.execution_line_items
        where reporting_year = 2024 and report_type = 'Executie bugetara detaliata'
          and account_category = 'ch' and entity_cui in ('111','222')`.execute(db);
      const lineOf = async (cui: string) =>
        (
          await makeBudgetRepo(db).getExecutionLineItem({
            year: 2024,
            reportType: 'EXECUTION_DETAILED',
            accountCategory: 'EXPENSE',
            id: rows.find((row) => row.cui === cui)!.id,
          })
        )._unsafeUnwrap();
      const [own, other] = [await lineOf('111'), await lineOf('222')];
      expect(own).toMatchObject({ entityCui: '111' });
      expect(other).toMatchObject({ entityCui: '222', mainCreditorCui: '111' });
      await setClass(db, 'public');
      expect([await lineOf('111'), await lineOf('222')]).toEqual([own, other]);
      await setClass(db, 'restricted');
      expect([await lineOf('111'), await lineOf('222')]).toEqual([
        null,
        { ...other, mainCreditorCui: null },
      ]);
    }));

  it('single institution: rows keep their amounts without the main creditor', async () =>
    fixture(async (db) => {
      const summary = async () =>
        (
          await makeBudgetRepo(db).getCommitmentSummary('222', { frequency: 'YEAR', year: 2024 })
        )._unsafeUnwrap();
      const [rows, lines] = [
        await summary(),
        await commitmentLines(db, { entityCuis: { in: ['222'] } }),
      ];
      expect(rows.map((row) => row.mainCreditorCui)).toEqual(['111']);
      expect(lines.items.map((row) => row.mainCreditorCui)).toEqual(['111', '111', '111']);
      await setClass(db, 'restricted');
      expect(await summary()).toEqual(rows.map((row) => ({ ...row, mainCreditorCui: null })));
      expect(await commitmentLines(db, { entityCuis: { in: ['222'] } })).toEqual({
        ...lines,
        items: lines.items.map((row) => ({ ...row, mainCreditorCui: null })),
      });
    }));

  it('single institution: pages of commitment lines stay full and in order', async () =>
    fixture(async (db) => {
      const expected = (await commitmentLines(db, {})).items.filter((r) => r.entityCui === '222');
      expect(expected).toHaveLength(3);
      await setClass(db, 'restricted');
      const seen: string[] = [];
      let after: string | undefined;
      do {
        const page = (
          await makeBudgetRepo(db).listCommitmentLineItems({
            filter: year,
            metric: 'plati_trezor',
            sort: 'AMOUNT_DESC',
            page: { first: 2, ...(after !== undefined && { after }) },
          })
        )._unsafeUnwrap();
        if (page.next !== null) expect(page.items).toHaveLength(2);
        seen.push(...page.items.map((row) => row.commitmentLineItemId));
        after = page.next ?? undefined;
      } while (after !== undefined);
      expect(seen).toEqual(expected.map((row) => row.commitmentLineItemId));
    }));

  it('single institution: the town hall map leaves out one row', async () =>
    fixture(async (db) => {
      const before = await heatmap(db);
      expect(before.map((row) => row.entityCui)).toContain('111');
      await setClass(db, 'public');
      expect(await heatmap(db)).toEqual(before);
      await setClass(db, 'restricted');
      expect(await heatmap(db)).toEqual(before.filter((row) => row.entityCui !== '111'));
    }));

  for (const [reader, read] of Object.entries({
    ...BY_CODE,
    townHallMap: (db: Db, _cui: string) => heatmap(db),
  }))
    it(`single institution: an organisation record that cannot be read is an error: ${reader}`, async () =>
      fixture(async (db) => {
        await sql`alter table core.organizations rename to organizations_moved`.execute(db);
        await expect(read(db, '111')).rejects.toThrow();
      }));
}
