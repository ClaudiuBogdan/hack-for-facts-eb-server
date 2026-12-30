/** The execution reads by institution ask the organisation's class; real DDL and invented codes. */
import { sql, type Kysely } from 'kysely';
import { expect } from 'vitest';

import { makeBudgetRepo } from '@/modules/budget/shell/repo/budget-repo.js';

import type { ProdDatabase } from '@/modules/shared/index.js';

type Fixture = (run: (db: Kysely<ProdDatabase>) => Promise<void>) => Promise<void>;
type Db = Kysely<ProdDatabase>;

const setClass = (db: Db, cui: string, privacyClass: string) =>
  sql`insert into core.organizations(cui,name,first_seen_source,privacy_class)
    values(${cui},'Example','test',${privacyClass})
    on conflict (cui) where cui is not null do update set privacy_class=excluded.privacy_class`.execute(
    db
  );
const year = { reportingYear: { eq: 2024 } };
const none = '999999';

const totalOf = async (db: Db, filter: Record<string, unknown>) =>
  (
    await makeBudgetRepo(db).aggregateByClassification({
      filter: { ...year, ...filter },
      groupBy: 'total',
      normalization: 'TOTAL',
      limit: 50,
    })
  )._unsafeUnwrap()[0]?.amount;
const linesOf = async (db: Db, filter: Record<string, unknown>, first = 200) =>
  (
    await makeBudgetRepo(db).listExecutionLineItems({
      filter: { ...year, ...filter },
      sort: 'AMOUNT_DESC',
      page: { first },
    })
  )._unsafeUnwrap();
const seriesOf = async (db: Db, entityCui: string, mainCreditorCui?: string) =>
  (
    await makeBudgetRepo(db).executionTimeseries({
      entityCui,
      reportType: 'EXECUTION_DETAILED',
      metric: 'EXPENSE',
      frequency: 'YEAR',
      normalization: 'TOTAL',
      ...(mainCreditorCui !== undefined && { mainCreditorCui }),
    })
  )._unsafeUnwrap();
const summaryOf = async (db: Db, cui: string) =>
  (
    await makeBudgetRepo(db).getEntitySummary(cui, { frequency: 'YEAR', yearFrom: 2023 })
  )._unsafeUnwrap();

export function registerBudgetOrganisationClassCases(
  it: (name: string, run: () => Promise<void>) => void,
  empty: Fixture
): void {
  const fixture: Fixture = (run) =>
    empty(async (db) => {
      await sql`refresh materialized view budget.mv_execution_reported_annual`.execute(db);
      await run(db);
    });
  for (const privacyClass of ['restricted', 'personal_moderate'] as const) {
    it(`a named institution of class ${privacyClass} reads as a code without figures`, async () =>
      fixture(async (db) => {
        expect(await totalOf(db, { entityCuis: { in: ['111'] } })).toBeDefined();
        expect(await summaryOf(db, '111')).not.toEqual([]);
        expect(await seriesOf(db, '111')).not.toEqual([]);
        await setClass(db, '111', privacyClass);
        for (const filter of [{ in: ['111'] }, { eq: '111' }]) {
          expect(await totalOf(db, { entityCuis: filter })).toBeUndefined();
          expect(await linesOf(db, { entityCuis: filter })).toEqual(
            await linesOf(db, { entityCuis: { in: [none] } })
          );
        }
        expect(await summaryOf(db, '111')).toEqual(await summaryOf(db, none));
        expect(await seriesOf(db, '111')).toEqual(await seriesOf(db, none));
      }));
  }

  it('a public organisation and an absent one read the same', async () =>
    fixture(async (db) => {
      const read = async () => [
        await totalOf(db, { entityCuis: { in: ['111', '222'] } }),
        await linesOf(db, {}),
        await summaryOf(db, '222'),
        await seriesOf(db, '222', '111'),
      ];
      const absent = await read();
      await setClass(db, '111', 'public');
      await setClass(db, '222', 'public');
      expect(await read()).toEqual(absent);
    }));

  it('of several named institutions only those with a public record are added', async () =>
    fixture(async (db) => {
      const only222 = await totalOf(db, { entityCuis: { in: ['222'] } });
      const lines222 = await linesOf(db, { entityCuis: { in: ['222'] } });
      const all = await totalOf(db, {});
      await setClass(db, '111', 'restricted');
      expect(await totalOf(db, { entityCuis: { in: ['111', '222'] } })).toBe(only222);
      const both = await linesOf(db, { entityCuis: { in: ['111', '222'] } });
      expect(both.items.map((row) => row.executionLineItemId)).toEqual(
        lines222.items.map((row) => row.executionLineItemId)
      );
      // No institution is named: the total keeps every amount.
      expect(await totalOf(db, {})).toBe(all);
    }));

  it('two forms of a selection still both hold', async () =>
    fixture(async (db) => {
      await setClass(db, '111', 'restricted');
      for (const filter of [
        { entityCuis: { eq: '222', in: ['111'] } },
        { entityCuis: { eq: '111', in: ['222'] } },
        { entityCuis: { in: [] }, exclude: { excludeEntityCuis: { in: ['111'] } } },
      ]) {
        expect(await totalOf(db, filter)).toBeUndefined();
        expect((await linesOf(db, filter)).items).toEqual([]);
      }
      // The repository also takes a code written as a number.
      expect(await totalOf(db, { entityCuis: { eq: 111 } })).toBeUndefined();
      expect(await totalOf(db, { entityCuis: { in: [111, 222] } })).toBe(
        await totalOf(db, { entityCuis: { in: ['222'] } })
      );
    }));

  it('a report is asked by its institution, chosen or left out', async () =>
    fixture(async (db) => {
      const { rows } = await sql<{ cui: string; id: string }>`
        select distinct entity_cui as cui, report_id as id from budget.execution_line_items
        where reporting_year = 2024 and entity_cui in ('111','222')
          and report_type = 'Executie bugetara detaliata' and is_yearly`.execute(db);
      const reports = (cui: string) => rows.flatMap((row) => (row.cui === cui ? [row.id] : []));
      expect(reports('111')).not.toEqual([]);
      const all = await totalOf(db, {});
      const of222 = await totalOf(db, { reportIds: { in: reports('222') } });
      const without222 = await totalOf(db, { exclude: { reportIds: { in: reports('222') } } });
      const both = rows.map((row) => row.id);
      expect(await totalOf(db, { reportIds: { in: both } })).not.toBe(of222);
      await setClass(db, '111', 'restricted');
      expect(await totalOf(db, { reportIds: { in: reports('111') } })).toBeUndefined();
      // Without a report in it, the field names nobody.
      expect(await totalOf(db, { reportIds: {} })).toBe(all);
      expect((await linesOf(db, { reportIds: { in: reports('111') } })).items).toEqual([]);
      expect(await totalOf(db, { reportIds: { in: both } })).toBe(of222);
      expect(await totalOf(db, { exclude: { reportIds: { in: reports('111') } } })).toBe(all);
      expect(await totalOf(db, { exclude: { reportIds: { in: both } } })).toBe(without222);
    }));

  it('a named main creditor is asked as a named institution', async () =>
    fixture(async (db) => {
      expect(await totalOf(db, { mainCreditorCui: { eq: '111' } })).toBeDefined();
      expect(await seriesOf(db, '222', '111')).not.toEqual([]);
      await setClass(db, '111', 'restricted');
      expect(await totalOf(db, { mainCreditorCui: { eq: '111' } })).toBeUndefined();
      expect((await linesOf(db, { mainCreditorCui: { eq: '111' } })).items).toEqual([]);
      expect(await seriesOf(db, '222', '111')).toEqual([]);
    }));

  it('an exclusion or a name search adds nothing for an institution without a public record', async () =>
    fixture(async (db) => {
      const all = await totalOf(db, {});
      const without = { exclude: { excludeEntityCuis: { in: ['111'] } } };
      const alsoWithout222 = { exclude: { excludeEntityCuis: { in: ['111', '222'] } } };
      const only222 = await totalOf(db, { exclude: { excludeEntityCuis: { in: ['222'] } } });
      const [{ name } = { name: '' }] = (
        await sql<{ name: string }>`select name from core.public_entities where cui='111'`.execute(
          db
        )
      ).rows;
      expect(name).not.toBe('');
      expect(await totalOf(db, without)).not.toBe(all);
      expect(await totalOf(db, { q: { contains: name } })).toBeDefined();
      await setClass(db, '111', 'restricted');
      expect(await totalOf(db, without)).toBe(all);
      expect(await totalOf(db, alsoWithout222)).toBe(only222);
      expect(await totalOf(db, { q: { contains: name } })).toBeUndefined();
      expect((await linesOf(db, { q: { contains: name } })).items).toEqual([]);
      // The same field without `exclude` selects; it is asked like a selection.
      expect(await totalOf(db, { excludeEntityCuis: { in: ['111'] } })).toBeUndefined();
    }));

  it('a row keeps its amounts and leaves out a main creditor without a public record', async () =>
    fixture(async (db) => {
      const before = await summaryOf(db, '222');
      const lines = await linesOf(db, { entityCuis: { in: ['222'] } });
      expect(new Set(before.map((row) => row.mainCreditorCui))).toEqual(new Set(['111']));
      await setClass(db, '111', 'restricted');
      expect(await summaryOf(db, '222')).toEqual(
        before.map((row) => ({ ...row, mainCreditorCui: null }))
      );
      expect(await linesOf(db, { entityCuis: { in: ['222'] } })).toEqual({
        ...lines,
        items: lines.items.map((row) => ({ ...row, mainCreditorCui: null })),
      });
    }));

  it('pages of lines stay full and in order when no institution is named', async () =>
    fixture(async (db) => {
      const months = { ...year, frequency: { eq: 'MONTH' } };
      const expected = (await linesOf(db, months)).items.filter((row) => row.entityCui !== '111');
      expect(expected.length).toBeGreaterThan(6);
      await setClass(db, '111', 'restricted');
      const repo = makeBudgetRepo(db);
      for (const sort of ['AMOUNT_DESC', 'AMOUNT_ASC', 'LINE_ORDER'] as const) {
        const seen: string[] = [];
        let after: string | undefined;
        do {
          const page = (
            await repo.listExecutionLineItems({
              filter: months,
              sort,
              page: { first: 3, ...(after !== undefined && { after }) },
            })
          )._unsafeUnwrap();
          if (page.next !== null) expect(page.items).toHaveLength(3);
          seen.push(...page.items.map((row) => row.executionLineItemId));
          after = page.next ?? undefined;
        } while (after !== undefined);
        expect([...seen].sort()).toEqual(expected.map((row) => row.executionLineItemId).sort());
        expect(new Set(seen).size).toBe(seen.length);
      }
    }));

  for (const [name, read] of [
    [
      'total',
      (db: Db) =>
        makeBudgetRepo(db).aggregateByClassification({
          filter: { ...year, entityCuis: { in: ['111'] } },
          groupBy: 'total',
          normalization: 'TOTAL',
          limit: 50,
        }),
    ],
    [
      'lines',
      (db: Db) =>
        makeBudgetRepo(db).listExecutionLineItems({
          filter: year,
          sort: 'AMOUNT_DESC',
          page: { first: 5 },
        }),
    ],
    [
      'summary',
      (db: Db) => makeBudgetRepo(db).getEntitySummary('111', { frequency: 'YEAR', year: 2024 }),
    ],
    [
      'series',
      (db: Db) =>
        makeBudgetRepo(db).executionTimeseries({
          entityCui: '111',
          reportType: 'EXECUTION_DETAILED',
          metric: 'EXPENSE',
          frequency: 'YEAR',
          normalization: 'TOTAL',
        }),
    ],
  ] as const) {
    it(`an organisation record that cannot be read is an error: ${name}`, async () =>
      fixture(async (db) => {
        await sql`alter table core.organizations rename to organizations_moved`.execute(db);
        expect((await read(db))._unsafeUnwrapErr().type).toBe('Database');
      }));
  }
}
