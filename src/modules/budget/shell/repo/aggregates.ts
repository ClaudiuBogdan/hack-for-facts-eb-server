/**
 * Budget repository — AGGREGATES (codebase plan §WP5): the classification
 * aggregate over ONE pruned fact leaf (invariant 1 of `budget-repo.ts`, the
 * FACT path) and the UAT and county heatmaps that roll the summary MVs up to
 * canonical territories (invariant 2). Moved out of the `makeBudgetRepo`
 * closure unchanged; the closure state it used arrives as the shared context.
 */
import { sql, type RawBuilder } from 'kysely';
import { err, ok, type Result } from 'neverthrow';

import {
  type ApiError,
  type FilterInput,
  databaseError,
  invalidInput,
  toConditionBuilders,
  publishedAnnualPopulation,
} from '@/modules/shared/index.js';

import { isPerCapita } from './analytics.js';
import {
  AGG_LIMIT_MAX,
  COMPLETE_AGGREGATE_GUARD,
  DECIMAL_MONEY_PATTERN,
  composeAnd,
  execMvTable,
  metricColumn,
  type BudgetRepoContext,
  type Db,
} from './budget-repo-shared.js';
import { countyExecutiveCuiSql } from './county-executive.js';
import {
  EXEC_CORE_FIELDS,
  amountRange,
  execGatePredicates,
  needsCoreJoin,
  periodTuple,
  transferExclusion,
  wantsExcludeTransfers,
} from './fact-predicates.js';
import {
  fieldOf,
  normalizeFundingSourceCodes,
  omitFields,
  prepareFundingFactFilter,
  resolveExecutionGate,
} from './filter-helpers.js';
import { singleYearMoneyFactor } from './money-factor.js';
import {
  readServableCodes,
  servableFactFilter,
  servableReportFilter,
} from './servable-entities.js';
import { EXECUTION_AMOUNT_COLUMN, EXECUTION_REPORT_TYPE_LABELS } from '../../core/constants.js';
import { BUDGET_FACT_VIRTUAL_FIELDS, budgetFactKernelSpec } from '../../core/filters.js';

import type {
  ComparisonAxis,
  ComparisonGroup,
  ClassificationAggregateQuery,
  CountyHeatmapPoint,
  HeatmapQuery,
  UatHeatmapPoint,
} from '../../core/types.js';

export const makeAggregateReads = (ctx: BudgetRepoContext) => {
  const { db, options, fundingMap } = ctx;

  // ───────────────────────────────────────────────────────────────────────────
  // classification aggregate (FACT path; ONE pruned leaf)
  // ───────────────────────────────────────────────────────────────────────────

  const readGroups = async (
    q: ClassificationAggregateQuery,
    paired?: Db
  ): Promise<Result<readonly ComparisonGroup[], ApiError>> => {
    const gateR = resolveExecutionGate(q.filter, {
      reportType: 'EXECUTION_DETAILED',
      accountCategory: 'EXPENSE',
      frequency: 'YEAR',
    });
    if (gateR.isErr()) return err(gateR.error);
    const gate = gateR.value;
    if (
      q.complete !== true &&
      (!Number.isInteger(q.limit) || q.limit < 1 || q.limit > AGG_LIMIT_MAX)
    ) {
      return err(
        invalidInput(`classification limit must be between 1 and ${String(AGG_LIMIT_MAX)}`, 'limit')
      );
    }
    if (q.complete === true && q.limit !== 50) {
      return err(
        invalidInput('complete classification mode does not accept a custom limit', 'limit')
      );
    }
    // Complete mode is an explicit, fail-closed capability. Its safety guard is
    // server-owned so clients neither duplicate nor silently drift from it.
    const limit = q.complete === true ? COMPLETE_AGGREGATE_GUARD : q.limit;

    // Normalization for a classification aggregate: per-capita has NO bucket-grain
    // population, so it is rejected; TOTAL_EURO / PERCENT_GDP apply a single-year
    // scalar multiplier (a classification aggregate must scope to ONE year so the
    // factor is well-defined). The multiplier is applied in SQL (numeric-exact).
    if (isPerCapita(q.normalization)) {
      return err(
        invalidInput(
          'per-capita normalization is not defined for a classification aggregate',
          'normalization'
        )
      );
    }
    if (q.normalization !== 'TOTAL' && gate.years.eq === undefined) {
      return err(
        invalidInput(
          'non-TOTAL normalization requires a single reportingYear (eq)',
          'reportingYear'
        )
      );
    }
    if (q.minAmount !== undefined && !DECIMAL_MONEY_PATTERN.test(q.minAmount)) {
      return err(invalidInput('classification minimum amount must be a decimal', 'minAmount'));
    }
    if (q.maxAmount !== undefined && !DECIMAL_MONEY_PATTERN.test(q.maxAmount)) {
      return err(invalidInput('classification maximum amount must be a decimal', 'maxAmount'));
    }
    const rowMinAmount = fieldOf(q.filter, 'minAmount')?.['gte'];
    const rowMaxAmount = fieldOf(q.filter, 'maxAmount')?.['lte'];
    if (
      rowMinAmount !== undefined &&
      (typeof rowMinAmount !== 'string' || !DECIMAL_MONEY_PATTERN.test(rowMinAmount))
    ) {
      return err(invalidInput('row minimum amount must be a decimal', 'filter.minAmount'));
    }
    if (
      rowMaxAmount !== undefined &&
      (typeof rowMaxAmount !== 'string' || !DECIMAL_MONEY_PATTERN.test(rowMaxAmount))
    ) {
      return err(invalidInput('row maximum amount must be a decimal', 'filter.maxAmount'));
    }
    const money =
      gate.years.eq === undefined
        ? ok('1') // Only TOTAL reaches this branch; normalized ranges are rejected above.
        : await singleYearMoneyFactor(options.moneyFactors, q.normalization, gate.years.eq);
    if (money.isErr()) return err(money.error);
    const aggMult = money.value;

    let filter: FilterInput;
    try {
      filter = await servableFactFilter(paired ?? db, q.filter);
    } catch (error) {
      return err(databaseError('aggregateByClassification failed', error));
    }
    const { rest, conditions: reportConds } = servableReportFilter(filter);

    // The pair reader must not borrow a second connection for an unused mapping.
    const translated =
      rest['fundingSourceIds'] === undefined
        ? normalizeFundingSourceCodes(rest)
        : prepareFundingFactFilter(rest, (await fundingMap.load()).toStoredId);
    const physical = omitFields(translated, [...BUDGET_FACT_VIRTUAL_FIELDS]);
    const built = toConditionBuilders(budgetFactKernelSpec, physical);
    if (built.isErr()) return err(built.error);

    const conds: RawBuilder<unknown>[] = [...execGatePredicates(gate, 'eli'), ...built.value];
    conds.push(...reportConds);
    conds.push(...amountRange(q.filter, gate.frequency, 'eli'));
    const tuple = periodTuple(q.filter, gate.frequency, 'eli');
    if (tuple !== undefined) conds.push(tuple);
    if (wantsExcludeTransfers(q.filter)) conds.push(transferExclusion('eli', gate.accountCategory));

    const amountCol = EXECUTION_AMOUNT_COLUMN[gate.frequency];
    // The normalized aggregate sum (multiplier applied in numeric SQL).
    const sumExpr = sql`(sum(eli.${sql.ref(amountCol)}) * ${aggMult}::numeric)`;
    const havingConds: RawBuilder<unknown>[] = [];
    if (q.minAmount !== undefined) {
      havingConds.push(sql`${sumExpr} >= ${q.minAmount}::numeric`);
    }
    if (q.maxAmount !== undefined) {
      havingConds.push(sql`${sumExpr} <= ${q.maxAmount}::numeric`);
    }

    const needsJoin = needsCoreJoin(q.filter, EXEC_CORE_FIELDS);
    try {
      let base = (paired ?? db).selectFrom('budget.execution_line_items as eli');
      if (needsJoin) {
        base = base
          .leftJoin('core.public_entities as e', 'e.cui', 'eli.entity_cui')
          .leftJoin('core.territories as t', 't.id', 'e.territory_id');
      }
      // Collapse the unwanted axis in SQL, before thresholds, sorting and the row cap.
      const functional = q.groupBy !== 'economic' && q.groupBy !== 'total';
      const economic = q.groupBy !== 'functional' && q.groupBy !== 'total';
      const dimensions = [
        ...(functional ? ['eli.functional_code' as const] : []),
        ...(economic ? ['eli.economic_code' as const] : []),
      ];
      const absent = sql<string | null>`null::text`;
      let query = base
        .select([
          (functional ? sql<string | null>`eli.functional_code` : absent).as('functional_code'),
          (functional ? sql<string | null>`max(eli.functional_name)` : absent).as(
            'functional_name'
          ),
          (economic ? sql<string | null>`eli.economic_code` : absent).as('economic_code'),
          (economic ? sql<string | null>`max(eli.economic_name)` : absent).as('economic_name'),
          sql<string>`${sumExpr}::text`.as('amount'),
          sql<string>`count(*)`.as('line_count'),
        ])
        .$if(paired !== undefined, (b) =>
          b.select([
            sql<number>`min(eli.reporting_month)`.as('first_end'),
            sql<number>`max(eli.reporting_month)`.as('last_end'),
            sql<boolean>`(
            (${functional} and (count(eli.functional_name) <> count(*) or min(eli.functional_name) <> max(eli.functional_name))) or
            (${economic} and (count(eli.economic_name) <> count(*) or min(eli.economic_name) <> max(eli.economic_name)))
          )`.as('uncertain_label'),
          ])
        )
        .where(composeAnd(conds));
      // An aggregate with no input rows must stay empty. A signed sum of zero is a value.
      if (dimensions.length > 0) query = query.groupBy(dimensions);
      else havingConds.push(sql`count(*) > 0`);
      if (havingConds.length > 0) query = query.having(composeAnd(havingConds));
      query = query.orderBy(sql`${sumExpr} desc nulls last`);
      for (const column of dimensions) query = query.orderBy(column, 'asc');
      const rows = await query.limit(q.complete === true ? limit + 1 : limit).execute();
      if (q.complete === true && rows.length > limit) {
        return err(
          invalidInput(
            `classification aggregate exceeds the ${String(limit)}-row completeness guard`,
            'limit'
          )
        );
      }
      return ok(
        rows.map((r) => ({
          functionalCode: r.functional_code,
          functionalName: r.functional_name,
          economicCode: r.economic_code,
          economicName: r.economic_name,
          amount: r.amount,
          lineCount: Number(r.line_count),
          ...(r.first_end !== undefined &&
            r.last_end !== undefined &&
            r.uncertain_label !== undefined && {
              firstEndMonth: r.first_end,
              lastEndMonth: r.last_end,
              uncertainLabel: r.uncertain_label,
            }),
        }))
      );
    } catch (error) {
      return err(databaseError('aggregateByClassification failed', error));
    }
  };

  // ───────────────────────────────────────────────────────────────────────────
  // UAT/county heatmaps (MV → canonical territory rollups)
  // ───────────────────────────────────────────────────────────────────────────

  const uatHeatmap = async (
    q: HeatmapQuery
  ): Promise<Result<readonly UatHeatmapPoint[], ApiError>> => {
    const reportLabel = EXECUTION_REPORT_TYPE_LABELS[q.reportType];
    const col = metricColumn(q.metric);
    const money = await singleYearMoneyFactor(options.moneyFactors, q.normalization, q.year);
    if (money.isErr()) return err(money.error);
    const multiplier = money.value;
    const amountExpr = sql`sum(coalesce(mv.${sql.ref(col)},0)) * ${multiplier}::numeric`;
    try {
      const result = await sql<{
        territory_id: number;
        entity_cui: string;
        uat_name: string;
        siruta_code: string | null;
        county_code: string | null;
        county_name: string | null;
        region: string | null;
        amount: string;
        per_capita: string | null;
        population: number | null;
      }>`
        select
          territory.id as territory_id,
          territory.uat_code as entity_cui,
          territory.name as uat_name,
          territory.siruta_code,
          territory.county_code,
          territory.county_name,
          territory.region,
          (${amountExpr})::text as amount,
          case
            when ${options.moneyFactors === undefined || q.normalization !== 'PERCENT_GDP'} and population.population > 0
              then ((${amountExpr}) / population.population)::text
            else null
          end as per_capita,
          population.population
        from core.territories territory
        left join ${publishedAnnualPopulation} population on population.territory_id=territory.id and population.applied_year=${q.year}
        inner join ${sql.table(execMvTable('YEAR'))} mv
          on mv.entity_cui = territory.uat_code
          and mv.year = ${q.year}
          and mv.report_type = ${reportLabel}
        where territory.uat_code is not null and territory.privacy_class='public'
        group by
          territory.id,
          territory.uat_code,
          territory.name,
          territory.siruta_code,
          territory.county_code,
          territory.county_name,
          territory.region,
          population.population
        order by territory.id asc
      `.execute(db);
      const servable = await readServableCodes(
        db,
        result.rows.map((row) => row.entity_cui)
      );
      const rows = result.rows.filter((row) => servable.has(row.entity_cui));
      return ok(
        rows.map((row) => ({
          territoryId: row.territory_id,
          entityCui: row.entity_cui,
          uatName: row.uat_name,
          sirutaCode: row.siruta_code,
          countyCode: row.county_code,
          countyName: row.county_name,
          region: row.region,
          year: q.year,
          amount: row.amount,
          perCapita: row.per_capita,
          population: row.population,
        }))
      );
    } catch (error) {
      return err(databaseError('uatHeatmap failed', error));
    }
  };

  const countyHeatmap = async (
    q: HeatmapQuery
  ): Promise<Result<readonly CountyHeatmapPoint[], ApiError>> => {
    const reportLabel = EXECUTION_REPORT_TYPE_LABELS[q.reportType];
    const col = metricColumn(q.metric);
    const money = await singleYearMoneyFactor(options.moneyFactors, q.normalization, q.year);
    if (money.isErr()) return err(money.error);
    const multiplier = money.value;
    try {
      // Map data is UAT-grain: join the entity CUI directly to the canonical
      // territory's uat_code. Joining every located public entity through
      // core.public_entities over-counts Bucharest and other institution-rich
      // counties. County population is the canonical county territory value,
      // not SUM(DISTINCT population), which deduplicates equal *values* rather
      // than territories and can double-count county + locality populations.
      const amountExpr = sql`sum(coalesce(mv.${sql.ref(col)},0)) * ${multiplier}::numeric`;
      const rows = await sql<{
        county_code: string;
        county_name: string | null;
        county_entity_cui: string | null;
        amount: string;
        per_capita: string | null;
        population: number | null;
        entity_count: string;
      }>`
        with county_info as (
          select distinct on (territory.county_code)
            territory.county_code,
            territory.county_name,
            ${countyExecutiveCuiSql(sql`territory.county_code`)} as county_entity_cui,
            (
              select selected.population
              from core.territories candidate
              join ${publishedAnnualPopulation} selected on selected.territory_id=candidate.id and selected.applied_year=${q.year}
              where candidate.county_code = territory.county_code and candidate.level='county' and candidate.privacy_class='public'
            )::int as population
          from core.territories territory
          where territory.county_code is not null and territory.privacy_class='public'
          order by
            territory.county_code,
            territory.county_name nulls last,
            territory.id
        )
        select
          county.county_code,
          county.county_name,
          county.county_entity_cui,
          (${amountExpr})::text as amount,
          case
            when ${options.moneyFactors === undefined || q.normalization !== 'PERCENT_GDP'} and county.population > 0
              then ((${amountExpr}) / county.population)::text
            else null
          end as per_capita,
          county.population,
          count(distinct mv.entity_cui)::text as entity_count
        from county_info county
        left join core.territories territory
          on territory.county_code = county.county_code and territory.privacy_class='public'
        left join ${sql.table(execMvTable('YEAR'))} mv
          on mv.entity_cui = territory.uat_code
          and mv.year = ${q.year}
          and mv.report_type = ${reportLabel}
        group by
          county.county_code,
          county.county_name,
          county.county_entity_cui,
          county.population
        having count(mv.entity_cui) > 0
        order by (${amountExpr}) desc nulls last, county.county_code asc
      `.execute(db);
      return ok(
        rows.rows.map((r) => ({
          countyCode: r.county_code,
          countyName: r.county_name,
          countyEntityCui: r.county_entity_cui,
          year: q.year,
          amount: r.amount,
          perCapita: r.per_capita,
          population: r.population,
          entityCount: Number(r.entity_count),
        }))
      );
    } catch (error) {
      return err(databaseError('countyHeatmap failed', error));
    }
  };

  const readClassificationPair = async (
    from: FilterInput,
    to: FilterInput,
    axis: ComparisonAxis
  ): Promise<
    Result<{ from: readonly ComparisonGroup[]; to: readonly ComparisonGroup[] }, ApiError>
  > => {
    try {
      return await db
        .transaction()
        .setIsolationLevel('repeatable read')
        .setAccessMode('read only')
        .execute(async (trx) => {
          const read = (filter: FilterInput) =>
            readGroups(
              { filter, groupBy: axis, normalization: 'TOTAL', limit: 50, complete: true },
              trx
            );
          const first = await read(from);
          if (first.isErr()) return err(first.error);
          const second = await read(to);
          if (second.isErr()) return err(second.error);
          return ok({ from: first.value, to: second.value });
        });
    } catch (error) {
      return err(databaseError('readClassificationPair failed', error));
    }
  };

  return {
    aggregateByClassification: (q: ClassificationAggregateQuery) => readGroups(q),
    readClassificationPair,
    uatHeatmap,
    countyHeatmap,
  };
};
