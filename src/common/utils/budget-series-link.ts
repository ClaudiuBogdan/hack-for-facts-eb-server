/** The service and the embedded card share the same entity-page selection. */
export const EXECUTION_REPORT_ROUTES = {
  EXECUTION_DETAILED: 'DETAILED',
  EXECUTION_AGG_PRINCIPAL: 'PRINCIPAL_AGGREGATED',
  EXECUTION_AGG_SECONDARY: 'SECONDARY_AGGREGATED',
} as const;

export const BUDGET_ENDPOINT = /^[1-9]\d{3}-(?:0[1-9]|1[0-2]|Q[1-4])$/u;

export function budgetSeriesPath(
  query: Readonly<Record<string, unknown>>,
  label: string
): string | undefined {
  const { cui, frequency, reportType, normalization, mainCreditorCui } = query;
  if (
    typeof cui !== 'string' ||
    !/^\d{1,10}$/u.test(cui) ||
    typeof reportType !== 'string' ||
    !Object.prototype.hasOwnProperty.call(EXECUTION_REPORT_ROUTES, reportType) ||
    typeof normalization !== 'string' ||
    !['TOTAL', 'TOTAL_EURO', 'PER_CAPITA', 'PER_CAPITA_EURO'].includes(normalization) ||
    (mainCreditorCui !== undefined &&
      (typeof mainCreditorCui !== 'string' || !/^\d{1,10}$/u.test(mainCreditorCui)))
  )
    return undefined;
  const mode = /^[1-9]\d{3}$/u.test(label)
    ? 'YEAR'
    : BUDGET_ENDPOINT.test(label)
      ? label.includes('Q')
        ? 'QUARTER'
        : 'MONTH'
      : undefined;
  if (mode === undefined || mode !== frequency) return undefined;
  const params = new URLSearchParams({
    period: mode,
    report_type: EXECUTION_REPORT_ROUTES[reportType as keyof typeof EXECUTION_REPORT_ROUTES],
    normalization: normalization.startsWith('PER_CAPITA') ? 'per_capita' : 'total',
    currency: normalization.endsWith('EURO') ? 'EUR' : 'RON',
    inflation_adjusted: 'false',
    show_period_growth: 'false',
  });
  if (mainCreditorCui !== undefined) params.set('main_creditor_cui', mainCreditorCui);
  params.set('year', label.slice(0, 4));
  if (mode === 'MONTH') params.set('month', label.slice(5));
  if (mode === 'QUARTER') params.set('quarter', label.slice(5));
  return `/entities/${cui.replace(/^0+(?=\d)/u, '')}?${params.toString()}`;
}
