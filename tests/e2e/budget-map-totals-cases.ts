/**
 * Budget maps over the stored yearly totals: when they may answer in place of the budget lines, and that they
 * answer the same. Real DDL; the rows are committed, because the reader opens its own snapshot and the races
 * need a second connection. Everything is removed again at the end.
 */
import { sql, Kysely, PostgresDialect } from 'kysely';
import { afterAll, beforeAll, describe, expect } from 'vitest';

import { cleanFilter } from '@/modules/budget/core/legacy-analytics/clean.js';
import { makeLegacyAnalyticsRepo } from '@/modules/budget/shell/repo/legacy-analytics-repo.js';
import {
  makeBudgetMapRepo,
  mapAnalyticsSql,
} from '@/modules/budget/shell/repo/map-analytics-repo.js';

import type { LegacyAnalyticsFilter } from '@/modules/budget/core/legacy-analytics/types.js';
import type { ProdDatabase } from '@/modules/shared/index.js';
import type pg from 'pg';

const DETAILED = 'Executie bugetara detaliata';
const PRINCIPAL = 'Executie bugetara agregata la nivel de ordonator principal';
/** The compared years this file uses; the suite's own rows are in 2023 and 2024. */
const YEARS = [2019, 2020, 2021];
const REFRESH = '2026-12-20T10:00:00Z';
const TOTALS = 'anaf-extranet:read-models';
/** The two names under which a load of the budget lines is recorded. */
const LOADS = ['budget.execution_line_items', 'budget.execution_line_items:partial'];

export function registerBudgetMapTotalsCases(
  it: (name: string, run: () => Promise<void>) => void,
  world: () => { readonly db: Kysely<ProdDatabase>; readonly pool: pg.Pool } | undefined
): void {
  const db = (): Kysely<ProdDatabase> => world()!.db;

  let lineNumber = 0;
  const line = async (
    year: number,
    entity: string,
    category: 'ch' | 'vn',
    amount: string,
    over: {
      readonly creditor?: string | null;
      readonly type?: string;
      readonly code?: string;
      readonly yearly?: boolean;
    } = {}
  ): Promise<void> => {
    lineNumber += 1;
    await sql`insert into budget.execution_line_items
      (report_id,line_key,line_order,reporting_year,reporting_month,entity_cui,report_type,main_creditor_cui,
       budget_sector_id,account_category,functional_code,economic_code,ytd_amount,is_yearly,is_monthly)
      values (${`totals-${String(lineNumber)}`},'line',1,${year},12,${entity},${over.type ?? PRINCIPAL},
        ${over.creditor === undefined ? '111' : over.creditor},2,${category},${over.code ?? '65.02'},'10',${amount}::numeric,
        ${over.yearly ?? true},${over.yearly === false})`.execute(db());
  };
  const refreshView = (): Promise<unknown> =>
    sql`refresh materialized view budget.mv_execution_reported_annual`.execute(db());
  const run = async (
    target: string,
    status: string,
    started: string,
    finished: string | null,
    source = 'anaf-extranet'
  ): Promise<string> =>
    (
      await sql<{
        run_id: string;
      }>`insert into etl.load_runs (source_id,target_table,status,started_at,finished_at)
        values (${source},${target},${status},${started}::timestamptz,${finished}::timestamptz)
        returning run_id`.execute(db())
    ).rows[0]!.run_id;
  /** A load that wrote a report of the year and noted this end (null: still running). */
  const load = async (
    year: number,
    finished: string | null,
    over: {
      readonly status?: string;
      readonly target?: string;
      readonly started?: string;
      /** The report is an admitted one of the whole year, and it declares zero. */
      readonly declaredZero?: true;
    } = {}
  ) => {
    const zero = over.declaredZero === true;
    const id = await run(
      over.target ?? 'budget.execution_line_items:partial',
      over.status ?? 'succeeded',
      over.started ?? '2026-12-20T09:00:00Z',
      finished
    );
    await sql`insert into budget.scope_periods
      (stream,reporting_year,report_id,report_type,report_family,entity_cui,main_creditor_cui,budget_sector_id,
       reporting_month,calendar_version,source_url,xml_sha256,parser_version,configuration_version,membership_sha256,
       admission_sha256,build_run_id,observation,financially_admitted,continuity,is_latest_present,is_monthly,
       is_interval,is_quarterly,is_latest_ytd,is_year_end)
      values ('execution',${year},${`stamp-${id}`},${PRINCIPAL},'main-creditor',${id},'111',2,1,repeat('b',64),
        'https://example.com/report',repeat('b',64),'fixture','fixture',repeat('b',64),repeat('b',64),${id}::bigint,
        ${zero ? 'declared-zero' : 'values'},${zero},'first',false,false,false,false,${zero},${zero})`.execute(
      db()
    );
  };
  const clearLoads = async (): Promise<void> => {
    await sql`delete from budget.scope_periods where calendar_version = repeat('b',64)`.execute(
      db()
    );
    await sql`delete from etl.load_runs
      where source_id in ('anaf-extranet','budget_official')`.execute(db());
  };

  /** A case of its own: it starts with current totals and no loads, and leaves no line behind. */
  const isolated = (name: string, work: () => Promise<void>): void => {
    it(name, async () => {
      const kept = lineNumber;
      await clearLoads();
      try {
        await work();
      } finally {
        await sql`delete from budget.execution_line_items where report_id like 'totals-%'
          and substring(report_id from 8)::int > ${kept}`.execute(db());
        await refreshView();
      }
    });
  };

  const query = (over: Partial<LegacyAnalyticsFilter> = {}, from = '2019', to = '2021') =>
    cleanFilter({
      account_category: 'ch',
      report_type: PRINCIPAL,
      report_period: { type: 'YEAR', selection: { interval: { start: from, end: to } } },
      ...over,
    })._unsafeUnwrap();
  /** The amounts of one institution's territory (Cluj county), by year. */
  const cluj = (
    rows: readonly { territoryCode: string | null; year: number; nominalAmount: string }[]
  ) => rows.filter((r) => r.territoryCode === 'CJ').map((r) => [r.year, r.nominalAmount]);

  const byHand = () => line(2020, '111', 'ch', '7.00');
  /** Which source answered, after `byHand` added a line that the stored totals do not have. */
  const source = async (
    over: Partial<LegacyAnalyticsFilter> = {},
    from?: string,
    to?: string
  ): Promise<string> => {
    const rows = (
      await makeBudgetMapRepo(db()).yearlyAmounts([query(over, from, to)], 'County')
    )._unsafeUnwrap()[0]!;
    const amount = cluj(rows).find(([year]) => year === 2020)?.[1];
    return amount === '200.00' ? 'totals' : amount === '207.00' ? 'lines' : String(amount);
  };

  /** A reader whose connection tells `after` about every statement it has finished, and the limit it ran under. */
  const observed = (
    after: (statement: string, limit: () => Promise<string>) => Promise<void>
  ): Kysely<ProdDatabase> =>
    new Kysely<ProdDatabase>({
      dialect: new PostgresDialect({
        pool: {
          connect: async () => {
            const client = await world()!.pool.connect();
            return {
              query: async (text: string, values: readonly unknown[]) => {
                const result = await client.query(text, [...values]);
                await after(text, async () => {
                  const shown = await client.query<{ statement_timeout: string }>(
                    'show statement_timeout'
                  );
                  return shown.rows[0]!.statement_timeout;
                });
                return result;
              },
              release: () => {
                client.release();
              },
            };
          },
          end: () => Promise.resolve(),
        } as unknown as pg.Pool,
      }),
    });

  describe('budget maps over the stored yearly totals', () => {
    beforeAll(async () => {
      if (world() === undefined) return;
      for (const year of [...YEARS, 2022, 2026]) {
        await sql`create table ${sql.table(`budget.scope_periods_execution_y${String(year)}`)}
          partition of budget.scope_periods_execution for values from (${sql.lit(year)}) to (${sql.lit(year + 1)})`.execute(
          db()
        );
        await sql`insert into budget.reporting_calendar
          (calendar_version,stream,report_type,report_family,reporting_year,months,valid_from,listing_sha256,source_url)
          values (repeat('b',64),'execution',${PRINCIPAL},'main-creditor',${year},array[1],now(),repeat('b',64),
            'https://example.com/listing')`.execute(db());
      }
      await line(2019, '111', 'ch', '100.10');
      await line(2019, '111', 'ch', '5.05', { creditor: '222' }); // a second creditor of the same institution
      await line(2019, '111', 'ch', '1000.00', { type: DETAILED });
      await line(2019, '111', 'vn', '50.00');
      await line(2020, '111', 'ch', '150.00');
      await line(2020, '111', 'ch', '50.00', { code: '68.05.02' });
      await line(2020, '222', 'vn', '70.00'); // income only: no expense line for the year ...
      await line(2020, '222', 'ch', '30.00', { yearly: false }); // ... but one for a month
      await line(2021, '222', 'ch', '25.00', { creditor: null });
      await line(2021, '222', 'ch', '-25.00', { creditor: null }); // add up to zero, no creditor
      await line(2021, '333', 'ch', '9.00'); // no territory
      await line(2026, '111', 'ch', '1.00');
      await refreshView();
    });

    afterAll(async () => {
      if (world() === undefined) return;
      await clearLoads();
      await sql`delete from budget.execution_line_items where report_id like 'totals-%'`.execute(
        db()
      );
      await sql`refresh materialized view budget.mv_execution_reported_annual with no data`.execute(
        db()
      );
      for (const year of [...YEARS, 2022, 2026])
        await sql`drop table ${sql.table(`budget.scope_periods_execution_y${String(year)}`)}`.execute(
          db()
        );
    });

    isolated('answers the same rows from the totals as from the lines', async () => {
      const filters: Partial<LegacyAnalyticsFilter>[] = [
        {},
        { account_category: 'vn' },
        { report_type: undefined },
        { report_type: DETAILED },
        { main_creditor_cui: '222' },
        { account_category: 'vn', main_creditor_cui: '222' }, // spending only: no income line
        { is_territorial_executive: true },
        { entity_cuis: ['222', '333'] },
        { county_codes: ['CJ'] },
      ];
      let compared = 0;
      for (const over of filters)
        for (const granularity of ['UAT', 'County'] as const) {
          const read = async (fromTotals: boolean) =>
            (
              await mapAnalyticsSql(query(over), granularity, () => undefined, fromTotals).execute(
                db()
              )
            ).rows.map(({ observation_count: _count, ...row }) => row);
          const lines = await read(false);
          expect(await read(true)).toEqual(lines);
          compared += lines.length;
        }
      expect(compared).toBeGreaterThan(30);
    });

    isolated(
      'keeps "no value" for income only, and zero for lines that add up to zero',
      async () => {
        await run(TOTALS, 'succeeded', REFRESH, REFRESH);
        const rows = (
          await makeBudgetMapRepo(db()).yearlyAmounts([query()], 'County')
        )._unsafeUnwrap()[0]!;
        expect(
          rows.filter((r) => r.territoryCode === 'IS').map((r) => [r.year, r.nominalAmount])
        ).toEqual([[2021, '0.00']]);
        const stored = await sql<{ total_expense: string }>`select total_expense::text
        from budget.mv_execution_reported_annual where year = 2020 and entity_cui = '222'`.execute(
          db()
        );
        expect(stored.rows).toEqual([{ total_expense: '0' }]);
      }
    );

    isolated('reads the totals only when no load can be newer than they are', async () => {
      await byHand();
      const minutesBefore = (minutes: number): string =>
        new Date(Date.parse(REFRESH) - minutes * 60_000).toISOString();
      const DEAD = '2026-12-14T10:38:09Z';
      const after = '2026-12-20T11:00:00Z';
      const good = () => run(TOTALS, 'succeeded', REFRESH, REFRESH);
      const cases: readonly [string, string, () => Promise<unknown>][] = [
        ['no refresh on record', 'lines', () => Promise.resolve()],
        ['a refresh and no load', 'totals', good],
        [
          'the refresh the comparison was made after',
          'totals',
          () => run(TOTALS, 'succeeded', '2026-12-14T10:38:10.494Z', REFRESH),
        ],
        [
          'a refresh before it',
          'lines',
          () => run(TOTALS, 'succeeded', '2026-12-14T10:38:09Z', REFRESH),
        ],
        [
          'a partial refresh',
          'lines',
          () => run(`${TOTALS}:partial`, 'succeeded', REFRESH, REFRESH),
        ],
        ['a failed refresh', 'lines', () => run(TOTALS, 'failed', REFRESH, REFRESH)],
        [
          'a failed refresh after a good one, no load since',
          'totals',
          async () => {
            await good();
            await run(TOTALS, 'failed', after, after);
          },
        ],
        [
          'a refresh still running after a load',
          'lines',
          async () => {
            await good();
            await load(2020, '2026-12-20T10:30:00Z');
            await run(TOTALS, 'running', after, null);
          },
        ],
        [
          'a partial refresh after a load',
          'lines',
          async () => {
            await good();
            await load(2020, '2026-12-20T10:30:00Z');
            await run(`${TOTALS}:partial`, 'succeeded', after, after);
          },
        ],
        [
          'a load that ended ten minutes before',
          'totals',
          async () => {
            await good();
            await load(2020, minutesBefore(10));
          },
        ],
        [
          'a load that ended nine minutes before',
          'lines',
          async () => {
            await good();
            await load(2020, minutesBefore(9));
          },
        ],
        [
          'a failed load that left its lines',
          'lines',
          async () => {
            await good();
            await load(2020, after, { status: 'failed' });
          },
        ],
        [
          'a load without an end',
          'lines',
          async () => {
            await good();
            await load(2020, null, { status: 'running' });
          },
        ],
        [
          'a load without an end that wrote a report days before',
          'lines',
          async () => {
            await good();
            await load(2020, null, { status: 'running', started: '2026-12-15T00:00:00Z' });
          },
        ],
        [
          'a new load of a year that is not asked for',
          'lines', // it can have removed lines of any year
          async () => {
            await good();
            await load(2022, after);
          },
        ],
        [
          'a year that is asked for, written under another name',
          'lines',
          async () => {
            await good();
            await load(2020, after, { target: 'another name' });
          },
        ],
        [
          'a year that is not asked for, written under another name',
          'totals',
          async () => {
            await good();
            await load(2022, after, { target: 'another name' });
          },
        ],
        // From here on: loads that left no stamp on any report.
        ...LOADS.flatMap((target): [string, string, () => Promise<unknown>][] => [
          [
            `${target}, ended after the refresh`,
            'lines',
            () => good().then(() => run(target, 'succeeded', after, after)),
          ],
          [
            `${target}, failed after the refresh`,
            'lines',
            () => good().then(() => run(target, 'failed', after, after)),
          ],
          [
            `${target}, ended nine minutes before`,
            'lines',
            () => good().then(() => run(target, 'succeeded', minutesBefore(20), minutesBefore(9))),
          ],
          [
            `${target}, ended ten minutes before`,
            'totals',
            () => good().then(() => run(target, 'succeeded', minutesBefore(20), minutesBefore(10))),
          ],
          [
            `${target}, began 25 hours before the refresh and ended after it`,
            'lines',
            () => good().then(() => run(target, 'succeeded', minutesBefore(25 * 60), after)),
          ],
          [
            `${target}, the earlier of two that began in the same minute ended after the refresh`,
            'lines',
            async () => {
              await good();
              await run(target, 'succeeded', '2026-12-20T09:30:00Z', '2026-12-20T10:30:00Z');
              await run(target, 'succeeded', '2026-12-20T09:30:30Z', '2026-12-20T09:40:00Z');
            },
          ],
          [
            `${target}, running since before the refresh`,
            'lines',
            () => good().then(() => run(target, 'running', minutesBefore(25 * 60), null)),
          ],
          [
            `${target}, running since the compared refresh`,
            'lines',
            () => good().then(() => run(target, 'running', '2026-12-14T10:38:10Z', null)),
          ],
          [
            `${target}, given up after the compared refresh`,
            'lines',
            () => good().then(() => run(target, 'abandoned', '2026-12-14T10:38:10Z', after)),
          ],
          [
            `${target}, dead since before the compared refresh`,
            'totals',
            () => good().then(() => run(target, 'running', DEAD, null)),
          ],
          [
            `${target}, dead since before the compared refresh, closed now`,
            'totals',
            () => good().then(() => run(target, 'abandoned', DEAD, after)),
          ],
          [
            `${target}, from before the compared refresh, failed after this one`,
            'lines',
            () => good().then(() => run(target, 'failed', DEAD, after)),
          ],
        ]),
        ...(
          [
            ['budget.commitment_line_items', 'anaf-extranet'],
            ['anaf-extranet:execution-output-audit', 'anaf-extranet'], // follows every refresh
            ['budget.execution_releases', 'budget_official'],
            ['budget.execution_line_items', 'budget_official'],
          ] as const
        ).map(([target, source]): [string, string, () => Promise<unknown>] => [
          `${source}, ${target}: not a load of these lines`,
          'totals',
          () => good().then(() => run(target, 'succeeded', after, after, source)),
        ]),
      ];
      for (const [name, expected, arrange] of cases) {
        await clearLoads();
        await arrange();
        expect(await source(), name).toBe(expected);
      }

      await clearLoads();
      await good();
      expect(await source({}, '2019', '2026'), 'a year that was not compared').toBe('lines');
      expect(await source({ exclude: { economic_prefixes: ['51'] } }), 'an exclusion').toBe(
        'lines'
      );
      expect(await source({ report_type: undefined }), 'every report type').toBe('totals');
    });

    for (const target of LOADS)
      isolated(
        `does not show an amount that a load without a stamp removed: ${target}`,
        async () => {
          const amounts = async () =>
            cluj(
              (await makeBudgetMapRepo(db()).yearlyAmounts([query()], 'County'))._unsafeUnwrap()[0]!
            );
          await byHand();
          await refreshView();
          await run(TOTALS, 'succeeded', REFRESH, REFRESH);
          expect(await amounts()).toContainEqual([2020, '207.00']);
          await sql`delete from budget.execution_line_items
          where report_id = ${`totals-${String(lineNumber)}`}`.execute(db());
          await run(target, 'succeeded', '2026-12-20T11:00:00Z', '2026-12-20T11:01:00Z');
          expect(await amounts()).toContainEqual([2020, '200.00']);
        }
      );

    isolated('says when the totals are not current, and only then', async () => {
      const told: (string | undefined)[] = [];
      const repo = makeBudgetMapRepo(db(), {
        onTotalsNotUsed: (error) => told.push(error?.message),
      });
      await run(TOTALS, 'succeeded', REFRESH, REFRESH);
      (await repo.yearlyAmounts([query()], 'County'))._unsafeUnwrap();
      (await repo.yearlyAmounts([query()], 'County', true))._unsafeUnwrap(); // only the lines may answer
      (await repo.yearlyAmounts([query({}, '2019', '2026')], 'County'))._unsafeUnwrap(); // a year that was not compared
      expect(told).toEqual([]);
      await load(2020, '2026-12-20T11:00:00Z');
      (await repo.yearlyAmounts([query(), query()], 'County'))._unsafeUnwrap();
      expect(told).toEqual([undefined]);
    });

    isolated('gives up a check that has to wait, and reads the lines', async () => {
      await byHand();
      await run(TOTALS, 'succeeded', REFRESH, REFRESH);
      const told: (string | undefined)[] = [];
      const other = await world()!.pool.connect();
      const began = Date.now();
      try {
        await other.query('begin');
        await other.query('lock table etl.load_runs in access exclusive mode');
        const rows = (
          await makeBudgetMapRepo(db(), {
            onTotalsNotUsed: (error) => told.push(error?.message),
          }).yearlyAmounts([query()], 'County')
        )._unsafeUnwrap()[0]!;
        expect(cluj(rows)).toContainEqual([2020, '207.00']);
        expect(Date.now() - began).toBeLessThan(3000);
      } finally {
        await other.query('rollback');
        other.release();
      }
      expect(told).toEqual(['The stored budget totals could not be checked']);
    });

    isolated('gives every read its 30 seconds, whether the check passed or failed', async () => {
      await run(TOTALS, 'succeeded', REFRESH, REFRESH);
      for (const failing of [false, true]) {
        const limits: string[] = [];
        const reader = observed(async (statement, limit) => {
          const check = statement.includes('etl.load_runs');
          if (check && failing) throw new Error('no answer');
          if (check || statement.includes('territory_code')) limits.push(await limit());
        });
        (
          await makeBudgetMapRepo(reader).yearlyAmounts([query(), query()], 'County')
        )._unsafeUnwrap();
        expect(limits).toEqual(failing ? ['30s', '30s'] : ['1s', '30s', '30s']);
      }
    });

    isolated('reads the lines and says so when the check itself is not possible', async () => {
      await byHand();
      await run(TOTALS, 'succeeded', REFRESH, REFRESH);
      const told: (string | undefined)[] = [];
      await sql`alter table etl.load_runs rename to load_runs_away`.execute(db());
      try {
        const rows = (
          await makeBudgetMapRepo(db(), {
            onTotalsNotUsed: (error) => told.push(error?.message),
          }).yearlyAmounts([query(), query({ account_category: 'vn' })], 'County')
        )._unsafeUnwrap();
        expect(cluj(rows[0]!)).toContainEqual([2020, '207.00']);
        expect(cluj(rows[1]!)).toEqual([[2019, '50.00']]);
      } finally {
        await sql`alter table etl.load_runs_away rename to load_runs`.execute(db());
      }
      expect(told).toEqual(['The stored budget totals could not be checked']);
    });

    isolated('does not see a load that commits after the check or between two series', async () => {
      const share = [query({ functional_codes: ['68.05.02'] }), query()];
      for (const moment of ['etl.load_runs', '"eli"."functional_code"']) {
        await clearLoads();
        await refreshView();
        await run(TOTALS, 'succeeded', REFRESH, REFRESH);
        const before = (
          await makeBudgetMapRepo(db()).yearlyAmounts(share, 'County')
        )._unsafeUnwrap();
        let loads = 0;
        const reader = observed(async (statement) => {
          if (!statement.includes(moment) || loads > 0) return;
          loads += 1;
          // The whole load: new lines, its stamp, and a refresh of the totals, all committed.
          await line(2020, '111', 'ch', '1000.00', { code: '68.05.02' });
          await load(2020, '2026-12-20T12:00:00Z');
          await sql`refresh materialized view concurrently budget.mv_execution_reported_annual`.execute(
            db()
          );
          await run(TOTALS, 'succeeded', '2026-12-20T13:00:00Z', '2026-12-20T13:07:00Z');
        });
        const during = (
          await makeBudgetMapRepo(reader).yearlyAmounts(share, 'County')
        )._unsafeUnwrap();
        expect(loads, moment).toBe(1);
        expect(during, moment).toEqual(before);
        const next = (await makeBudgetMapRepo(db()).yearlyAmounts(share, 'County'))._unsafeUnwrap();
        for (const series of [0, 1]) {
          const amount = (rows: typeof next) =>
            Number(cluj(rows[series]!).find(([year]) => year === 2020)![1]);
          expect(amount(next) - amount(before), moment).toBe(1000);
        }
      }
    });

    isolated('a chart does not see a load that commits after the check either', async () => {
      await run(TOTALS, 'succeeded', REFRESH, REFRESH);
      const chart = async (reader: Kysely<ProdDatabase>) =>
        (await makeLegacyAnalyticsRepo(reader).legacyExecutionAggregate(query({}, '2019', '2022')))
          ._unsafeUnwrap()
          .rows.map((r) => [r.year, r.amount]);
      const before = await chart(db());
      expect(before.map(([year]) => year)).toEqual([2019, 2020, 2021]);
      let loads = 0;
      const reader = observed(async (statement) => {
        if (!statement.includes('etl.load_runs') || loads > 0) return;
        loads += 1;
        // 2022 arrives: one institution spent, another one declares zero. The totals know neither.
        await line(2022, '111', 'ch', '5.00');
        await load(2022, '2026-12-20T12:00:00Z', { declaredZero: true });
      });
      expect(await chart(reader)).toEqual(before);
      expect(loads).toBe(1);
      expect(await chart(db())).toEqual([...before, [2022, '5.00']]);
    });

    isolated(
      'sends the statements for the lines, without a check, when only the lines may answer',
      async () => {
        await run(TOTALS, 'succeeded', REFRESH, REFRESH);
        const sent = async (linesOnly: boolean) => {
          const statements: string[] = [];
          const reader = observed((statement) => {
            statements.push(statement);
            return Promise.resolve();
          });
          await makeBudgetMapRepo(reader).yearlyAmounts([query()], 'UAT', linesOnly);
          return statements.filter((statement) => statement.includes('budget.'));
        };
        expect(await sent(true)).toEqual([
          mapAnalyticsSql(query(), 'UAT', () => undefined).compile(db()).sql,
        ]);
        expect((await sent(false)).join()).toContain('budget.mv_execution_reported_annual');
      }
    );

    isolated('checks the years of every series, not only of the first', async () => {
      await byHand();
      await run(TOTALS, 'succeeded', REFRESH, REFRESH);
      await load(2020, '2026-12-20T11:00:00Z', { target: 'another name' }); // seen by its stamp only
      const [, second] = (
        await makeBudgetMapRepo(db()).yearlyAmounts(
          [query({}, '2019', '2019'), query({}, '2020', '2020')],
          'County'
        )
      )._unsafeUnwrap();
      expect(cluj(second!)).toEqual([[2020, '207.00']]);
    });

    isolated('gives a failed read as an error, without a second try from the lines', async () => {
      await run(TOTALS, 'succeeded', REFRESH, REFRESH);
      let reads = 0;
      const told: (string | undefined)[] = [];
      const reader = observed((statement) => {
        if (!statement.includes('territory_code')) return Promise.resolve();
        reads += 1;
        return Promise.reject(Object.assign(new Error('canceled'), { code: '57014' }));
      });
      const read = await makeBudgetMapRepo(reader, {
        onTotalsNotUsed: (error) => told.push(error?.message),
      }).yearlyAmounts([query()], 'County');
      expect(read._unsafeUnwrapErr().type).toBe('Timeout');
      expect(reads).toBe(1);
      expect(told).toEqual([]);
    });

    isolated(
      'refuses an amount that is not a number, also when it comes through the totals',
      async () => {
        await line(2019, '111', 'ch', 'NaN');
        await refreshView();
        await run(TOTALS, 'succeeded', REFRESH, REFRESH);
        let reads = 0;
        const reader = observed((statement) => {
          if (statement.includes('territory_code')) reads += 1;
          return Promise.resolve();
        });
        const read = await makeBudgetMapRepo(reader).yearlyAmounts([query(), query()], 'County');
        expect(read._unsafeUnwrapErr()).toEqual({
          type: 'ServiceUnavailable',
          message: 'Selected map amounts are incomplete or invalid',
        });
        expect(reads).toBe(1); // the next series is not read any more
      }
    );
  });
}
