import { err, type Result } from 'neverthrow';

import {
  invalidInput,
  isWithheldOrganizationIdentifier,
  parseCuiLiteral,
  type ApiError,
} from '@/modules/shared/index.js';

import type { AnnualEvidence } from './types.js';

export interface ExpensePeers {
  readonly year: number;
  readonly countyCodes?: readonly string[];
  readonly regions?: readonly string[];
  readonly minPopulation?: number;
  readonly maxPopulation?: number;
}

export interface ExpenseBenchmarkQuery extends ExpensePeers {
  readonly cui: string;
}

export interface ExpenseBenchmark {
  readonly beforePopulationFilters: number;
  readonly missingOrNonpositivePopulation: number;
  readonly eligible: number;
  readonly medianRonPerInhabitant: string | null;
  readonly target: {
    readonly cui: string;
    readonly rank: number;
    readonly tiedIncludingTarget: number;
    readonly expenseRon: string;
    readonly population: number;
    readonly ronPerInhabitant: string;
    readonly targetSourceMonths: AnnualEvidence;
  } | null;
}

export interface ExpenseBenchmarkReader {
  benchmarkExpenses(q: ExpenseBenchmarkQuery): Promise<Result<ExpenseBenchmark, ApiError>>;
}

// The target is a lookup over the eligible set, never a filter on the set.
export const expensePeerScope = (q: ExpensePeers) =>
  ({
    year: q.year,
    reportType: 'EXECUTION_DETAILED',
    frequency: 'YEAR',
    metric: 'EXPENSE',
    normalization: 'PER_CAPITA',
    isUat: true,
    isTerritorialExecutive: true,
    ...(q.countyCodes != null && { countyCodes: q.countyCodes.map((c) => c.trim().toUpperCase()) }),
    ...(q.regions != null && { regions: q.regions.map((r) => r.trim()) }),
    ...(q.minPopulation != null && { minPopulation: q.minPopulation }),
    ...(q.maxPopulation != null && { maxPopulation: q.maxPopulation }),
  }) as const;

export const benchmarkExpenses = async (
  repo: ExpenseBenchmarkReader,
  input: ExpenseBenchmarkQuery
) => {
  const cui = parseCuiLiteral(input.cui);
  if (cui === null || isWithheldOrganizationIdentifier(cui))
    return err(invalidInput('Expected a public authority CUI.', 'cui'));
  if (!Number.isInteger(input.year) || input.year < 1900 || input.year > 2300)
    return err(invalidInput('Expected a reporting year.', 'year'));
  for (const field of ['countyCodes', 'regions'] as const) {
    const labels = input[field];
    if (
      labels != null &&
      (labels.length === 0 ||
        labels.length > 16 ||
        labels.some((v) => v.trim().length === 0 || v.trim().length > 64))
    ) {
      return err(invalidInput('Expected 1 to 16 non-empty labels.', field));
    }
  }
  for (const field of ['minPopulation', 'maxPopulation'] as const) {
    const value = input[field];
    if (value != null && (!Number.isSafeInteger(value) || value <= 0 || value > 2147483647))
      return err(invalidInput('Expected a positive population in the supported range.', field));
  }
  if (
    input.minPopulation != null &&
    input.maxPopulation != null &&
    input.minPopulation > input.maxPopulation
  )
    return err(invalidInput('Minimum population exceeds maximum population.', 'minPopulation'));
  const scope = expensePeerScope(input);
  const result = await repo.benchmarkExpenses({ ...scope, cui });
  return result.map((value) => ({
    ...value,
    scope,
    peerSourceMonths: 'not_checked' as const,
    populationSourceYear: 'not_returned' as const,
  }));
};
