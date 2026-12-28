/** Each year is normalized before interval aggregation; incomplete territories stay null. */
import { err, ok, type Result } from 'neverthrow';

import { invalidInput, serviceUnavailable, type ApiError } from '@/modules/shared/index.js';

import { cleanFilter } from './clean.js';
import { legacyDecimal } from './decimal.js';
import { loadMoneyContext } from './money-context.js';
import { computeCpiFactors, resolveNormalizationPlan, resultAxis } from './normalize.js';
import { exactYearMoneyMultipliers } from './yearly-multipliers.js';

import type {
  BudgetMapInput,
  BudgetMapPopulationSource,
  BudgetMapRepo,
  BudgetMapResult,
  BudgetMapYear,
} from './map-types.js';
import type { FactorSource } from './ports.js';
import type { LegacyAggregateQuery, NormalizationPlan } from './types.js';
import type { Decimal } from 'decimal.js';

export interface BudgetMapDeps {
  readonly repo: BudgetMapRepo;
  readonly factors: FactorSource;
  readonly population: BudgetMapPopulationSource;
}

const positiveDecimal = (value: string | null | undefined): Decimal | null => {
  if (value == null || !/^\d+(?:\.\d+)?$/.test(value)) return null;
  const decimal = legacyDecimal(value);
  return decimal.isFinite() && decimal.gt(0) ? decimal : null;
};

/** The values of each filter, in order. Their amounts come from one state of the data. */
export const budgetMapValues = async (
  deps: BudgetMapDeps,
  input: BudgetMapInput
): Promise<Result<readonly BudgetMapResult[], ApiError>> => {
  const series: { readonly query: LegacyAggregateQuery; readonly plan: NormalizationPlan }[] = [];
  for (const filter of input.filters) {
    const query = cleanFilter(filter);
    if (query.isErr()) return err(query.error);
    const plan = resolveNormalizationPlan(filter);
    if (plan.showPeriodGrowth)
      return err(
        invalidInput('Period growth cannot be aggregated into a map interval', 'show_period_growth')
      );
    series.push({ query: query.value, plan });
  }
  const amounts = await deps.repo.yearlyAmounts(
    series.map(({ query }) => query),
    input.granularity,
    input.linesOnly
  );
  if (amounts.isErr()) return err(amounts.error);
  // Factors and population use connections of their own, so they wait until the snapshot is closed.
  const results: BudgetMapResult[] = [];
  for (const [index, { query, plan }] of series.entries()) {
    const rows = amounts.value[index];
    if (rows === undefined) return err(serviceUnavailable('Selected map amounts are incomplete'));
    const result = await normalizeBudgetMapYears(deps, {
      rows,
      plan,
      ...(query.aggregateMinAmount === undefined ? {} : { minimum: query.aggregateMinAmount }),
      ...(query.aggregateMaxAmount === undefined ? {} : { maximum: query.aggregateMaxAmount }),
    });
    if (result.isErr()) return err(result.error);
    results.push(result.value);
  }
  return ok(results);
};

/** Shared exact-year calculation for execution, commitments and selected groups. */
export const normalizeBudgetMapYears = async (
  deps: Pick<BudgetMapDeps, 'factors' | 'population'>,
  input: {
    readonly rows: readonly BudgetMapYear[];
    readonly plan: NormalizationPlan;
    readonly minimum?: string;
    readonly maximum?: string;
  }
): Promise<Result<BudgetMapResult, ApiError>> => {
  const { rows, plan } = input;
  if (
    rows.some(
      (row) => typeof row.nominalAmount !== 'string' || !/^-?\d+(?:\.\d+)?$/.test(row.nominalAmount)
    )
  )
    return err(serviceUnavailable('Selected map amounts are incomplete or invalid'));
  const mapped = rows.filter((row) => row.coverage === 'mapped');
  const context = await loadMoneyContext(deps.factors, plan);
  if (context.isErr()) return err(context.error);
  const years = [...new Set(mapped.map((row) => row.year))];
  const multipliers = new Map<number, Decimal>();
  // Missing exact-year factors are coverage gaps for that year. Adapter/manifest
  // failures above still fail the request; a corrupt factor set is not a data gap.
  for (const year of years) {
    const multiplier = exactYearMoneyMultipliers(plan, context.value, [year], 'cpi-base-year');
    if (multiplier.isOk()) {
      const value = multiplier.value.get(year);
      if (value !== undefined) multipliers.set(year, value);
    }
  }
  const populations =
    plan.mode === 'per_capita' ? await deps.population.annualUnions(mapped) : ok([]);
  if (populations.isErr()) return err(populations.error);
  const populationByKey = new Map<string, Decimal | null>();
  for (const row of populations.value) {
    const key = `${row.territoryCode}:${String(row.year)}`;
    if (populationByKey.has(key)) return err(serviceUnavailable('Ambiguous annual map population'));
    populationByKey.set(key, positiveDecimal(row.population));
  }
  const totals = new Map<string, { amount: Decimal; missingYears: Set<number> }>();
  const seen = new Set<string>();
  for (const row of mapped) {
    const code = row.territoryCode;
    if (code === null) return err(serviceUnavailable('Map territory identity is unavailable'));
    const key = `${code}:${String(row.year)}`;
    if (seen.has(key)) return err(serviceUnavailable('Duplicate map territory/year'));
    seen.add(key);
    const total = totals.get(code) ?? { amount: legacyDecimal(0), missingYears: new Set<number>() };
    const multiplier = multipliers.get(row.year);
    const population = plan.mode === 'per_capita' ? populationByKey.get(key) : legacyDecimal(1);
    if (multiplier === undefined || population == null) total.missingYears.add(row.year);
    else
      total.amount = total.amount.plus(
        legacyDecimal(row.nominalAmount).mul(multiplier).div(population)
      );
    totals.set(code, total);
  }
  const cpiBaseYear =
    context.value.cpiIndex === undefined
      ? null
      : (computeCpiFactors(context.value.cpiIndex)?.baseYear ?? null);
  const unit = resultAxis(plan, cpiBaseYear).unit;
  const baseYearFx =
    plan.mode !== 'percent_gdp' &&
    plan.inflationAdjusted &&
    plan.currency !== 'RON' &&
    cpiBaseYear !== null;
  return ok({
    unit: baseYearFx ? `${unit} (FX ${String(cpiBaseYear)})` : unit,
    values: [...totals].map(([territoryCode, total]) => {
      // User decision: limits apply to the final territory result, in its output
      // unit, after all selected institutions/years and normalization.
      const outsideBounds =
        (input.minimum !== undefined && total.amount.lt(input.minimum)) ||
        (input.maximum !== undefined && total.amount.gt(input.maximum));
      const status =
        total.missingYears.size > 0
          ? 'unavailable'
          : outsideBounds
            ? 'outside_bounds'
            : 'available';
      return {
        territoryCode,
        value: status === 'available' ? total.amount.toFixed() : null,
        status,
        missingYears: [...total.missingYears].sort((a, b) => a - b),
      };
    }),
    years: rows,
    populations: populations.value,
  });
};
