/// <reference lib="es2023.intl" />
/**
 * Romanian display formatting for MCP App widgets.
 *
 * Mirrors the client's `src/lib/utils.ts` conventions (ro-RO Intl formatters,
 * compact "K" → "mii" fixup, 'N/A' for missing values). Display-only — amounts
 * are passed to Intl as decimal strings to preserve precision.
 */

export const isDecimalString = (value: unknown): value is `${number}` =>
  typeof value === 'string' && /^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:e[+-]?\d+)?$/iu.test(value);

const usableNumber = (value: unknown): value is number | `${number}` =>
  typeof value === 'number' ? Number.isFinite(value) : isDecimalString(value);

const formatterCache = new Map<string, Intl.NumberFormat>();

// Formatting is also used in the DOM-free regression tests.
export const english = (): boolean =>
  (globalThis as { document?: { documentElement: { lang: string } } }).document?.documentElement
    .lang === 'en';
export const locale = (): string => (english() ? 'en-GB' : 'ro-RO');
export const say = (ro: string, en: string): string => (english() ? en : ro);

const numberFormatter = (options: Intl.NumberFormatOptions): Intl.NumberFormat => {
  const key = locale() + JSON.stringify(options);
  let formatter = formatterCache.get(key);
  if (formatter === undefined) {
    formatter = new Intl.NumberFormat(locale(), options);
    formatterCache.set(key, formatter);
  }
  return formatter;
};

/** Compact notation's "K" is not Romanian — the site renders "mii". */
const fixCompactRomanian = (formatted: string): string => formatted.replace(/\sK$/, ' mii');

export const formatCurrency = (
  amount: string | number | null | undefined,
  options: { compact?: boolean; currency?: string } = {}
): string => {
  if (!usableNumber(amount)) return 'N/A';
  const formatted = numberFormatter({
    style: 'currency',
    currency: options.currency ?? 'RON',
    minimumFractionDigits: 0,
    maximumFractionDigits: options.compact === true ? 1 : 2,
    ...(options.compact === true && { notation: 'compact' as const }),
  }).format(amount);
  return fixCompactRomanian(formatted);
};

export const formatNumber = (
  value: string | number | null | undefined,
  options: { compact?: boolean; significantDigits?: number } = {}
): string => {
  if (!usableNumber(value)) return 'N/A';
  const formatted = numberFormatter({
    maximumFractionDigits: options.compact === true ? 1 : 2,
    ...(options.significantDigits !== undefined && {
      maximumSignificantDigits: options.significantDigits,
    }),
    ...(options.compact === true && { notation: 'compact' as const }),
  }).format(value);
  return fixCompactRomanian(formatted);
};

export const formatDate = (value: string | null | undefined): string => {
  if (value === null || value === undefined || value === '') return 'N/A';
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return value;
  return date.toLocaleDateString(locale(), {
    year: 'numeric',
    month: 'short',
    day: 'numeric',
    timeZone: 'UTC',
  });
};

/** Escape untrusted text for interpolation into innerHTML templates. */
export const esc = (value: unknown): string =>
  String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
