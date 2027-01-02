/** Synthetic questions on the pinned reporting schema. No model or source account is needed. */
import { Decimal } from 'decimal.js';
import { sql, type Kysely } from 'kysely';
import { ok } from 'neverthrow';
import { expect } from 'vitest';

import { makeBudgetMcpTools } from '@/modules/budget/shell/mcp/tools.js';
import { makeNativeBudgetRepo } from '@/modules/budget/shell/native/budget-repo.js';
import { makeBudgetRepo } from '@/modules/budget/shell/repo/budget-repo.js';
import { makeBudgetDiscoveryRepo } from '@/modules/budget/shell/repo/discovery-repo.js';
import { readCuratedPopulation } from '@/modules/shared/shell/population/curated-annual-population.js';

import { noNaturalPersonForms } from '../fixtures/natural-person-forms.js';

import type { ProdDatabase } from '@/modules/shared/index.js';

type Fixture = (run: (db: Kysely<ProdDatabase>) => Promise<void>) => Promise<void>;

const tool = (db: Kysely<ProdDatabase>, name: string) =>
  makeBudgetMcpTools({
    repo: makeBudgetRepo(db),
    discovery: makeBudgetDiscoveryRepo(db, noNaturalPersonForms),
    clientBaseUrl: 'https://fixture.invalid',
  }).find((entry) => entry.name === name)!;

const detailed = 'Executie bugetara detaliata';
const institution = { entityCui: '831011', year: 2025 };

const populationTool = (db: Kysely<ProdDatabase>) => {
  // The fixture is already one transaction, rolled back after this case.
  const repo = makeNativeBudgetRepo({
    db,
    factors: { yearly: async () => ok(new Map()) },
    population: {
      withSnapshot: async (run) =>
        run({
          trx: db,
          cells: (ids, years) => readCuratedPopulation(db, ids, years),
        }),
    },
  });
  return makeBudgetMcpTools({
    repo,
    discovery: makeBudgetDiscoveryRepo(db, noNaturalPersonForms),
    clientBaseUrl: 'https://fixture.invalid',
  }).find((t) => t.name === 'get_budget_timeseries')!;
};

const setSourcePopulation = async (db: Kysely<ProdDatabase>) => {
  await sql`update core.population_annual set population=case applied_year when 2023 then 100 else 80 end,
       calculation='SOURCE',reference_year=applied_year,source_code='INS_TEMPO_POP107D',
       source_url='https://fixture.invalid/population',source_sha256=repeat('a',64),
       publication_status='DEFINITIVE',source_locator='{}'::jsonb
       where territory_id=(select territory_id from core.public_entities where cui='111')`.execute(
    db
  );
};

export function registerBudgetMcpCases(
  it: (name: string, run: () => Promise<void>) => void,
  fixture: Fixture,
  comparisonDb: () => Kysely<ProdDatabase>
): void {
  it('resolves an institution by CUI or Romanian name without counting a restricted match', async () =>
    fixture(async (db) => {
      await sql`insert into core.public_entities(cui,name,is_uat) values
        ('831011','COMUNA PADUREA SENINA',true),
        ('831012','Cămin cultural Comuna Pădurea Senină',false),
        ('831013','Pădurea Senină',false)`.execute(db);
      await sql`insert into core.organizations(cui,name,first_seen_source,privacy_class)
        values ('831013','Example','test','restricted')`.execute(db);
      const resolve = tool(db, 'resolve_budget_filter');
      for (const q of ['Pădurea Senină', 'padurea senina']) {
        const response = await resolve.handler({ dim: 'entity', q });
        expect(response.items).toMatchObject([
          { value: '831011', hint: 'UAT', ambiguous: true },
          { value: '831012', ambiguous: true },
        ]);
      }
      expect((await resolve.handler({ dim: 'entity', q: 'CUI: RO 831011' })).items).toMatchObject([
        { value: '831011', ambiguous: false },
      ]);
      expect((await resolve.handler({ dim: 'entity', q: '831013' })).items).toEqual([]);
      await sql`insert into budget.economic_classifications(economic_code,economic_name)
        values ('20.99.71','Bunuri si servicii de probă')`.execute(db);
      const code = await resolve.handler({ dim: 'economic', q: 'servicii de proba bunuri și' });
      expect(code.items).toMatchObject([
        { value: '20.99.71', label: 'Bunuri si servicii de probă' },
      ]);
    }));

  it('excludes masked names before limiting institution search, but retains masked CUI lookup', async () =>
    fixture(async (db) => {
      await sql`insert into core.public_entities(cui,name,is_uat)
        select (790100+i)::text, 'Brumăriu ' || i, false from generate_series(0,29) as i`.execute(
        db
      );
      await sql`insert into core.public_entities(cui,name,is_uat) values
        ('790210','Școala Gimnazială Brumăriu',false)`.execute(db);
      const hidden = new Set(Array.from({ length: 30 }, (_, i) => String(790100 + i)));
      const discovery = makeBudgetDiscoveryRepo(db, { naturalPersonCodes: async () => ok(hidden) });
      for (const q of ['brumariu', 'BRUMĂRIU']) {
        for (const limit of [1, 25]) {
          const rows = (await discovery.resolve('entity', q, limit))._unsafeUnwrap();
          expect(rows).toMatchObject([{ value: '790210', ambiguous: false }]);
        }
      }
      const exact = (await discovery.resolve('entity', 'CIF 790100', 1))._unsafeUnwrap();
      expect(exact).toMatchObject([{ value: '790100', ambiguous: false }]);
      expect(exact[0]?.label).not.toContain('Brumăriu');
    }));

  it('keeps literal prefix matches in code order even when a child has a shorter name', async () =>
    fixture(async (db) => {
      await sql`insert into budget.economic_classifications(economic_code,economic_name)
        values ('20.00.00','TITLUL II BUNURI SI SERVICII'),('20.01.01','Furnituri'),('20.09.99','Test')`.execute(
        db
      );
      const repo = makeBudgetRepo(db);
      const catalog = await repo.listEconomicClassifications({ search: '20', limit: 1 });
      if (catalog.isErr()) throw new Error('catalog unavailable');
      expect(catalog.value.items[0]?.code).toBe('20.00.00');
      const byName = await repo.listEconomicClassifications({
        search: 'servicii bunuri și',
        limit: 1,
      });
      if (byName.isErr()) throw new Error('label unavailable');
      expect(byName.value.items[0]?.code).toBe('20.00.00');
      const direct = await repo.listEconomicClassifications({ search: '20.09.99', limit: 1 });
      if (direct.isErr()) throw new Error('direct lookup unavailable');
      expect(direct.value.items[0]?.code).toBe('20.09.99');
    }));

  it('distinguishes a catalog heading, its direct bookings and the entire family', async () =>
    fixture(async (db) => {
      await sql`insert into budget.economic_classifications(economic_code,economic_name)
        values ('20.00.00','TITLUL II BUNURI SI SERVICII')`.execute(db);
      await sql`insert into budget.functional_classifications(functional_code,functional_name)
        values ('65.00.00','Invatamant')`.execute(db);
      await sql`insert into budget.execution_line_items
        (report_id,line_key,line_order,reporting_year,reporting_month,entity_cui,report_type,
         budget_sector_id,account_category,functional_code,economic_code,ytd_amount,is_yearly)
        select 'test-headings',n::text,n,2025,12,'831011',${detailed},2,'ch',fn,ec,amount,true
        from (values (1,'65.00.00','10.01.01',800.00),
                     (2,'65.00.00','20.01.01',-74.50),
                     (3,'65.03.02','10.01.01',4400.00),
                     (4,'65.04.01','20.01.01',2874.50),
                     (5,'84.03.02','20.02.00',1000.00))
           as sample(n,fn,ec,amount)`.execute(db);
      const lookup = tool(db, 'resolve_budget_filter');
      const aggregate = tool(db, 'aggregate_budget_by_classification');
      const q = { ...institution, groupBy: 'total' };
      const goods = await lookup.handler({ dim: 'economic', q: 'Bunuri și servicii' });
      expect(goods.items?.[0]).toMatchObject({
        value: '20.00.00',
        hint: expect.stringContaining('economicPrefix="20"'),
      });
      expect(await aggregate.handler({ ...q, economicCodes: ['20.00.00'] })).toMatchObject({
        ok: true,
        value: null,
        items: [],
      });
      expect(await aggregate.handler({ ...q, economicPrefix: '20' })).toMatchObject({
        ok: true,
        value: '3800',
      });
      expect(await aggregate.handler({ ...q, economicCodes: ['20.02.00'] })).toMatchObject({
        ok: true,
        value: '1000',
      });
      const education = await lookup.handler({ dim: 'functional', q: 'Învățământ' });
      expect(education.items?.[0]).toMatchObject({
        value: '65.00.00',
        hint: expect.stringContaining('functionalPrefix="65"'),
      });
      expect(await aggregate.handler({ ...q, functionalCodes: ['65.00.00'] })).toMatchObject({
        ok: true,
        value: '725.5',
      });
      const all = await aggregate.handler({ ...q, functionalPrefix: '65' });
      expect(all).toMatchObject({ ok: true, value: '8000', items: [{ lineCount: 4 }] });
      expect(new URL(all.link!).searchParams.get('filter')).toContain(
        '"functional_prefixes":["65"]'
      );
    }));

  it('keeps corrections beyond a page and excludes income prefixes, including a synthetic descendant', async () =>
    fixture(async (db) => {
      // 104 groups sum to 10,556. The correction on the last code belongs to the total even when its group falls off the page.
      await sql`insert into budget.execution_line_items
        (report_id,line_key,line_order,reporting_year,reporting_month,entity_cui,report_type,
         budget_sector_id,account_category,functional_code,ytd_amount,is_yearly)
        select 'test-income',n::text,n,2025,12,'831011',${detailed},2,'vn',code,amount,true
        from (
          select i n, '12.' || lpad((i/40+1)::text,2,'0') || '.' || lpad((i%40+1)::text,2,'0') code, 50+i amount
            from generate_series(0,103) i
          union all values
            (104,'12.03.24',-305.45),(105,'36.02.05',459),(106,'37.02.03',220),
            (107,'37.02.04',-27.20),(108,'47.02.04',60.60),(109,'47.02.04',-35.20),
            (110,'37.02.09',42.80),(111,'47.02.03',120),(112,'36.02.07',55.25),
            (113,'37.02.03.99',90.15)
        ) as sample`.execute(db);
      const read = tool(db, 'aggregate_budget_by_classification');
      const q = { ...institution, accountCategory: 'INCOME', groupBy: 'total' };
      expect(await read.handler({ ...q, groupBy: 'functional', limit: 100 })).toMatchObject({
        value: '10921.15',
        coverage: { buckets: 100, valueScope: 'returned_buckets' },
      });
      expect(await read.handler(q)).toMatchObject({
        value: '11235.95',
        coverage: { valueScope: 'matching_lines' },
      });
      expect(await read.handler({ ...q, excludeTransfers: true })).toMatchObject({
        value: '10468.6',
        items: [{ lineCount: 108 }],
      });
      expect(
        await read.handler({
          ...q,
          functionalCodes: ['36.02.05', '37.02.03', '37.02.04', '47.02.04'],
        })
      ).toMatchObject({ value: '677.2' });
    }));

  it('reconciles all signed code movements before the top item is selected', async () => {
    // This tool opens its own repeatable-read transaction. The usual
    // rollback fixture would be a nested transaction, which Kysely rejects.
    const db = comparisonDb();
    const selection = { entityCui: '831098', year: 2025 };
    const cleanup = () =>
      sql`delete from budget.execution_line_items
          where reporting_year in (2024,2025) and report_type=${detailed}
          and account_category='ch' and entity_cui='831098'
          and report_id in ('mcp-test-831098-2024','mcp-test-831098-2025')`.execute(db);
    await cleanup();
    await sql`insert into budget.execution_line_items
       (report_id,line_key,line_order,reporting_year,reporting_month,entity_cui,report_type,
        budget_sector_id,account_category,functional_code,economic_code,economic_name,ytd_amount,is_yearly)
       select 'mcp-test-831098-'||y,n::text,n,y,12,'831098',${detailed},2,'ch',fn,ec,label,amount,true
       from (values (1,2024,'65.01','10.01','A',100),(2,2024,'65.01','20.01','B',100),
       (3,2024,'65.01','30.01','C',100),(4,2024,'65.01','40.01','D',50),
       (5,2025,'65.01','10.01','A',200),(6,2025,'84.01','10.01','A',-40),
       (7,2025,'65.01','20.01','B',130),(8,2025,'65.01','30.01','C',20),
       (9,2025,'65.01','40.01','Different',70))
       as sample(n,y,fn,ec,label,amount)`.execute(db);
    try {
      const read = tool(db, 'compare_budget_lines');
      const result = await read.handler({
        from: { ...selection, year: 2024 },
        to: selection,
        groupBy: 'economic',
        order: 'increase',
        limit: 1,
      });
      expect(result).toMatchObject({
        ok: true,
        items: [{ economicCode: '10.01', changeRon: '60' }],
        meta: {
          matchedChangeRon: '10',
          comparedGroups: 3,
          uncertainLabels: 1,
          more: true,
          reconciliation: {
            positiveChangesRon: '90',
            negativeChangesRon: '-80',
            unpairedFromRon: '50',
            unpairedToRon: '70',
          },
        },
      });
    } finally {
      await cleanup();
    }
  });

  it('ranks the net economic groups after aggregating across functions', async () =>
    fixture(async (db) => {
      await sql`insert into budget.execution_line_items
       (report_id,line_key,line_order,reporting_year,reporting_month,entity_cui,report_type,
        budget_sector_id,account_category,functional_code,economic_code,ytd_amount,is_yearly)
       select 'test-expense',n::text,n,2025,12,'831011',${detailed},2,'ch',fn,ec,amount,true
       from (values (1,'65.01.01','20.01.01',550.50),(2,'65.01.02','20.01.01',-75.50),
        (3,'65.02.01','20.02.01',260),(4,'65.02.02','20.02.01',250),
        (5,'65.01.01','51.01.01',840),(6,'84.01.01','20.01.01',990))
       as sample(n,fn,ec,amount)`.execute(db);
      const read = tool(db, 'aggregate_budget_by_classification');
      const q = { ...institution, functionalPrefix: '65', excludeTransfers: true };
      expect(
        await read.handler({ ...q, groupBy: 'economic', minAmount: '500', limit: 1 })
      ).toMatchObject({
        value: '510',
        items: [{ economicCode: '20.02.01', lineCount: 2 }],
        meta: { linkScope: 'classification_before_minimum' },
      });
      expect(await read.handler({ ...q, groupBy: 'total' })).toMatchObject({ value: '985' });
    }));

  it('keeps one endpoint per sector without multiplying the annual amounts', async () =>
    fixture(async (db) => {
      await sql`create table budget.scope_periods_execution_y2024
        partition of budget.scope_periods_execution for values from (2024) to (2025)`.execute(db);
      await sql`delete from budget.execution_line_items where entity_cui='111' and reporting_year=2024`.execute(
        db
      );
      const run = (
        await sql<{ run_id: string }>`insert into etl.load_runs(source_id,target_table)
        values ('annual-fixture','budget.scope_periods') returning run_id`.execute(db)
      ).rows[0]!.run_id;
      await sql`insert into budget.reporting_calendar(calendar_version,stream,report_type,report_family,
        reporting_year,months,valid_from,listing_sha256,source_url)
        values (repeat('b',64),'execution',${detailed},'detailed',2024,array[6,12],now(),
          repeat('b',64),'https://fixture.invalid/list')`.execute(db);
      await sql`insert into budget.scope_periods(stream,reporting_year,report_id,report_type,report_family,
          entity_cui,main_creditor_cui,budget_sector_id,reporting_month,calendar_version,source_url,
          xml_sha256,parser_version,configuration_version,membership_sha256,admission_sha256,build_run_id,
          observation,financially_admitted,continuity,is_latest_present,interval_start_month,months_covered,
          is_monthly,is_interval,is_quarterly,is_latest_ytd,is_year_end,quarter_span_months)
        select 'execution',2024,id,${detailed},'detailed','111',owner,sector,m,repeat('b',64),
          'https://fixture.invalid/'||id,repeat('b',64),'fixture','fixture',repeat('b',64),repeat('b',64),
          ${run}::bigint,'values',true,'first',true,1,m,false,true,false,true,m=12,m
        from (values ('summer','111',2,6),('winter','222',5,12)) r(id,owner,sector,m)`.execute(db);
      await sql`insert into budget.execution_line_items
          (report_id,line_key,line_order,reporting_year,reporting_month,entity_cui,report_type,main_creditor_cui,
           budget_sector_id,account_category,functional_code,economic_code,ytd_amount,monthly_amount,
           is_monthly,is_quarterly,is_yearly,quarter)
        select id,'line',1,2024,m,'111',${detailed},owner,sector,'ch','65','10',amount,amount,true,false,true,(m+2)/3
        from (values ('spring','111',2,5,31),('winter','222',5,12,60)) r(id,owner,sector,m,amount)`.execute(
        db
      );
      await sql`refresh materialized view budget.mv_execution_reported_annual`.execute(db);

      // A newer report can arrive before the annual materialized view is refreshed.
      await sql`update budget.execution_line_items set report_id='summer', reporting_month=6,
        ytd_amount=40, monthly_amount=40 where report_id='spring'`.execute(db);
      const stale = await tool(db, 'get_budget_timeseries').handler({
        year: 2024,
        cui: '111',
        mainCreditorCui: '111',
      });
      expect(stale.items).toMatchObject([
        {
          annualEvidence: {
            status: 'source_only',
            sourceThroughMonth: 6,
            amountThroughMonth: null,
          },
        },
      ]);
      expect(new Decimal((stale.items![0] as { amount: string }).amount).toString()).toBe('31');
      expect(stale.meta?.['annualScope']).toContain('may lag');
      await sql`refresh materialized view budget.mv_execution_reported_annual`.execute(db);

      for (const [mainCreditorCui, expected, annualEvidence] of [
        [undefined, '100', { status: 'different_endpoints', earliestMonth: 6, latestMonth: 12 }],
        ['111', '40', { status: 'source_only', sourceThroughMonth: 6, amountThroughMonth: null }],
        ['222', '60', { status: 'source_only', sourceThroughMonth: 12, amountThroughMonth: null }],
      ] as const) {
        const scope = { year: 2024, mainCreditorCui };
        const series = await tool(db, 'get_budget_timeseries').handler({ ...scope, cui: '111' });
        const rank = await tool(db, 'rank_budget_entities').handler({
          ...scope,
          entityCuis: ['111'],
        });
        for (const result of [series, rank]) {
          expect(result.items).toMatchObject([{ annualEvidence }]);
          expect(new Decimal((result.items![0] as { amount: string }).amount).toString()).toBe(
            expected
          );
          expect(result.query).not.toHaveProperty('includeAnnualEvidence');
        }
      }
      const readBoth = async () => [
        await tool(db, 'get_budget_timeseries').handler({ cui: '111', year: 2024 }),
        await tool(db, 'rank_budget_entities').handler({ entityCuis: ['111'], year: 2024 }),
      ];
      const expectReason = async (status: string, reason: string) => {
        for (const result of await readBoth()) {
          expect(result.items).toMatchObject([{ annualEvidence: { status, reason } }]);
          expect(new Decimal((result.items![0] as { amount: string }).amount).toString()).toBe(
            '100'
          );
        }
      };
      // One financial marker per sector across all creditors. A missing
      // marker and two claims to a sector-month are different evidence gaps.
      await sql`update budget.scope_periods set is_latest_ytd=false where report_id='summer'`.execute(
        db
      );
      await expectReason('needs_review', 'latest_marker_count');
      await sql`update budget.scope_periods set budget_sector_id=2,reporting_month=6,months_covered=6,
        quarter_span_months=6,is_year_end=false where report_id='winter'`.execute(db);
      await expectReason('unknown', 'repeated_sector_month');
      // When failures overlap, the earliest failed check is the explanation.
      await sql`with next_run as (insert into etl.load_runs(source_id,target_table)
        values ('annual-fixture-next','budget.scope_periods') returning run_id)
        update budget.scope_periods set build_run_id=(select run_id from next_run)
        where report_id='winter'`.execute(db);
      await expectReason('unknown', 'mixed_source_runs');
      await sql`update budget.scope_periods set build_run_id=${run}::bigint,budget_sector_id=5,
        reporting_month=12,months_covered=12,quarter_span_months=12,is_year_end=true
        where report_id='winter'`.execute(db);

      await sql`update budget.scope_periods set is_latest_ytd=true where report_id='summer'`.execute(
        db
      );

      // The report inventory changed before its summary. The amount still has two creditors.
      await sql`update budget.scope_periods set main_creditor_cui='111' where report_id='winter'`.execute(
        db
      );
      await expectReason('unknown', 'creditor_scope_mismatch');

      // Two sectors can also share the same summary row. A join on creditor would double it.
      await sql`update budget.execution_line_items set main_creditor_cui='111' where report_id='winter'`.execute(
        db
      );
      await sql`refresh materialized view budget.mv_execution_reported_annual`.execute(db);
      for (const result of await readBoth()) {
        expect(result.items).toMatchObject([{ annualEvidence: { status: 'different_endpoints' } }]);
        expect(new Decimal((result.items![0] as { amount: string }).amount).toString()).toBe('100');
      }
    }));

  it('distinguishes reconciled observations from verified annual coverage', async () =>
    fixture(async (db) => {
      const series = populationTool(db);
      const query = { cui: '111', yearFrom: 2023, yearTo: 2024 };
      const read = () => series.handler({ ...query, explainPopulationChange: true });
      await setSourcePopulation(db);
      await sql`delete from budget.execution_line_items where entity_cui='111' and reporting_year in (2023,2024)`.execute(
        db
      );
      await sql`insert into budget.reports
        (report_id,entity_cui,report_type,main_creditor_cui,reporting_year,reporting_period,budget_sector_id)
        select 'pair-'||y||'-'||m,'111',${detailed},'111',y,lpad(m::text,2,'0'),2
        from (values (2023),(2024)) years(y) cross join generate_series(1,12) months(m)`.execute(
        db
      );
      await sql`insert into budget.execution_line_items
          (report_id,line_key,line_order,reporting_year,reporting_month,entity_cui,report_type,main_creditor_cui,
           budget_sector_id,account_category,functional_code,economic_code,ytd_amount,monthly_amount,
           is_monthly,is_quarterly,is_yearly,quarter)
        select 'pair-'||y||'-'||m,'line',1,y,m,'111',${detailed},'111',2,'ch','65','10',
          m*amount,amount,true,false,m=12,(m+2)/3
        from (values (2023,100),(2024,110)) years(y,amount) cross join generate_series(1,12) months(m)`.execute(
        db
      );
      const refresh = async () => {
        await sql`refresh materialized view budget.mv_execution_reported_monthly`.execute(db);
        await sql`refresh materialized view budget.mv_execution_reported_annual`.execute(db);
      };
      await refresh();
      const observed = await read();
      const unknown = {
        components: null,
        reason: 'reporting_endpoints_not_aligned',
        periodEvidence: 'source_month_unverified',
      };
      expect(observed.meta?.['populationChange']).toMatchObject({
        ...unknown,
        reportedArithmetic: {
          expenseChangeRon: '120',
          populationTermRon: '-285.00',
          perInhabitantTermRon: '405.00',
        },
      });
      expect(observed.items).toHaveLength(2);
      for (const point of observed.items ?? []) {
        expect(point).toMatchObject({
          annualEvidence: { status: 'unknown', reason: 'no_matching_periods' },
        });
        expect(point).not.toHaveProperty('monthlyReconciled');
      }
      expect(observed.summary).toContain('unverified');
      expect((await series.handler(query)).meta).not.toHaveProperty('populationChange');
      await sql`savepoint reconciled`.execute(db);
      const withheld = async (label = 'unconfirmed endpoints') => {
        const response = await read();
        expect(response.items, label).toMatchObject(
          [2023, 2024].map(() => ({
            annualEvidence: { status: 'unknown', reason: 'no_matching_periods' },
          }))
        );
        expect(response.meta?.['populationChange'], label).toEqual(unknown);
        await sql`rollback to savepoint reconciled`.execute(db);
      };
      for (const perturb of [
        sql`delete from budget.reports where report_id='pair-2024-2'`,
        sql`update budget.reports set reporting_period='03' where report_id='pair-2024-2'`,
        sql`update budget.reports set main_creditor_cui=null where report_id='pair-2023-6'`,
        sql`update budget.reports set main_creditor_cui='222' where report_id='pair-2024-5'`,
        sql`update budget.reports set budget_sector_id=null where report_id='pair-2024-5'`,
        sql`update budget.reports set budget_sector_id=3 where report_id like 'pair-2024-%'`,
      ]) {
        await perturb.execute(db);
        await withheld();
      }
      // Every header and line agrees within each year. The two sectors still differ.
      await sql`update budget.reports set budget_sector_id=3 where report_id like 'pair-2024-%'`.execute(
        db
      );
      await sql`update budget.execution_line_items set budget_sector_id=3 where report_id like 'pair-2024-%'`.execute(
        db
      );
      await refresh();
      await withheld('changed sector across years');
      // Even if each year separately reconciles, different creditor scopes are not compared.
      await sql`update budget.reports set main_creditor_cui='222' where report_id like 'pair-2024-%'`.execute(
        db
      );
      await sql`update budget.execution_line_items set main_creditor_cui='222' where report_id like 'pair-2024-%'`.execute(
        db
      );
      await refresh();
      await withheld();
      await sql`update budget.execution_line_items set monthly_amount=110.01 where report_id='pair-2024-7'`.execute(
        db
      );
      await refresh();
      await withheld();
      // An income-only July is zero in the expense summary. It cannot certify a July expense.
      await sql`update budget.execution_line_items set account_category='vn' where report_id='pair-2024-7'`.execute(
        db
      );
      await sql`update budget.execution_line_items set monthly_amount=220 where report_id='pair-2024-8'`.execute(
        db
      );
      await refresh();
      await withheld('income only');
      // These discrepancies are invisible in aggregate summaries.
      for (const [label, change] of [
        [
          'sector',
          sql`update budget.execution_line_items set budget_sector_id=3 where report_id='pair-2024-7'`,
        ],
        [
          'orphan',
          sql`update budget.execution_line_items set report_id='missing' where report_id='pair-2023-7'`,
        ],
        [
          'early',
          sql`update budget.execution_line_items set is_yearly=(reporting_month=11),ytd_amount=1320 where report_id like 'pair-2024-%'`,
        ],
      ] as const) {
        await change.execute(db);
        await refresh();
        await withheld(label);
      }
      // Eleven observations can add up to the full annual number.
      await sql`delete from budget.execution_line_items where report_id='pair-2024-7'`.execute(db);
      await sql`update budget.execution_line_items set monthly_amount=220 where report_id='pair-2024-8'`.execute(
        db
      );
      await refresh();
      await withheld();
      // Unlike an income-only report, zero and negative movements have expense lines.
      for (const july of [0, -15]) {
        await sql`update budget.execution_line_items set monthly_amount=case reporting_month
          when 7 then ${july}::numeric else 220 - ${july}::numeric end
          where report_id in ('pair-2024-7','pair-2024-8')`.execute(db);
        await refresh();
        expect((await read()).meta).toEqual(observed.meta);
        await sql`rollback to savepoint reconciled`.execute(db);
      }
      await sql`update budget.execution_line_items set monthly_amount=0,ytd_amount=0 where report_id like 'pair-2024-%'`.execute(
        db
      );
      await refresh();
      expect((await read()).meta?.['populationChange']).toMatchObject({
        ...unknown,
        reportedArithmetic: {
          expenseChangeRon: '-1200',
          populationTermRon: '-120.00',
          perInhabitantTermRon: '-1080.00',
        },
      });
      await sql`rollback to savepoint reconciled`.execute(db);
      expect((await read()).meta).toEqual(observed.meta);
    }));

  it('uses the executive’s published annual cells and withholds a carried change', async () =>
    fixture(async (db) => {
      const series = populationTool(db);
      const read = () =>
        series.handler({ cui: '111', yearFrom: 2023, yearTo: 2024, explainPopulationChange: true });
      await sql`create table budget.scope_periods_execution_both
        partition of budget.scope_periods_execution for values from (2023) to (2025)`.execute(db);
      const run = (
        await sql<{ run_id: string }>`insert into etl.load_runs(source_id,target_table)
        values ('population-fixture','budget.scope_periods') returning run_id`.execute(db)
      ).rows[0]!.run_id;
      await sql`insert into budget.reporting_calendar(calendar_version,stream,report_type,report_family,
        reporting_year,months,valid_from,listing_sha256,source_url)
        select repeat(v,64),'execution',${detailed},'detailed',y,array[12],now(),
          repeat(v,64),'https://fixture.invalid/calendar' from (values (2023,'b'),(2024,'c')) a(y,v)`.execute(
        db
      );
      await sql`insert into budget.scope_periods(stream,reporting_year,report_id,report_type,report_family,
          entity_cui,main_creditor_cui,budget_sector_id,reporting_month,calendar_version,source_url,
          xml_sha256,parser_version,configuration_version,membership_sha256,admission_sha256,build_run_id,
          observation,financially_admitted,continuity,is_latest_present,interval_start_month,months_covered,
          is_monthly,is_interval,is_quarterly,is_latest_ytd,is_year_end,quarter_span_months)
        select 'execution',y,'population-'||y,${detailed},'detailed','111','111',2,12,repeat(v,64),
          'https://fixture.invalid/'||y,repeat(v,64),'fixture','fixture',repeat(v,64),repeat(v,64),
          ${run}::bigint,'values',true,'first',true,1,12,false,true,false,true,true,12
        from (values (2023,'b'),(2024,'c')) a(y,v)`.execute(db);
      await sql`delete from budget.execution_line_items where entity_cui='111' and reporting_year in (2023,2024)`.execute(
        db
      );
      await sql`insert into budget.execution_line_items
          (report_id,line_key,line_order,reporting_year,reporting_month,entity_cui,report_type,main_creditor_cui,
           budget_sector_id,account_category,functional_code,economic_code,ytd_amount,monthly_amount,
           is_monthly,is_quarterly,is_yearly,quarter)
        select 'population-'||y,'line',1,y,12,'111',${detailed},'111',2,'ch','65','10',1000,1000,true,false,true,4
        from (values (2023),(2024)) a(y)`.execute(db);
      await sql`refresh materialized view budget.mv_execution_reported_annual`.execute(db);
      expect((await read()).meta?.['populationChange']).toMatchObject({
        components: null,
        reason: 'population_basis_not_aligned',
      });
      await setSourcePopulation(db);
      expect((await read()).meta?.['populationChange']).toMatchObject({
        changeInPersons: '-20',
        components: { populationRon: '-225.00', perInhabitantRon: '225.00' },
      });
      await sql`update core.population_annual set population=100,reference_year=2023,source_year_min=2023,
        source_year_max=2023,carried_count=1 where applied_year=2024 and
        territory_id=(select territory_id from core.public_entities where cui='111')`.execute(db);
      expect((await read()).meta?.['populationChange']).toEqual({
        components: null,
        reason: 'carried_population',
      });
    }));

  it('keeps the series and its latest-period link inside the requested years', async () =>
    fixture(async (db) => {
      await sql`refresh materialized view budget.mv_execution_reported_annual`.execute(db);
      const series = tool(db, 'get_budget_timeseries');
      const both = await series.handler({ cui: '111' });
      expect(both.items).toMatchObject([
        {
          periodLabel: '2023',
          annualEvidence: { status: 'unknown', reason: 'no_matching_periods' },
        },
        {
          periodLabel: '2024',
          annualEvidence: { status: 'unknown', reason: 'no_matching_periods' },
        },
      ]);
      const earlier = await series.handler({ cui: '111', yearTo: 2023 });
      expect(earlier.items).toEqual(both.items?.slice(0, 1));
      expect(new URL(earlier.link!).searchParams.get('year')).toBe('2023');
      const later = await series.handler({ cui: '111', yearFrom: 2024 });
      expect(later.items).toEqual(both.items?.slice(1));
      const absent = await series.handler({ cui: '111', year: 2025 });
      expect(absent.items).toEqual([]);
      expect(absent.link).toBeUndefined();
    }));
}
