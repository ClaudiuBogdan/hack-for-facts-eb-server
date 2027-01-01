/** Series pages, and the comparison of two geographies. */
import { sql } from 'kysely';

import {
  EurostatError,
  loadDataset,
  pageOf,
  type ProductRow,
  type Release,
  type Trx,
} from './release.js';
import {
  atPoints,
  memoKey,
  NO_SERIES,
  selectSeries,
  seriesTable,
  snapshotOf,
  targetOf,
  type Filters,
  type Selection,
  type Target,
} from './selection.js';
import { cautionsFor, comparePoints, incomparable } from '../../core/comparison.js';
import { periodSpans, toObservations } from '../../core/observations.js';
import { isDated, isWithin, rangeOf } from '../../core/periods.js';

import type { Memo } from './memo.js';
import type { Input, Observation, Responses, SeriesItem, SeriesLoaded } from '../../core/types.js';

/** Bounds what a page reads from the database; `MAX_BYTES` bounds what it returns. */
const MAX_CELLS = 10_000;
/** Below the 256 KiB of an MCP answer, with room for the fields around the list. */
const MAX_BYTES = 240 * 1024;

interface SeriesRow {
  readonly ordinal: number;
  readonly dimensions: Filters;
  readonly width: number;
  readonly cells: readonly (string | null)[];
}

/** The leading items that fit the byte budget. */
const fitting = <T>(items: readonly T[]): readonly T[] => {
  let bytes = 0;
  const end = items.findIndex((item) => {
    bytes += Buffer.byteLength(JSON.stringify(item)) + 1;
    return bytes > MAX_BYTES;
  });
  return end === -1 ? items : items.slice(0, end);
};

/** The asked periods, and the one run of cells that holds them all. */
interface Window {
  readonly periods: readonly string[];
  /** 0-based positions in the product's periods, ascending, one for each of `periods`. */
  readonly positions: readonly number[];
  readonly first: number;
  /** Cells read per series. More than `periods` when other frequencies lie between them. */
  readonly width: number;
}

const windowAt = (product: ProductRow, positions: readonly number[]): Window => {
  const first = positions[0] ?? 0;
  return {
    periods: positions.map((position) => product.periods[position] ?? ''),
    positions,
    first,
    width: (positions.at(-1) ?? first) - first + 1,
  };
};

const availablePeriods = (product: ProductRow): string =>
  periodSpans(product.periods)
    .map(({ first, last }) => (first === last ? first : `${first} to ${last}`))
    .join(', ');

const windowOf = (
  product: ProductRow,
  asked: Pick<Input, 'period' | 'fromPeriod' | 'toPeriod'>
): Window => {
  const { period, fromPeriod, toPeriod } = asked;
  const range = rangeOf(fromPeriod, toPeriod);
  if (range.isErr()) throw new EurostatError(400, range.error.message);
  if (period !== undefined) {
    if (range.value !== null)
      throw new EurostatError(400, 'Pass either period, or fromPeriod and toPeriod.');
    const position = product.periods.indexOf(period);
    if (position === -1)
      throw new EurostatError(
        400,
        `The dataset does not have that period. It has ${availablePeriods(product)}.`
      );
    return windowAt(product, [position]);
  }
  const days = range.value;
  const positions = [...product.periods.keys()].filter(
    (position) => days === null || isWithin(days, product.periods[position] ?? '')
  );
  if (positions.length === 0)
    throw new EurostatError(
      400,
      `The dataset has no period wholly inside that range. It has ${availablePeriods(product)}.`
    );
  return windowAt(product, positions);
};

const readSeries = async (
  trx: Trx,
  target: Target,
  selection: Selection,
  window: Window,
  page: { readonly after: number; readonly rows: number }
): Promise<readonly SeriesRow[]> => {
  const { first, width } = window;
  const cells =
    width === target.product.periods.length
      ? sql`s.cells`
      : sql`s.cells[(${first + 1}::int) : (${first + width}::int)]`;
  const { rows } = await sql<SeriesRow>`
    select s.ordinal, s.dimensions, cardinality(s.cells) as width, ${cells} as cells
    from ${seriesTable(target)}
    where ${selection} and s.ordinal > ${page.after}
    order by s.ordinal
    limit ${page.rows}`.execute(trx);
  return rows;
};

const observationsOf = (target: Target, window: Window, row: SeriesRow): readonly Observation[] => {
  if (row.width !== target.product.periods.length)
    throw new EurostatError(500, 'A stored series does not have one cell per period.');
  const cells = window.positions.map((position) => row.cells[position - window.first] ?? null);
  const read = toObservations(window.periods, cells, row.dimensions['freq']);
  if (read.isErr()) throw new EurostatError(500, read.error);
  return read.value;
};

type SeriesPage = Pick<SeriesLoaded, 'items' | 'next' | 'note'>;

const seriesPage = async (
  trx: Trx,
  target: Target,
  filters: Filters,
  window: Window,
  page: { readonly limit: number; readonly after: number }
): Promise<SeriesPage> => {
  const { limit, after } = page;
  const selection = await selectSeries(trx, target, filters);
  const size = Math.min(limit, Math.max(1, Math.floor(MAX_CELLS / window.width)));
  const rows = await readSeries(trx, target, selection, window, { after, rows: size + 1 });
  const items = fitting(
    rows.slice(0, size).map((row): SeriesItem => ({
      ordinal: row.ordinal,
      dimensions: row.dimensions,
      observations: observationsOf(target, window, row),
    }))
  );
  if (items.length === 0 && rows.length > 0)
    throw new EurostatError(
      413,
      'One series is too long for an answer. Pass a shorter range of fromPeriod and toPeriod.'
    );
  return {
    items,
    next: items.length < rows.length ? (items.at(-1)?.ordinal ?? null) : null,
    note: rows.length === 0 && after === 0 ? NO_SERIES : null,
  };
};

export const series = async (
  trx: Trx,
  release: Release,
  input: Input,
  memo: Memo
): Promise<Responses['series']> => {
  const page = pageOf(input);
  const loaded = await loadDataset(trx, release, input);
  if (loaded.answer !== null) return loaded.answer;
  const { dataset, product } = loaded;
  const target = targetOf(release, dataset.code, product, input);
  const filters = input.filters ?? {};
  const { period, fromPeriod, toPeriod } = input;
  const window = windowOf(product, input);
  const key = memoKey('series', target, filters, [
    period,
    fromPeriod,
    toPeriod,
    page.limit,
    page.after,
  ]);
  const found = await memo.through(key, () => seriesPage(trx, target, filters, window, page));
  const ranged = fromPeriod !== undefined || toPeriod !== undefined;
  return {
    ...dataset,
    ...snapshotOf(target),
    filters,
    ...(ranged && {
      range: {
        fromPeriod: fromPeriod ?? null,
        toPeriod: toPeriod ?? null,
        periods: periodSpans(window.periods),
        undated: product.periods.filter((name) => !isDated(name)),
      },
    }),
    ...found,
  };
};

export const compare = async (
  trx: Trx,
  release: Release,
  input: Input
): Promise<Responses['compare']> => {
  const loaded = await loadDataset(trx, release, input);
  if (loaded.answer !== null) return loaded.answer;
  const { dataset, product } = loaded;
  const target = targetOf(release, dataset.code, product, input);
  const filters = input.filters ?? {};
  const { peer } = input;

  if (!product.axes.includes('geo'))
    throw new EurostatError(422, 'The dataset has no geo axis, so geographies cannot be compared.');
  const open = product.axes.filter((axis) => filters[axis] === undefined);
  const base = filters['geo'];
  if (open.length > 0 || base === undefined)
    throw new EurostatError(400, `filters must pin every axis. Not pinned: ${open.join(', ')}.`);
  if (peer === undefined || peer === base)
    throw new EurostatError(400, 'peer must be a geo member other than the one in filters.');
  const refusal = incomparable(filters);
  if (refusal !== null) throw new EurostatError(422, refusal);
  const window = windowOf(product, { period: input.period });
  const peerFilters = { ...filters, geo: peer };
  await selectSeries(trx, target, filters);
  await selectSeries(trx, target, peerFilters);

  const both = atPoints(target, [filters, peerFilters]);
  const rows = await readSeries(trx, target, both, window, { after: 0, rows: 2 });
  const baseRow = rows.find((row) => row.dimensions['geo'] === base);
  const peerRow = rows.find((row) => row.dimensions['geo'] === peer);
  const absent = [
    ...(baseRow === undefined ? [base] : []),
    ...(peerRow === undefined ? [peer] : []),
  ];
  const observations =
    baseRow === undefined || peerRow === undefined
      ? []
      : comparePoints(
          observationsOf(target, window, baseRow),
          observationsOf(target, window, peerRow)
        );
  if (fitting(observations).length < observations.length)
    throw new EurostatError(413, 'One series is too long for an answer. Pass one period.');
  // `LTAA` sorts after every year but is not later than any of them.
  const common = observations.filter(
    ({ difference, period }) => difference !== null && isDated(period)
  );
  return {
    ...dataset,
    ...snapshotOf(target),
    filters,
    base,
    peer,
    absent,
    observations,
    latestCommon: common.at(-1)?.period ?? null,
    cautions: cautionsFor(filters, peer, observations),
    note:
      absent.length > 0
        ? `The source has no such series for ${absent.join(' and ')}, so nothing was compared.`
        : null,
  };
};
