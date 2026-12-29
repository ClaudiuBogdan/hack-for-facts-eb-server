import { say } from './format.js';
import { text } from './card.js';

type Row = Record<string, unknown>;
export function classification(row: Row, names = false): string {
  return ['functional', 'economic']
    .map((axis) => (names ? text(row[axis + 'Name']) : '') || text(row[axis + 'Code']))
    .filter(Boolean)
    .join(' · ');
}

export const classificationTitle = (q: Row): string => {
  const category =
    q['accountCategory'] === 'INCOME' ? say('Venituri', 'Revenue') : say('Cheltuieli', 'Spending');
  if (q['groupBy'] === 'total') return category;
  if (q['groupBy'] === 'economic') return category + say(' pe categorii', ' by category');
  if (q['groupBy'] === 'functional') return category + say(' pe domenii', ' by area');
  return category + say(' pe clasificații', ' by classification');
};
export const reportName = (report: unknown): string => {
  switch (report) {
    case 'EXECUTION_DETAILED':
      return say('Execuție detaliată', 'Detailed execution');
    case 'EXECUTION_AGG_PRINCIPAL':
      return say('Ordonator principal · agregat', 'Principal authority · aggregate');
    case 'EXECUTION_AGG_SECONDARY':
      return say('Ordonator secundar · agregat', 'Secondary authority · aggregate');
    default:
      return text(report) || say('Raport nespecificat', 'Report unspecified');
  }
};
export const transferLabel = (q: Row): string =>
  q['excludeTransfers'] === true
    ? say('fără codurile de transfer', 'transfer codes excluded')
    : say('cu transferuri', 'transfers included');

export function classificationFilters(q: Row): [string, string][] {
  const filters: [string, string][] = [];
  for (const axis of ['functional', 'economic']) {
    const codes = q[axis + 'Codes'],
      prefix = text(q[axis + 'Prefix']);
    const label =
      axis === 'functional' ? say('Funcțional', 'Functional') : say('Economic', 'Economic');
    if (Array.isArray(codes)) filters.push([label, codes.map(text).filter(Boolean).join(', ')]);
    if (prefix) filters.push([label, 'Prefix ' + prefix]);
  }
  return filters;
}
