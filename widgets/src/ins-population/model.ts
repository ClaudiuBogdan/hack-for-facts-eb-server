import { layers, type Layer } from './borders.gen.js';
import { isRecord, record, text } from '../lib/card.js';
import { say } from '../lib/format.js';
import { Amount, amount, digits } from '../lib/precise.js';

import type { ToolEnvelope } from '../lib/bootstrap.js';
import type { Decimal } from 'decimal.js';

export interface Area {
  code: string;
  name: string;
  before: Decimal | null;
  after: Decimal | null;
  delta: Decimal | null;
  percent: Decimal | null;
}
export interface MapView {
  parent: Area;
  rows: Area[];
  from: number;
  to: number;
  revision: string;
  link?: string;
  layer: Layer | undefined;
  missingShapes: number;
  missingRows: number;
}

function readPair(raw: unknown): Area | undefined {
  if (!isRecord(raw)) return;
  const before = amount(raw['before']),
    after = amount(raw['after']);
  const code = text(raw['code']),
    name = text(raw['name']);
  if (
    !code ||
    !name ||
    !['before', 'after'].every(
      (key) => raw[key] === null || (typeof raw[key] === 'string' && /^\d{1,40}$/u.test(raw[key]))
    )
  )
    return;
  const delta = before !== null && after !== null ? after.minus(before) : null;
  const percent = delta !== null && before?.gt(0) ? delta.times(100).div(before) : null;
  if (
    raw['changePct'] !== undefined &&
    (percent === null
      ? raw['changePct'] !== null
      : !amount(raw['changePct'])?.eq(percent.toSignificantDigits(8)))
  )
    return;
  return { code, name, before, after, delta, percent };
}

export function mapView(output: ToolEnvelope): MapView | undefined {
  const q = record(output.query),
    m = record(output.meta);
  const parent = readPair(m['parent']);
  const from = q['fromYear'],
    to = q['toYear'];
  const code = q['countyCode'] === undefined ? 'RO' : text(q['countyCode']);
  const main = code === 'RO';
  const revision = text(m['revisionId']);
  if (
    !output.ok ||
    output.kind !== 'ins_population_change' ||
    m['datasetCode'] !== 'POP107D' ||
    m['unit'] !== 'persons' ||
    m['basis'] !== 'domicile_january_1' ||
    m['scope'] !== (main ? 'county' : 'locality') ||
    !parent ||
    parent.code !== code ||
    !/^[A-Z]{1,2}$/u.test(code) ||
    !/^[1-9]\d{0,18}$/u.test(revision) ||
    typeof from !== 'number' ||
    typeof to !== 'number' ||
    !Number.isInteger(from) ||
    !Number.isInteger(to) ||
    from < 1000 ||
    from >= to ||
    to > 9999 ||
    !Array.isArray(output.items) ||
    !output.items.length ||
    output.items.length > 128 ||
    m['returned'] !== output.items.length
  )
    return;
  const rows: Area[] = [],
    seen = new Set<string>();
  const valid = main ? /^[A-Z]{1,2}$/u : /^[1-9]\d{0,7}$/u;
  for (const raw of output.items) {
    const row = readPair(raw);
    if (!row || !valid.test(row.code) || seen.has(row.code) || row.code === parent.code) return;
    seen.add(row.code);
    rows.push(row);
  }
  const paired = rows.filter((row) => row.delta !== null);
  if (
    m['paired'] !== paired.length ||
    m['zeroBase'] !== paired.filter((r) => r.before?.isZero()).length
  )
    return;
  const layer = layers[code];
  const missingShapes = layer ? rows.filter((r) => !layer.paths[r.code]).length : rows.length;
  const missingRows = layer ? Object.keys(layer.paths).filter((id) => !seen.has(id)).length : 0;
  return {
    parent,
    rows,
    revision,
    from,
    to,
    layer,
    missingRows,
    missingShapes,
    ...(output.link ? { link: output.link } : {}),
  };
}

/** The change is never defined from a zero base. Thresholds use the unrounded ratio. */
export function band(pct: Decimal | null): string {
  if (pct === null) return 'na';
  if (pct.isZero()) return 'eq';
  return (pct.gt(0) ? 'g' : 'd') + (pct.abs().gte(5) ? '3' : pct.abs().gte(2) ? '2' : '1');
}

export function percentLabel(value: Decimal | null): string {
  if (value === null) return '—';
  const magnitude = value.abs();
  let places = 2;
  // Keep the side of a colour break legible when rounding would land on the break.
  while (places < 6) {
    const v = magnitude.toDecimalPlaces(places);
    if (v.eq(magnitude) || !(v.eq(0) || v.eq(2) || v.eq(5))) break;
    places++;
  }
  if (!value.isZero() && magnitude.toDecimalPlaces(places).isZero()) {
    return (value.gt(0) ? '+' : '−') + say('<0,01%', '<0.01%');
  }
  return digits(value, places, true) + '%';
}

export function sortChange(a: Area, b: Area, descending: boolean): number {
  if (a.percent === null || b.percent === null) {
    if (a.percent !== b.percent) return a.percent === null ? 1 : -1;
  } else {
    const diff = a.percent.comparedTo(b.percent);
    if (diff) return descending ? -diff : diff;
  }
  return a.name.localeCompare(b.name, 'ro') || a.code.localeCompare(b.code);
}

export function compatible(overview: MapView, selected: Area, detail: MapView): boolean {
  const same = (a: Decimal | null, b: Decimal | null) =>
    a === null ? b === null : b !== null && a.eq(b);
  return (
    overview.parent.code === 'RO' &&
    detail.parent.code === selected.code &&
    overview.from === detail.from &&
    overview.to === detail.to &&
    overview.revision === detail.revision &&
    same(selected.before, detail.parent.before) &&
    same(selected.after, detail.parent.after)
  );
}

export function differenceFromParent(view: MapView): boolean {
  return (['before', 'after'] as const).some((key) => {
    const total = view.parent[key];
    if (
      total === null ||
      view.rows.some((row) => row[key] === null) ||
      view.missingRows ||
      view.missingShapes
    )
      return false;
    return !view.rows.reduce((sum, r) => sum.plus(r[key] ?? 0), new Amount(0)).eq(total);
  });
}
