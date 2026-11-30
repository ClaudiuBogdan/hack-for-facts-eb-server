/**
 * What the money-build contract grain (PROC-KB0Z) answers: the scope fields it applies, the
 * breakdown dimensions it serves, and the shapes. Its own module so routing
 * (`combinations.ts`) and the usecases can decide without importing the source's core.
 */

import type { AnalysisScope } from './analysis-scope.js';

/** Scope fields this source does not answer yet: refused, never answered without them. */
const UNSERVED: readonly (readonly [keyof AnalysisScope, string])[] = [
  ['supplierRegion', 'supplier geography'],
  ['supplierCounty', 'supplier geography'],
  ['supplierSiruta', 'supplier geography'],
  ['buyerRegion', 'buyer region'],
  ['buyerSiruta', 'buyer SIRUTA'],
  ['status', 'status'],
  ['q', 'title search'],
  ['valueMin', 'value bounds'],
  ['valueMax', 'value bounds'],
];

/** Why the money-build contract grain cannot answer this scope, or undefined. */
export const caMoneyExclusion = (scope: AnalysisScope): string | undefined => {
  const field = UNSERVED.find(([key]) => scope[key] !== undefined);
  return field === undefined
    ? undefined
    : `${field[1]} is not available for contract awards from the money build yet`;
};

/** The breakdown dimensions this source serves (PROC-KB0Z slice b); the others abstain. */
export const CA_MONEY_DIMENSIONS: ReadonlySet<string> = new Set([
  'authority',
  'supplier',
  'cpvDivision',
  'cpvGroup',
  'cpvClass',
  'cpvCategory',
  'cpvCode',
  'procedureType',
  'buyerCounty',
]);

/**
 * The shapes the money-build contract grain answers (stats, the anchor series and the served
 * breakdowns); the others abstain in the usecases, so routing never refuses them on this
 * source's account.
 */
export const caMoneyServes = (
  shape: string,
  measure: string | undefined,
  dimension?: string
): boolean =>
  shape === 'stats' ||
  (shape === 'series' && measure !== 'distinctSuppliers' && measure !== 'distinctAuthorities') ||
  (shape === 'breakdown' && dimension !== undefined && CA_MONEY_DIMENSIONS.has(dimension));
