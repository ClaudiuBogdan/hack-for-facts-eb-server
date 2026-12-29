import { Decimal } from 'decimal.js';

import { formatCurrency, formatNumber, isDecimalString, say } from './format.js';

export const decimalAmount = (value: unknown): Decimal | null =>
  isDecimalString(value) ? new Decimal(value) : null;

export const formatBudgetAmount = (
  value: string | null | undefined,
  normalization: string,
  compact = false
): string => {
  if (!isDecimalString(value)) return 'N/A';
  if (normalization === 'PERCENT_GDP')
    return `${formatNumber(value, { significantDigits: 6 })}% ${say('PIB', 'GDP')}`;
  const amount = formatCurrency(value, {
    compact,
    currency: normalization.endsWith('EURO') ? 'EUR' : 'RON',
  });
  return normalization.startsWith('PER_CAPITA') ? `${amount} / ${say('loc.', 'person')}` : amount;
};

export const magnitudeScale = (amounts: readonly (Decimal | null)[]): Decimal =>
  amounts.reduce<Decimal>(
    (largest, value) => (value !== null && value.abs().gt(largest) ? value.abs() : largest),
    new Decimal(0)
  );

export const magnitudeWidth = (value: Decimal | null, largest: Decimal): string =>
  value === null || largest.isZero() ? '0' : value.abs().div(largest).mul(100).toFixed(1);

export const measure = (raw: unknown): string =>
  raw === 'INCOME'
    ? say('Venituri', 'Revenue')
    : raw === 'EXPENSE'
      ? say('Cheltuieli', 'Spending')
      : raw === 'BALANCE'
        ? say('Sold', 'Balance')
        : say('Valori', 'Amounts');

export function normalizedUnit(normalization: string): string {
  if (normalization === 'PERCENT_GDP') return say('% din PIB', '% of GDP');
  const money = normalization.endsWith('EURO') ? 'EUR' : 'RON';
  return money + (normalization.startsWith('PER_CAPITA') ? say('/loc.', '/person') : '');
}
