import { Decimal } from 'decimal.js';
import { english, say } from './format.js';

/** Decimal source values remain strings until exact decimal arithmetic. */
export const Amount = Decimal.clone({ precision: 60, rounding: Decimal.ROUND_HALF_UP });

export const amount = (value: unknown): Decimal | null =>
  typeof value === 'string' && /^[+-]?\d{1,40}(?:\.\d{1,18})?$/u.test(value)
    ? new Amount(value)
    : null;

export function digits(value: Decimal, decimals?: number, sign = false): string {
  const raw = decimals === undefined ? value.toFixed() : value.toFixed(decimals);
  const [whole = '', fraction] = raw.split('.');
  const prefix = sign && value.gt(0) ? '+' : '';
  return (
    prefix +
    whole.replace('-', '−').replace(/\B(?=(\d{3})+(?!\d))/gu, english() ? ',' : '.') +
    (fraction ? (english() ? '.' : ',') + fraction : '')
  );
}

export function exact(value: Decimal | null): string {
  return value === null ? '—' : digits(value) + say(' lei', ' RON');
}

/** One scale per column. Exact values remain accessible on every row. */
export function magnitude(max: Decimal): { scale: Decimal; unit: string } {
  const size = max.abs();
  if (size.gte('1000000000'))
    return { scale: new Amount('1000000000'), unit: say('mld. lei', 'bn RON') };
  if (size.gte('1000000')) return { scale: new Amount('1000000'), unit: say('mil. lei', 'm RON') };
  if (size.gte('1000')) return { scale: new Amount('1000'), unit: say('mii lei', 'k RON') };
  return { scale: new Amount(1), unit: say('lei', 'RON') };
}

export function scaled(value: Decimal, scale: Decimal, sign = false): string {
  const result = value.div(scale);
  if (result.isZero()) return '0';
  if (result.abs().lt('0.005'))
    return (result.lt(0) ? '−' : sign ? '+' : '') + say('<0,01', '<0.01');
  return digits(result, Math.min(2, result.decimalPlaces()), sign);
}
