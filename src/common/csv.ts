/** CSV text for spreadsheet programs. */
export const CSV_UTF8_BOM = '\uFEFF';

function normalizeCsvText(value: string): string {
  return value.replace(/\r\n|[\r\n\t]/g, ' ').trim();
}

function neutralizeSpreadsheetFormula(value: string): string {
  return /^[=+\-@]/.test(value) ? `'${value}` : value;
}

function escapeCsvCell(value: string): string {
  const needsQuoting =
    value.includes(',') || value.includes('"') || value.includes('\n') || value.includes('\r');

  if (!needsQuoting) {
    return value;
  }

  return `"${value.replace(/"/g, '""')}"`;
}

export function toCsvCell(value: string | number | boolean | null | undefined): string {
  const normalized = value === null || value === undefined ? '' : normalizeCsvText(String(value));

  return escapeCsvCell(neutralizeSpreadsheetFormula(normalized));
}

export function toCsvRow(
  values: readonly (string | number | boolean | null | undefined)[]
): string {
  return values.map((value) => toCsvCell(value)).join(',');
}
