import { legacyDecimal } from './legacy-analytics/decimal.js';

import type { AnnualEvidence, BudgetSeriesPoint } from './types.js';

const validMonth = (month: number) => Number.isInteger(month) && month >= 1 && month <= 12;
const sourceMonth = (e?: AnnualEvidence) =>
  e?.status === 'source_only' && validMonth(e.sourceThroughMonth) ? e.sourceThroughMonth : null;
const mixedMonths = (e?: AnnualEvidence) =>
  e?.status === 'different_endpoints' &&
  validMonth(e.earliestMonth) &&
  validMonth(e.latestMonth) &&
  e.earliestMonth < e.latestMonth;

// The money input can retain SQL scale. Keep cents exact and leave headroom
// for both population multiplications under the pinned 40-digit policy.
const money = /^-?[0-9]{1,17}(?:\.[0-9]{1,2}0*)?$/u;
const people = /^[1-9][0-9]{0,8}$/u;
const annual = (point: BudgetSeriesPoint) =>
  point.period.month === null &&
  point.period.quarter === null &&
  point.periodLabel === String(point.period.year);
// Consistent reported numbers only. The source periods remain unverified.
const reconciled = (point: BudgetSeriesPoint) =>
  point.monthlyReconciled === true &&
  point.annualEvidence?.status === 'unknown' &&
  point.annualEvidence.reason === 'no_matching_periods';
const missing = (reason: string) => ({ components: null, reason });

/** Symmetric midpoint identity for the two reported amounts. Use the exact
 * inputs. A carried population is not another observation for this purpose. */
export function populationChange(points: readonly BudgetSeriesPoint[], from: number, to: number) {
  const first = points.filter((p) => p.period.year === from);
  const last = points.filter((p) => p.period.year === to);
  const a = first[0],
    b = last[0];
  if (
    a === undefined ||
    b === undefined ||
    first.length !== 1 ||
    last.length !== 1 ||
    from >= to ||
    !annual(a) ||
    !annual(b)
  )
    return missing('missing_or_ambiguous_endpoint');
  const ma = sourceMonth(a.annualEvidence),
    mb = sourceMonth(b.annualEvidence);
  if (ma === null || ma !== mb) {
    const reported = reportedArithmetic(a, b, from, to);
    return {
      ...missing('reporting_endpoints_not_aligned'),
      periodEvidence:
        mixedMonths(a.annualEvidence) || mixedMonths(b.annualEvidence)
          ? 'mixed_months_within_year'
          : ma === null || mb === null
            ? 'source_month_unverified'
            : 'different_months_between_years',
      ...(reported !== undefined && { reportedArithmetic: reported }),
    };
  }
  return midpoint(a, b, from, to);
}

/** Kept apart from the strict result. Absent unless every check passes. */
function reportedArithmetic(a: BudgetSeriesPoint, b: BudgetSeriesPoint, from: number, to: number) {
  if (!reconciled(a) || !reconciled(b)) return undefined;
  const split = midpoint(a, b, from, to);
  if (split.components === null || split.provisionalPopulation) return undefined;
  return {
    method: split.method,
    fromYear: from,
    toYear: to,
    expenseChangeRon: split.recordedExpenseChangeRon,
    populationTermRon: split.components.populationRon,
    perInhabitantTermRon: split.components.perInhabitantRon,
    caution:
      'Recorded totals and 1 January domicile counts. Monthly sums reconcile for both years. Complete years, comparable coverage and causes remain unverified. Rounding goes to the per-person term.',
  };
}

function midpoint(a: BudgetSeriesPoint, b: BudgetSeriesPoint, from: number, to: number) {
  const p = a.appliedPopulation,
    q = b.appliedPopulation;
  if (
    typeof a.amount !== 'string' ||
    typeof b.amount !== 'string' ||
    !money.test(a.amount) ||
    !money.test(b.amount)
  )
    return missing('amount_unavailable');
  if (p == null || q == null || !people.test(p.persons) || !people.test(q.persons))
    return missing('population_unavailable');
  if (p.carriedCount !== 0 || q.carriedCount !== 0) return missing('carried_population');
  // Similar constituent counts cannot establish a stable set of places.
  if (
    p.calculation !== 'SOURCE' ||
    q.calculation !== 'SOURCE' ||
    p.sourceYearMin !== from ||
    p.sourceYearMax !== from ||
    q.sourceYearMin !== to ||
    q.sourceYearMax !== to
  )
    return missing('population_basis_not_aligned');
  const before = legacyDecimal(a.amount),
    after = legacyDecimal(b.amount);
  const left = legacyDecimal(p.persons),
    right = legacyDecimal(q.persons);

  const delta = after.minus(before);
  // One division avoids rounding either annual rate first. Assign any
  // residual ban to the second term so the two amounts add back to the total.
  const persons = right.minus(left);
  const population = persons
    .mul(before.mul(right).plus(after.mul(left)))
    .div(left.mul(right).mul(2))
    .toDecimalPlaces(2);
  return {
    method: 'symmetric_midpoint',
    changeInPersons: persons.toFixed(),
    recordedExpenseChangeRon: delta.toFixed(),
    components: {
      populationRon: population.toFixed(2),
      perInhabitantRon: delta.minus(population).toFixed(2),
    },
    provisionalPopulation: p.provisionalCount > 0 || q.provisionalCount > 0,
    basis:
      'Domicile population on 1 January. Arithmetic only. Source months do not establish full years. Per-inhabitant term includes any rounding remainder.',
  };
}
